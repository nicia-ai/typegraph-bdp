---- MODULE Pagination ----
EXTENDS Naturals, Sequences

\* Every paged read of a scope, interleaved with writes. Revisions and Export
\* read a cut fixed by their first window and continue by cursor. List and
\* Changes hold no cut: a caller resumes them after an ID or an ordinal.
CONSTANTS MaxWrites, MaxLimit
VARIABLES log, cursor, request, reply

Ids == <<"a", "b", "c">>
Range(seq) == {seq[i] : i \in DOMAIN seq}
Min(a, b) == IF a < b THEN a ELSE b
Files == {"current", "history"}
Paged == {"revisions", "export"}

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

\* Everything a read covers as of its cut: revisions oldest first, or current
\* resources in the order they were created.
Members(read, of, cut) ==
  IF read = "revisions" THEN ForId(of, cut)
  ELSE IF of = "history" THEN Revs(cut) ELSE Heads(cut)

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

Page(read, of, limit, resume) ==
  /\ request' = [NoRequest EXCEPT !.read = read, !.of = of, !.limit = limit, !.resume = resume]
  /\ UNCHANGED log
  /\ IF limit = 0 \/ (resume /\ ~Continues(read, of, limit)) THEN Refuse("invalid-parameter")
     ELSE
       LET cut == IF resume THEN cursor.cut ELSE Len(log)
           offset == IF resume THEN cursor.offset ELSE 0
           rows == Members(read, of, cut)
           end == Min(offset + limit, Len(rows))
           more == end < Len(rows)
       IN IF read = "revisions" /\ rows = <<>> THEN Refuse("resource-not-found")
          ELSE
            /\ reply' = Answer(SubSeq(rows, offset + 1, end), more,
                               IF read = "export" /\ ~resume THEN cut ELSE 0,
                               IF read = "export" /\ ~more THEN end ELSE 0)
            /\ cursor' = IF more THEN [read |-> read, of |-> of, limit |-> limit, cut |-> cut, offset |-> end]
                         ELSE cursor

Revisions(id, limit, resume) == /\ id \in Range(Ids) /\ Page("revisions", id, limit, resume)
Export(of, limit, resume) == /\ of \in Files /\ Page("export", of, limit, resume)

\* The current resources after the ID at a place in byte order.
After(place) ==
  LET ids == SelectSeq(SubSeq(Ids, place + 1, Len(Ids)), LAMBDA id : Body(id) # 0)
  IN [i \in DOMAIN ids |-> Latest(ids[i], Len(log))]
List(after, limit) ==
  /\ request' = [NoRequest EXCEPT !.read = "list", !.limit = limit, !.after = after]
  /\ UNCHANGED <<log, cursor>>
  /\ IF limit = 0 THEN Refuse("invalid-parameter")
     ELSE LET rows == After(after) IN
       reply' = Answer(SubSeq(rows, 1, Min(limit, Len(rows))), FALSE, 0, 0)

Changes(after, limit) ==
  /\ request' = [NoRequest EXCEPT !.read = "changes", !.limit = limit, !.after = after]
  /\ UNCHANGED <<log, cursor>>
  /\ IF limit = 0 THEN Refuse("invalid-parameter")
     ELSE LET first == Min(after, Len(log)) IN
       reply' = Answer(SubSeq(log, first + 1, Min(first + limit, Len(log))), FALSE, 0, 0)

Next ==
  \/ \E id \in Range(Ids), body \in 0..2 : Write(id, body)
  \/ \E limit \in 0..MaxLimit :
       \/ \E resume \in BOOLEAN :
            \/ \E id \in Range(Ids) : Revisions(id, limit, resume)
            \/ \E of \in Files : Export(of, limit, resume)
       \/ \E after \in 0..Len(Ids) : List(after, limit)
       \/ \E after \in 0..(3 * MaxWrites + 1) : Changes(after, limit)

Spec == Init /\ [][Next]_vars

OrderedLog ==
  /\ Len(log) <= 3 * MaxWrites
  /\ \A i \in DOMAIN log :
       /\ log[i].at = i
       /\ log[i].kind = (IF i % 3 = 1 THEN "call-enter" ELSE IF i % 3 = 2 THEN "revision" ELSE "call-leave")

\* A cursor continues only the read it was issued for, and a refused read moves
\* no position.
CursorBindingStep ==
  (UNCHANGED log /\ request'.read \in Paged) =>
    LET r == request' IN
    /\ r.limit = 0 => reply'.code = "invalid-parameter"
    /\ (r.resume /\ (cursor.read # r.read \/ cursor.of # r.of)) => reply'.code = "invalid-parameter"
    /\ (r.resume /\ r.read = "export" /\ cursor.limit # r.limit) => reply'.code = "invalid-parameter"
    /\ reply'.code # "ok" => UNCHANGED cursor

\* A first window reads the current cut. A continuation reads on from where its
\* cursor left off, at the cut the first window fixed, whatever committed since.
ContinuationStep ==
  (UNCHANGED log /\ request'.read \in Paged /\ reply'.code = "ok") =>
    LET r == request'
        cut == IF r.resume THEN cursor.cut ELSE Len(log)
        offset == IF r.resume THEN cursor.offset ELSE 0
        rows == Members(r.read, r.of, cut)
        size == Len(reply'.items)
    IN
    /\ size = Min(r.limit, Len(rows) - offset)
    /\ \A i \in 1..size : reply'.items[i] = rows[offset + i]
    /\ reply'.next = (offset + size < Len(rows))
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

\* Walks without a cut return what stands after their position now.
LiveWalkStep ==
  (UNCHANGED log /\ request'.read \in {"list", "changes"}) =>
    LET r == request'
        Wanted(i) == IF r.read = "changes" THEN i > r.after
                     ELSE /\ log[i].kind = "revision" /\ log[i].body # 0
                          /\ IsHead(log[i], Len(log))
                          /\ \E place \in (r.after + 1)..Len(Ids) : Ids[place] = log[i].id
        wanted == {i \in DOMAIN log : Wanted(i)}
        given == {reply'.items[i].at : i \in DOMAIN reply'.items}
    IN
    /\ UNCHANGED cursor
    /\ r.limit = 0 => reply'.code = "invalid-parameter"
    /\ r.limit > 0 =>
         /\ given \subseteq wanted
         /\ Len(reply'.items) <= r.limit
         /\ Len(reply'.items) < r.limit => given = wanted
         /\ r.read = "changes" => \A i \in DOMAIN reply'.items : reply'.items[i] = log[r.after + i]
         /\ r.read = "list" => \A i \in wanted \ given : \A j \in given :
              \E p, q \in DOMAIN Ids : p < q /\ Ids[p] = log[j].id /\ Ids[q] = log[i].id

CursorBinding == [][CursorBindingStep]_vars
Continuation == [][ContinuationStep]_vars
Framing == [][FramingStep]_vars
CreationOrder == [][CreationOrderStep]_vars
LiveWalk == [][LiveWalkStep]_vars

====
