---- MODULE Pagination ----
EXTENDS Naturals, Sequences

CONSTANTS MaxWrites, ListCap
VARIABLES log, cursor, request, reply

\* Three ids, so a continuation can skip a member its selection leaves out.
Ids == <<"a", "b", "c">>
Range(seq) == {seq[i] : i \in DOMAIN seq}
Pages == {"enumerate", "revisions"}
Filters == {"all", "one", "two"}
\* An enumeration that resumes with `after` alone sends no selection.
Carried == ""
vars == <<log, cursor, request, reply>>
View == <<log, cursor>>
NoCursor == [stream |-> "", selection |-> "", cut |-> 0, offset |-> 0]
NoRequest ==
  [stream |-> "", selection |-> "", cap |-> 0, resume |-> FALSE, after |-> 0, limited |-> FALSE]
NoReply == [code |-> "", status |-> 0, items |-> <<>>, cursor |-> FALSE]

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
EnumerateAt(filter, cut) ==
  LET matching == SelectSeq(Ids, LAMBDA id :
                    IF LiveAt(id, cut) THEN Accepts(Latest(id, cut), filter) ELSE FALSE)
  IN [i \in DOMAIN matching |-> Latest(matching[i], cut)]
\* Every item a read selects, from its first, as of a cut.
Members(stream, selection, cut) ==
  IF stream = "enumerate" THEN EnumerateAt(selection, cut) ELSE ForId(selection, cut)
Slice(rows, offset, end) == [i \in 1..(end - offset) |-> rows[offset + i]]
Min(a, b) == IF a < b THEN a ELSE b
\* The enumerate cap is a ceiling a read pages past, never a refusal.
Window(stream, cap) == IF stream = "enumerate" THEN Min(cap, ListCap) ELSE cap

Write(id, body) ==
  /\ Len(log) < MaxWrites
  /\ IF Len(ForId(id, Len(log))) = 0 THEN body # 0
     ELSE LiveAt(id, Len(log)) /\ Latest(id, Len(log)).body # body
  /\ log' = Append(log, Row(id, body, Len(log) + 1))
  /\ UNCHANGED <<cursor, request, reply>>

ReadFault(code) ==
  /\ reply' = [NoReply EXCEPT !.code = code, !.status = IF code = "resource-not-found" THEN 404 ELSE 400]
  /\ UNCHANGED cursor

Ok(items, hasCursor) == [code |-> "ok", status |-> 200, items |-> items, cursor |-> hasCursor]

\* `enumerate` and `revisions` answer a page at their own URL. A page that
\* leaves members behind carries a cursor that continues the same read, at the
\* same cut and with the same selection, which `after` alone carries along.
Page(stream, selection, cap, resume) ==
  /\ request' = [stream |-> stream, selection |-> selection, cap |-> cap, resume |-> resume,
                 after |-> 0, limited |-> TRUE]
  /\ UNCHANGED log
  /\ IF cap = 0 THEN ReadFault("invalid-parameter")
     ELSE IF resume /\ (cursor.stream # stream \/
                        (selection # Carried /\ cursor.selection # selection))
          THEN ReadFault("invalid-parameter")
     ELSE
       LET cut == IF resume THEN cursor.cut ELSE Len(log)
           chosen == IF resume THEN cursor.selection ELSE selection
           offset == IF resume THEN cursor.offset ELSE 0
           rows == Members(stream, chosen, cut)
           end == Min(offset + Window(stream, cap), Len(rows))
           more == end < Len(rows)
       IN IF stream = "revisions" /\ ~resume /\ rows = <<>> THEN ReadFault("resource-not-found")
          ELSE
            /\ reply' = Ok(Slice(rows, offset, end), more)
            /\ cursor' = IF more
                         THEN [stream |-> stream, selection |-> chosen, cut |-> cut, offset |-> end]
                         ELSE cursor

\* The change log answers every event after `after` through the head it
\* observes, or the first `cap` of them when a limit is named. It names no
\* cursor: each event carries its own ordinal.
Changes(after, limited, cap) ==
  /\ request' = [stream |-> "changes", selection |-> "", cap |-> cap, resume |-> FALSE,
                 after |-> after, limited |-> limited]
  /\ UNCHANGED <<log, cursor>>
  /\ IF limited /\ cap = 0 THEN ReadFault("invalid-parameter")
     ELSE
       LET first == Min(after, Len(log))
           end == IF limited THEN Min(first + cap, Len(log)) ELSE Len(log)
       IN reply' = Ok(Slice(log, first, end), FALSE)

Enumerate(selection, cap, resume) ==
  /\ selection \in Filters \/ (selection = Carried /\ resume)
  /\ Page("enumerate", selection, cap, resume)
Revisions(id, cap, resume) == /\ id \in Range(Ids) /\ Page("revisions", id, cap, resume)

Next ==
  \/ \E id \in Range(Ids), body \in 0..2 : Write(id, body)
  \/ \E cap \in 0..(ListCap + 1), resume \in BOOLEAN :
       \/ \E selection \in Filters \cup {Carried} : Enumerate(selection, cap, resume)
       \/ \E id \in Range(Ids) : Revisions(id, cap, resume)
  \/ \E after \in 0..(MaxWrites + 1), cap \in 0..(ListCap + 1) :
       \/ Changes(after, TRUE, cap)
       \/ Changes(after, FALSE, 0)

Spec == Init /\ [][Next]_vars

OrderedLog ==
  /\ Len(log) <= MaxWrites
  /\ \A i \in DOMAIN log :
       /\ log[i].at = i
       /\ log[i].id \in Range(Ids)
       /\ log[i].body \in 0..2

\* A cursor continues only the read and selection it was issued for, a page
\* names a positive size, and a refused read moves no position.
CursorBindingStep ==
  (UNCHANGED log /\ request'.stream \in Pages) =>
    LET r == request' IN
    /\ r.cap = 0 => reply'.code = "invalid-parameter"
    /\ (r.cap > 0 /\ r.resume /\
          (cursor.stream # r.stream \/
           (r.selection # Carried /\ cursor.selection # r.selection))) =>
           reply'.code = "invalid-parameter"
    /\ reply'.code # "ok" => UNCHANGED cursor

\* A first page reads the current cut. A continuation reads the cut, the
\* selection and the position its cursor names, however many writes landed
\* since, and the last page carries no cursor.
ContinuationStep ==
  (UNCHANGED log /\ request'.stream \in Pages /\ reply'.code = "ok") =>
    LET r == request'
        cut == IF r.resume THEN cursor.cut ELSE Len(log)
        chosen == IF r.resume THEN cursor.selection ELSE r.selection
        offset == IF r.resume THEN cursor.offset ELSE 0
        rows == Members(r.stream, chosen, cut)
        size == Min(Window(r.stream, r.cap), Len(rows) - offset)
    IN
    /\ Len(reply'.items) = size
    /\ reply'.items = Slice(rows, offset, offset + size)
    /\ reply'.cursor = (offset + size < Len(rows))
    /\ reply'.cursor =>
         cursor' = [stream |-> r.stream, selection |-> chosen, cut |-> cut, offset |-> offset + size]

\* The change log reads after its ordinal through the head, stops at a named
\* limit, and moves no page cursor.
ChangeLogStep ==
  (UNCHANGED log /\ request'.stream = "changes" /\ reply'.code = "ok") =>
    LET r == request'
        first == IF r.after < Len(log) THEN r.after ELSE Len(log)
        count == IF r.limited /\ first + r.cap < Len(log) THEN r.cap ELSE Len(log) - first
    IN
    /\ ~(r.limited /\ r.cap = 0)
    /\ reply'.items = [i \in 1..count |-> log[first + i]]
    /\ ~reply'.cursor
    /\ UNCHANGED cursor

CursorBinding == [][CursorBindingStep]_vars
Continuation == [][ContinuationStep]_vars
ChangeLog == [][ChangeLogStep]_vars

====
