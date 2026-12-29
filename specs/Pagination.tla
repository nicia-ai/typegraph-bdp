---- MODULE Pagination ----
EXTENDS Naturals, Sequences

\* Every read a scope delivers in parts, interleaved with writes. Each reads a
\* cut its first part fixed. Revisions and Export continue by a cursor their
\* caller sends back with the request, and List by a link that holds the whole
\* request. Changes continue after an ordinal their caller names.
CONSTANTS MaxWrites, MaxLimit
VARIABLES log, cursor, request, reply

Ids == <<"a", "b", "c">>
Range(seq) == {seq[i] : i \in DOMAIN seq}
Min(a, b) == IF a < b THEN a ELSE b
Files == {"current", "history"}
Asked == {"revisions", "export"}
Linked == {"list"}
Walked == {"list", "changes"}

vars == <<log, cursor, request, reply>>
View == <<log, cursor>>
NoCursor == [read |-> "", of |-> "", limit |-> 0, cut |-> 0, offset |-> 0]
NoRequest == [read |-> "", of |-> "", limit |-> 0, resume |-> FALSE, after |-> 0]
NoReply == [code |-> "", items |-> <<>>, next |-> FALSE, cut |-> 0, count |-> 0]

Init ==
  /\ log = <<>>
  /\ cursor = NoCursor
  /\ request = NoRequest
  /\ reply = NoReply

\* A write logs its effect between the two frames of its Call.
Row(kind, id, body, at) == [kind |-> kind, id |-> id, body |-> body, at |-> at]
Revs(cut) == SelectSeq(SubSeq(log, 1, cut), LAMBDA row : row.kind = "revision")
ForId(id, cut) == SelectSeq(Revs(cut), LAMBDA row : row.id = id)
IsHead(row, cut) == \A other \in Range(ForId(row.id, cut)) : other.at <= row.at
Latest(id, cut) == ForId(id, cut)[Len(ForId(id, cut))]
\* An edit leaves a resource where its first revision put it.
Firsts(cut) == SelectSeq(Revs(cut), LAMBDA row : row.at = ForId(row.id, cut)[1].at /\ Latest(row.id, cut).body # 0)
Heads(cut) == [i \in DOMAIN Firsts(cut) |-> Latest(Firsts(cut)[i].id, cut)]
Body(id) ==
  LET rows == ForId(id, Len(log)) IN IF rows = <<>> THEN 0 ELSE rows[Len(rows)].body

\* The current resources by ID.
Listed(cut) ==
  LET ids == SelectSeq(Ids, LAMBDA id : ForId(id, cut) # <<>> /\ Latest(id, cut).body # 0)
  IN [i \in DOMAIN ids |-> Latest(ids[i], cut)]

\* Everything a read covers as of its cut: revisions or events oldest first, or
\* current resources, which a file holds in the order they were created.
Members(read, of, cut) ==
  CASE read = "revisions" -> ForId(of, cut)
    [] read = "list" -> Listed(cut)
    [] read = "changes" -> SubSeq(log, 1, cut)
    [] of = "history" -> Revs(cut)
    [] OTHER -> Heads(cut)

Write(id, body) ==
  /\ Len(log) < 3 * MaxWrites
  /\ Body(id) # body
  /\ LET at == Len(log) IN
     log' = log \o <<Row("call-enter", "", 0, at + 1), Row("revision", id, body, at + 2),
                     Row("call-leave", "", 0, at + 3)>>
  /\ UNCHANGED <<cursor, request, reply>>

Answer(items, next, cut, count) ==
  [code |-> "ok", items |-> items, next |-> next, cut |-> cut, count |-> count]
Refuse(code) == /\ UNCHANGED cursor /\ reply' = [NoReply EXCEPT !.code = code]

\* A cursor belongs to one read, and an export keeps the limit it started with.
Continues(read, of, limit) ==
  /\ cursor.read = read /\ cursor.of = of
  /\ read = "export" => cursor.limit = limit

\* The next part of a read, from an offset into what it covers.
Serve(read, of, limit, cut, offset) ==
  LET rows == Members(read, of, cut)
      end == Min(offset + limit, Len(rows))
      more == end < Len(rows)
  IN
  /\ reply' = Answer(SubSeq(rows, offset + 1, end), more,
                     IF read = "export" /\ ~request'.resume THEN cut ELSE 0,
                     IF read = "export" /\ ~more THEN end ELSE 0)
  /\ cursor' = IF more THEN [read |-> read, of |-> of, limit |-> limit, cut |-> cut, offset |-> end]
               ELSE cursor

Page(read, of, limit, resume) ==
  /\ request' = [NoRequest EXCEPT !.read = read, !.of = of, !.limit = limit, !.resume = resume]
  /\ UNCHANGED log
  /\ IF limit = 0 \/ (resume /\ ~Continues(read, of, limit)) THEN Refuse("invalid-parameter")
     ELSE
       LET cut == IF resume THEN cursor.cut ELSE Len(log)
           offset == IF resume THEN cursor.offset ELSE 0
       IN IF read = "revisions" /\ ForId(of, cut) = <<>> THEN Refuse("resource-not-found")
          ELSE Serve(read, of, limit, cut, offset)

Revisions(id, limit, resume) == /\ id \in Range(Ids) /\ Page("revisions", id, limit, resume)
Export(of, limit, resume) == /\ of \in Files /\ Page("export", of, limit, resume)

List(limit) ==
  /\ request' = [NoRequest EXCEPT !.read = "list", !.limit = limit]
  /\ UNCHANGED log
  /\ IF limit = 0 THEN Refuse("invalid-parameter") ELSE Serve("list", "", limit, Len(log), 0)

\* A reader resumes the log after an ordinal it has seen, and no later one.
Changes(after, limit) ==
  /\ request' = [NoRequest EXCEPT !.read = "changes", !.limit = limit, !.after = after]
  /\ UNCHANGED log
  /\ IF limit = 0 \/ after > Len(log) THEN Refuse("invalid-parameter")
     ELSE /\ reply' = Answer(SubSeq(log, after + 1, Min(after + limit, Len(log))), FALSE, 0, 0)
          /\ UNCHANGED cursor

\* A link can be followed more than once, and reads the same each time.
Follow ==
  /\ cursor.read \in Linked
  /\ request' = [NoRequest EXCEPT !.read = cursor.read, !.limit = cursor.limit, !.resume = TRUE]
  /\ UNCHANGED log
  /\ Serve(cursor.read, "", cursor.limit, cursor.cut, cursor.offset)

Next ==
  \/ \E id \in Range(Ids), body \in 0..2 : Write(id, body)
  \/ \E limit \in 0..MaxLimit :
       \/ \E resume \in BOOLEAN :
            \/ \E id \in Range(Ids) : Revisions(id, limit, resume)
            \/ \E of \in Files : Export(of, limit, resume)
       \/ List(limit)
       \/ \E after \in 0..(3 * MaxWrites + 1) : Changes(after, limit)
  \/ Follow

Spec == Init /\ [][Next]_vars

OrderedLog ==
  /\ Len(log) <= 3 * MaxWrites
  /\ \A i \in DOMAIN log :
       /\ log[i].at = i
       /\ log[i].kind = (IF i % 3 = 1 THEN "call-enter" ELSE IF i % 3 = 2 THEN "revision" ELSE "call-leave")

\* A cursor continues only the read it was issued for, and a refused read moves
\* no position.
CursorBindingStep ==
  (UNCHANGED log /\ request'.read \in Asked) =>
    LET r == request' IN
    /\ r.limit = 0 => reply'.code = "invalid-parameter"
    /\ (r.resume /\ (cursor.read # r.read \/ cursor.of # r.of)) => reply'.code = "invalid-parameter"
    /\ (r.resume /\ r.read = "export" /\ cursor.limit # r.limit) => reply'.code = "invalid-parameter"
    /\ reply'.code # "ok" => UNCHANGED cursor

\* A first window reads the current cut. A continuation reads on from where its
\* cursor left off, at the cut the first window fixed, whatever committed since.
ContinuationStep ==
  (UNCHANGED log /\ request'.read # "" /\ reply'.code = "ok") =>
    LET r == request'
        cut == IF r.resume THEN cursor.cut ELSE Len(log)
        offset == IF r.resume THEN cursor.offset ELSE r.after
        rows == Members(r.read, r.of, cut)
        size == Len(reply'.items)
    IN
    /\ size = Min(r.limit, Len(rows) - offset)
    /\ \A i \in 1..size : reply'.items[i] = rows[offset + i]
    /\ reply'.next = (r.read # "changes" /\ offset + size < Len(rows))
    /\ reply'.next => cursor' = [read |-> r.read, of |-> r.of, limit |-> r.limit, cut |-> cut, offset |-> offset + size]

\* Only the first segment of a file opens it, at the cut. Only the last closes
\* it, with the count of every record before it.
FramingStep ==
  (UNCHANGED log /\ request'.read = "export" /\ reply'.code = "ok") =>
    /\ reply'.cut = (IF request'.resume THEN 0 ELSE Len(log))
    /\ reply'.count =
         IF reply'.next THEN 0
         ELSE Len(Members("export", request'.of, IF request'.resume THEN cursor.cut ELSE Len(log)))

\* A file of current state lists resources in the order they were created.
CreationOrderStep ==
  (UNCHANGED log /\ request'.read = "export" /\ request'.of = "current") =>
    \A i, j \in DOMAIN reply'.items :
      i < j =>
        \E p \in DOMAIN log :
          /\ log[p].id = reply'.items[i].id
          /\ \A q \in DOMAIN log : log[q].id = reply'.items[j].id => p < q

\* What a list or a reading of the log holds, told from the log itself.
WalkStep ==
  (UNCHANGED log /\ request'.read \in Walked) =>
    LET r == request'
        cut == IF r.resume THEN cursor.cut ELSE Len(log)
        Wanted(i) == IF r.read = "changes" THEN i > r.after
                     ELSE log[i].kind = "revision" /\ log[i].body # 0 /\ IsHead(log[i], cut)
        wanted == {i \in 1..cut : Wanted(i)}
        given == {reply'.items[i].at : i \in DOMAIN reply'.items}
        Before(i, j) == \E p, q \in DOMAIN Ids : p < q /\ Ids[p] = log[i].id /\ Ids[q] = log[j].id
    IN
    /\ (reply'.code = "ok") = (r.limit > 0 /\ r.after <= Len(log))
    /\ (reply'.code # "ok" \/ r.read = "changes") => UNCHANGED cursor
    /\ given \subseteq wanted
    /\ r.read = "changes" => \A i \in given, j \in wanted \ given : i < j
    /\ (r.read = "list" /\ ~r.resume) => \A i \in given, j \in wanted \ given : Before(i, j)
    /\ (r.read = "list" /\ reply'.code = "ok" /\ ~reply'.next /\ ~r.resume) => given = wanted

CursorBinding == [][CursorBindingStep]_vars
Continuation == [][ContinuationStep]_vars
Framing == [][FramingStep]_vars
CreationOrder == [][CreationOrderStep]_vars
Walk == [][WalkStep]_vars

====
