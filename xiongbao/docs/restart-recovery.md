# Restart recovery

What happens to work that was "in progress" when a server process stopped, and what deliberately does
not happen. Implemented in `server/src/recovery/abandoned-work.ts`.

## What is closed, and when

Every API server replica runs a recovery sweep once a minute (started inside the server's startup
lifecycle, never on import). Rows count as abandoned once they have been idle longer than
`ABANDONED_RUN_MS` (ten minutes, measured on the database clock). That is twice the turn timeout, so a
slow turn that is still alive is never closed out from under the server running it.

| Left behind by a dead process | Closed as | Notes |
|---|---|---|
| `routine_runs` row with no status | `skipped`, with the reason in `error` | Same reaper the routine sweep uses |
| `group_task_runs` at `running` that belong to a WakerFlow run (`flow_id` set) | `failed`; the step that was running fails with "服务在这一步执行期间重启了。这一步可能已经产生了效果，系统没有重新执行它。", steps not yet started fail with "服务在这一步开始前重启了，运行已停止，这一步没有执行。" | Closed first, by `wakerflows/recovery.ts`, in one transaction with the parent and every still-open card under it, in the run's own tenant. Nobody reruns it automatically; the person decides |
| `waker_flow_requests` run request still `pending` | `completed` pointing at its run if the pipeline registered one, otherwise `unknown` (its parent card, if opened, `failed`) | Same phase. Never re-driven; it would otherwise block deleting the Flow |
| `automation_firings` at `running` whose WakerFlow run is on record | `failed`, with the step's reason, once that run is closed as above | Written within half a minute by the automation loop (`settleFlows` in `automations/waker-executor.ts`), as for any other end of the run, and counted towards the ten failures in a row that switch the automation off. The Flow is not run again |
| `group_task_runs` at `running` (crew run) | `failed`; open steps `failed`, finished steps untouched | Parent and open step cards closed `failed` in the run's own tenant |
| Routine / responsibility task card at `running` | `failed` | Only when its run is no longer open in its own ledger (`tasks/reclaim.ts`) |

The sweep leaves these alone:

- `needs_action` cards, pending approvals and crew runs at `awaiting_action`. These wait on a person and are never aged out.
- Chat cards.
- Any card whose run is still `queued`, `running` or `waiting`.

`work_items` leases (responsibility, delivery, approval queues) already recover themselves: an expired
lease is claimed again.

## A conversation's turn (期九·二)

A person's turn in a chat can run for twenty-five minutes, so it is written to the database while it
runs rather than once at the end.

**While it runs.** The turn has a row in `thread_run_liveness` (migration 0232) with `status = running`. The thread runner writes the turn's events to
`thread_run_events` every 200 events or every 5 seconds, whichever comes first
(`FLUSH_EVERY_EVENTS`, `FLUSH_EVERY_MS` in `threads/run-event-writer.ts`), and each write moves
`heartbeat_at` forward; a turn with no such row is finished. The end writes only what is left and sets `finished`. The rows
and their `seq` are exactly what one write at the end stored: the joining of consecutive text and
reasoning deltas is done by one compactor that holds back only the delta still being joined, so that
last delta of a turn the process dies in is the one thing not on disk.

**When the process dies.** Nothing moves the heartbeat again. Every replica checks every 15 seconds
(and once at boot, `recovery/interrupted-runs.ts`) for a `running` turn whose heartbeat is older than
30 seconds on the database's clock, and in one transaction, in that turn's own tenant:

- claims it (`running` to `interrupted`; a second replica finds nothing to claim);
- closes what its events left open and answers a tool call nobody answered with 「服务重启时这一步正在
  执行，可能已经做了一部分，系统没有重新执行它」;
- adds one sentence to the conversation ending 「要接着做，请回复「继续」」, the same reply a step limit
  asks for, and a `turn-interrupted` event for a surface that wants to draw it;
- writes the thread's messages as of the turn's end, and closes the turn's board card as failed.

**Nothing is replayed**, and no tool call is run again, for the reason above: the step that was running
may have spent money or touched the computer. 「继续」 starts a new turn that sees what was done.

So a restarted conversation hears within about 45 seconds of the server being back. A `running` turn
is not history until it is closed: loading a tenant's threads skips it, and the sweep hands the closed
turn to a process that already holds the conversation.

**One turn at a time.** What the server starts by itself (a dispatch, a routine, an automation, a goal,
a follow-up, a relayed hop, an answer carried on) takes its conversation first, across every replica, and
waits when another turn has it (`threads/one-at-a-time.ts`): on its queue where it can, so a restart loses
none of it. Two wait in the server's memory, and a restart ends that wait: an automation, whose firing is
closed as not done, and a board task on its second and last try, which then reads as not done. A routine or
a goal is charged to the month only once the conversation is its own. A process that dies holding a
conversation frees it when its heartbeat is 30 seconds old.

A person's own message goes ahead of such work, as before; what the turn that made way was asked and had
written stays in the conversation. It does not cut short what the person asked for themselves, and what they
say is done in the order they said it, wherever they wrote (`PostgresAgentRunner.waitsBehind`). A page's
message sent while earlier work is still to be done is refused with a reason (`RUN_ERROR`,
`CONVERSATION_BUSY`): held on the server it would be written nowhere, and lost with the page or the process.
The very message that is at work, sent again, is answered that it is at work.

What a page sends by itself (the answer its person chose on a card, the result of a tool it ran) cannot be
typed again, so it is not refused: it waits in the server's memory for the work in hand and then goes on,
whether the page is still open or not. A restart while it waits loses it. The same card answered again
meanwhile, from a page opened anew, goes with the later answer only; once the answer is at work, it is not
taken a second time. Nor is the very same request, sent again over a line that dropped.

A chat app's or a text's waits until the earlier work is over, two hours at most, and then says it never
began. It is on the work queue (`delivery.inbound`, `delivery/line.ts`) from the moment it comes in until its
turn begins. The process that took a chat app's message holds its place by pushing its due time on, not by a
lease: what came before it must still be handed out. So a message whose process died is due within a minute;
another process does it once, with what was sent after it in the same chat, and answers where it was written.
A row nobody has touched for two hours holds nobody back.

A chat is joined to the latest conversation its person has with that employee, so it may move on to another
one while a message waits. That message is still done in the conversation it was said in, and answered in the
chat, as are what it asks its person half-way, the approval it stops for and what comes of that; a question
asked there says that it is to be answered in the app, for what is said in the chat goes to the conversation it
is joined to now. Only a chat app that was disconnected, or went to another person or employee, ends the wait.

A chat app's message that has to wait is answered at once, 「收到，做完手上这件就做」: once for what was sent in
one go, and never by the process that finds it on the queue later. A text or the phone app gets no such line.

A chat app has no stop button, so a message there that says no more than 「停下」 (or 「停止」, 「别做了」) is
not kept waiting: it stops the work that is going on, calls off everything said before it that has not begun,
and is answered with what was stopped and what was not started. What was said in that chat before it moved on
to another conversation is stopped with it, and the work that waits for, and what goes on there since its
person approved it; what was asked there from elsewhere is left alone. Where one chat reaches several employees, the line above names the
one to say it to.

**Several replicas.** A turn's live stream (the events a page that is watching receives) is held in the
memory of the process running it. Another replica can read what has been written, but not follow the
turn live, and it cannot take a request that belongs to a turn running elsewhere. A deployment with
more than one replica must therefore keep a thread on one replica (session affinity by thread id).
A single replica (docker-compose, the desktop app) is unaffected. Following a turn across replicas
is not implemented.

## A turn that waits on a person at the computer (期九·三)

Three tools ask a person for something at the computer: `computer_request_help` (take the browser),
`computer_request_secret` (type one value into a field) and `computer_request_sign_in`. On every path
that runs the computer on the server (a chat, a group, a board card, a routine, a goal) they no longer
stop the turn on the spot. The tool **waits for up to ten minutes** (`HANDOFF_WAIT_MS` in
`computer/waits.ts`), polling the computer the way the browser's own tool did, and returns when the
person hands control back, enters the value, signs in, or cancels; the turn then goes on. Stop ends the
wait at once, and withdraws a takeover request nobody has taken yet.

If ten minutes pass and the request is still open, the turn ends as 「需要你」 (the same suspension as
before) and **the server carries it on when the person answers**:

- a takeover or a secret is written to `computer_waits` (migration 0233) with the turn's snapshot; a
  sweep (`WAIT_SWEEP_MS`, 3 s, every replica, `for update skip locked`) reads the computer's state for
  each open row and, once the request is over, continues the turn from the snapshot with the outcome as
  the tool's result;
- a sign-in is the request in `sign_in_requests`. While the tool waits the request has no turn on it, so
  answering it resumes nothing twice; when the wait ends, the turn is hung on the request (kept open for a
  day instead of a quarter hour), and answering it puts the turn on the queue (kind `sign-in.turn`,
  `passwords/carry-on.ts`), where it waits for its conversation and a restart does not lose it. It begins
  once: one whose process died half-way is not run again, and the conversation is told. Nor is one begun
  whose conversation was deleted while it waited, whose routine or automation was deleted or switched off
  meanwhile (an automation that is off because its last run was the one that waits still goes on), or whose
  answer is more than a day old. An answer that lands between the last look and the hanging is taken by the tool
  itself.

A group's turn is continued through the group (its waiting row is found by the wait's id) so the reply
lands in the shared transcript; a responsibility run and a routine run waiting on the id are resumed
the way an approval resumes them. A turn that stops again on another wait ends where it should and is
not tried again; a continuation that fails is tried up to five times, except a sign-in's, which is told in
the conversation at once.

What does not change: the Bot never sees a secret (the tool returns only whether a value was entered),
and while a person holds the wheel the Bot's own actions are still refused.

Not covered: a crew's pipeline step that is parked on one of these waits is not carried on by this
(it is parked by approval id only). The computer drops a takeover request nobody took after ten minutes
and clears a secret request after ten minutes, the same as the wait, so past the wait only a takeover
somebody did take, and a sign-in, can still be answered.

Also (九·三): the rest of a chat whose computer tools the server runs, carried on after an approval
(`approvalContinuationRunner`), runs under the working turn's 25 minutes and 80 rounds, not the light
turn's 5 minutes (`threads/continuation-clock.ts`).

## Nothing is replayed

A stopped step or firing may already have spent quota or written to the world. Re-running it is the
duplicate this sweep exists not to cause. A card closed this way says the work did not finish, and the
person starts it again.

## Multiple replicas

The sweep takes a lease on the shared work queue (kind `recovery.abandoned`, one key per five-minute
bucket). Only the replica that holds that bucket's lease runs the phases. It renews the lease before
each phase and stops if the lease was lost.

Every phase is also a conditional UPDATE on the database clock, and the crew phase is fenced by
revision. So a second runner, for example after clock skew between replicas or the routines CronJob
running beside the server, affects no rows.

Finished lease rows are purged after 24 hours.

The routines CronJob (`server/scripts/fire-routines.ts`) calls the same sweep, so a deployment with
routines enabled has one implementation, not two.

## Tenancy

Rows are found in the platform frame. Each write keeps the row's own `tenant_id`:

- the routine and card phases are single UPDATEs that never set `tenant_id`;
- the crew phase writes each run and its cards inside that run's tenant.

Nothing is written as `system`. The lease row belongs to the platform, not to any tenant.

## Approval resume: settled by the server on the approval row

An approved action is carried out by the `approval.resume` worker in `server/src/index.ts`. The
approval service is composed with `settlement: "database"` (`server/src/approvals/service.ts`). The
server itself guarantees that the action runs at most once, using the `approval_requests` row as the
fence. It does not depend on Root's release attestation, and no new table or migration is involved.

What the worker does with one item, in the owner's own tenant frame (`runAsClaimedTenant`, G01):

1. **Binding check.** It reads the row through `getRecoveryContext` and checks it. The row must be
   the owner's own and stamped with the frame's tenant, and its saved action must still name the run
   and tool call it was opened for. A row that fails this is never run or answered. It is logged as
   `{"type":"approval-resume-gated","reason":"approval_binding_refused"}` and retried up to the
   queue's attempt cap.
2. **Refusal hook.** If the deployment no longer lets this Bot run for this person (Use Bots, the
   model allowlist), nothing is run or continued. The refusal is saved and the request completed.
3. **Answers that need no run.** A declined request is answered with `DECLINED_BY_PERSON` and a
   hand-off marked done with `HANDLED_BY_PERSON`. Nothing is executed.
4. **Claim, then run.** An approved request is first re-checked by `validateReentry`: the tool is
   called again in probe mode, so current policy, grants and the resolved target are asked afresh.
   Then `consume` claims it in one conditional UPDATE under a row lock: `approved` → `consumed`, only
   while `result` is SQL NULL, and for "always allow" only while the rule still exists. Only the
   process whose claim succeeds runs the action. It runs through the same executor and gateway as the
   live call, so in device mode the command goes to the owner's paired machine. The approval gate
   recognises this approved action and lets it through once, without asking again.
5. **Save, then publish.** `saveResult` is a compare-and-set on the NULL result, so exactly one
   answer is kept. Only the process that saved it calls the `continue` dependency, which writes the
   tool result (message id `approval:<id>`) into the original conversation and resumes the Bot's
   turn. The request is then marked `completed`.

What happens after a crash or retry:

- **Claimed, nothing saved.** The row is `consumed` with no result, because the worker stopped
  mid-run. It is **never run again**. The next worker saves `APPROVAL_OUTCOME_UNKNOWN` (结果不明: the
  action was started, its outcome is unknown, it was not repeated) and continues the conversation
  with it. The Bot can then tell the person to check. A worker whose run finishes after that loses
  the compare-and-set, and its late result is not published.
- **Saved, not yet published.** For example, the model call behind `continue` failed. The retry
  re-sends the saved result and does not run the action again. Publishing is therefore at least once
  across that one crash window, always with the same message id. The action itself is at most once.
- **Concurrent workers.** Two workers can hold the same item only after its 15-minute lease has
  expired. Both can reach `consume`, and the row lock lets one of them win. The other returns without
  running or publishing.
- **Last attempt.** When the queue gives up, `abandon` never runs the action. It saves "could not be
  carried out" (or the outcome-unknown answer, if the run had been claimed) and continues the
  conversation once.

The Root-attested path (`continuationRecovery` / `freshProducer`, composed from a verified release
attestation in `approvals/local-recovery-composition.ts`) is unchanged. A composition that supplies
either port uses it instead of the database settlement. The server still never fabricates that
attestation. A service built with neither port and without `settlement: "database"` stays closed and
throws `ApprovalRecoveryBlockedError`, as before.

Still open: an approved chat-sourced card was moved back to `running` when the decision was
recorded. The continued turn now settles the request, but the restart sweep still does not close
such a card if its turn never finishes. Closing those cards safely is a separate projector change.
