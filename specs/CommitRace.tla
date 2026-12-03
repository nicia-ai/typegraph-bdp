---- MODULE CommitRace ----
EXTENDS Naturals, Sequences

Callers == {"a", "b"}
Scenarios == {"keyed-create", "cas-put"}
Delivery == {"reply", "lost", "rollback"}

VARIABLES scenario, clients, commits, actor, delivery, operation

vars == <<scenario, clients, commits, actor, delivery, operation>>
View == <<scenario, clients, commits>>
Reply(code, id, rev, tx) == [code |-> code, id |-> id, rev |-> rev, tx |-> tx]
BlankReply(code) == Reply(code, "", 0, 0)
Client(phase, response) == [phase |-> phase, response |-> response]

Init ==
  /\ scenario \in Scenarios
  /\ clients = [caller \in Callers |-> Client("idle", BlankReply(""))]
  /\ commits = <<>>
  /\ actor = ""
  /\ delivery = ""
  /\ operation = ""

Start(caller) ==
  /\ clients[caller].phase = "idle"
  /\ clients' = [clients EXCEPT ![caller] = Client("pending", BlankReply(""))]
  /\ actor' = caller
  /\ delivery' = ""
  /\ operation' = "start"
  /\ UNCHANGED <<scenario, commits>>

Mark(caller, phase, response) ==
  clients' = [clients EXCEPT ![caller] = Client(phase, response)]

Outcome(caller, publish) ==
  LET wins == commits = <<>>
      visible ==
        IF wins THEN
          IF scenario = "keyed-create" THEN Reply("ok", caller, 1, 1)
          ELSE Reply("ok", "target", 2, 2)
        ELSE IF scenario = "keyed-create" THEN Reply("ok", commits[1], 1, 0)
        ELSE BlankReply("revision-mismatch")
  IN
  /\ UNCHANGED scenario
  /\ IF wins /\ publish = "rollback"
     THEN /\ UNCHANGED commits
          /\ Mark(caller, "retryable", BlankReply("rollback"))
     ELSE
       /\ commits' = IF wins THEN Append(commits, caller) ELSE commits
       /\ IF publish = "lost" THEN Mark(caller, "retryable", BlankReply("lost"))
          ELSE Mark(caller, "done", visible)

Finish(caller, publish) ==
  /\ clients[caller].phase = "pending"
  /\ \A other \in Callers : clients[other].phase # "idle"
  /\ actor' = caller
  /\ delivery' = publish
  /\ operation' = "finish"
  /\ Outcome(caller, publish)

Retry(caller) ==
  /\ clients[caller].phase = "retryable"
  /\ \A other \in Callers : clients[other].phase # "pending"
  /\ actor' = caller
  /\ delivery' = "reply"
  /\ operation' = "retry"
  /\ Outcome(caller, "reply")

Observe == UNCHANGED vars
Restart == UNCHANGED vars

Next ==
  \/ \E caller \in Callers :
       \/ Start(caller)
       \/ \E publish \in Delivery : Finish(caller, publish)
       \/ Retry(caller)
  \/ Observe
  \/ Restart

Spec == Init /\ [][Next]_vars

AtMostOneCommit ==
  /\ Len(commits) <= 1
  /\ \A i \in DOMAIN commits : commits[i] \in Callers

CommitIsDurableStep ==
  /\ commits # <<>> => commits' = commits
  /\ commits' # commits =>
       /\ commits' = <<actor'>>
       /\ operation' \in {"finish", "retry"}
       /\ delivery' # "rollback"
  /\ (operation' \in {"finish", "retry"} /\ clients' # clients /\ commits = <<>> /\
       delivery' # "rollback") => commits' = <<actor'>>

DeliveryMatchesStep ==
  (operation' \in {"finish", "retry"} /\ clients' # clients) =>
    LET response == clients'[actor'].response
        committed == commits' # commits
    IN
    /\ IF delivery' = "lost"
       THEN clients'[actor'] = Client("retryable", BlankReply("lost"))
       ELSE IF delivery' = "rollback" /\ Len(commits) = 0
            THEN clients'[actor'] = Client("retryable", BlankReply("rollback"))
            ELSE
              /\ clients'[actor'].phase = "done"
              /\ IF committed
                 THEN IF scenario = "keyed-create" THEN response = Reply("ok", actor', 1, 1)
                      ELSE response = Reply("ok", "target", 2, 2)
                 ELSE IF scenario = "keyed-create" THEN response = Reply("ok", commits[1], 1, 0)
                      ELSE response = BlankReply("revision-mismatch")
    /\ \A other \in Callers \ {actor'} : clients'[other] = clients[other]

CommitIsDurable == [][CommitIsDurableStep]_vars
DeliveryMatches == [][DeliveryMatchesStep]_vars

====
