import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Whose card a turn's board row is.
 *
 * `PostgresAgentRunner` opens a `chat` card for every turn it is handed, because for the turn a person
 * starts in a browser that is the only card there is — and it is charged once, by that same row. An
 * unattended entry is different: a routine firing, a crew's step, a responsibility run and a hop each
 * open a card of their own FIRST (`routines/runner.ts`, `pipeline/store.ts`, `responsibilities/engine.ts`,
 * `agents/handoff-delivery.ts`), so a turn that reaches the runner unmarked is board work counted twice
 * and, worse, spent twice against the tenant's monthly ceiling (Free is 50 tasks, so the real number
 * was 25 — audit N10, ticket WP-1.2).
 *
 * ASYNC LOCAL STORAGE RATHER THAN A FIELD ON THE REQUEST. The marker must not be something a caller can
 * put on the wire: `RunAgentInput.forwardedProps` is read straight out of the browser's request body, so
 * a flag riding there is a flag anybody can set to stop being charged for their own conversation. This
 * store can only be entered by server code that imports it, which is exactly the set of entries that own
 * a card — and nothing else ever does.
 *
 * Read once, at the top of `run()`, and carried down as a value: a stream's later callbacks are re-entered
 * by the agent's own machinery, whose async frame was opened when the run's socket was created, not when
 * this turn was asked for. Asking the store after that point would answer `false` for a turn that is
 * unattended, which is the bug wearing the shape of a flake.
 */
/** Set by {@link asPersonChat}; cleared by every entry that starts a turn of its own ({@link clearPersonChat}). */
const personChat = new AsyncLocalStorage<true>();

const store = new AsyncLocalStorage<{ cardRef?: string }>();

const boardTurn = new AsyncLocalStorage<true>();

/**
 * Run `body` as a round of a task-board card (a dispatch), or, when `board` is false, outside any such
 * round, so a turn another entry starts from inside one is not taken for it. Set where the turn is
 * accepted (`serverTurnScope`), from the entry's own say-so (`boardCard`), never from what the turn
 * holds or does.
 */
export function asBoardTurn<T>(board: boolean, body: () => T): T {
  return board ? boardTurn.run(true, body) : boardTurn.exit(body);
}

/** Whether the turn being built runs as a round of a task-board card. See {@link asBoardTurn}. */
export function boardTurnNow(): boolean {
  return boardTurn.getStore() === true;
}

const personsWork = new AsyncLocalStorage<true>();

/**
 * Run `body` as a turn the server starts: work its person asked for (a message from a chat app, the rest of a
 * turn they approved), or, when `theirs` is false, work that came up by itself (a routine, a goal). What they
 * say later waits for the first and goes ahead of the second (`PostgresAgentRunner.run`). Either way it is not
 * their own chat in a page ({@link clearPersonChat}). Set where the turn is accepted (`serverTurnScope`), from
 * who the entry says started it.
 */
export function asPersonsWork<T>(theirs: boolean, body: () => T): T {
  return clearPersonChat(() =>
    theirs ? personsWork.run(true, body) : personsWork.exit(body),
  );
}

/** Whether the turn being started is work its person asked for. See {@link asPersonsWork}. */
export function personsWorkNow(): boolean {
  return personsWork.getStore() === true;
}

const personsMessage = new AsyncLocalStorage<string>();

/**
 * Run `body` as the turn `runId` of a message its person sent from elsewhere than a page (a chat app, a text).
 * Like one sent in a page it goes ahead of work that came up by itself, and is refused while work they asked
 * for is going on ({@link asPersonsWork}): whoever took the message keeps it until then. By run id, because
 * a turn started from inside it (a subagent's) is not that message.
 */
export function asPersonsMessage<T>(runId: string, body: () => T): T {
  return personsMessage.run(runId, body);
}

/** Whether the turn `runId` was accepted as a person's message. See {@link asPersonsMessage}. */
export function personsMessageRequested(runId: string): boolean {
  return personsMessage.getStore() === runId;
}

/**
 * Run `body`, and let the turns it starts write the thread without also filing a card.
 *
 * `body` is called synchronously inside the frame, so everything it awaits inherits it — which is why
 * the entries wrap the region that SUBSCRIBES to the run rather than the expression that builds the
 * observable: `Observable` is lazy, and the card is opened at subscribe time.
 */
export function suppressRunnerCard<T>(
  body: () => T,
  /**
   * The key the entry filed its card under (`tasks.run_ref`), when that is not the turn's run id: a
   * routine's card is keyed by its firing, not by the turn. Read by the delivery loop's `accept_task`,
   * which follows the turn's own card. Absent, the card is keyed by the run id.
   */
  cardRef?: string,
): T {
  return store.run(cardRef ? { cardRef } : {}, () => personChat.exit(body));
}

/** Whether the turn now being accepted belongs to an entry that already opened its own card. */
export function runnerCardSuppressed(): boolean {
  return store.getStore() !== undefined;
}

/** The key of the entry's own card, when the entry named one; read where `runnerCardSuppressed` is. */
export function suppressedCardRef(): string | undefined {
  return store.getStore()?.cardRef;
}

/** What a turn that is carried on goes on with, and whose card it hangs on. */
export type CarriedOn = {
  /** The person did not do what the turn stopped for: declined, called off, or never came. */
  undone?: boolean;
  /** What it stopped for was its person at the computer, or signing in to a site: not an approval. */
  atComputer?: boolean;
  /** The step it stopped on, and the run that was. */
  stopped?: { runId: string; toolCallId: string; toolName: string };
  /** The card is a step's of this crew's run, which closes it with the step. */
  crewRunId?: string;
  /** The card is an automation's firing's. */
  firing?: boolean;
};

const carriedOnCard = new AsyncLocalStorage<{
  runRef: string;
  how: CarriedOn;
  /** The run that took it: the carried-on turn itself, the first run accepted in the frame. */
  takenBy?: string;
}>();

/**
 * Run `body` -- the rest of a turn that stopped for a person (an approval, an answer at the computer)
 * -- on the card the turn it carries on already has, under that turn's run id (`runRef`, the
 * snapshot's). The carried-on turn has a run id of its own, and without this it filed a second card
 * and was charged a second task for the same piece of work (审计 F04). Like `adoptRunnerCard`: no
 * second card, no second charge. Unlike it, a card that failed stays failed when the person did not do
 * what the turn stopped for (`how.undone`) and the turn only says so: that does not bring it back to
 * 待查收. When they did it after all, or the turn has something to show, the card comes back, as it does
 * when carrying it on broke the first time. Set by `serverTurnScope` (`routines/run-turn.ts`) for a
 * continuation whose caller owns no card; read at `run()`.
 *
 * ONLY THE CARRIED-ON TURN ITSELF. A turn it starts from inside (a subagent, a hop) runs in the same
 * async frame, and is other work with a card of its own: the first run accepted here takes the card,
 * and no other run does (`carriedOnCardRef`), whichever entry it comes through.
 */
export function carryOnRunnerCard<T>(
  runRef: string,
  body: () => T,
  how: CarriedOn = {},
): T {
  return carriedOnCard.run({ runRef, how }, () => personChat.exit(body));
}

/**
 * The key of the card the run `runId`, now being accepted, carries on (`carryOnRunnerCard`): for the
 * first run accepted in that frame, and again for that same run, never for a run started inside it.
 */
export function carriedOnCardRef(runId: string): string | undefined {
  const carried = carriedOnCard.getStore();
  if (!carried) return undefined;
  carried.takenBy ??= runId;
  return carried.takenBy === runId ? carried.runRef : undefined;
}

/** How the turn carried on here goes on; read where {@link carriedOnCardRef} is. */
export const carriedOnHow = (): CarriedOn | undefined =>
  carriedOnCard.getStore()?.how;

/** Run `body` outside any carried-on turn's frame: a turn it starts is its own work. */
export function apartFromCarriedOnCard<T>(body: () => T): T {
  return carriedOnCard.exit(body);
}

const answered = new AsyncLocalStorage<{ workRef: string; takenBy?: string }>();

/**
 * Run `body` -- the turn a person's answer to a question starts -- as going on with the work that asked
 * (`questionCardRef`). It files its card as it did; what it says is whose work it is, on the line it leaves
 * on a followed card. The first run accepted here and no other, as with {@link carryOnRunnerCard}.
 */
export function answerFor<T>(workRef: string, body: () => T): T {
  return answered.run({ workRef }, () => personChat.exit(body));
}

/** The work the run `runId`, now being accepted, goes on with after its person's answer ({@link answerFor}). */
export function answeredWork(runId: string): string | undefined {
  const asked = answered.getStore();
  if (!asked) return undefined;
  asked.takenBy ??= runId;
  return asked.takenBy === runId ? asked.workRef : undefined;
}

const hung = new AsyncLocalStorage<true>();

/**
 * Run `body` -- an entry's turn -- as a round the entry has already hung on a followed card
 * (`tasks/delivery.ts` `attachRun`), as a group turn does before it starts. The runner asks whether
 * such a round's card still waits for its 接活回执 only then: no other entry that owns its card hangs
 * the turn on a followed one, so for them the question is not asked at all.
 */
export function roundHungByEntry<T>(body: () => T): T {
  return hung.run(true, () => personChat.exit(body));
}

/** Whether the turn running here is one an entry hung on a followed card first. */
export function entryHungRound(): boolean {
  return hung.getStore() === true;
}

const targeted = new AsyncLocalStorage<string>();

/**
 * Run `body` -- a turn the person's decision on one followed card starts (a 退回) -- as a round of
 * THAT card. The runner otherwise hangs a turn on the thread's newest open followed card
 * (`tasks/delivery.ts` `openTrackedCard`), and a coworker with two open cards on one thread would
 * have the 修正轮次 of the older one land on the newer: its progress, its approvals and its
 * `deliver_task` all on the wrong card. Server code only, for the reason the marker above is.
 */
export function turnForCard<T>(taskId: string, body: () => T): T {
  return targeted.run(taskId, () => personChat.exit(body));
}

/** The followed card the turn now being accepted was started for, if one was named. */
export function targetedCard(): string | undefined {
  return targeted.getStore();
}

const idleOnly = new AsyncLocalStorage<true>();

/**
 * Run `body` -- a turn the server starts on a conversation by itself (a nudge, a hand-over, a 退回
 * said for the person) -- as one that may only start while the thread is idle. The runner otherwise
 * supersedes whatever is running there; such a turn is refused instead (`ThreadBusyError`), and the
 * question "is anything running or on its way in?" is answered in the same step that admits the turn,
 * so a person's turn that started a moment ago is never stopped by it. Server code only.
 */
export function onlyOnIdleThread<T>(body: () => T): T {
  return idleOnly.run(true, () => personChat.exit(body));
}

/** Whether the turn now being accepted may only start on an idle thread. */
export function onlyOnIdleThreadRequested(): boolean {
  return idleOnly.getStore() === true;
}

/**
 * Run `body` as a person's own chat request: what the browser sent to the runtime. Set where that request
 * is handled (`mountCopilotRuntime`), and nowhere else, so a turn is a person's chat turn because it
 * arrived that way and not because of what it did or did not file: a group's turn, a routine's, a card's
 * round and a hop to another employee all start from server code outside it. Read by the runner when it
 * is handed the turn, to tell the observers what kind it is (期 2: only a person's chat is read for
 * memories).
 */
export function asPersonChat<T>(body: () => T): T {
  return personChat.run(true, body);
}

/** Whether the turn now being accepted arrived as a person's own chat request. See {@link asPersonChat}. */
export function personChatRequested(): boolean {
  return personChat.getStore() === true;
}

/**
 * Run `body` outside any person's chat request. The marker follows the async chain, so a turn a server
 * entry starts from inside a chat request (a nudge, a hop to another employee, a wake-up, a routine, a
 * card's round) would otherwise carry it and be taken for the person's own. Every place that starts a
 * turn of its own goes through this (the entry wrappers in this file, `fileRunnerCardAs`,
 * `adoptRunnerCard`, the headless turn scope and an external employee's turn).
 */
export function clearPersonChat<T>(body: () => T): T {
  return personChat.exit(body);
}
