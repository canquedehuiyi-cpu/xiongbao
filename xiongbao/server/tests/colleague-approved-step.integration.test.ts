/**
 * 员工把一件活转给同事，同事做到一步要先问本人。同事在一段谁也看不到的对话里干活，那段对话不挂在任何地方：本人允许以后，
 * 这一步要照做，做完说的话要回到本人问的那段对话里。凭的是服务器自己签过名的转交记录，不是那段对话：本人问的对话删了、本人
 * 离开了、员工被移出了，都照旧不做。真的：数据库、转交的队列和投递、批准的入口和执行。替身只有模型和寄信的工具。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { Observable } from "rxjs";
import {
  mintRunAssertion,
  RUN_ASSERTION_PROP,
  type RunAssertion,
  readApprovedRunAssertion,
  readRunAssertion,
  runAssertionIn,
} from "../src/agents/callback-token";
import { HANDOFF_KIND } from "../src/agents/handoff";
import { createLaterAnswers } from "../src/agents/handoff-home";
import { startHandoffDelivery } from "../src/agents/handoff-wiring";
import { createBotLifecycleStore } from "../src/agents/lifecycle";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { createRunSigner } from "../src/agents/run-signing";
import { runSources } from "../src/agents/run-source";
import { createApprovedActionExecutor } from "../src/approvals/execute";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalContinuation,
  withApprovalContext,
} from "../src/approvals/types";
import { createServerApprovalService } from "../src/approvals/wiring";
import { PERSON_INITIATOR } from "../src/audit";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import {
  approvalRequests,
  channelMemberships,
  channels,
  groupBotThreads,
  groupMessages,
  intelligenceChannelMappings,
  threadRunEvents,
  threads,
  workItems,
} from "../src/db/schema";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import {
  AccountCutError,
  configureSignIn,
  forEveryone,
  STARTED_TURN_CUT_REASONS,
} from "../src/xiongbao-account/sign-in";
import { testDatabaseUrl } from "./support/database";
import { groupWorld } from "./support/group-world";
import {
  board,
  database,
  setUp,
  tearDown,
  runner as threadRunner,
  until,
  type World,
  world,
} from "./support/parked-world";

beforeAll(async () => {
  setUp();
  // 别的测试留下的，别让这里的循环领走。
  await asPlatform(() =>
    database
      .delete(workItems)
      .where(
        and(
          inArray(workItems.kind, [HANDOFF_KIND, "approval.resume"]),
          isNull(workItems.finishedAt),
        ),
      ),
  );
});
afterAll(tearDown);

const KEY = Buffer.alloc(32, 7).toString("base64");
const config = {
  databaseUrl: testDatabaseUrl(),
  keyEncryptionKey: KEY,
} as never;
const queue = createWorkQueue(database);
const { sourceForCoordinationRun } = runSources(database);
const readRun = (carried: unknown) => readApprovedRunAssertion(carried, KEY);
const identity = createThreadIdentity("test-deployment");
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const ANSWER = "信寄出去了";
const NOT_SENT = "没寄成";
const DAY = 24 * 60 * 60 * 1_000;

type Asks = { threadId: string; agentId: string };

/**
 * `w.bot` 是被转交的同事；`asking` 是本人和问的那位员工的对话。`mine`：同事那一轮带着的那份签过名的记录换成别的。
 */
async function office(
  w: World,
  asking: Asks,
  options: {
    groups?: unknown;
    mine?: (signed: unknown) => unknown;
  } = {},
) {
  const as = <T>(run: () => Promise<T>) => runAsTenant(w.id, run);
  const notified: { threadId: string; kind: string; text: string }[] = [];
  const approvals = createServerApprovalService({
    storedApprovals: createApprovalStore(database, board),
    config,
    database,
    settlement: "database",
    agentProfileStore: profiles,
    actorFor: async (id: string) => ({ id, role: "user" as const }),
    notify: async (
      { threadId }: { threadId: string },
      { kind, text }: { kind: string; text: string },
    ) => void notified.push({ threadId, kind, text }),
    sourceForCoordinationRun,
  } as unknown as Parameters<typeof createServerApprovalService>[0]);
  const sent: string[] = [];
  /** 寄一封信：先过批准。 */
  const send = async (to: string) => {
    await approvals.gate({
      actorId: w.id,
      botId: w.bot,
      toolRef: "mail/send",
      effect: "send",
      scope: "send",
      destructive: true,
      subject: { connector: true },
      args: { to },
    });
    sent.push(to);
    return { text: "sent", isError: false };
  };
  /** 同事这一轮里用寄信的工具，和在线上一样带着这一轮自己的输入。返回要本人批准的那一条。 */
  const asks = (
    to: string,
    turn: Pick<
      ApprovalContinuation,
      "runId" | "threadId" | "forwardedProps"
    > & { cardRef?: string },
  ) => {
    const toolCallId = randomUUID();
    const call = { name: "mail_send", arguments: JSON.stringify({ to }) };
    return withApprovalContext(
      {
        ...turn,
        toolCallId,
        toolName: call.name,
        args: { to },
        messages: [
          {
            id: randomUUID(),
            role: "assistant",
            content: "",
            toolCalls: [{ id: toolCallId, type: "function", function: call }],
          },
        ],
        state: {},
        context: [],
        initiator: PERSON_INITIATOR,
      },
      () => send(to),
    );
  };
  class Colleague extends AbstractAgent {
    override run(input: RunAgentInput) {
      return new Observable<BaseEvent>((out) => {
        const { threadId, runId } = input;
        out.next({ type: EventType.RUN_STARTED, threadId, runId } as BaseEvent);
        const forwardedProps = Object.fromEntries(
          Object.entries(input.forwardedProps ?? {}).map(([name, signed]) => [
            name,
            options.mine ? options.mine(signed) : signed,
          ]),
        );
        void as(() =>
          asks("a@example.test", { runId, threadId, forwardedProps }),
        )
          .catch((error) => {
            if (!(error instanceof HeadlessToolSuspension)) throw error;
          })
          .then(
            () => {
              out.next({
                type: EventType.RUN_FINISHED,
                threadId,
                runId,
              } as BaseEvent);
              out.complete();
            },
            (error) => out.error(error),
          );
      });
    }
  }
  const stops: (() => unknown)[] = [];
  const owned = {
    acquire: async (
      open: () => Promise<unknown>,
      close: (it: never) => unknown,
    ) => {
      const opened = await open();
      stops.push(() => close(opened as never));
      return opened;
    },
    acquireSync: (open: () => unknown, close: (it: never) => unknown) => {
      const opened = open();
      stops.push(() => close(opened as never));
      return opened;
    },
  };
  await startHandoffDelivery({
    config,
    database,
    bootAuditStore: { insert: async () => undefined } as never,
    actorFor: async (id) => ({ id, role: "user" }),
    copilotRuntime: {
      agentFor: async ({ botId }: { botId: string }) =>
        new Colleague({ agentId: botId }),
      history: async () => [],
      threadLock: {
        acquire: async ({ runId }: { runId: string }) => ({ runId }),
        renew: async () => {},
        release: async () => {},
      },
      threadRunner: () => threadRunner,
    } as never,
    threadIdentity: identity,
    groupConversations: (options.groups ?? {
      announceHandoff: async () => undefined,
    }) as never,
    channelStore: {
      signalWork: async () => {},
      signalBusy: async () => {},
      recordActivity: async () => undefined,
    } as never,
    board,
    startup: owned as never,
  });

  const pending = async () => {
    const [row] = await as(() =>
      database
        .select({ id: approvalRequests.id, action: approvalRequests.action })
        .from(approvalRequests)
        .where(
          and(
            eq(approvalRequests.ownerUserId, w.id),
            eq(approvalRequests.status, "pending"),
          ),
        ),
    );
    return row;
  };
  /** 接着做的那一轮：收到了什么；`next` 是它接着做什么，不给就说一句寄好了。 */
  const continued: { content?: string; error?: string }[] = [];
  const next: {
    step?: (snapshot: ApprovalContinuation) => Promise<unknown>;
  } = {};
  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: `colleague-${w.id}`,
    approvalService: approvals,
    executeApprovedAction: createApprovedActionExecutor({
      sourceFor: sourceForCoordinationRun,
      readRun,
      gate: approvals.gate,
      computerTools: async () => [],
      hostTools: () => [],
      callTool: ({ args }: { args: { to: string } }) => send(args.to),
      credentialActorFor: async (actor: string) => actor,
      coordinationCall: async () => null,
      answer: ({ text }: { text: string }) => text,
      privateShareToolRef: "unused",
      refusalMarker: "REFUSED",
      personInitiator: PERSON_INITIATOR,
    } as unknown as Parameters<typeof createApprovedActionExecutor>[0]),
    tellAsker: createLaterAnswers({
      database,
      queue,
      readRun,
      sourceFor: sourceForCoordinationRun,
    }),
    database,
    responsibilityStore: createResponsibilityStore(database, {
      resolveTarget: async () => ({ threadId: asking.threadId }),
    }),
    groupConversations: {
      continueWaiting: (_id: string, run: () => Promise<unknown>) => run(),
    },
    approvalContinuationRunner: async (turn: {
      onStarted?: () => void;
      continuation: {
        snapshot: ApprovalContinuation;
        result: { content?: string; error?: string };
      };
    }) => {
      turn.onStarted?.();
      const { snapshot, result } = turn.continuation;
      continued.push({
        ...(result.content === undefined ? {} : { content: result.content }),
        ...(result.error === undefined ? {} : { error: result.error }),
      });
      const step = next.step;
      next.step = undefined;
      await step?.(snapshot);
      return { replyText: result.error ? NOT_SENT : ANSWER };
    },
    channelStore: { recordActivity: async () => undefined },
    actorFor: async (id: string) => ({ id, role: "user" }),
    notify: async () => undefined,
    say: async () => true,
    board,
  } as unknown as Parameters<typeof createApprovalResumeTick>[0]);
  /** 本人答了，答完到轮到它以前又做了什么（`then`），然后轮到它。 */
  const answer = async (
    id: string,
    decision: "allow_once" | "deny",
    then?: () => Promise<unknown>,
  ) => {
    await as(() => approvals.decide(w.id, id, decision, "web"));
    await then?.();
    const over = async () => {
      const [row] = await as(() =>
        database
          .select({ status: approvalRequests.status })
          .from(approvalRequests)
          .where(eq(approvalRequests.id, id)),
      );
      return row?.status === "completed";
    };
    for (let n = 0; n < 40 && !(await over()); n += 1) {
      await asPlatform(tick);
      await Bun.sleep(25);
    }
  };
  const allow = (id: string, then?: () => Promise<unknown>) =>
    answer(id, "allow_once", then);
  /** 员工把活交给同事；同事停下来问，返回那一条。 */
  const handed = async (which = "asked") => {
    await as(() =>
      queue.offer({
        kind: HANDOFF_KIND,
        key: `${which}-${w.id}:${w.bot}`,
        payload: {
          fromBotId: asking.agentId,
          toBotId: w.bot,
          actorId: w.id,
          threadId: asking.threadId,
          runId: `${which}-${w.id}`,
          depth: 1,
          task: "把信寄了",
          toName: "同事",
        },
      }),
    );
    const request = await until(pending, Boolean, 5_000);
    if (!request) throw new Error("同事没有问");
    return request;
  };
  /** 等在路上的话都说完了。 */
  const quiet = () =>
    until(
      () =>
        as(() =>
          database
            .select({ key: workItems.key })
            .from(workItems)
            .where(
              and(
                eq(workItems.tenantId, w.id),
                eq(workItems.kind, HANDOFF_KIND),
                isNull(workItems.finishedAt),
              ),
            ),
        ),
      (rows) => rows.length === 0,
      5_000,
    );
  return {
    as,
    asks,
    allow,
    answer,
    handed,
    pending,
    sent,
    continued,
    next,
    notified,
    quiet,
    stop: () => Promise.all(stops.map((stop) => stop())),
  };
}

/** 本人和问的那位员工的一对一对话。`heard`：那段对话里听到的。 */
async function direct(w: World) {
  const actor = { id: w.id, role: "user" as const };
  const { channelId, asking } = await runAsTenant(w.id, async () => {
    const asker = await profiles.create(actor, {
      name: "Ada",
      title: "员工",
      roleDescription: "回答简短。",
      visibility: "private",
    });
    const channel = await createChannelStore(
      database,
      profiles,
      identity,
    ).create(actor, [asker.id]);
    const [mapped] = await database
      .select({ threadId: intelligenceChannelMappings.threadId })
      .from(intelligenceChannelMappings)
      .where(eq(intelligenceChannelMappings.channelId, channel.id));
    if (!mapped) throw new Error("这段对话没有挂上");
    // 本人在这里说过话了，员工才把活转出去。
    await database
      .insert(threads)
      .values({ id: mapped.threadId, agentId: asker.id, messagesSnapshot: [] });
    return {
      channelId: channel.id,
      asking: { threadId: mapped.threadId, agentId: asker.id },
    };
  });
  const lines = async () =>
    (
      await runAsTenant(w.id, () =>
        database
          .select({ event: threadRunEvents.event })
          .from(threadRunEvents)
          .where(eq(threadRunEvents.threadId, asking.threadId)),
      )
    ).flatMap(({ event }) => {
      const { type, delta } = event as { type?: string; delta?: string };
      return type === EventType.TEXT_MESSAGE_CONTENT && delta ? [delta] : [];
    });
  /** 对话运行器先收尾、后落库：该听到的等它落库，听完再等一下，多说的一遍也读得到。 */
  const heard = async () => {
    await until(lines, (said) => said.length > 0, 1_000);
    await Bun.sleep(100);
    return lines();
  };
  return { channelId, asking, heard };
}

test("允许以后，同事那一步照做，说的话回到本人问的那段对话里", async () => {
  const w = await world("mail");
  const at = await direct(w);
  const o = await office(w, at.asking);
  try {
    const { id, action } = await o.handed();
    // 同事的那段对话不是本人问的那段。
    expect(action).not.toMatchObject({ threadId: at.asking.threadId });
    await o.allow(id);
    await o.quiet();
    expect({
      sent: o.sent,
      continued: o.continued,
      heard: await at.heard(),
    }).toEqual({
      sent: ["a@example.test"],
      continued: [{ content: "sent" }],
      heard: [ANSWER],
    });
  } finally {
    await o.stop();
  }
}, 30_000);

/** 接着做的那一轮带着的记录：内置的员工照旧带着原来那份；外面框架里的员工每一轮重签一份。 */
const carries: [string, (w: World, turn: ApprovalContinuation) => unknown][] = [
  ["内置的员工", (_w, turn) => runAssertionIn(turn.forwardedProps)],
  [
    "外面框架里的员工",
    (w, turn) =>
      createRunSigner(KEY)(w.id)(
        w.bot,
        randomUUID(),
        turn.threadId,
        runAssertionIn(turn.forwardedProps),
      ),
  ],
];
for (const [who, signed] of carries)
  test(`${who}过了很久才接着做，又要问一次：本人问的那段对话收得到通知，再允许也照做，话只说一次`, async () => {
    const w = await world("mail");
    const at = await direct(w);
    // 记录是一天以前签的：正在跑的一轮凭它办事只有十分钟，本人答得再晚也还凭它认得出是哪段对话。
    const o = await office(w, at.asking, {
      mine: (signed) =>
        mintRunAssertion(
          readRun(signed) as RunAssertion,
          KEY,
          Date.now() - DAY,
        ),
    });
    try {
      const { id } = await o.handed();
      o.next.step = (snapshot) =>
        o.as(() =>
          o.asks("b@example.test", {
            runId: randomUUID(),
            threadId: snapshot.threadId,
            forwardedProps: { [RUN_ASSERTION_PROP]: signed(w, snapshot) },
            cardRef: snapshot.cardRef ?? snapshot.runId,
          }),
        );
      await o.allow(id);
      const again = await o.pending();
      expect(again?.id).toBeString();
      expect(o.notified.map(({ threadId }) => threadId)).toEqual([
        at.asking.threadId,
        at.asking.threadId,
      ]);
      await o.allow(again?.id as string);
      await o.quiet();
      expect({ sent: o.sent, heard: await at.heard() }).toEqual({
        sent: ["a@example.test", "b@example.test"],
        heard: [ANSWER],
      });
    } finally {
      await o.stop();
    }
  }, 30_000);

test("外面框架里的员工隔了很久接着做，重签的记录还是那一次转交，凭它叫得动工具，收下的时刻照旧", () => {
  const asked = Date.now() - DAY;
  const hop: RunAssertion = {
    botId: "colleague",
    actorId: "person",
    runId: "asked",
    threadId: "asked-in",
    depth: 2,
    handoff: { key: "hop", owner: "server" },
  };
  const carried = mintRunAssertion(hop, KEY, asked);
  const again = (actorId: string, botId: string) =>
    readRunAssertion(
      createRunSigner(KEY)(actorId)(botId, "now", "own-thread", carried),
      KEY,
    );
  expect(again("person", "colleague")).toMatchObject({
    ...hop,
    acceptedAt: asked,
  });
  // 别人的、别的员工的，不算。
  for (const other of [
    again("somebody-else", "colleague"),
    again("person", "somebody-else"),
  ]) {
    expect(other).toMatchObject({ runId: "now", threadId: "own-thread" });
    expect(other).not.toHaveProperty("handoff");
  }
});

test("做了那一步，接着往下没做完：本人问的那段对话听得到，那一步不重做", async () => {
  const w = await world("mail");
  const at = await direct(w);
  const o = await office(w, at.asking);
  try {
    const { id } = await o.handed();
    o.next.step = async () => {
      throw new Error("模型断了");
    };
    await o.allow(id);
    await o.quiet();
    expect({ sent: o.sent, heard: await at.heard() }).toEqual({
      sent: ["a@example.test"],
      // 交代的员工看不到那一步做过，要说清楚，不能只叫本人「让它接着做」。
      heard: [forEveryone(STARTED_TURN_CUT_REASONS.done)],
    });
  } finally {
    await o.stop();
  }
}, 30_000);

test("做了那一步，接着往下时熊宝账号断开：本人自己的对话里说得出原因，也说那一步做了", async () => {
  const w = await world("mail");
  const at = await direct(w);
  const o = await office(w, at.asking);
  try {
    const { id } = await o.handed();
    o.next.step = async () => {
      throw new AccountCutError();
    };
    await o.allow(id);
    await o.quiet();
    expect({ sent: o.sent, heard: await at.heard() }).toEqual({
      sent: ["a@example.test"],
      heard: [STARTED_TURN_CUT_REASONS.done],
    });
  } finally {
    await o.stop();
  }
}, 30_000);

test("本人不允许：不做，同事说的话照样回到本人问的那段对话里", async () => {
  const w = await world("mail");
  const at = await direct(w);
  const o = await office(w, at.asking);
  try {
    const { id } = await o.handed();
    await o.answer(id, "deny");
    await o.quiet();
    expect({ sent: o.sent, heard: await at.heard() }).toEqual({
      sent: [],
      heard: [NOT_SENT],
    });
  } finally {
    await o.stop();
  }
}, 30_000);

test("允许以后、轮到它以前，本人暂停了同事：不做", async () => {
  const w = await world("mail");
  const at = await direct(w);
  const o = await office(w, at.asking);
  try {
    const { id } = await o.handed();
    await o.allow(id, () =>
      o.as(() => createBotLifecycleStore(database).pause(w.id, w.bot)),
    );
    await o.quiet();
    expect({
      sent: o.sent,
      continued: o.continued,
      heard: await at.heard(),
    }).toEqual({ sent: [], continued: [], heard: [] });
  } finally {
    await o.stop();
  }
}, 30_000);

const gone: [string, (w: World, channelId: string) => Promise<unknown>][] = [
  [
    "本人删了问的那段对话",
    (w, channelId) =>
      createChannelStore(database, profiles, identity).softDelete(
        { id: w.id, role: "user" },
        channelId,
      ),
  ],
  [
    "本人已经不在问的那段对话里",
    (w, channelId) =>
      database
        .delete(channelMemberships)
        .where(
          and(
            eq(channelMemberships.channelId, channelId),
            eq(channelMemberships.userId, w.id),
          ),
        ),
  ],
  [
    "问的那段对话整个没了",
    (_w, channelId) =>
      database.delete(channels).where(eq(channels.id, channelId)),
  ],
];
for (const [what, leave] of gone)
  test(`${what}，再允许也不做，也没有话要说`, async () => {
    const w = await world("mail");
    const at = await direct(w);
    const o = await office(w, at.asking);
    try {
      const { id } = await o.handed();
      await o.as(() => leave(w, at.channelId));
      await o.allow(id);
      await o.quiet();
      expect({ sent: o.sent, heard: await at.heard() }).toEqual({
        sent: [],
        heard: [],
      });
    } finally {
      await o.stop();
    }
  }, 30_000);

/** 同一份记录，换掉里面的一样，由同一把钥匙重新签，或者换一把钥匙签。 */
const resigned =
  (change: Partial<RunAssertion>, key = KEY) =>
  (signed: unknown) => {
    const run = readRun(signed);
    if (!run) throw new Error("这一轮没有带签过名的记录");
    return mintRunAssertion({ ...run, ...change }, key);
  };
const notProof: [string, (signed: unknown) => unknown][] = [
  ["没有签过名的记录", () => undefined],
  [
    "记录不是这台服务器签的",
    resigned({}, Buffer.alloc(32, 8).toString("base64")),
  ],
  ["记录是别的员工的", resigned({ botId: "somebody-else" })],
  ["记录是别人的", resigned({ actorId: "somebody-else" })],
  ["记录说的不是一次转交", resigned({ handoff: undefined })],
];
for (const [what, mine] of notProof)
  test(`${what}：不做`, async () => {
    const w = await world("mail");
    const at = await direct(w);
    const o = await office(w, at.asking, { mine });
    try {
      const { id } = await o.handed();
      await o.allow(id);
      await o.quiet();
      expect({ sent: o.sent, heard: await at.heard() }).toEqual({
        sent: [],
        heard: [],
      });
    } finally {
      await o.stop();
    }
  }, 30_000);

/** 本人在多员工的对话里问了 Ada。`told`：同事说的话，群里读得到的。 */
async function inGroup(w: World, withOthers = false) {
  const group = await groupWorld(w, {
    shared: withOthers,
    names: ["Ada", "Grace", "Lin"],
  });
  if (withOthers) {
    const mate = await world("mail");
    await runAsTenant(w.id, () =>
      group.groups.addMember(w.id, group.channel.id, {
        email: `${mate.id}@example.test`,
      }),
    );
  }
  await group.say("@Ada 去问问同事");
  await group.drain();
  const [ada] = await runAsTenant(w.id, () =>
    database
      .select()
      .from(groupBotThreads)
      .where(eq(groupBotThreads.channelId, group.channel.id)),
  );
  if (!ada) throw new Error("群里的员工还没有自己的对话");
  const told = async () =>
    (
      await runAsTenant(w.id, () =>
        database
          .select({ id: groupMessages.id, text: groupMessages.text })
          .from(groupMessages)
          .where(eq(groupMessages.channelId, group.channel.id))
          .orderBy(groupMessages.createdAt),
      )
    ).flatMap(({ id, text }) => (id.startsWith("handoff:") ? [text] : []));
  return { group, ada, told };
}

for (const out of ["都还在", "问的那位员工被移出了群"] as const)
  test(`在多员工对话里问的，${out}`, async () => {
    const w = await world("mail");
    const { group, ada, told } = await inGroup(w);
    const o = await office(w, ada, { groups: group.groups });
    try {
      const { id } = await o.handed();
      if (out !== "都还在")
        await o.as(() =>
          group.groups.removeBots(w.id, group.channel.id, [ada.agentId]),
        );
      await o.allow(id);
      await o.quiet();
      expect({ sent: o.sent, told: await told() }).toEqual(
        out === "都还在"
          ? { sent: ["a@example.test"], told: [ANSWER] }
          : { sent: [], told: [] },
      );
    } finally {
      await o.stop();
    }
  }, 30_000);

test("在群里问的，做了那一步以后熊宝账号断开：群里说做了，不说是谁的账号停用了", async () => {
  const w = await world("mail");
  const { group, ada, told } = await inGroup(w);
  const o = await office(w, ada, { groups: group.groups });
  try {
    const { id } = await o.handed();
    o.next.step = async () => {
      throw new AccountCutError();
    };
    await o.allow(id);
    await o.quiet();
    const said = await told();
    expect({ sent: o.sent, said }).toEqual({
      sent: ["a@example.test"],
      said: [forEveryone(STARTED_TURN_CUT_REASONS.done)],
    });
    expect(said.join()).not.toContain("熊宝账号");
  } finally {
    await o.stop();
  }
}, 30_000);

test("在群里问了同一位同事两次，两次说的话一样：两次都说，同一次再说一遍的不算", async () => {
  const w = await world("mail");
  const { group, ada, told } = await inGroup(w);
  const o = await office(w, ada, { groups: group.groups });
  try {
    for (const which of ["first", "second"]) {
      await o.allow((await o.handed(which)).id);
      await o.quiet();
    }
    expect({ sent: o.sent, told: await told() }).toEqual({
      sent: ["a@example.test", "a@example.test"],
      told: [ANSWER, ANSWER],
    });
    const again = {
      threadId: ada.threadId,
      actorId: w.id,
      agentId: w.bot,
      text: "又说一遍",
      answerId: "the-same",
    };
    for (let n = 0; n < 2; n += 1)
      await o.as(() => group.groups.announceHandoff(again));
    expect(await told()).toEqual([ANSWER, ANSWER, again.text]);
  } finally {
    await o.stop();
  }
}, 30_000);

test("有别人的群里问的，话正要带回去时本人的账号停用又恢复：和当场答完的一样，不再发进群", async () => {
  configureSignIn({ database, accountOnly: true });
  const w = await world("bound");
  const { group, ada, told } = await inGroup(w, true);
  const o = await office(w, ada, { groups: group.groups });
  try {
    const { id } = await o.handed();
    o.next.step = async () => {
      await w.bear(true);
      await w.bear(false);
    };
    await o.allow(id);
    await o.quiet();
    expect({ sent: o.sent, told: await told() }).toEqual({
      sent: ["a@example.test"],
      told: [],
    });
  } finally {
    await o.stop();
    configureSignIn({ database });
  }
}, 30_000);
