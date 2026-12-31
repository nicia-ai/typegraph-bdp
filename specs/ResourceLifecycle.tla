---- MODULE ResourceLifecycle ----
EXTENDS Naturals, Sequences

\* Core's writes over one versioned scope with permanent IDs and one replay key.
\* A resource body is abstracted to 1 or 2, and 0 denotes a tombstone. Revisions
\* are resource-local indexes, and a log ordinal identifies a transaction.
CONSTANTS Ids, MaxRev

VARIABLES history, log, saved, request, reply

vars == <<history, log, saved, request, reply>>
durable == <<history, log, saved>>

Reply(code, id, rev, tx, body) ==
  [code |-> code, id |-> id, rev |-> rev, tx |-> tx, body |-> body]
Fault(code) == Reply(code, "", 0, 0, 0)
NoCall == [id |-> "", value |-> 0, reply |-> Fault("")]
BlankRequest == [verb |-> "init", id |-> "", value |-> 0, expected |-> 0,
                 condition |-> 0, absent |-> "refuse", keyed |-> FALSE,
                 dryRun |-> FALSE, replace |-> FALSE, owner |-> "", fail |-> FALSE]

Init ==
  /\ history = [id \in Ids |-> <<>>]
  /\ log = <<>>
  /\ saved = NoCall
  /\ request = BlankRequest
  /\ reply = Fault("init")

\* No transition reads the log's length, the request or the last reply. Every
\* edge is still checked against the action properties before its destination
\* is deduplicated.
DurableView ==
  <<history, saved.id, saved.value, saved.reply.code, saved.reply.rev>>

Head(id) == Len(history[id])
Body(id) == history[id][Head(id)]
Live(id) == IF Head(id) = 0 THEN FALSE ELSE Body(id) # 0
Change(id, value) ==
  IF value = 0 THEN "deleted" ELSE IF Live(id) THEN "updated" ELSE "created"
Row(kind, id, rev, code) == [kind |-> kind, id |-> id, rev |-> rev, code |-> code]
Enter == Row("call-enter", "", 0, "")
Leave(code) == Row("call-leave", "", 0, code)

Refuse(answer) == /\ UNCHANGED durable /\ reply' = answer
Rollback == Refuse(Fault("rollback"))
Save(answer, keyed) ==
  saved' = IF keyed THEN [id |-> request'.id, value |-> request'.value, reply |-> answer]
           ELSE saved

\* An accepted Call is one commit: its frames, at most one effect between them,
\* and the reply its key is bound to. A fault after dispatch commits its frames.
Settle(answer, keyed, fail) ==
  IF fail THEN Rollback
  ELSE /\ UNCHANGED history
       /\ log' = log \o <<Enter, Leave(answer.code)>>
       /\ reply' = answer
       /\ Save(answer, keyed)
Effect(id, value, keyed, fail) ==
  /\ Head(id) < MaxRev
  /\ IF fail THEN Rollback
     ELSE LET answer == Reply("ok", id, Head(id) + 1, Len(log) + 2, value) IN
       /\ history' = [history EXCEPT ![id] = Append(@, value)]
       /\ log' = log \o <<Enter, Row(Change(id, value), id, Head(id) + 1, ""), Leave("ok")>>
       /\ reply' = answer
       /\ Save(answer, keyed)

Create(id, value, keyed, fail) ==
  /\ request' = [BlankRequest EXCEPT !.verb = "create", !.id = id, !.value = value,
                 !.keyed = keyed, !.fail = fail]
  /\ IF keyed /\ saved # NoCall
     THEN IF saved.id = id /\ saved.value = value THEN Refuse(saved.reply)
          ELSE Refuse(Fault("invalid-parameter"))
     ELSE IF Head(id) > 0 THEN Settle(Fault("identity-taken"), keyed, fail)
     ELSE Effect(id, value, keyed, fail)

Absent(id) == IF Head(id) = 0 THEN Fault("resource-not-found") ELSE Fault("resource-retired")

Update(id, value, expected, condition, absent, fail) ==
  /\ absent = "require" => (expected = 0 /\ condition = 0)
  /\ request' = [BlankRequest EXCEPT !.verb = "update", !.id = id, !.value = value,
                 !.expected = expected, !.condition = condition, !.absent = absent, !.fail = fail]
  /\ IF ~Live(id)
     THEN IF absent = "refuse" \/ condition # 0 \/ (expected # 0 /\ Head(id) = 0)
          THEN Settle(Absent(id), FALSE, fail)
          ELSE IF expected # 0 /\ expected # Head(id)
          THEN Settle(Fault("revision-mismatch"), FALSE, fail)
          ELSE Effect(id, value, FALSE, fail)
     ELSE IF absent = "require" THEN Settle(Fault("precondition-failed"), FALSE, fail)
     ELSE IF expected # 0 /\ expected # Head(id) THEN Settle(Fault("revision-mismatch"), FALSE, fail)
     ELSE IF condition # 0 /\ condition # Body(id) THEN Settle(Fault("precondition-failed"), FALSE, fail)
     ELSE IF value = Body(id) THEN Settle(Reply("ok", id, Head(id), 0, value), FALSE, fail)
     ELSE Effect(id, value, FALSE, fail)

Delete(id, expected, condition, dryRun, fail) ==
  /\ request' = [BlankRequest EXCEPT !.verb = "delete", !.id = id, !.expected = expected,
                 !.condition = condition, !.dryRun = dryRun, !.fail = fail]
  /\ IF ~Live(id) THEN Settle(Absent(id), FALSE, fail)
     ELSE IF expected # 0 /\ expected # Head(id) THEN Settle(Fault("revision-mismatch"), FALSE, fail)
     ELSE IF condition # 0 /\ condition # Body(id) THEN Settle(Fault("precondition-failed"), FALSE, fail)
     ELSE IF dryRun THEN Settle(Reply("ok", id, 0, 0, 0), FALSE, fail)
     ELSE Effect(id, 0, FALSE, fail)

\* A current-state import is no Call, so it logs its effect without frames. It
\* overwrites a live identity or revives a retired one only when asked.
Import(id, value, replace, fail) ==
  /\ request' = [BlankRequest EXCEPT !.verb = "import", !.id = id, !.value = value,
                 !.replace = replace, !.fail = fail]
  /\ IF Live(id) /\ Body(id) = value THEN Refuse(Fault("unchanged"))
     ELSE IF Head(id) > 0 /\ ~replace THEN Refuse(Fault("conflict"))
     ELSE /\ Head(id) < MaxRev
          /\ IF fail THEN Rollback
             ELSE /\ history' = [history EXCEPT ![id] = Append(@, value)]
                  /\ log' = Append(log, Row(Change(id, value), id, Head(id) + 1, ""))
                  /\ reply' = Fault("imported")
                  /\ UNCHANGED saved

\* `owner` is the resource whose revision a pinned read names.
Get(id, rev, owner) ==
  /\ (rev = 0) <=> (owner = "")
  /\ request' = [BlankRequest EXCEPT !.verb = "get", !.id = id, !.expected = rev, !.owner = owner]
  /\ IF rev = 0
     THEN IF Live(id) THEN Refuse(Reply("ok", id, Head(id), 0, Body(id))) ELSE Refuse(Absent(id))
     ELSE IF owner # id \/ rev > Head(id) THEN Refuse(Fault("resource-not-found"))
     ELSE Refuse(Reply("ok", id, rev, 0, history[id][rev]))

\* The reads whose durable projections the trace driver observes after each step.
Observe == UNCHANGED vars
Restart == UNCHANGED vars

Next ==
  \/ \E id \in Ids, value \in 1..2, fail \in BOOLEAN :
       \/ \E keyed \in BOOLEAN : Create(id, value, keyed, fail)
       \/ \E replace \in BOOLEAN : Import(id, value, replace, fail)
       \/ \E expected \in 0..(MaxRev + 1), condition \in 0..2, absent \in {"refuse", "upsert", "require"} :
            Update(id, value, expected, condition, absent, fail)
  \/ \E id \in Ids, expected \in 0..(MaxRev + 1) :
       \/ \E condition \in 0..2, dryRun, fail \in BOOLEAN : Delete(id, expected, condition, dryRun, fail)
       \/ \E owner \in (Ids \cup {""}) : Get(id, expected, owner)
  \/ Observe
  \/ Restart

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ DOMAIN history = Ids
  /\ \A id \in Ids :
       /\ Len(history[id]) <= MaxRev
       /\ \A rev \in DOMAIN history[id] : history[id][rev] \in 0..2

\* Every revision has exactly one event, in order, that says what it changed.
Effects == SelectSeq(log, LAMBDA row : row.rev # 0)
OneEventPerRevision ==
  /\ \A id \in Ids :
       LET events == SelectSeq(Effects, LAMBDA row : row.id = id) IN
       /\ Len(events) = Len(history[id])
       /\ \A rev \in DOMAIN events :
            LET was == IF rev = 1 THEN 0 ELSE history[id][rev - 1]
                now == history[id][rev]
            IN /\ events[rev].rev = rev
               /\ events[rev].kind = (IF now = 0 THEN "deleted"
                                      ELSE IF was = 0 THEN "created" ELSE "updated")

\* No revision repeats the state before it, and none retires what is not live.
RevisionsChangeState ==
  \A id \in Ids : \A rev \in DOMAIN history[id] :
    history[id][rev] # (IF rev = 1 THEN 0 ELSE history[id][rev - 1])

SavedReplyIsReal ==
  (saved # NoCall /\ saved.reply.code = "ok") =>
    /\ Head(saved.id) > 0
    /\ history[saved.id][1] = saved.value
    /\ log[saved.reply.tx] = Row("created", saved.id, 1, "")

AppendOnlyStep ==
  /\ \A id \in Ids :
       /\ Len(history'[id]) >= Head(id)
       /\ \A rev \in DOMAIN history[id] : history'[id][rev] = history[id][rev]
  /\ Len(log') >= Len(log)
  /\ \A at \in DOMAIN log : log'[at] = log[at]
  /\ saved # NoCall => saved' = saved

Calls == {"create", "update", "delete"}
Bound == request'.keyed /\ saved # NoCall

\* A Call that ran logged both of its frames and its one effect. One that was
\* rolled back, replayed or refused before dispatch logged nothing.
CallsSettleOnceStep ==
  (request'.verb \in Calls) =>
    IF reply'.code = "rollback" \/ Bound THEN UNCHANGED durable
    ELSE LET at == Len(log) + 1
             last == at + (IF reply'.tx = 0 THEN 1 ELSE 2)
         IN /\ Len(log') = last
            /\ log'[at] = Enter
            /\ log'[last] = Leave(reply'.code)
            /\ reply'.tx = 0 => UNCHANGED history
            /\ reply'.tx # 0 =>
                 /\ reply'.tx = at + 1
                 /\ log'[reply'.tx].id = reply'.id
                 /\ log'[reply'.tx].rev = reply'.rev
                 /\ history'[reply'.id][reply'.rev] = reply'.body

RollbackIsSilentStep == request'.fail => UNCHANGED durable

ReplayReturnsOriginalStep ==
  Bound =>
    reply' = IF saved.id = request'.id /\ saved.value = request'.value THEN saved.reply
             ELSE Fault("invalid-parameter")

KeyBindsReplyStep ==
  (request'.keyed /\ ~Bound /\ ~request'.fail) =>
    saved' = [id |-> request'.id, value |-> request'.value, reply |-> reply']

CreateNeverReusesStep ==
  (request'.verb = "create" /\ ~Bound /\ reply'.code = "ok") => Head(request'.id) = 0

\* Only an upsert acts on an identity that holds nothing live, and the one guard
\* it can carry there is the retirement it has seen. An upsert that requires
\* absence acts on nothing else.
AbsenceIsExplicitStep ==
  (request'.verb \in {"update", "delete"} /\ reply'.code = "ok") =>
    /\ ~Live(request'.id) =>
         /\ request'.absent # "refuse"
         /\ request'.condition = 0
         /\ request'.expected # 0 => Head(request'.id) > 0
    /\ Live(request'.id) => request'.absent # "require"

GuardsHoldStep ==
  (request'.verb \in {"update", "delete"} /\ reply'.code = "ok") =>
    /\ request'.expected # 0 => request'.expected = Head(request'.id)
    /\ request'.condition # 0 => request'.condition = Body(request'.id)

UnchangedIsSilentStep ==
  (request'.dryRun \/ (request'.verb \in {"update", "import"} /\ Live(request'.id)
                       /\ Body(request'.id) = request'.value)) => UNCHANGED history

ImportNeverOverwritesStep ==
  (request'.verb = "import" /\ history' # history) =>
    Head(request'.id) = 0 \/ request'.replace

ReadStep ==
  request'.verb = "get" =>
    LET id == request'.id
        rev == request'.expected
        at == IF rev = 0 THEN Head(id) ELSE rev
        found == IF rev = 0 THEN Live(id) ELSE request'.owner = id /\ rev \in DOMAIN history[id]
    IN /\ UNCHANGED durable
       /\ IF found THEN reply' = Reply("ok", id, at, 0, history[id][at])
          ELSE reply' = Fault(IF rev = 0 /\ Head(id) > 0 THEN "resource-retired"
                              ELSE "resource-not-found")

AppendOnly == [][AppendOnlyStep]_vars
CallsSettleOnce == [][CallsSettleOnceStep]_vars
RollbackIsSilent == [][RollbackIsSilentStep]_vars
ReplayReturnsOriginal == [][ReplayReturnsOriginalStep]_vars
KeyBindsReply == [][KeyBindsReplyStep]_vars
CreateNeverReuses == [][CreateNeverReusesStep]_vars
AbsenceIsExplicit == [][AbsenceIsExplicitStep]_vars
GuardsHold == [][GuardsHoldStep]_vars
UnchangedIsSilent == [][UnchangedIsSilentStep]_vars
ImportNeverOverwrites == [][ImportNeverOverwritesStep]_vars
Read == [][ReadStep]_vars

====
