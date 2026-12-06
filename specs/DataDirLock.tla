---- MODULE DataDirLock ----
EXTENDS Naturals, Sequences, FiniteSets

\* The single-instance lock on a PGlite data directory
\* (src/adapters/typegraph/data-dir-lock.ts). Processes contend for the lock
\* file `<dataDir>.lock`, which names its holder's token. Every file is
\* published whole by linking a complete temporary file into place, so a reader
\* never sees a partial holder. A lock left by a dead process is reclaimed
\* through succession files `<dataDir>.lock.reclaim-<key>`: each is created
\* once and names the walker that won the right to act for <key>. A crashed
\* process keeps its files and its pid is dead; a restart is a new pid.
\* Each action is one step of the code and is named after it; `pc` is the step
\* a process performs next.
CONSTANTS MaxTokens, MaxRestarts

Procs == {"p", "q"}
Tokens == 1..MaxTokens
None == 0
\* A lock file whose holder does not parse: foreign, or corrupted on disk.
Unreadable == MaxTokens + 1
Phases == {"idle", "publish", "inspect", "probe", "succeed", "follow", "verify",
           "evict", "tidy", "held", "confirm", "remove", "refused", "crashed"}

VARIABLES pc, inc, token, attempt, root, chain, seen, lock, succ, owner, next

vars == <<pc, inc, token, attempt, root, chain, seen, lock, succ, owner, next>>
locals == <<token, attempt, root, chain, seen>>

Init ==
  /\ pc = [p \in Procs |-> "idle"]
  /\ inc = [p \in Procs |-> 0]
  /\ token = [p \in Procs |-> None]
  /\ attempt = [p \in Procs |-> None]
  /\ root = [p \in Procs |-> None]
  /\ chain = [p \in Procs |-> <<>>]
  /\ seen = [p \in Procs |-> None]
  /\ lock \in {None, Unreadable}
  /\ succ = [k \in Tokens |-> None]
  /\ owner = [t \in Tokens |-> [proc |-> "p", inc |-> 0]]
  /\ next = 1

\* A token names the pid that minted it: the process and its incarnation.
Running(t) ==
  /\ t \in Tokens
  /\ t < next
  /\ inc[owner[t].proc] = owner[t].inc
  /\ pc[owner[t].proc] # "crashed"

Last(s) == s[Len(s)]
Mint(p) ==
  /\ next <= MaxTokens
  /\ owner' = [owner EXCEPT ![next] = [proc |-> p, inc |-> inc[p]]]
  /\ next' = next + 1

Go(p, phase) == pc' = [pc EXCEPT ![p] = phase]
\* A new round forgets the walk; idling or refusing forgets the token too.
Forget(p) ==
  /\ attempt' = [attempt EXCEPT ![p] = None]
  /\ root' = [root EXCEPT ![p] = None]
  /\ chain' = [chain EXCEPT ![p] = <<>>]
  /\ seen' = [seen EXCEPT ![p] = None]
Settle(p, phase) ==
  /\ Go(p, phase)
  /\ token' = [token EXCEPT ![p] = None]
  /\ Forget(p)
\* After a contested round the code retries from publish or gives up as contended.
Again(p) ==
  \/ Go(p, "publish") /\ Forget(p) /\ UNCHANGED token
  \/ Settle(p, "refused")

\* acquireDataDirLock: mint the holder token.
Begin(p) ==
  /\ pc[p] \in {"idle", "refused"}
  /\ token' = [token EXCEPT ![p] = next]
  /\ Mint(p)
  /\ Go(p, "publish")
  /\ UNCHANGED <<inc, attempt, root, chain, seen, lock, succ>>

\* Link a complete temporary file to the lock path: created whole or not at all.
Publish(p) ==
  /\ pc[p] = "publish"
  /\ IF lock = None
     THEN /\ lock' = token[p]
          /\ Go(p, "held")
     ELSE /\ UNCHANGED lock
          /\ Go(p, "inspect")
  /\ UNCHANGED <<inc, locals, succ, owner, next>>

\* Read the lock. A missing lock is retried; an unreadable one counts as held.
Inspect(p) ==
  /\ pc[p] = "inspect"
  /\ IF lock = None THEN Again(p)
     ELSE IF lock = Unreadable THEN Settle(p, "refused")
     ELSE /\ root' = [root EXCEPT ![p] = lock]
          /\ seen' = [seen EXCEPT ![p] = lock]
          /\ Go(p, "probe")
          /\ UNCHANGED <<token, attempt, chain>>
  /\ UNCHANGED <<inc, lock, succ, owner, next>>

\* Ask whether the pid named by the last file read still runs. A dead one is
\* succeeded: the first probe of a walk mints the walk's own attempt token.
Probe(p) ==
  /\ pc[p] = "probe"
  /\ IF Running(seen[p])
     THEN Settle(p, "refused") /\ UNCHANGED <<owner, next>>
     ELSE /\ IF chain[p] = <<>>
             THEN /\ attempt' = [attempt EXCEPT ![p] = next]
                  /\ Mint(p)
             ELSE UNCHANGED <<attempt, owner, next>>
          /\ chain' = [chain EXCEPT ![p] = Append(@, seen[p])]
          /\ Go(p, "succeed")
          /\ UNCHANGED <<token, root, seen>>
  /\ UNCHANGED <<inc, lock, succ>>

\* Link a succession file for the dead key. Exactly one walker creates it.
Succeed(p) ==
  /\ pc[p] = "succeed"
  /\ LET key == Last(chain[p]) IN
     IF succ[key] = None
     THEN /\ succ' = [succ EXCEPT ![key] = attempt[p]]
          /\ Go(p, "verify")
     ELSE /\ UNCHANGED succ
          /\ Go(p, "follow")
  /\ UNCHANGED <<inc, locals, lock, owner, next>>

\* Read the succession file another walker created. If it is gone, that walk
\* finished, so start over.
Follow(p) ==
  /\ pc[p] = "follow"
  /\ LET key == Last(chain[p]) IN
     IF succ[key] = None
     THEN Again(p)
     ELSE /\ seen' = [seen EXCEPT ![p] = succ[key]]
          /\ Go(p, "probe")
          /\ UNCHANGED <<token, attempt, root, chain>>
  /\ UNCHANGED <<inc, lock, succ, owner, next>>

\* Having won the succession, re-read the lock: evict only the dead root.
Verify(p) ==
  /\ pc[p] = "verify"
  /\ Go(p, IF lock = root[p] THEN "evict" ELSE "tidy")
  /\ UNCHANGED <<inc, locals, lock, succ, owner, next>>

Evict(p) ==
  /\ pc[p] = "evict"
  /\ lock' = None
  /\ Go(p, "tidy")
  /\ UNCHANGED <<inc, locals, succ, owner, next>>

\* Remove the walked succession files, root first, one per step.
Tidy(p) ==
  /\ pc[p] = "tidy"
  /\ succ' = [succ EXCEPT ![Head(chain[p])] = None]
  /\ IF Len(chain[p]) = 1
     THEN Again(p)
     ELSE /\ chain' = [chain EXCEPT ![p] = Tail(@)]
          /\ Go(p, "tidy")
          /\ UNCHANGED <<token, attempt, root, seen>>
  /\ UNCHANGED <<inc, lock, owner, next>>

\* DataDirLock.release: confirm the lock still names this holder, then remove it.
Close(p) ==
  /\ pc[p] = "held"
  /\ Go(p, "confirm")
  /\ UNCHANGED <<inc, locals, lock, succ, owner, next>>

Confirm(p) ==
  /\ pc[p] = "confirm"
  /\ IF lock = token[p] THEN Go(p, "remove") /\ UNCHANGED locals
     ELSE Settle(p, "idle")
  /\ UNCHANGED <<inc, lock, succ, owner, next>>

Remove(p) ==
  /\ pc[p] = "remove"
  /\ lock' = None
  /\ Settle(p, "idle")
  /\ UNCHANGED <<inc, succ, owner, next>>

\* The process dies between any two steps and leaves its files behind.
Crash(p) ==
  /\ pc[p] # "crashed"
  /\ Settle(p, "crashed")
  /\ UNCHANGED <<inc, lock, succ, owner, next>>

\* A new process starts in its place under a new pid.
Restart(p) ==
  /\ pc[p] = "crashed"
  /\ inc[p] < MaxRestarts
  /\ inc' = [inc EXCEPT ![p] = @ + 1]
  /\ Go(p, "idle")
  /\ UNCHANGED <<locals, lock, succ, owner, next>>

Next ==
  \E p \in Procs :
    \/ Begin(p) \/ Publish(p) \/ Inspect(p) \/ Probe(p) \/ Succeed(p)
    \/ Follow(p) \/ Verify(p) \/ Evict(p) \/ Tidy(p)
    \/ Close(p) \/ Confirm(p) \/ Remove(p) \/ Crash(p) \/ Restart(p)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ pc \in [Procs -> Phases]
  /\ lock \in Tokens \cup {None, Unreadable}
  /\ succ \in [Tokens -> Tokens \cup {None}]
  /\ \A p \in Procs : \A i \in DOMAIN chain[p] : chain[p][i] \in Tokens

Holders == {p \in Procs : pc[p] = "held"}

\* At most one process believes it holds the directory, and its lock file
\* names it rather than anyone else.
AtMostOneHolder ==
  /\ Cardinality(Holders) <= 1
  /\ \A p \in Holders : lock = token[p]

\* A lock that names a running holder changes only by that holder's own release.
LiveHolderKeptStep ==
  (lock \in Tokens /\ Running(lock) /\ lock' # lock) =>
    \E p \in Procs : pc[p] = "remove" /\ token[p] = lock

\* Release removes the lock only while it names the releasing holder.
ReleaseOwnOnlyStep ==
  \A p \in Procs : (pc[p] = "remove" /\ pc'[p] = "idle") => lock = token[p]

\* A walker evicts only the dead root it read and then re-read.
EvictOnlyRootStep ==
  \A p \in Procs : (pc[p] = "evict" /\ pc'[p] = "tidy") => lock = root[p]

LiveHolderKept == [][LiveHolderKeptStep]_vars
ReleaseOwnOnly == [][ReleaseOwnOnlyStep]_vars
EvictOnlyRoot == [][EvictOnlyRootStep]_vars

====
