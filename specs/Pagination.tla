---- MODULE Pagination ----
EXTENDS Naturals, Sequences

CONSTANTS MaxWrites, ListCap
VARIABLES log, channel, cursor, request, reply

Ids == <<"a", "b">>
Range(seq) == {seq[i] : i \in DOMAIN seq}
Openings == {"enumerate", "revisions"}
Filters == {"all", "one", "two"}
vars == <<log, channel, cursor, request, reply>>
View == <<log, channel, cursor>>
NoChannel == [stream |-> "", selection |-> "", cut |-> 0]
NoCursor == [stream |-> "", selection |-> "", cut |-> 0, offset |-> 0]
NoRequest == [stream |-> "", selection |-> "", cap |-> 0, resume |-> FALSE, from |-> 0]
NoReply ==
  [code |-> "", status |-> 0, items |-> <<>>, head |-> FALSE, cursor |-> FALSE, channel |-> FALSE]

Init ==
  /\ log = <<>>
  /\ channel = NoChannel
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
\* Every item a channel holds, from its first, as of the cut it opened at.
Members(stream, selection, cut) ==
  IF stream = "enumerate" THEN EnumerateAt(selection, cut) ELSE ForId(selection, cut)
Slice(rows, offset, end) == [i \in 1..(end - offset) |-> rows[offset + i]]
Min(a, b) == IF a < b THEN a ELSE b

Write(id, body) ==
  /\ Len(log) < MaxWrites
  /\ IF Len(ForId(id, Len(log))) = 0 THEN body # 0
     ELSE LiveAt(id, Len(log)) /\ Latest(id, Len(log)).body # body
  /\ log' = Append(log, Row(id, body, Len(log) + 1))
  /\ UNCHANGED <<channel, cursor, request, reply>>

ReadFault(code) ==
  /\ reply' = [NoReply EXCEPT !.code = code, !.status = IF code = "resource-not-found" THEN 404 ELSE 400]
  /\ UNCHANGED <<channel, cursor>>

Ok(items, head, hasCursor, hasChannel) ==
  [code |-> "ok", status |-> 200, items |-> items, head |-> head,
   cursor |-> hasCursor, channel |-> hasChannel]

\* `enumerate` and `revisions` answer a first window. When more remain, or a
\* limit of 0 asks for none, they name a channel holding every item from the
\* first, at the cut the request read, with a cursor where the window stops.
Open(stream, selection, cap) ==
  /\ request' = [stream |-> stream, selection |-> selection, cap |-> cap, resume |-> FALSE, from |-> 0]
  /\ UNCHANGED log
  /\ LET cut == Len(log)
         rows == Members(stream, selection, cut)
         want == IF stream = "enumerate" THEN Min(cap, ListCap) ELSE cap
         end == Min(want, Len(rows))
         more == cap = 0 \/ end < Len(rows)
     IN IF stream = "revisions" /\ rows = <<>> THEN ReadFault("resource-not-found")
        ELSE
          /\ reply' = Ok(Slice(rows, 0, end), FALSE, cap > 0 /\ more, more)
          /\ channel' = IF more THEN [stream |-> stream, selection |-> selection, cut |-> cut]
                        ELSE channel
          /\ cursor' = IF cap > 0 /\ more
                       THEN [stream |-> stream, selection |-> selection, cut |-> cut, offset |-> end]
                       ELSE cursor

\* A pull of the last channel named: from its first item, or after the last
\* cursor, which must be bound to the channel's stream and selection.
PullChannel(cap, resume) ==
  /\ channel # NoChannel
  /\ cap > 0
  /\ request' = [stream |-> "channel", selection |-> channel.selection, cap |-> cap, resume |-> resume, from |-> 0]
  /\ UNCHANGED <<log, channel>>
  /\ IF resume /\ (cursor.stream # channel.stream \/ cursor.selection # channel.selection)
     THEN ReadFault("invalid-parameter")
     ELSE
       LET cut == IF resume THEN cursor.cut ELSE channel.cut
           offset == IF resume THEN cursor.offset ELSE 0
           rows == Members(channel.stream, channel.selection, cut)
           end == Min(offset + cap, Len(rows))
           more == end < Len(rows)
       IN
       /\ reply' = Ok(Slice(rows, offset, end), FALSE, more, FALSE)
       /\ cursor' = IF more
                    THEN [stream |-> channel.stream, selection |-> channel.selection, cut |-> cut, offset |-> end]
                    ELSE cursor

\* The changefeed is live: every window carries a cursor, and resuming reads
\* whatever was committed since.
Pull(cap, resume, from) ==
  /\ cap > 0
  /\ request' = [stream |-> "changes", selection |-> "", cap |-> cap, resume |-> resume, from |-> from]
  /\ UNCHANGED <<log, channel>>
  /\ IF resume /\ from > 0 THEN ReadFault("malformed-request")
     ELSE IF resume /\ cursor.stream # "changes" THEN ReadFault("invalid-parameter")
     ELSE
       LET offset == IF resume THEN cursor.offset ELSE IF from > 0 THEN from - 1 ELSE 0
           end == Min(offset + cap, Len(log))
           items == Slice(log, offset, end)
           next == offset + Len(items)
       IN
       /\ reply' = Ok(items, next >= Len(log), TRUE, FALSE)
       /\ cursor' = [stream |-> "changes", selection |-> "", cut |-> Len(log), offset |-> next]

Enumerate(selection, cap) == /\ selection \in Filters /\ Open("enumerate", selection, cap)
Revisions(id, cap) == /\ id \in Range(Ids) /\ Open("revisions", id, cap)

Next ==
  \/ \E id \in Range(Ids), body \in 0..2 : Write(id, body)
  \/ \E cap \in 0..(ListCap + 1) :
       \/ \E filter \in Filters : Enumerate(filter, cap)
       \/ \E id \in Range(Ids) : Revisions(id, cap)
  \/ \E cap \in 1..(ListCap + 1), resume \in BOOLEAN :
       \/ PullChannel(cap, resume)
       \/ \E from \in 0..(MaxWrites + 1) : Pull(cap, resume, from)

Spec == Init /\ [][Next]_vars

OrderedLog ==
  /\ Len(log) <= MaxWrites
  /\ \A i \in DOMAIN log :
       /\ log[i].at = i
       /\ log[i].id \in Range(Ids)
       /\ log[i].body \in 0..2

\* A cursor resumes only the stream and selection it was issued for, and a
\* refused read moves no position.
CursorBindingStep ==
  (UNCHANGED log /\ request'.stream \in {"channel", "changes"}) =>
    LET r == request'
        bound == IF r.stream = "channel" THEN channel ELSE [stream |-> "changes", selection |-> ""]
    IN
    /\ (r.stream = "changes" /\ r.resume /\ r.from > 0) => reply'.code = "malformed-request"
    /\ (r.resume /\ r.from = 0 /\
          (cursor.stream # bound.stream \/ cursor.selection # bound.selection)) =>
           reply'.code = "invalid-parameter"
    /\ reply'.code # "ok" => UNCHANGED <<channel, cursor>>

\* An opening answers the first window as of now, and names a channel exactly
\* when more remain or it asked for none.
ChannelFactoryStep ==
  (UNCHANGED log /\ request'.stream \in Openings /\ reply'.code = "ok") =>
    LET r == request'
        rows == IF r.stream = "enumerate" THEN EnumerateAt(r.selection, Len(log))
                ELSE ForId(r.selection, Len(log))
        \* The enumerate cap is a ceiling a read pages past, never a refusal.
        want == IF r.stream = "enumerate" /\ r.cap > ListCap THEN ListCap ELSE r.cap
        more == Len(reply'.items) < Len(rows)
    IN
    /\ Len(reply'.items) = Min(want, Len(rows))
    /\ reply'.items = Slice(rows, 0, Len(reply'.items))
    /\ reply'.channel = (r.cap = 0 \/ more)
    /\ reply'.cursor = (r.cap > 0 /\ more)
    /\ reply'.channel => channel' = [stream |-> r.stream, selection |-> r.selection, cut |-> Len(log)]
    /\ reply'.cursor => cursor'.cut = Len(log) /\ cursor'.offset = Len(reply'.items)

\* A channel holds its items fixed at the cut it opened at, however many
\* writes land between its pulls, and its last window carries no cursor.
SnapshotWindowStep ==
  (UNCHANGED log /\ request'.stream = "channel" /\ reply'.code = "ok") =>
    LET r == request'
        cut == IF r.resume THEN cursor.cut ELSE channel.cut
        offset == IF r.resume THEN cursor.offset ELSE 0
        rows == Members(channel.stream, channel.selection, cut)
    IN
    /\ Len(reply'.items) = Min(r.cap, Len(rows) - offset)
    /\ reply'.items = Slice(rows, offset, offset + Len(reply'.items))
    /\ ~reply'.channel
    /\ reply'.cursor = (offset + Len(reply'.items) < Len(rows))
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
    /\ ~reply'.channel
    /\ cursor'.offset = consumed

CursorBinding == [][CursorBindingStep]_vars
ChannelFactory == [][ChannelFactoryStep]_vars
SnapshotWindow == [][SnapshotWindowStep]_vars
LiveFeed == [][LiveFeedStep]_vars

====
