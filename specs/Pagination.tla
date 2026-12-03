---- MODULE Pagination ----
EXTENDS Naturals, Sequences

CONSTANTS MaxWrites, ListCap
VARIABLES log, cursor, request, reply

Ids == <<"a", "b">>
Streams == {"list", "revisions", "changes"}
Filters == {"all", "one", "two"}
vars == <<log, cursor, request, reply>>
View == <<log, cursor>>
NoCursor == [stream |-> "", selection |-> "", cut |-> 0, offset |-> 0]
NoRequest == [stream |-> "", selection |-> "", cap |-> 0, resume |-> FALSE, from |-> 0]
NoReply == [code |-> "", status |-> 0, items |-> <<>>, head |-> FALSE, cursor |-> FALSE]

Init ==
  /\ log = <<>>
  /\ cursor = NoCursor
  /\ request = NoRequest
  /\ reply = NoReply

Row(id, body, at) == [id |-> id, body |-> body, at |-> at]
RowsAt(cut) == [i \in 1..cut |-> log[i]]
ForId(id, cut) == SelectSeq(RowsAt(cut), LAMBDA row : row.id = id)
Latest(id, cut) == LET rows == ForId(id, cut) IN rows[Len(rows)]
LiveAt(id, cut) ==
  IF Len(ForId(id, cut)) = 0 THEN FALSE ELSE Latest(id, cut).body # 0
Accepts(row, filter) ==
  CASE filter = "one" -> row.body = 1
    [] filter = "two" -> row.body = 2
    [] OTHER -> TRUE
ListAt(filter, cut) ==
  LET matching == SelectSeq(Ids, LAMBDA id :
                    IF LiveAt(id, cut) THEN Accepts(Latest(id, cut), filter) ELSE FALSE)
  IN [i \in DOMAIN matching |-> Latest(matching[i], cut)]

Write(id, body) ==
  /\ Len(log) < MaxWrites
  /\ IF Len(ForId(id, Len(log))) = 0 THEN body # 0
     ELSE LiveAt(id, Len(log)) /\ Latest(id, Len(log)).body # body
  /\ log' = Append(log, Row(id, body, Len(log) + 1))
  /\ UNCHANGED <<cursor, request, reply>>

ReadFault(code) ==
  /\ reply' = [NoReply EXCEPT !.code = code, !.status = IF code = "resource-not-found" THEN 404 ELSE 400]
  /\ UNCHANGED cursor

Window(rows, stream, selection, cut, offset, cap) ==
  LET end == IF offset + cap < Len(rows) THEN offset + cap ELSE Len(rows)
      items == [i \in 1..(end - offset) |-> rows[offset + i]]
      next == offset + Len(items)
      head == next >= Len(rows)
      hasCursor == stream = "changes" \/ ~head
  IN
  /\ reply' = [code |-> "ok", status |-> 200, items |-> items, head |-> head, cursor |-> hasCursor]
  /\ cursor' = IF hasCursor THEN [stream |-> stream, selection |-> selection, cut |-> cut, offset |-> next]
                ELSE cursor

Read(stream, selection, cap, resume, from) ==
  /\ request' = [stream |-> stream, selection |-> selection, cap |-> cap, resume |-> resume, from |-> from]
  /\ UNCHANGED log
  /\ IF resume /\ from > 0 THEN ReadFault("malformed-request")
     ELSE IF stream = "list" /\ cap > ListCap THEN ReadFault("limit-exceeded")
     ELSE IF resume /\ (cursor.stream # stream \/ cursor.selection # selection)
          THEN ReadFault("invalid-parameter")
     ELSE
       LET cut == IF resume /\ stream # "changes" THEN cursor.cut ELSE Len(log)
           offset == IF resume THEN cursor.offset ELSE IF from > 0 THEN from - 1 ELSE 0
           rows == CASE stream = "list" -> ListAt(selection, cut)
                     [] stream = "revisions" -> ForId(selection, cut)
                     [] OTHER -> log
       IN IF stream = "revisions" /\ rows = <<>> THEN ReadFault("resource-not-found")
          ELSE Window(rows, stream, selection, cut, offset, cap)

List(selection, cap, resume) == /\ selection \in Filters /\ Read("list", selection, cap, resume, 0)
Revisions(id, cap, resume) == /\ id \in Range(Ids) /\ Read("revisions", id, cap, resume, 0)
Pull(cap, resume, from) == /\ cap > 0 /\ Read("changes", "", cap, resume, from)

Next ==
  \/ \E id \in Range(Ids), body \in 0..2 : Write(id, body)
  \/ \E cap \in 1..(ListCap + 1), resume \in BOOLEAN :
       \/ \E filter \in Filters : List(filter, cap, resume)
       \/ \E id \in Range(Ids) : Revisions(id, cap, resume)
       \/ \E from \in 0..(MaxWrites + 1) : Pull(cap, resume, from)

Range(seq) == {seq[i] : i \in DOMAIN seq}
Spec == Init /\ [][Next]_vars

OrderedLog ==
  /\ Len(log) <= MaxWrites
  /\ \A i \in DOMAIN log :
       /\ log[i].at = i
       /\ log[i].id \in Range(Ids)
       /\ log[i].body \in 0..2

CursorBindingStep ==
  (UNCHANGED log /\ request'.stream \in Streams) =>
    LET r == request' IN
    /\ (r.resume /\ r.from > 0) => reply'.code = "malformed-request"
    /\ (~(r.resume /\ r.from > 0) /\ r.stream = "list" /\ r.cap > ListCap) =>
           reply'.code = "limit-exceeded"
    /\ (r.resume /\ r.from = 0 /\ ~(r.stream = "list" /\ r.cap > ListCap) /\
          (cursor.stream # r.stream \/ cursor.selection # r.selection)) =>
           reply'.code = "invalid-parameter"
    /\ reply'.code # "ok" => UNCHANGED cursor

SnapshotWindowStep ==
  (UNCHANGED log /\ request'.stream \in {"list", "revisions"} /\ reply'.code = "ok") =>
    LET r == request'
        cut == IF r.resume THEN cursor.cut ELSE Len(log)
        offset == IF r.resume THEN cursor.offset ELSE 0
        rows == IF r.stream = "list" THEN ListAt(r.selection, cut) ELSE ForId(r.selection, cut)
    IN
    /\ IF Len(reply'.items) > Len(rows) - offset THEN FALSE
       ELSE reply'.items = [i \in 1..Len(reply'.items) |-> rows[offset + i]]
    /\ Len(reply'.items) = IF Len(rows) - offset < r.cap THEN Len(rows) - offset ELSE r.cap
    /\ reply'.head = (offset + Len(reply'.items) = Len(rows))
    /\ reply'.cursor = ~reply'.head
    /\ reply'.cursor => cursor'.cut = cut /\ cursor'.offset = offset + Len(reply'.items)

LiveFeedStep ==
  (UNCHANGED log /\ request'.stream = "changes" /\ reply'.code = "ok") =>
    LET r == request'
        first == IF r.resume THEN cursor.offset + 1 ELSE IF r.from > 0 THEN r.from ELSE 1
        end == IF first + r.cap - 1 < Len(log) THEN first + r.cap - 1 ELSE Len(log)
        consumed == IF first > end THEN first - 1 ELSE end
    IN
    /\ reply'.items = [i \in 1..(end - first + 1) |-> log[first + i - 1]]
    /\ reply'.head = (consumed >= Len(log))
    /\ reply'.cursor
    /\ cursor'.offset = consumed

CursorBinding == [][CursorBindingStep]_vars
SnapshotWindow == [][SnapshotWindowStep]_vars
LiveFeed == [][LiveFeedStep]_vars

====
