---- MODULE ImportTransfer ----
EXTENDS Naturals, Sequences

\* One backup sent over several requests. The sender's key addresses the first
\* request, and each accepted request that does not end the file issues the
\* address of the next. Any request may be sent again, by a sender that never
\* saw its reply, and an address left alone long enough expires.
CONSTANT MaxStep
VARIABLES steps, bound, staged, published, sent, ended, request, reply

\* Two different parts that hold records, and the one that closes the file.
Middle == {"p", "q"}
Parts == Middle \cup {"end"}
Senders == {1, 2}
Places == 0..MaxStep

vars == <<steps, bound, staged, published, sent, ended, request, reply>>
\* `sent` and `ended` record what was accepted, for the invariants alone.
durable == <<steps, bound, staged, published, sent, ended>>

Step(phase, part, answer) == [phase |-> phase, part |-> part, answer |-> answer]
Unknown == Step("unknown", "", "")
Fresh == Step("fresh", "", "")
Issued == Step("issued", "", "")
Expired == Step("expired", "", "")
NoRequest == [at |-> 0, part |-> "", by |-> 0, fail |-> FALSE]
Reply(code, next) == [code |-> code, next |-> next]

Init ==
  /\ steps = [at \in Places |-> IF at = 0 THEN Fresh ELSE Unknown]
  /\ bound = 0
  /\ staged = <<>>
  /\ published = <<>>
  /\ sent = <<>>
  /\ ended = FALSE
  /\ request = NoRequest
  /\ reply = Reply("", 0)

Answer(answer) == /\ reply' = answer /\ UNCHANGED durable

\* A part joins those before it. The last one publishes them all at once.
Accept(at, part, by) ==
  LET last == part = "end"
      answer == IF last THEN Reply("report", 0) ELSE Reply("progress", at + 1)
  IN
  /\ reply' = answer
  /\ bound' = by
  /\ steps' = [place \in Places |->
                IF place = at THEN Step("settled", part, answer.code)
                ELSE IF place = at + 1 /\ ~last THEN Issued ELSE steps[place]]
  /\ staged' = IF last THEN <<>> ELSE Append(staged, part)
  /\ published' = IF last THEN staged ELSE published
  /\ sent' = IF last THEN sent ELSE Append(sent, part)
  /\ ended' = last

\* `by` is who sends it, under which contract and with what metadata. The commit
\* that would accept a part, or answer a retry, may fail.
Send(at, part, by, fail) ==
  LET step == steps[at]
      accepts == step.phase = "fresh" \/ (step.phase = "issued" /\ by = bound)
      repeats == step.phase = "settled" /\ step.part = part /\ by = bound
  IN
  /\ part # "end" => at < MaxStep
  /\ fail => accepts \/ repeats
  /\ request' = [at |-> at, part |-> part, by |-> by, fail |-> fail]
  /\ CASE step.phase = "unknown" -> Answer(Reply("resource-not-found", 0))
       [] step.phase = "expired" -> Answer(Reply("cursor-expired", 0))
       [] fail -> Answer(Reply("fault", 0))
       [] accepts -> Accept(at, part, by)
       [] repeats -> Answer(Reply(step.answer, IF step.answer = "progress" THEN at + 1 ELSE 0))
       [] OTHER -> Answer(Reply("invalid-parameter", 0))

\* Addresses expire in the order they were last used. One just issued is as old
\* as the step that issued it, and takes with it what was kept for it.
Expire(last) ==
  /\ steps[last].phase \in {"issued", "settled"}
  /\ last < MaxStep => steps[last + 1].phase # "issued"
  /\ steps' = [place \in Places |-> IF place <= last THEN Expired ELSE steps[place]]
  /\ staged' = IF steps[last].phase = "issued" THEN <<>> ELSE staged
  /\ UNCHANGED <<bound, published, sent, ended, request, reply>>

Restart == UNCHANGED vars

Next ==
  \/ \E at \in Places, part \in Parts, by \in Senders, fail \in BOOLEAN : Send(at, part, by, fail)
  \/ \E last \in Places : Expire(last)
  \/ Restart

Spec == Init /\ [][Next]_vars

\* Nothing shows before the file is whole, and then all of it does, once.
PublishedWhole == published = IF ended THEN sent ELSE <<>>

\* What is kept is exactly what the next address continues.
KeptForNext == \A at \in Places : steps[at].phase = "issued" => staged = sent /\ Len(sent) = at

OneNext == \A at, other \in Places : (steps[at].phase = "issued" /\ steps[other].phase = "issued") => at = other

\* An answered request keeps its answer until it expires, and nothing revives an
\* expired one.
AnswersAreFinal ==
  [][\A at \in Places :
       /\ steps[at].phase = "settled" => steps'[at] \in {steps[at], Expired}
       /\ steps[at].phase = "expired" => steps'[at] = Expired]_vars

\* The same request again changes nothing and is told the same, whoever else has
\* moved on since. A different one in its place is refused.
RetryStep ==
  LET step == steps[request'.at] IN
  (request' # request /\ ~request'.fail /\ step.phase = "settled") =>
    /\ UNCHANGED durable
    /\ reply'.code = IF request'.part = step.part /\ request'.by = bound THEN step.answer ELSE "invalid-parameter"
Retry == [][RetryStep]_vars

\* Only an accepted part changes anything but by expiring.
RefusalStep == reply' # reply /\ reply'.code \notin {"progress", "report"} => UNCHANGED durable
RefusalIsSilent == [][RefusalStep]_vars

====
