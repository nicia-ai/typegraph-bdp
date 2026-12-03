---- MODULE ResourceLifecycle ----
EXTENDS Naturals, Sequences

\* BDP Core 0.2.3, permanent + versioned, one scope and one replay key.
\* A resource body is abstracted to 1 or 2. 0 denotes a persisted tombstone.
\* Revisions are resource-local indexes. Event positions identify transactions.
\* The model observes every operation's input and reply, including refusals.
CONSTANTS Ids, MaxRev

VARIABLES history, events, replay, request, reply

vars == <<history, events, replay, request, reply>>
durable == <<history, events, replay>>

\* Request and reply never govern the next transition. Every outgoing edge is
\* checked against action properties before its durable destination is deduplicated.
DurableView == durable
BlankRequest == [verb |-> "init", id |-> "", value |-> 0, expected |-> 0,
                 claim |-> FALSE, keyed |-> FALSE, preview |-> FALSE, fail |-> FALSE, condition |-> 0, revisionOwner |-> ""]
BlankReply == [code |-> "init", id |-> "", rev |-> 0, tx |-> 0, body |-> 0]

Init ==
  /\ history = [id \in Ids |-> <<>>]
  /\ events = <<>>
  /\ replay = ""
  /\ request = BlankRequest
  /\ reply = BlankReply

Head(id) == Len(history[id])
Retired(id) == IF Head(id) = 0 THEN FALSE ELSE history[id][Head(id)] = 0
Disposition(id, value) ==
  IF Head(id) = 0 THEN "created" ELSE IF value = 0 THEN "deleted" ELSE "updated"

Reply(code, id, rev, tx, body) ==
  reply' = [code |-> code, id |-> id, rev |-> rev, tx |-> tx, body |-> body]
Reject(code) == /\ UNCHANGED durable /\ Reply(code, "", 0, 0, 0)
Keep(id, rev) == /\ UNCHANGED durable /\ Reply("ok", id, rev, 0, 0)
Get(id, rev, owner) ==
  /\ (rev = 0) <=> (owner = "")
  /\ request' = [BlankRequest EXCEPT !.verb = "get", !.id = id, !.expected = rev, !.revisionOwner = owner]
  /\ IF Head(id) = 0 \/ (rev # 0 /\ (owner # id \/ rev > Head(id))) THEN Reject("resource-not-found")
     ELSE IF rev = 0 /\ Retired(id) THEN Reject("resource-erased")
     ELSE
       LET at == IF rev = 0 THEN Head(id) ELSE rev IN
       /\ UNCHANGED durable
       /\ Reply("ok", id, at, 0, history[id][at])

\* Read actions and the durable projections observed by the trace driver.
Revisions == UNCHANGED vars
Pull == UNCHANGED vars
List == UNCHANGED vars
Restart == UNCHANGED vars
ConfigureIntrinsics == UNCHANGED vars

\* One SQL commit atomically appends the revision and event, and can bind the
\* create replay key. A fault at the pre-commit boundary publishes none of them.
Stage(id, value, bind, fail) ==
  /\ Head(id) < MaxRev
  /\ IF fail THEN Reject("rollback")
     ELSE
       /\ history' = [history EXCEPT ![id] = Append(@, value)]
       /\ events' = Append(events, [id |-> id, rev |-> Head(id) + 1,
                                    kind |-> Disposition(id, value)])
       /\ replay' = IF bind THEN id ELSE replay
       /\ Reply("ok", id, Head(id) + 1, Len(events) + 1, 0)

Create(id, value, keyed, fail) ==
  /\ request' = [BlankRequest EXCEPT !.verb = "create", !.id = id, !.value = value,
                 !.keyed = keyed, !.fail = fail]
  /\ IF keyed /\ replay # "" THEN Keep(replay, 1)
     ELSE IF Head(id) > 0 THEN Reject("identity-taken")
     ELSE Stage(id, value, keyed, fail)

Guarded(verb, id, value, expected, claim, preview, fail, condition) ==
  /\ request' = [BlankRequest EXCEPT !.verb = verb, !.id = id, !.value = value,
                 !.expected = expected, !.claim = claim, !.preview = preview, !.fail = fail, !.condition = condition]
  /\ IF claim /\ Head(id) > 0 THEN Reject("identity-taken")
     ELSE IF verb # "put" /\ Head(id) = 0 THEN Reject("resource-not-found")
     ELSE IF verb # "delete" /\ Retired(id) THEN Reject("resource-erased")
     ELSE IF expected # 0 /\ expected # Head(id) THEN Reject("revision-mismatch")
     ELSE IF condition # 0 /\ (IF Head(id) = 0 THEN TRUE ELSE history[id][Head(id)] # condition)
          THEN Reject("precondition-failed")
     ELSE IF preview THEN Keep(id, 0)
     ELSE IF Head(id) > 0 /\ history[id][Head(id)] = value THEN Keep(id, Head(id))
     ELSE Stage(id, value, FALSE, fail)

Put(id, value, expected, fail, condition) ==
  /\ id \in Ids
  /\ Guarded("put", id, value, expected, FALSE, FALSE, fail, condition)
Claim(id, value, fail) ==
  /\ id \in Ids
  /\ Guarded("put", id, value, 0, TRUE, FALSE, fail, 0)
Patch(id, value, expected, fail, condition) ==
  /\ id \in Ids
  /\ Guarded("patch", id, value, expected, FALSE, FALSE, fail, condition)
Delete(id, expected, preview, fail, condition) ==
  /\ id \in Ids
  /\ Guarded("delete", id, 0, expected, FALSE, preview, fail, condition)

Next ==
  \/ \E id \in Ids, value \in 1..2, fail \in BOOLEAN :
       \/ \E keyed \in BOOLEAN : Create(id, value, keyed, fail)
       \/ Claim(id, value, fail)
       \/ \E expected \in 0..(MaxRev + 1), condition \in 0..2 :
            \/ Put(id, value, expected, fail, condition)
            \/ Patch(id, value, expected, fail, condition)
  \/ \E id \in Ids, expected \in 0..(MaxRev + 1) :
       \/ \E preview, fail \in BOOLEAN, condition \in 0..2 : Delete(id, expected, preview, fail, condition)
       \/ \E owner \in (Ids \cup {""}) : Get(id, expected, owner)
  \/ List
  \/ Revisions
  \/ Pull
  \/ Restart
  \/ ConfigureIntrinsics

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ DOMAIN history = Ids
  /\ \A id \in Ids :
       /\ Len(history[id]) <= MaxRev
       /\ \A rev \in DOMAIN history[id] : history[id][rev] \in 0..2
  /\ replay \in Ids \cup {""}

ExactlyOneEvent ==
  /\ \A id \in Ids : \A rev \in DOMAIN history[id] :
       \E pos \in DOMAIN events :
         /\ events[pos].id = id
         /\ events[pos].rev = rev
         /\ \A other \in DOMAIN events :
              (events[other].id = id /\ events[other].rev = rev) => other = pos
  /\ \A pos \in DOMAIN events :
       LET e == events[pos] IN
       /\ e.id \in Ids /\ e.rev \in DOMAIN history[e.id]
       /\ e.kind = (IF e.rev = 1 THEN "created"
                    ELSE IF history[e.id][e.rev] = 0 THEN "deleted" ELSE "updated")
       /\ e.rev # 1 => \E prior \in 1..(pos - 1) :
            events[prior].id = e.id /\ events[prior].rev = e.rev - 1

PermanentRetirement ==
  \A id \in Ids : \A rev \in DOMAIN history[id] :
    history[id][rev] = 0 => (rev > 1 /\ rev = Head(id))

ReplayPointsToCreation ==
  replay # "" => (Head(replay) > 0 /\ history[replay][1] > 0)

AppendOnlyStep ==
  /\ \A id \in Ids :
       /\ Len(history'[id]) >= Head(id)
       /\ \A rev \in DOMAIN history[id] : history'[id][rev] = history[id][rev]
  /\ Len(events') >= Len(events)
  /\ \A pos \in DOMAIN events : events'[pos] = events[pos]
  /\ replay # "" => replay' = replay

SilentWithoutCommitStep ==
  IF reply'.tx = 0 THEN UNCHANGED durable
  ELSE /\ reply'.code = "ok"
       /\ reply'.tx = Len(events) + 1
       /\ Len(events') = reply'.tx
       /\ events'[reply'.tx].id = reply'.id
       /\ events'[reply'.tx].rev = reply'.rev

DeleteIsIdempotentStep ==
  request'.verb = "delete" =>
    /\ Head(request'.id) = 0 => reply'.code = "resource-not-found"
    /\ reply'.code = "ok" =>
         IF request'.preview THEN reply'.rev = 0 /\ reply'.tx = 0
         ELSE Retired(request'.id) => reply'.rev = Head(request'.id) /\ reply'.tx = 0

ClaimNeverReusesStep ==
  (request'.claim \/ (request'.verb = "create" /\ (~request'.keyed \/ replay = ""))) =>
    (Head(request'.id) > 0 => reply'.code = "identity-taken")

CasRejectsStaleStep ==
  (request'.verb \in {"put", "patch", "delete"} /\ reply'.code = "ok" /\
    request'.expected # 0) => request'.expected = Head(request'.id)

StateGuardRejectsStep ==
  (request'.condition # 0 /\ reply'.code = "ok") =>
    /\ Head(request'.id) > 0
    /\ history[request'.id][Head(request'.id)] = request'.condition

IdenticalWriteIsSilentStep ==
  (request'.verb \in {"put", "patch"} /\ reply'.code = "ok" /\
    Head(request'.id) > 0 /\ history[request'.id][Head(request'.id)] = request'.value) =>
      reply'.tx = 0

RollbackIsSilentStep ==
  request'.fail => reply'.tx = 0

ReplayReturnsOriginalStep ==
  (request'.verb = "create" /\ request'.keyed /\ replay # "") =>
    /\ reply'.code = "ok" /\ reply'.id = replay /\ reply'.rev = 1 /\ reply'.tx = 0

PinnedReadStep ==
  (request'.verb = "get" /\ request'.expected # 0) =>
    LET id == request'.id
        rev == request'.expected IN
    /\ UNCHANGED durable
    /\ IF request'.revisionOwner = id /\ rev \in DOMAIN history[id]
       THEN reply' = [code |-> "ok", id |-> id, rev |-> rev, tx |-> 0, body |-> history[id][rev]]
       ELSE reply' = [BlankReply EXCEPT !.code = "resource-not-found"]

AppendOnly == [][AppendOnlyStep]_vars
SilentWithoutCommit == [][SilentWithoutCommitStep]_vars
DeleteIsIdempotent == [][DeleteIsIdempotentStep]_vars
ClaimNeverReuses == [][ClaimNeverReusesStep]_vars
CasRejectsStale == [][CasRejectsStaleStep]_vars
StateGuardRejects == [][StateGuardRejectsStep]_vars
IdenticalWriteIsSilent == [][IdenticalWriteIsSilentStep]_vars
RollbackIsSilent == [][RollbackIsSilentStep]_vars
ReplayReturnsOriginal == [][ReplayReturnsOriginalStep]_vars
PinnedRead == [][PinnedReadStep]_vars

====
