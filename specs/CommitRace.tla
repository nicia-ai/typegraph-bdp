---- MODULE CommitRace ----
EXTENDS Naturals, Sequences

\* Two callers race one Call each, and either may lose its response and retry.
\*   keyed-create   both send the same request under one key
\*   key-conflict   each sends a request of its own under one key
\*   guarded-update each updates one resource from the same revision, unkeyed
Callers == {"a", "b"}
Scenarios == {"keyed-create", "key-conflict", "guarded-update"}
Delivery == {"reply", "lost", "rollback"}

VARIABLES scenario, clients, commits, calls, actor, delivery, operation

vars == <<scenario, clients, commits, calls, actor, delivery, operation>>
View == <<scenario, clients, commits, calls>>
Reply(code, id, rev, tx) == [code |-> code, id |-> id, rev |-> rev, tx |-> tx]
BlankReply(code) == Reply(code, "", 0, 0)
Client(phase, response) == [phase |-> phase, response |-> response]

Init ==
  /\ scenario \in Scenarios
  /\ clients = [caller \in Callers |-> Client("idle", BlankReply(""))]
  /\ commits = <<>>
  /\ calls = 0
  /\ actor = ""
  /\ delivery = ""
  /\ operation = ""

\* Whose request a commit carries. Identical requests have one author.
Author(caller) == IF scenario = "keyed-create" THEN "shared" ELSE caller
\* The reply a commit earns. The guarded update follows the Call that created
\* its resource, whose three events come first.
Committed(author) ==
  CASE scenario = "keyed-create" -> Reply("ok", "target", 1, 2)
    [] scenario = "key-conflict" -> Reply("ok", author, 1, 2)
    [] OTHER -> Reply("ok", "target", 2, 5)

Start(caller) ==
  /\ clients[caller].phase = "idle"
  /\ clients' = [clients EXCEPT ![caller] = Client("pending", BlankReply(""))]
  /\ actor' = caller
  /\ delivery' = ""
  /\ operation' = "start"
  /\ UNCHANGED <<scenario, commits, calls>>

Mark(caller, phase, response) ==
  clients' = [clients EXCEPT ![caller] = Client(phase, response)]

\* A bound key answers before dispatch, so only a Call that is accepted reaches
\* the commit a fault can roll back.
Outcome(caller, publish) ==
  LET wins == commits = <<>>
      accepted == wins \/ scenario = "guarded-update"
      visible ==
        IF wins THEN Committed(caller)
        ELSE IF accepted THEN BlankReply("revision-mismatch")
        ELSE IF commits[1] = Author(caller) THEN Committed(commits[1])
        ELSE BlankReply("invalid-parameter")
  IN
  /\ UNCHANGED scenario
  /\ IF accepted /\ publish = "rollback"
     THEN /\ UNCHANGED <<commits, calls>>
          /\ Mark(caller, "retryable", BlankReply("rollback"))
     ELSE
       /\ commits' = IF wins THEN Append(commits, Author(caller)) ELSE commits
       /\ calls' = IF accepted THEN calls + 1 ELSE calls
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
  /\ \A i \in DOMAIN commits : commits[i] \in {Author(caller) : caller \in Callers}

Settled == operation' \in {"finish", "retry"} /\ clients' # clients
RolledBack == clients'[actor'].response.code = "rollback"

CommitIsDurableStep ==
  /\ commits # <<>> => commits' = commits
  /\ Settled => (commits' = <<>> <=> (commits = <<>> /\ RolledBack))

\* The log gains a Call exactly when one ran to its commit. A replay or a
\* request that conflicts with its key adds nothing.
LogsAcceptedCallsStep ==
  Settled =>
    calls' = IF ~RolledBack /\ (commits = <<>> \/ scenario = "guarded-update")
             THEN calls + 1 ELSE calls

DeliveryMatchesStep ==
  Settled =>
    LET response == clients'[actor'].response IN
    /\ \A other \in Callers \ {actor'} : clients'[other] = clients[other]
    /\ RolledBack =>
         delivery' = "rollback" /\ (commits = <<>> \/ scenario = "guarded-update")
    /\ delivery' = "lost" => response = BlankReply("lost")
    /\ clients'[actor'].phase = (IF response.code \in {"lost", "rollback"} THEN "retryable" ELSE "done")
    /\ clients'[actor'].phase = "done" =>
         response =
           IF commits = <<>> THEN Committed(actor')
           ELSE IF scenario = "guarded-update" THEN BlankReply("revision-mismatch")
           ELSE IF commits = <<Author(actor')>> THEN Committed(commits[1])
           ELSE BlankReply("invalid-parameter")

CommitIsDurable == [][CommitIsDurableStep]_vars
LogsAcceptedCalls == [][LogsAcceptedCallsStep]_vars
DeliveryMatches == [][DeliveryMatchesStep]_vars

====
