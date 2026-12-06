---- MODULE StoreLifecycle ----

\* One control-plane store in its Durable Object
\* (src/domain/store-lifecycle.ts, src/control-plane/store-shell.ts). The
\* object delivers one lifecycle event at a time, and each transition's effects
\* run in order. Each action is one storage call of the shell, together with
\* the transitions and effects that follow it until the shell awaits the next
\* storage call or answers; `pc` is the storage call the object awaits. The
\* object can be evicted, or crash, between any two steps: it forgets its phase
\* and its call, and its storage stays as it was.
\*
\* Storage holds the store's TypeGraph tables and its record. An open may write
\* tables and still fail; a read may fail, and a failed presence read counts as
\* a record. `opened` is a ghost: the stored tables come from a create whose
\* open succeeded. `answer` is the reply of the call that finished in the last
\* step, and "none" after any other step.
VARIABLES phase, trigger, pc, call, pending, answer, record, tables, opened

vars == <<phase, trigger, pc, call, pending, answer, record, tables, opened>>
storage == <<record, tables, opened>>

Phases == {"down", "starting", "absent", "opening", "open", "failed"}
Triggers == {"none", "start", "create", "request"}
Steps == {"idle", "presence", "read", "open", "write", "erase"}
Calls == {"none", "start", "create", "request", "destroy"}
Answers == {"none", "created", "unavailable", "deleted", "missing", "served"}

Init ==
  /\ phase = "down"
  /\ trigger = "none"
  /\ pc = "idle"
  /\ call = "none"
  /\ pending = "none"
  /\ answer = "none"
  /\ record = FALSE
  /\ tables = FALSE
  /\ opened = FALSE

Settled == pc = "idle"
Running == phase \in {"absent", "open", "failed"}

Become(p) == phase' = p /\ trigger' = "none"
Opening(t) == phase' = "opening" /\ trigger' = t
\* The shell awaits a storage call, with `reply` queued after it.
Await(step, reply) == pc' = step /\ pending' = reply /\ answer' = "none"
\* The call is answered: a reply, a served request, or a finished start.
Finish(reply) ==
  /\ pc' = "idle"
  /\ call' = "none"
  /\ pending' = "none"
  /\ answer' = reply

\* transitionStore on `opened`, by what the open was for.
Opened ==
  /\ Become("open")
  /\ Finish(CASE trigger = "start" -> "none"
              [] trigger = "create" -> "created"
              [] trigger = "request" -> "served")

\* transitionStore on `open-failed`. A failed create leaves nothing behind; a
\* stored record that cannot open is kept.
OpenFailed ==
  CASE trigger = "create" ->
         Become("absent") /\ Await("erase", "unavailable") /\ UNCHANGED call
    [] trigger = "start" -> Become("failed") /\ Finish("none")
    [] trigger = "request" -> Become("failed") /\ Finish("unavailable")

\* A call reaches an object that is not running, which starts it.
Activate ==
  /\ phase = "down"
  /\ phase' = "starting"
  /\ trigger' = "none"
  /\ call' = "start"
  /\ Await("presence", "none")
  /\ UNCHANGED storage

\* hasRecord, then `started`: with a record, open it; without one, erase
\* what an interrupted create left.
ReadPresence ==
  /\ pc = "presence"
  /\ \E found \in {record, TRUE} :
       IF found
       THEN Opening("start") /\ Await("read", "none") /\ UNCHANGED call
       ELSE Become("absent") /\ Await("erase", "none") /\ UNCHANGED call
  /\ UNCHANGED storage

\* readRecord for `open-stored`. A missing or unreadable record fails the open.
ReadRecord ==
  /\ pc = "read"
  /\ \/ record /\ Await("open", "none") /\ UNCHANGED <<phase, trigger, call>>
     \/ OpenFailed
  /\ UNCHANGED storage

\* openScope: the stored record's, or the creator's, which is then recorded.
OpenScope ==
  /\ pc = "open"
  /\ \/ /\ tables' = TRUE
        /\ IF trigger = "create"
           THEN /\ opened' = TRUE
                /\ Await("write", "none")
                /\ UNCHANGED <<phase, trigger, call>>
           ELSE Opened /\ UNCHANGED opened
     \/ /\ tables' \in {tables, TRUE}
        /\ OpenFailed
        /\ UNCHANGED opened
  /\ UNCHANGED record

\* writeRecord, the last step of `open-new`: written whole or not at all.
WriteRecord ==
  /\ pc = "write"
  /\ \/ record' = TRUE /\ Opened
     \/ OpenFailed /\ UNCHANGED record
  /\ UNCHANGED <<tables, opened>>

\* deleteAll erases the record and every table, then the queued reply goes out.
DeleteAll ==
  /\ pc = "erase"
  /\ record' = FALSE
  /\ tables' = FALSE
  /\ opened' = FALSE
  /\ Finish(pending)
  /\ UNCHANGED <<phase, trigger>>

\* The control plane creates a store only on a freshly minted ID, so a failed
\* object met by a create has lost its presence read: the create is declined
\* for a retry.
Create ==
  /\ Settled
  /\ phase \in {"absent", "failed"}
  /\ IF phase = "absent"
     THEN /\ Opening("create")
          /\ call' = "create"
          /\ Await("open", "none")
     ELSE /\ Finish("unavailable") /\ UNCHANGED <<phase, trigger>>
  /\ UNCHANGED storage

\* An absent store is missing, an open one serves, and a failed one retries
\* its open.
Request ==
  /\ Settled
  /\ Running
  /\ CASE phase = "absent" -> Finish("missing") /\ UNCHANGED <<phase, trigger>>
       [] phase = "open" -> Finish("served") /\ UNCHANGED <<phase, trigger>>
       [] phase = "failed" ->
            /\ Opening("request")
            /\ call' = "request"
            /\ Await("read", "none")
  /\ UNCHANGED storage

Destroy ==
  /\ Settled
  /\ Running
  /\ IF phase = "absent"
     THEN Finish("missing") /\ UNCHANGED <<phase, trigger>>
     ELSE /\ Become("absent")
          /\ call' = "destroy"
          /\ Await("erase", "deleted")
  /\ UNCHANGED storage

\* Eviction, or a crash, between any two steps.
Evict ==
  /\ phase # "down"
  /\ Become("down")
  /\ Finish("none")
  /\ UNCHANGED storage

Next ==
  \/ Activate \/ ReadPresence \/ ReadRecord \/ OpenScope \/ WriteRecord
  \/ DeleteAll \/ Create \/ Request \/ Destroy \/ Evict

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in Phases
  /\ trigger \in Triggers
  /\ pc \in Steps
  /\ call \in Calls
  /\ pending \in Answers
  /\ answer \in Answers
  /\ record \in BOOLEAN
  /\ tables \in BOOLEAN
  /\ opened \in BOOLEAN

\* Between calls an absent store holds nothing.
AbsentHoldsNothing == (Settled /\ phase = "absent") => ~record /\ ~tables

\* An open store is recorded, so it opens again after an eviction.
OpenHoldsRecord == phase = "open" => record /\ tables

\* A record exists only beside tables a create opened.
RecordOnlyOpened == record => opened /\ tables

\* Only an open store serves a request.
ServedOnlyOpen == answer = "served" => phase = "open"

FailedCreateLeavesNothingStep ==
  (call = "create" /\ answer' = "unavailable") => ~record' /\ ~tables'

DeleteLeavesNothingStep == answer' = "deleted" => ~record' /\ ~tables'

CreatedIsDurableStep == answer' = "created" => record'

\* A stored record is erased only by deleting its store.
RecordKeptStep == (record /\ ~record') => call = "destroy"

FailedCreateLeavesNothing == [][FailedCreateLeavesNothingStep]_vars
DeleteLeavesNothing == [][DeleteLeavesNothingStep]_vars
CreatedIsDurable == [][CreatedIsDurableStep]_vars
RecordKept == [][RecordKeptStep]_vars

====
