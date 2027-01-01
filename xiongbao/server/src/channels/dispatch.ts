/**
 * `@` a coworker inside a one-to-one conversation, and have THAT coworker do the work (spec B2, B3).
 *
 * A 1:1 channel is pinned to one coworker for the life of its thread. A person who types `@阿审` in
 * it is not asking to re-pin the conversation; they are handing one piece of work to somebody else
 * and expecting to see the answer where they asked. So a mention of anyone but the pinned coworker
 * does not go through the browser's run at all: it is posted here, a card is opened on the board
 * (source `chat`, executor = the coworker named), and the turn itself runs on the server.
 *
 * WHERE THE TURN RUNS — THE SPIKE'S ANSWER. In the channel's OWN thread, not in a side thread per
 * (channel, coworker). The 1:1 transcript reads exactly one thread (`channel.threadId`) and has no
 * per-message speaker, so a side thread would put the answer somewhere the person never looks, and
 * B3 says it must appear in the channel. On the channel thread the existing refresh carries it: the
 * reply is recorded as channel activity, the roster cache moves, and `channel-chat.tsx` re-reads the
 * thread exactly as it does for a relayed handoff. What the transcript cannot show is WHO answered,
 * so the turn's persisted user line is the person's own words — which begin with `@Name` — and the
 * roster preview names the coworker. Per-message attribution needs a speaker field in the stored
 * messages and is left for a later change; see the package notes.
 *
 * ONE AT A TIME IN A CONVERSATION. Whatever the server is doing there already, a dispatch waits for it
 * (`hold`): its card stays open, its item goes back on the queue uncounted, and everything asked before a
 * turn starts is asked again at the next try. Only a turn that never started is ever put back.
 *
 * NOTHING IS REPLAYED. The queue hands an item out at most once (`maxAttempts: 1`): a turn may already
 * have spent money or called a tool when its process died, so a crashed dispatch is closed by the
 * restart sweep (`tasks/reclaim.ts`, which recognises a dispatch card by this queue's ledger row)
 * rather than run a second time.
 *
 * TENANCY (G01). The request offers the item inside the person's own frame, so the row is stamped with
 * their tenant. The worker claims as `platform` (the queue's job) and then runs every write — card,
 * thread, activity — inside `item.tenantId`, the claimed record's tenant, and refuses an item whose
 * payload names somebody else.
 */
import { createHash } from "node:crypto";
import type { Message } from "@ag-ui/client";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { and, eq, inArray } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { voidedAt, voidedWhy, workVoided } from "../agents/lifecycle";
import type { AgentActor } from "../agents/profile-types";
import { PERSON_INITIATOR } from "../audit";
import type { AppVariables } from "../auth/guards";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import type { Database } from "../db/client";
import { tasks, workItems } from "../db/schema";
import { QuotaExceeded } from "../quota/limits";
import type { TurnRunner } from "../routines/runner";
import {
  type AutoDeliveryReader,
  autoDeliverable,
} from "../tasks/auto-delivery";
import type { TaskProjector } from "../tasks/projector";
import { DISPATCH_LEDGER_KIND } from "../tasks/reclaim";
import { runAsTenant, runWaitingAsTenant } from "../tenant/context";
import { stoppedInQueue, withQueuedSignIn } from "../tenant/sign-in-frame";
import {
  GROUP_WAITING_ENDED,
  VOIDED_IN_GROUP,
  VOIDED_REASON,
} from "../tenant/voided";
import { workGoesOn } from "../threads/making-way";
import {
  backToWaiting,
  conversationBusy,
  type HoldConversation,
  NEVER_FREE_REASON,
  type Try,
  WAIT_AT_MOST_MS,
  waitingFrom,
} from "../threads/one-at-a-time";
import { askedThenStopped, untilRecorded } from "../threads/stopped-runs";
import { holdWhileWorking } from "../work/loop";
import type { WorkQueue } from "../work/queue";
import { QUEUED_CUT_REASON } from "../xiongbao-account/sign-in";

/** The work-queue kind of a dispatched turn. `tasks/reclaim.ts` reads it as the dispatch ledger. */
export const CHANNEL_DISPATCH_KIND = DISPATCH_LEDGER_KIND;

/**
 * Whether a run is a dispatch's: the person handed the work to the coworker with `@` (`submit`), which
 * files the run in this queue -- the dispatch ledger -- under its run id before anything runs, and the
 * row outlives the turn. How the delivery loop tells work handed to an external employee (派活, which it
 * follows) from a question asked in its own conversation (which it does not; spec
 * 2026-11-15-delivery-loop §1). Asked in the person's frame: the row is theirs.
 */
export function channelDispatched(
  database: Pick<Database, "select">,
): (tenantId: string, runId: string) => Promise<boolean> {
  return (tenantId, runId) =>
    runAsTenant(tenantId, async () => {
      const [row] = await database
        .select({ key: workItems.key })
        .from(workItems)
        .where(
          and(
            eq(workItems.tenantId, tenantId),
            eq(workItems.kind, CHANNEL_DISPATCH_KIND),
            eq(workItems.key, runId),
          ),
        )
        .limit(1);
      return row !== undefined;
    });
}

/**
 * Whether a dispatch that waited is still to be done: the person may have ended its card meanwhile.
 * One whose card was never filed has nothing that says otherwise. Asked in the person's frame.
 */
export function dispatchStillWanted(
  database: Pick<Database, "select">,
): (tenantId: string, runId: string) => Promise<boolean> {
  return (tenantId, runId) =>
    runAsTenant(tenantId, async () => {
      const [ended] = await database
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.tenantId, tenantId),
            eq(tasks.runRef, runId),
            inArray(tasks.status, ["done", "failed", "cancelled"]),
          ),
        )
        .limit(1);
      return ended === undefined;
    });
}

/**
 * Renewed while the turn runs (`holdWhileWorking`), so a turn may last as long as it does. Short, because
 * the conversation's next dispatch waits behind this one, and behind one whose process died until the
 * lease is over.
 */
export const CHANNEL_DISPATCH_LEASE_MS = 2 * 60_000;
/** What `run` answers when another turn has the conversation. */
const BUSY = "busy";

/** A non-member, an unknown channel and a coworker the caller cannot use all read the same. */
export class ChannelDispatchNotFoundError extends Error {
  constructor(message = "找不到这段对话或这位员工。") {
    super(message);
    this.name = "ChannelDispatchNotFoundError";
  }
}

export class ChannelDispatchRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelDispatchRefusedError";
  }
}

export type DispatchChannel = {
  id: string;
  threadId: string;
  agentIds: string[];
};

export type DispatchBot = { id: string; name: string };

/**
 * The run id a dispatch is filed under, derived from who asked, where, and the client's message id.
 *
 * Deterministic so a replay of the same POST is the same work: the queue key, the card's `runRef` and
 * the turn's run id are all this one value, which is also what lets the restart sweep join a card to
 * its ledger row. Shaped as a uuid because the platform's thread lock wants one.
 */
export function dispatchRunId(
  ownerUserId: string,
  channelId: string,
  messageId: string,
): string {
  const hex = createHash("sha256")
    .update(`channel.dispatch\n${ownerUserId}\n${channelId}\n${messageId}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const bodySchema = z.strictObject({
  id: z.string().min(1).max(160),
  agentId: z.string().min(1).max(200),
  text: z.string().trim().min(1).max(16000),
});

const payloadSchema = z.object({
  ownerUserId: z.string().min(1),
  channelId: z.string().min(1),
  agentId: z.string().min(1),
  text: z.string().min(1),
  messageId: z.string().min(1),
  /** Since when this dispatch, first in its line, has found the conversation in use (`waitingFrom`). */
  waitingSince: z.number().optional(),
  askedAt: z.number().optional(),
});

export type ChannelDispatchDeps = {
  queue: Pick<WorkQueue, "offer" | "claim" | "finish" | "release" | "renew">;
  /** This replica's name on the queue. */
  owner: string;
  board: Pick<TaskProjector, "opened" | "finished" | "needsAction">;
  /** The channel as this person sees it: null for a non-member, a deleted channel, or no such id. */
  channel(
    actor: AgentActor,
    channelId: string,
  ): Promise<DispatchChannel | null>;
  /** The coworker, when this person may use it; null otherwise. Asked again when the turn runs. */
  bot(actor: AgentActor, agentId: string): Promise<DispatchBot | null>;
  /** The person, as the turn runs them. The role is read rather than assumed. */
  actorFor(ownerUserId: string): Promise<AgentActor>;
  runTurn: TurnRunner;
  /**
   * Take the conversation for the turn, or refuse (`threads/one-at-a-time.ts`): a dispatch never stops
   * what the server is already doing in the conversation, it waits for it. Absent, nothing is asked.
   */
  hold?: HoldConversation;
  /** Whether the dispatch is still to be done ({@link dispatchStillWanted}). Absent, it is. */
  stillWanted?(tenantId: string, runId: string): Promise<boolean>;
  /**
   * Say in the channel what came of it, as the channel's own coworker (the only one a 1:1 channel
   * admits on its roster line). This is what moves the roster and makes an open transcript re-read
   * the thread the turn just wrote.
   */
  activity?(input: {
    actor: AgentActor;
    channelId: string;
    pinnedAgentId: string;
    text: string;
    sourceId: string;
  }): Promise<void>;
  busy?(threadId: string, busy: boolean): Promise<void>;
  /**
   * The workspace files the card's coworker wrote in this card's rounds, and the wait for the run's last
   * events to be written first (`tasks/auto-delivery.ts`). A turn that ends without a hand-in moves its
   * card to 等验收 by itself; these are what that card then carries as `deliverableRef.workspaceFiles`,
   * so the person reviewing it can see the work. Absent, or nothing written: the card carries nothing,
   * as it always did.
   */
  workspaceFilesOf?: AutoDeliveryReader["workspaceFilesOf"];
  eventsPersisted?: AutoDeliveryReader["eventsPersisted"];
  deviceIdOf?(
    agentId: string,
    taskRef: undefined,
    channelId: string,
  ): Promise<string | null>;
  /**
   * F03：被派活的员工有没有模型可调（`models/run-credential.ts` 的 `modelNotConnected`）。返回错误就是没有：
   * 在排队、开卡（开卡即扣本月任务）之前拒绝，把它的中文原话作为 400 回给发消息的人。省略即不检查。
   */
  modelNotConnected?(agentId: string): Promise<Error | null>;
};

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createChannelDispatch(deps: ChannelDispatchDeps) {
  const log = (type: string, detail: Record<string, unknown>) =>
    console.error(JSON.stringify({ type, ...detail }));

  /** Open (or find) the card. Idempotent on the run id, so the request and the worker may both ask. */
  const openCard = (input: {
    tenantId: string;
    runId: string;
    channelId: string;
    agentId: string;
    text: string;
    deviceId: string | null;
  }) =>
    deps.board.opened({
      tenantId: input.tenantId,
      title: input.text,
      executorAgentId: input.agentId,
      source: "chat",
      channelRef: input.channelId,
      runRef: input.runId,
      deviceId: input.deviceId,
    });

  /**
   * Close the card; a card that was never opened matches nothing, which is not an error.
   *
   * Moving a card nobody follows to 等验收 is this close, not a hand-in: a card the coworker took on
   * and handed in (`deliver_task`) is followed, and `finished` leaves it and its hand-in alone
   * (spec 2026-11-15-delivery-loop §3).
   */
  const closeCard = async (
    tenantId: string,
    runId: string,
    failed: boolean,
    voided?: "begun" | "not begun",
  ) => {
    try {
      const deliverableRef = failed
        ? undefined
        : await autoDeliverable(deps, tenantId, runId, log);
      await deps.board.finished({
        tenantId,
        runRef: runId,
        failed,
        onlyUnsettled: true,
        ...(voided ? { voided } : {}),
        ...(deliverableRef ? { deliverableRef } : {}),
      });
    } catch (error) {
      log("channel-dispatch-board-close-failed", {
        runId,
        reason: reasonOf(error),
      });
    }
  };

  async function say(
    actor: AgentActor,
    channel: DispatchChannel,
    runId: string,
    text: string,
  ) {
    const pinnedAgentId = channel.agentIds[0];
    if (!deps.activity || !pinnedAgentId) return;
    try {
      await deps.activity({
        actor,
        channelId: channel.id,
        pinnedAgentId,
        text,
        sourceId: `dispatch:${runId}`,
      });
    } catch (error) {
      // The card and the thread are the record; a roster line that did not move is a courtesy lost.
      log("channel-dispatch-activity-failed", {
        runId,
        reason: reasonOf(error),
      });
    }
  }

  /**
   * Answers "busy" when another turn has the conversation: nothing was done, and it is to be asked again.
   * Otherwise why the work is over without having been done, where its row in the queue should say so.
   */
  async function run(
    tenantId: string,
    runId: string,
    payload: z.infer<typeof payloadSchema>,
    waitingSince: number,
    taken: Try,
  ): Promise<string | undefined> {
    const actor = await deps.actorFor(payload.ownerUserId);
    const channel = await deps.channel(actor, payload.channelId);
    const bot = channel ? await deps.bot(actor, payload.agentId) : null;
    // Its person's account was disabled while this waited. Asked after the coworker, whom somebody who is
    // out has none of, so that being out by then is never taken for a coworker that is gone.
    if (await workVoided(payload.ownerUserId)) {
      await closeCard(tenantId, runId, true, "not begun");
      return VOIDED_REASON;
    }
    if (!channel || !bot) {
      // Left the conversation, or lost the coworker, while this waited: nothing runs, and the card
      // (if the request opened one) says so instead of staying "in progress".
      await closeCard(tenantId, runId, true);
      return;
    }
    if (await stoppedInQueue(tenantId)) {
      await closeCard(tenantId, runId, true);
      await say(actor, channel, runId, `${bot.name}：${QUEUED_CUT_REASON}`);
      return;
    }
    let carded = false;
    try {
      await openCard({
        tenantId,
        runId,
        channelId: channel.id,
        agentId: bot.id,
        text: payload.text,
        deviceId:
          (await deps
            .deviceIdOf?.(bot.id, undefined, channel.id)
            .catch(() => null)) ?? null,
      });
      carded = true;
    } catch (error) {
      // Over the month's ceiling: the request already answered 402, and the turn must not happen.
      if (error instanceof QuotaExceeded) return;
      // Any other board fault: the person asked the coworker, and the runner files its own card.
      log("channel-dispatch-board-open-failed", {
        runId,
        reason: reasonOf(error),
      });
    }

    // Called off while it waited: its card already says so.
    if ((await deps.stillWanted?.(tenantId, runId)) === false) return;

    /** Called off: the conversation was in use for longer than anything should be. */
    const waitedTooLong = async () => {
      if (Date.now() - waitingSince < WAIT_AT_MOST_MS) return false;
      if (carded) await closeCard(tenantId, runId, true);
      await say(
        actor,
        channel,
        runId,
        `${bot.name} 没有开始这次任务：${NEVER_FREE_REASON}`,
      );
      return true;
    };
    // Not signalled while it waits: the dot is the turn's that runs there now.
    let signalled = false;
    try {
      taken.held = await deps.hold?.({
        threadId: channel.threadId,
        runId,
        agentId: bot.id,
      });
      signalled = true;
      await deps.busy?.(channel.threadId, true).catch(() => undefined);
      const userMessage: Message = {
        id: `dispatch-user:${runId}`,
        role: "user",
        content: payload.text,
      };
      const result = await deps.runTurn({
        ownerUserId: payload.ownerUserId,
        routineId: `dispatch:${channel.id}`,
        agentId: bot.id,
        threadId: channel.threadId,
        instruction: payload.text,
        userMessage,
        runId,
        initiator: PERSON_INITIATOR,
        // The card above is this turn's record; the runner must not file a second one.
        cardOwnedByCaller: carded,
        // A round of the card the person handed over: no page is drawing for it (`asBoardTurn`).
        boardCard: true,
      });
      // Its work goes on behind it, on a computer: the run that follows that closes the card and says so.
      if (result.stopped && workGoesOn(runId)) return;
      // Stopped half-way by its person: not finished, and half a reply is not said as one.
      if (result.stopped) throw new Error(RUN_ENDED_EARLY);
      if (carded) await closeCard(tenantId, runId, false);
      await say(
        actor,
        channel,
        runId,
        // Empty when it ended by handing its card in, or was stopped with its question already put to them.
        result.replyText
          ? `${bot.name}：${result.replyText}`
          : askedThenStopped(runId)
            ? `${bot.name} 在等你处理一件事，请到任务看板查看。`
            : `${bot.name} 已经交付，请到任务看板查收。`,
      );
    } catch (error) {
      if (error instanceof HeadlessToolSuspension) {
        const approvalId = error.waiting.approvalId;
        const awaitsApproval =
          typeof approvalId === "string" && approvalId.length > 0;
        if (carded && typeof approvalId === "string" && awaitsApproval) {
          // Parked on a person's decision: 需要操作, and answering it moves the card on.
          await deps.board
            .needsAction({ tenantId, runRef: runId, approvalId })
            .catch((boardError) =>
              log("channel-dispatch-board-park-failed", {
                runId,
                reason: reasonOf(boardError),
              }),
            );
        } else if (carded) {
          // A durable wait with no approval row to hold the card against: the review lane, as a
          // routine's suspension does (`routines/runner.ts`).
          await closeCard(tenantId, runId, false);
        }
        // The suspension's own message is the runtime's English, written for a model's transcript; the
        // roster line a person reads is said here, in the product's words.
        await say(
          actor,
          channel,
          runId,
          awaitsApproval
            ? `${bot.name} 在等你批准，请到"需要操作"里处理。`
            : `${bot.name} 在等你处理一件事，请到任务看板查看。`,
        );
        return;
      }
      // Whatever it failed with, a turn whose person was disabled under it is void, and waits for nothing.
      const voided = await workVoided(payload.ownerUserId);
      /*
       * Another turn has the conversation, or the person wrote in it as this was about to start. Or it
       * could not be asked for, by one that waits already: nothing of it ran either.
       */
      const unasked =
        deps.hold && !taken.held && payload.waitingSince !== undefined;
      if (!voided && (conversationBusy(error) || unasked))
        return (await waitedTooLong()) ? undefined : BUSY;
      const asVoid = !voided
        ? undefined
        : deps.hold && !taken.held
          ? "not begun"
          : voidedAt(error);
      const why =
        asVoid === "begun"
          ? await voidedWhy(payload.ownerUserId, runId)
          : VOIDED_REASON;
      if (carded) await closeCard(tenantId, runId, true, asVoid);
      // Why is on the card, which is the person's own: this line may be read by others in the conversation.
      await say(
        actor,
        channel,
        runId,
        !voided && (await stoppedInQueue(tenantId))
          ? `${bot.name}：${QUEUED_CUT_REASON}`
          : `${bot.name} 没有完成这次任务：${
              !voided
                ? reasonOf(error)
                : why === VOIDED_REASON
                  ? VOIDED_IN_GROUP
                  : GROUP_WAITING_ENDED
            }`,
      );
      if (voided) return why;
    } finally {
      await taken.held?.release();
      if (signalled)
        await deps.busy?.(channel.threadId, false).catch(() => undefined);
    }
  }

  return {
    /**
     * Accept one dispatch: check, queue, open the card. Safe to replay with the same `id`.
     *
     * Queued BEFORE the card is opened, so every dispatch card has a ledger row from its first moment
     * — which is what lets the restart sweep tell a dead dispatch from a person's open conversation.
     */
    async submit(actor: AgentActor, channelId: string, input: unknown) {
      const body = bodySchema.parse(input);
      const channel = await deps.channel(actor, channelId);
      if (!channel) throw new ChannelDispatchNotFoundError();
      if (channel.agentIds.length !== 1)
        throw new ChannelDispatchRefusedError(
          "多人对话里请直接在群组中 @ 员工。",
        );
      const bot = await deps.bot(actor, body.agentId);
      if (!bot) throw new ChannelDispatchNotFoundError();
      // F03：这一轮根本调不到模型，就不排队、不开卡、不扣额度，在门口说清楚。
      const noModel = await deps.modelNotConnected?.(bot.id);
      if (noModel) throw new ChannelDispatchRefusedError(noModel.message);

      const runId = dispatchRunId(actor.id, channel.id, body.id);
      const offered = await deps.queue.offer({
        kind: CHANNEL_DISPATCH_KIND,
        key: runId,
        payload: {
          ownerUserId: actor.id,
          channelId: channel.id,
          agentId: bot.id,
          text: body.text,
          messageId: body.id,
        },
      });
      // Quota is asked inside this write (`tasks/projector.ts`), so a refusal surfaces as 402 here and
      // the worker's own `opened` refuses the queued item the same way.
      const taskId = await openCard({
        tenantId: actor.id,
        runId,
        channelId: channel.id,
        agentId: bot.id,
        text: body.text,
        deviceId:
          (await deps
            .deviceIdOf?.(bot.id, undefined, channel.id)
            .catch(() => null)) ?? null,
      });
      return { taskId, runId, queued: offered === "queued" };
    },

    /** Claim and run one dispatched turn. Returns whether there was one, so a caller can drain. */
    async sweep(): Promise<boolean> {
      const [item] = await deps.queue.claim({
        kind: CHANNEL_DISPATCH_KIND,
        owner: deps.owner,
        leaseMs: CHANNEL_DISPATCH_LEASE_MS,
        // One conversation's dispatches in the order they were given.
        oneAtATimeBy: "channelId",
        limit: 1,
        // Handed out once, ever: a second attempt could only be a replay of a turn that may have run.
        maxAttempts: 1,
        // Asked for once, so new terms published meanwhile hold it: that one try is not theirs to use up.
        keepUntilAgreed: true,
      });
      if (!item) return false;
      const tenantId = item.tenantId;
      const mine = { kind: item.kind, key: item.key, owner: deps.owner };
      const letGo = holdWhileWorking(deps.queue, {
        ...mine,
        leaseMs: CHANNEL_DISPATCH_LEASE_MS,
      });
      const turn = async () => {
        /** Put back to wait for its conversation, not done with. */
        let waits = false;
        const since = waitingFrom(item.payload);
        const wait = async () => {
          waits = await backToWaiting(deps.queue, mine, { since });
        };
        const taken: Try = {};
        let reason: string | undefined;
        try {
          const parsed = payloadSchema.safeParse(item.payload);
          if (!parsed.success) {
            log("channel-dispatch-bad-payload", { runId: item.key });
            await closeCard(tenantId, item.key, true);
          } else if (parsed.data.ownerUserId !== tenantId) {
            // The claimed row's tenant is the authority; a payload naming anybody else is not run.
            log("channel-dispatch-tenant-mismatch", { runId: item.key });
            await closeCard(tenantId, item.key, true);
          } else {
            const outcome = await run(
              tenantId,
              item.key,
              parsed.data,
              since,
              taken,
            );
            if (outcome === BUSY) await wait();
            else reason = outcome;
          }
        } catch (error) {
          log("channel-dispatch-error", {
            runId: item.key,
            reason: reasonOf(error),
          });
          // One that waited and still has not begun loses nothing to a dropped connection.
          if (
            item.payload.waitingSince !== undefined &&
            !taken.held &&
            Date.now() - since < WAIT_AT_MOST_MS
          )
            await wait().catch(() => undefined);
          if (!waits) await closeCard(tenantId, item.key, true);
        } finally {
          letGo();
          if (!waits)
            await deps.queue.finish({ ...mine, ...(reason ? { reason } : {}) });
        }
      };
      await untilRecorded(() =>
        runWaitingAsTenant(tenantId, item, () =>
          withQueuedSignIn(item, tenantId, turn),
        ),
      );
      return true;
    },
  };
}

export type ChannelDispatch = ReturnType<typeof createChannelDispatch>;

/** `POST /api/channels/:channelId/dispatch` — mounted beside the channel routes. */
export function createChannelDispatchRoutes(
  service: Pick<ChannelDispatch, "submit">,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.onError((error, context) => {
    if (error instanceof QuotaExceeded) return context.json(error.body, 402);
    if (error instanceof ChannelDispatchNotFoundError)
      return context.json({ error: error.message }, 404);
    if (error instanceof ChannelDispatchRefusedError)
      return context.json({ error: error.message }, 400);
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return context.json({ error: "请求内容不正确。" }, 400);
    console.error(
      JSON.stringify({
        type: "channel-dispatch-route-error",
        reason: reasonOf(error),
      }),
    );
    return context.json({ error: "派活没有成功，请稍后再试。" }, 500);
  });
  routes.post("/:channelId/dispatch", requireUser, async (context) =>
    context.json(
      await service.submit(
        context.var.actor,
        context.req.param("channelId"),
        await context.req.json(),
      ),
      202,
    ),
  );
  return routes;
}
