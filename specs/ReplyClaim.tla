---- MODULE ReplyClaim ----
EXTENDS Naturals

\* Two callers send one keyed write to a Brain that commits on its own, outside
\* the reply log. A key is claimed before the write and settled after it. A
\* gateway may be cut off anywhere in between, and any caller may ask again.
Callers == {"a", "b"}

VARIABLES clients, log, writes

vars == <<clients, log, writes>>
Client(phase, response) == [phase |-> phase, response |-> response]

Init ==
  /\ clients = [caller \in Callers |-> Client("idle", "")]
  /\ log = "free"
  /\ writes = 0

Mark(caller, phase, response) ==
  clients' = [clients EXCEPT ![caller] = Client(phase, response)]

\* A Call looks its key up before anything else, and may do so more than once. A
\* caller that was answered asks again by looking it up afresh.
Read(caller) ==
  /\ clients[caller].phase \notin {"owner", "wrote"}
  /\ CASE log = "free" -> Mark(caller, "unbound", "")
       [] log = "claimed" -> Mark(caller, "done", "in-doubt")
       [] OTHER -> Mark(caller, "done", "ok")
  /\ UNCHANGED <<log, writes>>

Claim(caller) ==
  /\ clients[caller].phase = "unbound"
  /\ IF log = "free"
     THEN log' = "claimed" /\ Mark(caller, "owner", "")
     ELSE log' = log /\ Mark(caller, "done", "in-doubt")
  /\ UNCHANGED writes

Write(caller) ==
  /\ clients[caller].phase = "owner"
  /\ writes' = writes + 1
  /\ Mark(caller, "wrote", "")
  /\ UNCHANGED log

Settle(caller) ==
  /\ clients[caller].phase = "wrote"
  /\ log' = "settled"
  /\ Mark(caller, "done", "ok")
  /\ UNCHANGED writes

\* The Call failed before it sent its write, and knows it.
Release(caller) ==
  /\ clients[caller].phase = "owner"
  /\ log' = "free"
  /\ Mark(caller, "done", "failed")
  /\ UNCHANGED writes

\* The Call ended without knowing whether its write landed, or could not say so.
CutOff(caller) ==
  /\ clients[caller].phase \in {"owner", "wrote"}
  /\ Mark(caller, "done", "failed")
  /\ UNCHANGED <<log, writes>>

Observe == UNCHANGED vars

Next ==
  \/ \E caller \in Callers :
       \/ Read(caller)
       \/ Claim(caller)
       \/ Write(caller)
       \/ Settle(caller)
       \/ Release(caller)
       \/ CutOff(caller)
  \/ Observe

Spec == Init /\ [][Next]_vars

AtMostOneWrite == writes <= 1
FreeMeansUnwritten == log = "free" => writes = 0
OkMeansWritten ==
  \A caller \in Callers :
    clients[caller].response = "ok" => writes = 1 /\ log = "settled"

SettledIsFinal == [][log = "settled" => log' = "settled"]_vars

====
