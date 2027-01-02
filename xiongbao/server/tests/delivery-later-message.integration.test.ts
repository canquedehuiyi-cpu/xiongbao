import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import type { Message } from "@ag-ui/client";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createBotLifecycleStore } from "../src/agents/lifecycle";
import { createBotLifecycleRoutes } from "../src/agents/lifecycle-routes";
import { createAuditStore } from "../src/audit";
import { DEV_ACTOR_EMAIL } from "../src/auth/dev-actor-email";
import { createDatabase } from "../src/db/client";
import { tasks, threads } from "../src/db/schema";
import { agents, channels, users } from "../src/db/schema/core";
import { deliveryInbox, deliveryOutbox } from "../src/db/schema/delivery";
import { workItems } from "../src/db/schema/work";
import { createInboundLine, type InboundLine } from "../src/delivery/line";
import { createDeliveryRouter } from "../src/delivery/router";
import { createDeliveryStore } from "../src/delivery/store";
import { entryCardRefOf } from "../src/tasks/turn-cards";
import { runAsTenant } from "../src/tenant/context";
import { configureQueuedSignIn } from "../src/tenant/sign-in-frame";
import {
  NEVER_FREE_REASON,
  oneAtATime,
  WAIT_AT_MOST_MS,
} from "../src/threads/one-at-a-time";
import { ThreadBusyError } from "../src/threads/postgres-runner";
import { asPersonChat, asPersonsMessage } from "../src/threads/unattended-card";
import { createWorkQueue, type WorkQueue } from "../src/work/queue";
import {
  QUEUED_CUT_REASON,
  stopQueuedTurns,
} from "../src/xiongbao-account/sign-in";
import {
  conversationServer,
  WaitingBot,
  type Workplace,
} from "./support/conversation-server";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 员工正在做本人从聊天软件里交代的事，他又发来一句：前一件接着做完，后来的等着，做完了接着做，等的时候又来的并成一批。
 * 不分从哪里说的，先说的先做。等着的时候服务重启，也不丢、不做两遍；说一声「停下」，在做的和等着的都停。
 *
 * 真的库、收件箱、工作队列和运行器，接法和 `index.ts` 一样；假的只有员工（等测试放行才说完）和发消息的那一头。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createDeliveryStore(database);
const line = createInboundLine(database);
const lifecycle = createBotLifecycleStore(database);
const suite = randomUUID().slice(0, 8);
const alice = `dl-alice-${suite}`;
const BOT = `dl-bot-${suite}`;
const as = <T>(work: () => T): T => runAsTenant(alice, work);

const place: Workplace = { told: [], said: [], doneAfterMs: null };
const { runner, runTurn } = conversationServer({
  database,
  name: `dl-${suite}`,
  place,
});
type Input = Parameters<
  Parameters<typeof createDeliveryRouter>[0]["runTurn"]
>[0];
/** 交代了这一句，那一轮就做不成；交代了那一句，那一轮就停下来等他批准。 */
const UNDOABLE = "这件做不成";
const NEEDS_APPROVAL = "付这笔款";
const stops: AbortController[] = [];
const sent: string[] = [];
/** 交给员工的每一轮，原样。 */
const given: Input[] = [];
/** 本人还进不进得去这段对话。 */
let allowed = true;

/** 员工那一头，和 `index.ts` 里一样进来。 */
const atWork = async (input: Input) => {
  if (input.text === UNDOABLE) throw new Error("the model is away");
  if (input.text.startsWith(NEEDS_APPROVAL))
    throw Object.assign(new Error("waiting for approval"), {
      name: "HeadlessToolSuspension",
      waiting: { kind: "approval", approvalId: randomUUID() },
    });
  return asPersonsMessage(input.runId, () =>
    runTurn({
      ownerUserId: input.ownerUserId,
      tenantId: input.tenantId,
      routineId: `delivery:${input.runId}`,
      runId: input.runId,
      agentId: input.agentId,
      threadId: input.threadId,
      instruction: input.text,
      userMessage: {
        id: `im-${input.runId}`,
        role: "user",
        content: input.text,
      },
      initiator: { kind: "person" },
      signal: input.signal,
      ...(input.onStarted ? { onStarted: input.onStarted } : {}),
    }),
  );
};

/** 一台服务器收发消息的那一半。`line`、`queue`、`work`：换掉一部分，别的照真的。 */
function server(
  with_: {
    line?: Partial<InboundLine>;
    queue?: Partial<WorkQueue>;
    work?: typeof atWork;
    leaseMs?: number;
    quietMs?: number;
    goingOn?: NonNullable<
      Parameters<typeof createDeliveryRouter>[0]["waiting"]
    >["goingOn"];
  } = {},
) {
  const stop = new AbortController();
  stops.push(stop);
  const router = createDeliveryRouter({
    store,
    queue: { ...createWorkQueue(database), ...with_.queue },
    owner: `dl-${randomUUID()}`,
    ...(with_.leaseMs ? { leaseMs: with_.leaseMs } : {}),
    coalesce: {
      quietMs: with_.quietMs ?? 20,
      maxWaitMs: 1_000,
      maxMessages: 10,
    },
    authoriseScope: async () => allowed,
    scopeFor: async () => null,
    waiting: {
      line: { ...line, ...with_.line },
      goingOn:
        with_.goingOn ??
        (async ({ threadId }, id) =>
          (await runner.waitsBehind(threadId, id)) !== undefined),
      pausedSince: async ({ ownerUserId, agentId }, id) => {
        const said = await store.inbox(id);
        return said
          ? lifecycle.pausedSince(ownerUserId, agentId, said.createdAt)
          : false;
      },
      stop: async ({ threadId }, runId) => {
        const asked = runner.atWorkOn(threadId)?.content;
        return (await (runId
          ? runner.stopWorkOn(threadId, runId)
          : runner.stop({ threadId })))
          ? typeof asked === "string"
            ? { asked }
            : {}
          : undefined;
      },
    },
    runTurn: (input) => {
      given.push(input);
      return (with_.work ?? atWork)(input);
    },
    providers: {
      wecom: {
        send: async ({ text }) => {
          sent.push(text);
          return { id: randomUUID(), status: "sent" as const };
        },
      },
    },
  });
  return { router, stop };
}
type Server = ReturnType<typeof server>;
type Transport = "wecom" | "feishu" | "slack";

/** 一段新的对话，连着企业微信、飞书和 Slack 三个账号。 */
async function conversation() {
  const id = randomUUID();
  const scope = {
    ownerUserId: alice,
    agentId: BOT,
    channelId: `dl-channel-${id}`,
    threadId: `dl-thread-${id}`,
  };
  return as(async () => {
    await database
      .insert(channels)
      .values({ id: scope.channelId, name: "对话", description: "" });
    const identity = `user-${id}`;
    const bindingIds: Partial<Record<Transport, string>> = {};
    for (const transport of ["wecom", "feishu", "slack"] as const)
      bindingIds[transport] = (
        await store.bind({
          ...scope,
          transport,
          realm: suite,
          identity,
          address: identity,
        })
      ).id;
    return {
      ...scope,
      identity,
      bindingIds: bindingIds as Record<Transport, string>,
    };
  });
}
type Conversation = Awaited<ReturnType<typeof conversation>>;
const scopeOf = ({
  ownerUserId,
  channelId,
  agentId,
  threadId,
}: Conversation) => ({ ownerUserId, channelId, agentId, threadId });

const say = (
  { router, stop }: Server,
  { identity }: Conversation,
  text: string,
  {
    from = "wecom",
    ...rest
  }: {
    from?: Transport;
    audience?: "im_group";
    onWaiting?: () => void;
    acknowledge?: (text: string) => Promise<unknown>;
    called?: string;
    externalId?: string;
  } = {},
) =>
  router.converse({
    transport: from,
    realm: suite,
    identity,
    externalId: randomUUID(),
    text,
    signal: stop.signal,
    ...rest,
  });
/** 说一句，等到它排着了：前一件还没做完。 */
async function waitsIn(...[here, where, text, more]: Parameters<typeof say>) {
  const { promise: waiting, resolve: onWaiting } =
    Promise.withResolvers<void>();
  const over = say(here, where, text, { ...more, onWaiting });
  await waiting;
  return { over };
}
/** 手机 App 里说的一句。 */
const onPhone = ({ router }: Server, where: Conversation, text: string) =>
  as(() => router.receiveNative(scopeOf(where), text, randomUUID()));
/** 收到这一句的那台服务器，等着的时候崩了：队里留着它，没有人管。 */
const leftByCrash = (
  where: Conversation,
  text: string,
  audience?: "im_group",
) =>
  as(async () => {
    const row = await line.record(
      {
        ...scopeOf(where),
        bindingId: where.bindingIds.wecom,
        source: "wecom",
        realm: suite,
        externalId: randomUUID(),
        text,
      },
      { owner: GONE, holdMs: 60_000, ...(audience ? { audience } : {}) },
    );
    if (!row) throw new Error("it was not taken in");
    return row.id;
  });
const GONE = "gone:waiting";
/** 网页上说的一句，或者网页自己交回来的几条：做了，还是请回去了。 */
const inPage = ({ threadId }: Conversation, sends: string | Message[]) =>
  as(async () => {
    const messages: Message[] = [
      ...runner.getThreadMessages(threadId),
      ...(typeof sends === "string"
        ? [{ id: randomUUID(), role: "user" as const, content: sends }]
        : sends),
    ];
    const agent = new WaitingBot(BOT, place);
    agent.threadId = threadId;
    agent.setMessages(messages);
    const input = {
      threadId,
      runId: randomUUID(),
      state: {},
      messages,
      tools: [],
      context: [],
      forwardedProps: {},
    };
    return new Promise<"over" | "busy">((resolve, reject) =>
      asPersonChat(() => runner.run({ threadId, agent, input })).subscribe({
        error: (error: unknown) =>
          error instanceof ThreadBusyError ? resolve("busy") : reject(error),
        complete: () => resolve("over"),
      }),
    );
  });

async function until(holds: () => boolean | Promise<boolean>, ms = 8_000) {
  const last = Date.now() + ms;
  while (!(await holds())) {
    if (Date.now() > last) throw new Error("it did not happen in time");
    await Bun.sleep(10);
  }
}
const turnsOf = ({ threadId }: Conversation) =>
  place.told.filter((turn) => turn.threadId === threadId);
/** 这段对话里的第几轮开工了。 */
async function begun(where: Conversation, nth: number) {
  await until(() => turnsOf(where).length >= nth);
  const turn = turnsOf(where)[nth - 1];
  if (!turn) throw new Error("the turn did not begin");
  return turn;
}
const inbox = ({ threadId }: Conversation) =>
  as(() =>
    database
      .select()
      .from(deliveryInbox)
      .where(eq(deliveryInbox.threadId, threadId))
      .orderBy(deliveryInbox.createdAt),
  );
const states = async (where: Conversation) =>
  (await inbox(where)).map(({ text, state }) => `${text}：${state}`);
/** 队里还没完的那几项，照先后。 */
const queued = ({ threadId }: Conversation) =>
  as(() =>
    database
      .select({
        key: workItems.key,
        text: deliveryInbox.text,
        claimedBy: workItems.claimedBy,
        attempts: workItems.attempts,
        payload: workItems.payload,
      })
      .from(workItems)
      .innerJoin(deliveryInbox, eq(deliveryInbox.id, workItems.key))
      .where(
        and(
          eq(workItems.kind, "delivery.inbound"),
          eq(deliveryInbox.threadId, threadId),
          sql`${workItems.finishedAt} is null`,
        ),
      )
      .orderBy(workItems.createdAt),
  );
/** 队里等着的正好是这几句。 */
const kept = (where: Conversation, ...texts: string[]) =>
  until(
    async () =>
      (await queued(where)).map(({ text }) => text).join("\n") ===
      texts.join("\n"),
  );
const words = ({ threadId }: Conversation) =>
  as(() =>
    runner
      .getThreadMessages(threadId)
      .map(({ role, content }) => `${role}：${String(content ?? "")}`),
  );
const touch = (
  set: Partial<Record<"runAt" | "updatedAt" | "payload", unknown>> & {
    claimedBy?: string;
    attempts?: number;
  },
  ...ids: string[]
) =>
  as(() =>
    database
      .update(workItems)
      .set(set as never)
      .where(
        and(
          eq(workItems.tenantId, alice),
          sql`${workItems.finishedAt} is null`,
          ...(ids.length ? [inArray(workItems.key, ids)] : []),
        ),
      ),
  );
/** 队里的几条都到点了，谁都领得到。到点的先后就是说的先后：到点的时刻一样的，领到哪一条说不准。 */
const due = (...ids: string[]) =>
  touch({ runAt: sql`${workItems.createdAt}` }, ...ids);
/** 换了一台服务器：队列里到点的都做掉。 */
const sweep = async ({ router }: Server) => {
  await router.sweep("delivery.inbound");
  await router.sweep("delivery.outbound");
};

/** 在员工页上按了暂停或恢复，走的就是页面用的那两个接口。开发账号按的，审计里不写是谁。 */
async function presses(
  button: "pause" | "resume",
  by = { id: alice, email: `${alice}@example.test` },
) {
  const routes = createBotLifecycleRoutes(
    {
      lifecycle,
      auditStore: createAuditStore(database),
      profiles: { get: async () => ({ id: BOT }) },
    } as never,
    async (context, next) => {
      context.set("actor", { ...by, role: "user" } as never);
      await next();
    },
  );
  const answer = await runAsTenant(by.id, async () =>
    routes.request(`/${BOT}/${button}`, { method: "POST" }),
  );
  expect(answer.status).toBe(200);
}

beforeAll(async () => {
  // `sweep` 一次只领一项：同一个库里别的用例留下没收的，先收掉。
  await runAsTenant("platform", () =>
    database
      .update(workItems)
      .set({ finishedAt: sql`now()` })
      .where(
        and(
          inArray(workItems.kind, ["delivery.inbound", "delivery.outbound"]),
          sql`${workItems.finishedAt} is null`,
        ),
      ),
  );
  await as(async () => {
    await database
      .insert(users)
      .values({ id: alice, email: `${alice}@example.test`, name: "测试的人" });
    await database.insert(agents).values({
      id: BOT,
      name: "小助手",
      type: "built_in",
      configuration: {},
    });
  });
});
beforeEach(() => {
  place.told = [];
  sent.length = 0;
  given.length = 0;
  allowed = true;
});
afterEach(async () => {
  setSystemTime();
  configureQueuedSignIn({});
  for (const stop of stops.splice(0)) stop.abort();
  for (const turn of place.told) turn.finish();
  // 断言没走到头的那一轮也收住，不留给下一个用例。
  await Bun.sleep(50);
  await touch({ claimedBy: GONE });
  await as(() =>
    database
      .update(workItems)
      .set({ finishedAt: sql`now()` })
      .where(eq(workItems.tenantId, alice)),
  );
});
afterAll(async () => {
  await runAsTenant("platform", async () => {
    for (const table of [workItems, tasks, deliveryOutbox, deliveryInbox])
      await database.delete(table).where(eq(table.tenantId, alice));
    await database.delete(threads).where(eq(threads.tenantId, alice));
    await database.delete(channels).where(eq(channels.tenantId, alice));
    await database.delete(agents).where(eq(agents.id, BOT));
    await database.delete(users).where(eq(users.id, alice));
  });
  await database.$client.close();
});

test("正在做第一件时补一句：第一件做完，接着做补的，等的时候又来的并成一批，记录里都在、次序对", async () => {
  const here = server();
  const where = await conversation();
  const first = say(here, where, "核对昨天的账单");
  const checking = await begun(where, 1);

  const second = say(here, where, "顺便发给老王");
  await kept(where, "顺便发给老王");
  const third = say(here, where, "抄送我");
  await Bun.sleep(300);
  expect(checking.state).toBe("running");
  expect(turnsOf(where)).toHaveLength(1);

  checking.finish();
  expect(await first).toMatchObject({
    kind: "replied",
    replyText: "好的，核对昨天的账单做完了",
  });
  const sending = await begun(where, 2);
  expect(sending.text).toBe("顺便发给老王\n抄送我");
  // 它读得到前一件说过什么、做成了什么。
  expect(sending.read).toEqual([
    "核对昨天的账单",
    "好的，核对昨天的账单做完了",
  ]);
  sending.finish();
  expect((await second).kind).toBe("replied");
  expect((await third).kind).toBe("merged");

  expect(await words(where)).toEqual([
    "user：核对昨天的账单",
    "assistant：好的，核对昨天的账单做完了",
    "user：顺便发给老王\n抄送我",
    "assistant：好的，顺便发给老王\n抄送我做完了",
  ]);
  expect(await states(where)).toEqual([
    "核对昨天的账单：sent",
    "顺便发给老王：sent",
    "抄送我：sent",
  ]);
  // 队里的都收掉了，没有人会再做一遍。
  expect(await queued(where)).toEqual([]);
  expect(turnsOf(where)).toHaveLength(2);
}, 20_000);

test("没有在做的事：马上开工，一开工队里就没有它了", async () => {
  const here = server();
  const where = await conversation();
  const told: string[] = [];
  const first = say(here, where, "在吗", {
    onWaiting: () => told.push("waiting"),
    acknowledge: async (text) => told.push(text),
  });
  const answering = await begun(where, 1);
  await kept(where);
  answering.finish();
  expect((await first).kind).toBe("replied");
  expect(told).toEqual([]);
});

test("群里的几条 @ 各是各的事：一件一件做，不并；私下说的也不并进群里的", async () => {
  const here = server();
  const where = await conversation();
  const asked = ["统计报名人数", "订一间会议室", "把通知发出去", "查我的工资"];
  const privately = asked.length - 1;
  const done = [];
  for (const [nth, text] of asked.entries()) {
    done.push(
      say(here, where, text, nth === privately ? {} : { audience: "im_group" }),
    );
    if (nth === 0) await begun(where, 1);
    await kept(where, ...asked.slice(1, nth + 1));
  }
  expect(turnsOf(where)).toHaveLength(1);
  for (const nth of [1, 2, 3, 4]) (await begun(where, nth)).finish();
  for (const one of done) expect((await one).kind).toBe("replied");
  expect(turnsOf(where).map(({ text }) => text)).toEqual(asked);
  expect(given.map(({ audience }) => audience)).toEqual(
    asked.map((_, nth) => (nth === privately ? undefined : "im_group")),
  );
}, 20_000);

describe("先说的先做，不分从哪里说的、哪台服务器收的", () => {
  test("收到它的服务器崩了，还没人接手的那一分钟里又说的话：同一个会话的并进去，别处的排在后面，网页上的请回去", async () => {
    const where = await conversation();
    const left = await leftByCrash(where, "顺便发给老王");
    const fresh = server();
    const told: string[] = [];
    const acknowledge = async (text: string) => told.push(text);
    expect((await say(fresh, where, "抄送我", { acknowledge })).kind).toBe(
      "merged",
    );
    // 手上没有在做的，不说「做完手上这件」。
    expect(told).toEqual([]);
    const later = say(fresh, where, "再查下库存", { from: "feishu" });
    expect(await inPage(where, "打印出来")).toBe("busy");
    await sweep(fresh);
    expect(turnsOf(where)).toEqual([]);

    await due(left);
    const swept = sweep(fresh);
    const sending = await begun(where, 1);
    expect(sending.text).toBe("顺便发给老王\n抄送我");
    await Bun.sleep(1_500);
    expect(turnsOf(where)).toHaveLength(1);
    sending.finish();
    await swept;
    expect(sent).toEqual(["好的，顺便发给老王\n抄送我做完了"]);
    const checking = await begun(where, 2);
    expect(checking.text).toBe("再查下库存");
    checking.finish();
    expect((await later).kind).toBe("replied");
    expect(await states(where)).toEqual([
      "顺便发给老王：sent",
      "抄送我：sent",
      "再查下库存：sent",
    ]);
  }, 20_000);

  test("手机 App 先说、企业微信后说：手机上的先做", async () => {
    const here = server();
    const where = await conversation();
    await onPhone(here, where, "核对昨天的账单");
    const second = say(here, where, "顺便发给老王");
    // 手机上的那一句还没轮到，对话空着：后说的也不抢。
    await Bun.sleep(1_500);
    expect(turnsOf(where)).toEqual([]);
    const swept = sweep(here);
    const checking = await begun(where, 1);
    expect(checking.text).toBe("核对昨天的账单");
    await Bun.sleep(1_500);
    expect(turnsOf(where)).toHaveLength(1);
    checking.finish();
    await swept;
    const sending = await begun(where, 2);
    expect(sending.text).toBe("顺便发给老王");
    sending.finish();
    expect((await second).kind).toBe("replied");
  }, 20_000);

  test("前一件刚做完、企业微信里的一句正等着开工，这时从网页上说：不抢在它前面", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = say(here, where, "顺便发给老王");
    await kept(where, "顺便发给老王");
    const third = inPage(where, "打印出来");
    await Bun.sleep(200);
    checking.finish();
    await first;
    expect(await third).toBe("busy");
    const sending = await begun(where, 2);
    expect(sending.text).toBe("顺便发给老王");
    expect(sending.state).toBe("running");
    sending.finish();
    expect((await second).kind).toBe("replied");
  }, 20_000);

  test("网页上的一件做到一半，页面把那一步的结果交回来：接着做，不和排着的互相等", async () => {
    const where = await conversation();
    await leftByCrash(where, "顺便发给老王");
    const back = inPage(where, [
      { id: randomUUID(), role: "user", content: "打开报表" },
      {
        id: randomUUID(),
        role: "assistant",
        toolCalls: [
          {
            id: "call-page",
            type: "function",
            function: { name: "open_report", arguments: "{}" },
          },
        ],
      },
      {
        id: randomUUID(),
        role: "tool",
        toolCallId: "call-page",
        content: "打开了",
      },
    ]);
    (await begun(where, 1)).finish();
    expect(await back).toBe("over");
  }, 20_000);

  test("手机 App 交代的那件在等他到电脑前：他从网页上来答，不说它还在忙", async () => {
    const here = server();
    const where = await conversation();
    await onPhone(here, where, "登录网银查余额");
    const swept = sweep(here);
    (await begun(where, 1)).askForHelp();
    const answer = inPage(where, "登录好了");
    (await begun(where, 2)).finish();
    expect(await answer).toBe("over");
    await swept;
  }, 20_000);

  test("短信和手机 App 来的也一样：前一件还在做就放回队列，先来的先做", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    await onPhone(here, where, "顺便发给老王");
    await sweep(here);
    expect(checking.state).toBe("running");
    checking.finish();
    expect((await first).kind).toBe("replied");
    // 对话空了，先来的那条还没到再看一次的时候：后来的不抢在它前面。
    await onPhone(here, where, "抄送我");
    await sweep(here);
    expect(turnsOf(where)).toHaveLength(1);
    for (const nth of [2, 3]) {
      await due();
      const swept = sweep(here);
      (await begun(where, nth)).finish();
      await swept;
    }
    expect(turnsOf(where).map(({ text }) => text)).toEqual([
      "核对昨天的账单",
      "顺便发给老王",
      "抄送我",
    ]);
  }, 20_000);

  test("卡死的旧记录不会一直堵着后面的话，它自己也还能过去", async () => {
    const here = server();
    const where = await conversation();
    const old = await leftByCrash(where, "三小时前的一句");
    const given_up = await leftByCrash(where, "试了五次都没成的一句");
    await touch({ updatedAt: sql`now() - interval '3 hours'` }, old);
    await touch({ attempts: 5 }, given_up);
    const first = say(here, where, "核对昨天的账单");
    (await begun(where, 1)).finish();
    expect((await first).kind).toBe("replied");
    expect(turnsOf(where)[0]?.text).toBe("核对昨天的账单");
    await due(old);
    const swept = sweep(here);
    const late = await begun(where, 2);
    expect(late.text).toBe("三小时前的一句");
    late.finish();
    await swept;
  }, 20_000);

  test("一直轮不到的：不等了，告诉本人没有开始", async () => {
    const here = server();
    const where = await conversation();
    void say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = await waitsIn(here, where, "顺便发给老王");
    setSystemTime(new Date(Date.now() + WAIT_AT_MOST_MS + 1_000));
    expect(await second.over).toMatchObject({
      kind: "failed",
      message: NEVER_FREE_REASON,
    });
    expect(checking.state).toBe("running");
    expect(await queued(where)).toEqual([]);
    expect((await states(where))[1]).toBe("顺便发给老王：failed");
  }, 20_000);
});

describe("几台服务器收着同一个会话的话", () => {
  for (const [how, busy] of [
    ["前面没有别的活", false],
    ["前面还有一件在做，也有一句在等", true],
  ] as const)
    test(`连发的几句分到两台，一台还在等下一句，另一台先收齐了：一句不少（${how}）`, async () => {
      const slow = server({ quietMs: 600 });
      const quick = server();
      const where = await conversation();
      const before = busy ? [say(quick, where, "核对昨天的账单")] : [];
      const checking = busy ? await begun(where, 1) : undefined;
      if (busy) before.push((await waitsIn(quick, where, "打个电话")).over);
      const ahead = busy ? ["打个电话"] : [];
      const said = [say(slow, where, "写封信")];
      await kept(where, ...ahead, "写封信");
      said.push(say(slow, where, "发给老王"));
      await kept(where, ...ahead, "写封信", "发给老王");
      // 并进了上一台还没收齐的最后一句。
      expect((await say(quick, where, "抄送我")).kind).toBe("merged");
      said.push(say(slow, where, "标题写急"));
      await kept(where, ...ahead, "写封信", "发给老王", "标题写急");

      await Bun.sleep(900);
      checking?.finish();
      const doing = await begun(where, busy ? 2 : 1);
      expect(doing.text).toBe(
        [...ahead, "写封信", "发给老王", "抄送我", "标题写急"].join("\n"),
      );
      doing.finish();
      await Promise.all([...before, ...said]);
      expect(
        (await states(where)).filter((state) => !state.endsWith("：sent")),
      ).toEqual([]);
      expect(turnsOf(where)).toHaveLength(busy ? 2 : 1);
    }, 20_000);
});

/** 他在网页上和同一位员工用了另一段对话，这个企业微信会话再说一句就连到那段去了（`channels.direct`）。 */
async function movedOn(where: Conversation): Promise<Conversation> {
  const other = await conversation();
  await as(() =>
    store.bind({
      ...scopeOf(other),
      transport: "wecom",
      realm: suite,
      identity: where.identity,
      address: where.identity,
    }),
  );
  return { ...other, identity: where.identity };
}

describe("等着的时候，这个会话连到了和同一位员工的另一段对话", () => {
  test("先说的那句照样在原来那段里做完、答回这个会话；后说的在新的那段里，谁也不等谁", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = await waitsIn(here, where, "顺便发给老王");
    const other = await movedOn(where);
    const third = say(here, other, "明天几点开会");
    (await begun(other, 1)).finish();
    expect((await third).kind).toBe("replied");
    expect(turnsOf(where)).toHaveLength(1);

    checking.finish();
    expect((await first).kind).toBe("replied");
    const sending = await begun(where, 2);
    expect(sending.text).toBe("顺便发给老王");
    sending.finish();
    expect(await second.over).toMatchObject({
      kind: "replied",
      replyText: "好的，顺便发给老王做完了",
    });
  }, 20_000);

  test("原来等着它的那台服务器没了，由队列接着做：照做，答回这个会话", async () => {
    const old = server();
    const where = await conversation();
    const first = say(old, where, "核对昨天的账单");
    await begun(where, 1);
    const second = await waitsIn(old, where, "顺便发给老王");
    old.stop.abort();
    expect((await second.over).kind).toBe("merged");
    await first;
    await movedOn(where);

    const fresh = server();
    const swept = sweep(fresh);
    (await begun(where, 2)).finish();
    await swept;
    // 一次只发一条：先轮到的是还连在原来那段上的 Slack。
    await sweep(fresh);
    expect(sent).toEqual(["好的，顺便发给老王做完了"]);
    expect((await states(where)).at(-1)).toBe("顺便发给老王：sent");
  }, 20_000);

  test("答复写好了、还没发出去，这时才连到另一段：照样发回这个会话", async () => {
    const where = await conversation();
    await due(await leftByCrash(where, "顺便发给老王"));
    const here = server();
    const swept = here.router.sweep("delivery.inbound");
    (await begun(where, 1)).finish();
    await swept;
    await movedOn(where);
    for (let nth = 0; nth < 3; nth += 1) await sweep(here);
    expect(sent).toEqual(["好的，顺便发给老王做完了"]);
  }, 20_000);

  test("这时说「停下」：原来那段里在做的、等着的都停；别的会话里交代的不动", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = await waitsIn(here, where, "顺便发给老王");
    const elsewhere = await conversation();
    const apart = say(here, elsewhere, "整理客户名单");
    const sorting = await begun(elsewhere, 1);

    const stopped = await say(here, await movedOn(where), "停下");
    expect(stopped).toMatchObject({
      kind: "replied",
      replyText:
        "「核对昨天的账单」停下了，已经做了的部分不会撤回。\n还没开始的这几句不做了：「顺便发给老王」。",
    });
    expect(checking.state).toBe("aborted");
    await first;
    expect((await second.over).kind).toBe("merged");
    expect(turnsOf(where)).toHaveLength(1);
    expect(sorting.state).toBe("running");
    sorting.finish();
    await apart;
  }, 20_000);

  test("原来那段里只有在做的一件：说「停下」也停得住", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    expect(await say(here, await movedOn(where), "停下")).toMatchObject({
      kind: "replied",
      replyText: "「核对昨天的账单」停下了，已经做了的部分不会撤回。",
    });
    expect(checking.state).toBe("aborted");
    await first;
  }, 20_000);

  test("原来那段里在做的是从手机上交代的，这个会话的一句等着它：说「停下」，两件都停", async () => {
    const here = server();
    const where = await conversation();
    await onPhone(here, where, "整理客户名单");
    void here.router.sweep("delivery.inbound");
    const sorting = await begun(where, 1);
    const second = await waitsIn(here, where, "顺便发给老王");
    expect(await say(here, await movedOn(where), "停下")).toMatchObject({
      replyText:
        "「整理客户名单」停下了，已经做了的部分不会撤回。\n还没开始的这几句不做了：「顺便发给老王」。",
    });
    expect(sorting.state).toBe("aborted");
    expect((await second.over).kind).toBe("merged");
  }, 20_000);

  test("原来那段里他从手机上交代的一件，不是从这个会话说的：不跟着停", async () => {
    const here = server();
    const where = await conversation();
    await onPhone(here, where, "整理客户名单");
    void here.router.sweep("delivery.inbound");
    const sorting = await begun(where, 1);
    const other = await movedOn(where);
    const stop = say(here, other, "停下");
    // 没有什么可停的，照常交给员工来答。
    (await begun(other, 1)).finish();
    expect((await stop).kind).toBe("replied");
    expect(sorting.state).toBe("running");
  }, 20_000);

  test("原来那段里他从手机上交代的、还没开工的一句，也不跟着放下", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    await onPhone(here, where, "整理客户名单");
    expect(await say(here, await movedOn(where), "停下")).toMatchObject({
      replyText: "「核对昨天的账单」停下了，已经做了的部分不会撤回。",
    });
    expect(checking.state).toBe("aborted");
    await first;
    expect(await states(where)).toContain("整理客户名单：queued");
    await due();
    void here.router.sweep("delivery.inbound");
    expect((await begun(where, 2)).text).toBe("整理客户名单");
  }, 20_000);

  /** 他批准了：服务器照 `index.ts` 的 `waitingContinuationRunner` 先占住对话，再接着做。`ref`：停下来的是哪一轮。 */
  const approved = (where: Conversation, ref: string, cardRef?: string) => {
    const toolCallId = randomUUID();
    return as(() =>
      oneAtATime(
        (turn) => runner.hold(turn),
        runTurn,
      )({
        ...scopeOf(where),
        routineId: "approval",
        instruction: "",
        initiator: { kind: "person" },
        continuation: {
          snapshot: {
            runId: ref,
            ...(cardRef ? { cardRef } : {}),
            threadId: where.threadId,
            toolCallId,
            toolName: "pay",
            args: {},
            messages: [
              { id: randomUUID(), role: "user", content: NEEDS_APPROVAL },
              {
                id: randomUUID(),
                role: "assistant",
                content: "",
                toolCalls: [
                  {
                    id: toolCallId,
                    type: "function",
                    function: { name: "pay", arguments: "{}" },
                  },
                ],
              },
            ],
            state: {},
            context: [],
            forwardedProps: {},
          },
          result: { content: "付好了，接着通知老王" },
          messageId: randomUUID(),
        },
      } as Parameters<typeof runTurn>[0]),
    ).catch(() => {});
  };
  /** 说了一句要他批准的，停下来等着；随后这个会话连到了另一段。 */
  async function waitsForHim(here: Server) {
    const where = await conversation();
    const waits = await say(here, where, NEEDS_APPROVAL);
    if (waits?.kind !== "waiting") throw new Error("it did not stop for him");
    return { where, inboxId: waits.inboxId, other: await movedOn(where) };
  }

  for (const busyThere of [false, true])
    test(`原来那段里批准以后正接着做${busyThere ? "，新的那段里也在做一件" : ""}：说「停下」也停得住`, async () => {
      const here = server();
      const { where, inboxId, other } = await waitsForHim(here);
      const rest = approved(where, inboxId);
      const paying = await begun(where, 1);
      const there = busyThere ? say(here, other, "查下库存") : undefined;
      if (busyThere) await begun(other, 1);
      expect(await say(here, other, "停下")).toMatchObject({
        kind: "replied",
        replyText: `${busyThere ? "「查下库存」、" : ""}「${NEEDS_APPROVAL}」停下了，已经做了的部分不会撤回。`,
      });
      expect(paying.state).toBe("aborted");
      await Promise.all([rest, there]);
    }, 20_000);

  test("接着做的时候又停下来等他批准一次，再批准：还是停得住", async () => {
    const here = server();
    const { where, inboxId, other } = await waitsForHim(here);
    const once = approved(where, inboxId);
    const paying = await begun(where, 1);
    // 第二次停下来时，快照里记着它挂在哪张卡上（`approvals/types.ts`）。
    const cardRef = entryCardRefOf(paying.runId);
    paying.finish();
    await once;
    const twice = approved(where, paying.runId, cardRef);
    const telling = await begun(where, 2);
    expect(await say(here, other, "停下")).toMatchObject({ kind: "replied" });
    expect(telling.state).toBe("aborted");
    await twice;
  }, 20_000);

  test("还在等他批准、原来那段里正做着他从手机上交代的：说「停下」，手机上的不动", async () => {
    const here = server();
    const { where, other } = await waitsForHim(here);
    await onPhone(here, where, "整理客户名单");
    void here.router.sweep("delivery.inbound");
    const sorting = await begun(where, 1);
    const stop = say(here, other, "停下");
    // 没有什么可停的，照常交给员工来答。
    (await begun(other, 1)).finish();
    expect((await stop).kind).toBe("replied");
    expect(sorting.state).toBe("running");
  }, 20_000);

  test("Slack 账号换连了另一位员工：说「停下」，先前那位的活不动", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单", { from: "slack" });
    const checking = await begun(where, 1);
    const another = `dl-bot-${randomUUID()}`;
    const other = await conversation();
    await as(async () => {
      await database.insert(agents).values({
        id: another,
        name: "另一位",
        type: "built_in",
        configuration: {},
      });
      await store.bind({
        ...scopeOf(other),
        agentId: another,
        transport: "slack",
        realm: suite,
        identity: where.identity,
        address: where.identity,
      });
    });
    const stop = say(here, { ...other, identity: where.identity }, "停下", {
      from: "slack",
    });
    (await begun(other, 1)).finish();
    expect((await stop).kind).toBe("replied");
    expect(checking.state).toBe("running");
    checking.finish();
    await first;
  }, 20_000);

  /** 员工做「顺便发给老王」这一句时，先问他一句。 */
  const asksWhich = (): Server => {
    const here: Server = server({
      work: async (input) => {
        if (input.text === "顺便发给老王")
          await here.router.notify(
            {
              ownerUserId: input.ownerUserId,
              channelId: input.channelId,
              agentId: input.agentId,
              threadId: input.threadId,
            },
            { id: randomUUID(), kind: "question", text: "哪个老王？" },
          );
        return atWork(input);
      },
    });
    return here;
  };
  const ASKED_ELSEWHERE =
    "哪个老王？\n这是先前那段对话里问的，在这里回复答不到它。请打开熊宝回答。";
  for (const moved of [false, true])
    test(`等着的那句做到一半问他：问到这个会话里来${moved ? "，说清在这里回复答不到" : ""}`, async () => {
      const here = asksWhich();
      const where = await conversation();
      const first = say(here, where, "核对昨天的账单");
      const checking = await begun(where, 1);
      const second = await waitsIn(here, where, "顺便发给老王");
      if (moved) await movedOn(where);
      checking.finish();
      await first;
      (await begun(where, 2)).finish();
      const answer = await second.over;
      expect(answer).toMatchObject({
        kind: "replied",
        extras: {
          questions: [
            moved
              ? { text: ASKED_ELSEWHERE, elsewhere: true }
              : { text: "哪个老王？" },
          ],
        },
      });
    }, 20_000);

  test("由队列接着做的那句问他：也问到这个会话里来", async () => {
    const where = await conversation();
    await due(await leftByCrash(where, "顺便发给老王"));
    await movedOn(where);
    const here = asksWhich();
    const swept = here.router.sweep("delivery.inbound");
    (await begun(where, 1)).finish();
    await swept;
    for (let nth = 0; nth < 4; nth += 1) await sweep(here);
    expect(sent.toSorted()).toEqual(
      [ASKED_ELSEWHERE, "好的，顺便发给老王做完了"].toSorted(),
    );
  }, 20_000);

  test("停下来等他批准的那句：批准以后做成了什么，也回到这个会话", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = await waitsIn(here, where, NEEDS_APPROVAL);
    await movedOn(where);
    checking.finish();
    await first;
    const waits = await second.over;
    if (waits?.kind !== "waiting") throw new Error("it did not stop for him");
    await as(() =>
      here.router.notify(scopeOf(where), {
        id: randomUUID(),
        kind: "reply",
        text: "付好了",
        turn: waits.inboxId,
      }),
    );
    for (let nth = 0; nth < 3; nth += 1) await sweep(here);
    expect(sent).toEqual(["付好了"]);
    expect((await states(where)).at(-1)).toBe(`${NEEDS_APPROVAL}：sent`);
  }, 20_000);
});

describe("等着的时候服务重启，不丢也不做两遍", () => {
  test("服务更新：交给队列，换上来的那台等前一件做完再做，并进来的一起，回复发回原处", async () => {
    const old = server();
    const where = await conversation();
    const first = say(old, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = say(old, where, "顺便发给老王");
    await kept(where, "顺便发给老王");
    expect((await say(old, where, "抄送我")).kind).toBe("merged");
    old.stop.abort();
    expect((await second).kind).toBe("merged");
    await first;
    expect(checking.state).toBe("aborted");

    const fresh = server();
    const swept = sweep(fresh);
    const sending = await begun(where, 2);
    expect(sending.text).toBe("顺便发给老王\n抄送我");
    sending.finish();
    await swept;
    expect(sent).toEqual(["好的，顺便发给老王\n抄送我做完了"]);
    expect((await states(where)).slice(1)).toEqual([
      "顺便发给老王：sent",
      "抄送我：sent",
    ]);
    await sweep(fresh);
    expect(turnsOf(where)).toHaveLength(2);
  }, 20_000);

  test("服务更新时没交成：过一会儿那边照样领得到", async () => {
    const old = server({
      queue: {
        release: async () => {
          throw new Error("the database is away");
        },
      },
    });
    const where = await conversation();
    void say(old, where, "核对昨天的账单");
    await begun(where, 1);
    const second = say(old, where, "顺便发给老王");
    await kept(where, "顺便发给老王");
    old.stop.abort();
    expect((await second).kind).toBe("merged");
    await due();
    const fresh = server();
    const swept = sweep(fresh);
    (await begun(where, 2)).finish();
    await swept;
    expect(sent).toEqual(["好的，顺便发给老王做完了"]);
  }, 20_000);

  test("崩了：没有人再占着，队列接着做；原来那个进程要是又活过来，不做第二遍", async () => {
    const old = server();
    const where = await conversation();
    const first = say(old, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const { over: second } = await waitsIn(old, where, "顺便发给老王");
    const fresh = server();
    // 还有人占着：谁也领不走。
    await sweep(fresh);
    expect((await queued(where))[0]?.attempts).toBe(0);
    expect(turnsOf(where)).toHaveLength(1);

    await touch({ claimedBy: GONE, runAt: sql`now()` });
    // 前一件还在做：排到了也放回去，别人的消息不跟着等。
    await sweep(fresh);
    expect(turnsOf(where)).toHaveLength(1);
    expect((await queued(where))[0]).toMatchObject({
      claimedBy: null,
      attempts: 0,
    });

    checking.finish();
    expect((await first).kind).toBe("replied");
    expect((await second).kind).toBe("merged");
    expect(turnsOf(where)).toHaveLength(1);
    await due();
    const swept = sweep(fresh);
    (await begun(where, 2)).finish();
    await swept;
    expect(sent).toEqual(["好的，顺便发给老王做完了"]);
    expect(turnsOf(where)).toHaveLength(2);
  }, 20_000);

  test("等得再久也一直占着：别的服务器领不走", async () => {
    const here = server({ leaseMs: 1_500 });
    const other = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = say(here, where, "顺便发给老王");
    await kept(where, "顺便发给老王");
    const [before] = await queued(where);
    for (const last = Date.now() + 3_500; Date.now() < last; ) {
      await other.router.sweep("delivery.inbound");
      await Bun.sleep(50);
    }
    expect(before?.claimedBy).not.toBeNull();
    expect((await queued(where))[0]?.claimedBy).toBe(before?.claimedBy ?? "");
    checking.finish();
    await first;
    (await begun(where, 2)).finish();
    expect((await second).kind).toBe("replied");
    expect(sent).toEqual([]);
  }, 20_000);

  test("拿在手里了、准备得久一点才开工：也没有别的服务器来认领，不说它没做完", async () => {
    const ready = Promise.withResolvers<void>();
    const here = server({
      leaseMs: 1_500,
      work: async (input) => {
        await ready.promise;
        return atWork(input);
      },
    });
    const other = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    for (const last = Date.now() + 3_500; Date.now() < last; ) {
      await sweep(other);
      await Bun.sleep(50);
    }
    ready.resolve();
    (await begun(where, 1)).finish();
    expect((await first).kind).toBe("replied");
    expect(await states(where)).toEqual(["核对昨天的账单：sent"]);
    expect(sent).toEqual([]);
  }, 20_000);

  test("库断了一阵，占着的那一笔写不成：照样等、照样做", async () => {
    const here = server({
      leaseMs: 300,
      line: {
        hold: async () => {
          throw new Error("the database is away");
        },
      },
    });
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = say(here, where, "顺便发给老王");
    await Bun.sleep(600);
    checking.finish();
    expect((await first).kind).toBe("replied");
    (await begun(where, 2)).finish();
    expect((await second).kind).toBe("replied");
  }, 20_000);

  test("几句收成一批的回音丢了：再收一次，一句不少", async () => {
    let lost = 0;
    const here = server({
      quietMs: 200,
      line: {
        gather: async (where, ids) => {
          const lead = await line.gather(where, ids);
          lost += 1;
          if (lost === 1) throw new Error("the connection was lost");
          return lead;
        },
      },
    });
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    await kept(where, "核对昨天的账单");
    expect((await say(here, where, "顺便发给老王")).kind).toBe("merged");
    const checking = await begun(where, 1);
    expect(checking.text).toBe("核对昨天的账单\n顺便发给老王");
    checking.finish();
    expect((await first).kind).toBe("replied");
    expect(await states(where)).toEqual([
      "核对昨天的账单：sent",
      "顺便发给老王：sent",
    ]);
    expect(await queued(where)).toEqual([]);
  }, 20_000);

  test("轮到它了，拿到手的回音丢了：再问一次，照样开工", async () => {
    let lost = 0;
    const here = server({
      line: {
        take: async (id, owner) => {
          const taken = await line.take(id, owner);
          lost += 1;
          if (lost === 2) throw new Error("the connection was lost");
          return taken;
        },
      },
    });
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = say(here, where, "顺便发给老王");
    await kept(where, "顺便发给老王");
    checking.finish();
    await first;
    (await begun(where, 2)).finish();
    expect((await second).kind).toBe("replied");
    expect(lost).toBe(3);
    expect(turnsOf(where)).toHaveLength(2);
  }, 20_000);
});

describe("本人说了「停下」", () => {
  const STOPPED_FIRST = "「核对昨天的账单」停下了，已经做了的部分不会撤回。";

  test("在做的停下，还没开工的都不做了，不分从哪里说的；回他一句说清楚，不再叫员工来答", async () => {
    const here = server();
    const elsewhere = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = say(here, where, "顺便发给老王");
    await kept(where, "顺便发给老王");
    expect((await say(here, where, "抄送我")).kind).toBe("merged");
    const other = await waitsIn(elsewhere, where, "再查下库存", {
      from: "feishu",
    });
    const inSlack = await waitsIn(elsewhere, where, "打印出来", {
      from: "slack",
    });
    await onPhone(
      here,
      where,
      "这一句特别长，长到回他的时候只说开头的二十来个字就够认出来了",
    );

    expect(await say(here, where, "停下！")).toMatchObject({
      kind: "replied",
      replyText: [
        STOPPED_FIRST,
        "还没开始的这几句不做了：「顺便发给老王」、「抄送我」、「再查下库存」、「打印出来」、「这一句特别长，长到回他的时候只说开头的二…」。",
      ].join("\n"),
    });
    expect(checking.state).toBe("aborted");
    await first;
    expect((await second).kind).toBe("merged");
    expect((await other.over).kind).toBe("merged");
    // Slack 里每条都在等一个回答。
    expect(await inSlack.over).toMatchObject({
      kind: "failed",
      message: "本人叫停了，这句没有开始。",
    });
    const rows = await inbox(where);
    expect(rows.map(({ state }) => state)).toEqual([
      "sent",
      ...Array(5).fill("failed"),
      "sent",
    ]);
    expect(new Set(rows.slice(1, 6).map(({ error }) => error))).toEqual(
      new Set(["本人叫停了，这句没有开始。"]),
    );
    expect(await queued(where)).toEqual([]);
    await sweep(here);
    expect(turnsOf(where)).toHaveLength(1);

    // 停了以后说的是新的一件，马上做。
    const next = say(here, where, "改成核对今天的");
    const again = await begun(where, 2);
    expect(again.text).toBe("改成核对今天的");
    again.finish();
    expect((await next).kind).toBe("replied");
  }, 20_000);

  test("正要开工的那一件也停得下来，不分是聊天软件里的还是手机 App 里的", async () => {
    for (const from of ["wecom", "phone"]) {
      const ready = Promise.withResolvers<void>();
      const taken = Promise.withResolvers<void>();
      const here = server({
        work: async (input) => {
          taken.resolve();
          await ready.promise;
          return atWork(input);
        },
      });
      const where = await conversation();
      const first =
        from === "wecom"
          ? say(here, where, "核对昨天的账单")
          : onPhone(here, where, "核对昨天的账单").then(() => sweep(here));
      await taken.promise;
      expect(await say(here, where, "停下")).toMatchObject({
        kind: "replied",
        replyText: STOPPED_FIRST,
      });
      ready.resolve();
      const checking = await begun(where, 1);
      await until(() => checking.state === "aborted");
      await first;
      expect(await queued(where)).toEqual([]);
    }
  }, 20_000);

  test("正要开工时叫停、又发现对话忙着：不放回去接着等", async () => {
    const ready = Promise.withResolvers<void>();
    const taken = Promise.withResolvers<void>();
    const here = server({
      work: async () => {
        taken.resolve();
        await ready.promise;
        throw new ThreadBusyError();
      },
    });
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    await taken.promise;
    await say(here, where, "停下");
    ready.resolve();
    expect((await first).kind).toBe("merged");
    expect((await states(where))[0]).toBe("核对昨天的账单：failed");
    expect(await queued(where)).toEqual([]);
    expect(given).toHaveLength(1);
  }, 20_000);

  test("刚发的几句还在等下一句：说停下也来得及", async () => {
    const here = server({ quietMs: 400 });
    const where = await conversation();
    const first = say(here, where, "把合同发给老王");
    await kept(where, "把合同发给老王");
    expect(await say(here, where, "停")).toMatchObject({
      kind: "replied",
      replyText: "还没开始的这几句不做了：「把合同发给老王」。",
    });
    expect((await first).kind).toBe("merged");
    expect(turnsOf(where)).toEqual([]);
  }, 20_000);

  test("这些说法算叫停", async () => {
    const here = server();
    for (const text of [
      "停",
      "停止。",
      "停下",
      "停下来",
      "停一下！",
      "别做了",
      "别弄了",
      "不要做了",
      "不用做了",
      "STOP",
      "请停下",
      "快停",
      "先停一下吧",
      "赶紧停下来",
      "都停下",
      "都先停下",
      "全都别做了",
      // 照着先回他的那句，连引号一起回的。
      "「停下」",
      "“停下”。",
    ]) {
      const where = await conversation();
      const first = say(here, where, "核对昨天的账单");
      const checking = await begun(where, 1);
      const { replyText } = (await say(here, where, text)) as {
        replyText?: string;
      };
      expect(`${text}：${replyText}`).toBe(`${text}：${STOPPED_FIRST}`);
      expect(checking.state).toBe("aborted");
      await first;
    }
  }, 40_000);

  test("「取消」、说停了、话里提到停：都不是叫停，在做的接着做，那句等着", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const said = [
      "取消",
      "取消了",
      "取消吧",
      "停了",
      "停下了",
      "停车场的也算上",
      "别做了那张表",
      "「停下」是什么意思",
      "都停了",
    ];
    const done = [];
    // Slack 里一条是一条，不并。
    for (const [nth, text] of said.entries()) {
      done.push(say(here, where, text, { from: "slack" }));
      await kept(where, ...said.slice(0, nth + 1));
    }
    // 群里谁都能说，不当成他在按停止键。
    done.push(say(here, where, "停下", { audience: "im_group" }));
    await kept(where, ...said, "停下");
    expect(checking.state).toBe("running");
    checking.finish();
    expect((await first).kind).toBe("replied");
    for (let nth = 2; nth <= said.length + 2; nth += 1)
      (await begun(where, nth)).finish();
    for (const one of done) expect((await one).kind).toBe("replied");
  }, 40_000);

  test("紧接着又说一句，那声「停下」还没收尾：后说的照做，不跟着它一起没了", async () => {
    const closing = Promise.withResolvers<void>();
    const here = server({
      line: {
        stop: async (...args) => {
          const stopped = await line.stop(...args);
          await closing.promise;
          return stopped;
        },
      },
    });
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    await begun(where, 1);
    const stop = say(here, where, "停下");
    await kept(where, "停下");
    const next = say(here, where, "改成发给小李");
    await kept(where, "停下", "改成发给小李");
    await Bun.sleep(300);
    closing.resolve();
    expect((await stop).kind).toBe("replied");
    await first;
    const sending = await begun(where, 2);
    expect(sending.text).toBe("改成发给小李");
    sending.finish();
    expect((await next).kind).toBe("replied");
  }, 20_000);

  test("没有什么可停的：照常交给员工，由它来答", async () => {
    const here = server();
    const where = await conversation();
    const only = say(here, where, "停");
    const answering = await begun(where, 1);
    expect(answering.text).toBe("停");
    answering.finish();
    expect((await only).kind).toBe("replied");
  }, 20_000);
});

describe("前一件还没做完，先回他一句", () => {
  const QUEUED = "收到，做完手上这件就做。";
  const QUEUED_OR_STOP = `${QUEUED}要都停下，就回「停下」。`;
  /** 聊天软件那一头先后收到的。 */
  const chat = () => {
    const told: string[] = [];
    const acknowledge = async (text: string) => told.push(text);
    return { told, acknowledge };
  };

  test("一句回一次；连发的几句只回一次；并进还在等的那一批的，也回一次", async () => {
    const here = server({ quietMs: 200 });
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);

    const { told, acknowledge } = chat();
    const second = say(here, where, "顺便发给老王", { acknowledge });
    await kept(where, "顺便发给老王");
    const beside = say(here, where, "抄送我", { acknowledge });
    await until(() => told.length > 0);
    // 又看过一次，还是忙着。
    await Bun.sleep(1_300);
    expect(told).toEqual([QUEUED_OR_STOP]);
    expect((await beside).kind).toBe("merged");

    const third = await say(here, where, "再抄送小李", { acknowledge });
    expect(third.kind).toBe("merged");
    expect(told).toEqual([QUEUED_OR_STOP, QUEUED_OR_STOP]);
    expect(turnsOf(where)).toHaveLength(1);

    checking.finish();
    await first;
    const sending = await begun(where, 2);
    expect(sending.text).toBe("顺便发给老王\n抄送我\n再抄送小李");
    sending.finish();
    expect((await second).kind).toBe("replied");
    expect(told).toHaveLength(2);
  }, 20_000);

  test("并进去了，可是没听到回音：再问一次，照样回他一次", async () => {
    let lost = false;
    const here = server({
      line: {
        gather: async (where, ids) => {
          const gathered = await line.gather(where, ids);
          if (gathered.into && !lost) {
            lost = true;
            throw new Error("the connection was lost");
          }
          return gathered;
        },
      },
    });
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = await waitsIn(here, where, "顺便发给老王");
    const { told, acknowledge } = chat();
    await say(here, where, "抄送我", { acknowledge });
    expect(lost).toBe(true);
    expect(told).toEqual([QUEUED_OR_STOP]);
    checking.finish();
    await first;
    (await begun(where, 2)).finish();
    await second.over;
  }, 20_000);

  test("活不等它；答复等它，不会落在答复后面", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const onItsWay = Promise.withResolvers<void>();
    let answered = false;
    const { over } = await waitsIn(here, where, "顺便发给老王", {
      acknowledge: () => onItsWay.promise,
    });
    const answer = over.finally(() => {
      answered = true;
    });
    checking.finish();
    await first;
    (await begun(where, 2)).finish();
    await until(async () =>
      (await states(where)).includes("顺便发给老王：sent"),
    );
    await Bun.sleep(100);
    expect(answered).toBe(false);
    onItsWay.resolve();
    expect((await answer).kind).toBe("replied");
  }, 20_000);

  test("这一句没发出去：照样等、照样做、照样答", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    let tried = 0;
    const { over } = await waitsIn(here, where, "顺便发给老王", {
      acknowledge: async () => {
        tried += 1;
        throw new Error("the chat app is away");
      },
    });
    await Bun.sleep(1_300);
    checking.finish();
    await first;
    (await begun(where, 2)).finish();
    expect((await over).kind).toBe("replied");
    expect(tried).toBe(1);
  }, 20_000);

  test("同一条又投递一次：不再回", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const { told, acknowledge } = chat();
    const externalId = randomUUID();
    const { over } = await waitsIn(here, where, "顺便发给老王", {
      acknowledge,
      externalId,
    });
    await until(() => told.length > 0);
    await say(here, where, "顺便发给老王", { acknowledge, externalId });
    expect(told).toEqual([QUEUED_OR_STOP]);
    checking.finish();
    await first;
    (await begun(where, 2)).finish();
    await over;
  }, 20_000);

  test("一时问不到前面有没有：不说还在忙", async () => {
    let asked = 0;
    const here = server({
      goingOn: async () => {
        asked += 1;
        if (asked === 1) throw new Error("the database is away");
        return false;
      },
    });
    const where = await conversation();
    const { told, acknowledge } = chat();
    const { over } = await waitsIn(here, where, "在吗", { acknowledge });
    (await begun(where, 1)).finish();
    expect((await over).kind).toBe("replied");
    expect(told).toEqual([]);
  }, 20_000);

  test("到了运行器那里才发现还忙着：也回一次", async () => {
    // 队里看不见前一件，运行器那里看得见。
    const here = server({ goingOn: async () => false });
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const { told, acknowledge } = chat();
    const second = say(here, where, "顺便发给老王", { acknowledge });
    await until(() => told.length > 0);
    await Bun.sleep(1_300);
    checking.finish();
    await first;
    (await begun(where, 2)).finish();
    expect((await second).kind).toBe("replied");
    expect(told).toEqual([QUEUED_OR_STOP]);
  }, 20_000);

  test("群里说「停下」不算叫停，就不这么教", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "统计报名人数", { audience: "im_group" });
    const counting = await begun(where, 1);
    const { told, acknowledge } = chat();
    const { over } = await waitsIn(here, where, "订一间会议室", {
      audience: "im_group",
      acknowledge,
    });
    counting.finish();
    await first;
    (await begun(where, 2)).finish();
    await over;
    expect(told).toEqual([QUEUED]);
  }, 20_000);

  test("一个会话里找得到几位员工的：教他带上名字，他中间找过别人也停得对", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const { told, acknowledge } = chat();
    const { over } = await waitsIn(here, where, "顺便发给老王", {
      acknowledge,
      called: "@甲熊",
    });
    await until(() => told.length > 0);
    expect(told).toEqual([`${QUEUED}要都停下，就回：@甲熊 停下`]);
    checking.finish();
    await first;
    (await begun(where, 2)).finish();
    await over;
  }, 20_000);

  test("照着回「停下」：都停，不再说排上了", async () => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    await begun(where, 1);
    const { told, acknowledge } = chat();
    const { over } = await waitsIn(here, where, "顺便发给老王", {
      acknowledge,
    });
    await until(() => told.length > 0);
    const stopped = await say(here, where, "停下", { acknowledge });
    expect(stopped.kind).toBe("replied");
    await first;
    expect((await over).kind).toBe("merged");
    expect(turnsOf(where)).toHaveLength(1);
    expect(told).toEqual([QUEUED_OR_STOP]);
  }, 20_000);
});

/** 排着的时候暂停过员工，回他的那一句。 */
const PAUSED =
  "你说完这句以后暂停过这位员工，所以没有开始。还要做的话，再说一遍就行。";

describe("等着的时候情况变了，轮到时重新看", () => {
  const waited = async (
    change: (where: Conversation) => Promise<unknown>,
    acknowledge?: (text: string) => Promise<unknown>,
  ) => {
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = await waitsIn(here, where, "顺便发给老王", {
      ...(acknowledge ? { acknowledge } : {}),
    });
    await change(where);
    checking.finish();
    await first;
    const answer = await second.over;
    await Bun.sleep(100);
    expect(turnsOf(where)).toHaveLength(1);
    expect(await queued(where)).toEqual([]);
    const row = (await inbox(where))[1];
    return { answer, state: row?.state, error: row?.error };
  };

  test("聊天软件断开了：不开工，也不从那里回", async () => {
    expect(
      await waited((where) =>
        as(() => store.removeBinding(alice, where.bindingIds.wecom)),
      ),
    ).toEqual({
      answer: { kind: "unbound" },
      state: "failed",
      error: "The source connection changed or was disconnected.",
    });
  }, 20_000);

  test("这段对话不让他进了：不开工", async () => {
    expect(
      await waited(async () => {
        allowed = false;
      }),
    ).toEqual({
      answer: { kind: "unbound" },
      state: "failed",
      error: "Conversation access has been revoked.",
    });
  }, 20_000);

  test("回过他「做完就做」的：进不去了也告诉他没有开始；聊天软件断开了的仍然不往那边发", async () => {
    const told = async () => {};
    const answers = [
      (
        await waited(async () => {
          allowed = false;
        }, told)
      ).answer,
    ];
    allowed = true;
    place.told = [];
    answers.push(
      (
        await waited(
          (where) =>
            as(() => store.removeBinding(alice, where.bindingIds.wecom)),
          told,
        )
      ).answer,
    );
    expect(answers).toEqual([
      expect.objectContaining({
        kind: "failed",
        message: "现在进不去这段对话，这句没有开始。",
      }),
      { kind: "unbound" },
    ]);
  }, 20_000);

  test("熊宝账号断开了：不开工，说清楚停在这里", async () => {
    const cut = new Set<string>();
    configureQueuedSignIn({ stoppedAtCut: async ({ key }) => cut.has(key) });
    const { answer, state } = await waited(async (where) => {
      const id = (await inbox(where))[1]?.id;
      if (id) cut.add(id);
    });
    expect(answer).toMatchObject({
      kind: "failed",
      message: QUEUED_CUT_REASON,
    });
    expect(state).toBe("failed");
  }, 20_000);

  test("断开前排着的那句不做，恢复以后又说的一句照做：不并在一起", async () => {
    const here = server();
    const where = await conversation();
    void say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const before = await waitsIn(here, where, "顺便发给老王");
    const [left] = (await queued(where)).filter(
      ({ text }) => text === "顺便发给老王",
    );
    await as(() => stopQueuedTurns(database, alice));
    configureQueuedSignIn({
      stoppedAtCut: async ({ key }) => key === left?.key,
    });
    const after = await waitsIn(here, where, "再查一下库存");
    checking.finish();
    expect(await before.over).toMatchObject({ message: QUEUED_CUT_REASON });
    const stock = await begun(where, 2);
    expect(stock.text).toBe("再查一下库存");
    stock.finish();
    await after.over;
    expect((await states(where)).slice(1)).toEqual([
      "顺便发给老王：failed",
      "再查一下库存：sent",
    ]);
  }, 20_000);

  for (const back of [true, false])
    test(`暂停过这位员工${back ? "，又恢复了" : "，还没恢复"}：不开工，告诉他再说一遍`, async () => {
      const { answer, state, error } = await waited(async () => {
        await presses("pause");
        if (back) await presses("resume");
      });
      expect(answer).toMatchObject({ kind: "failed", message: PAUSED });
      expect({ state, error }).toEqual({ state: "failed", error: PAUSED });
      if (!back) return presses("resume");
      // 恢复以后再说，前面还有一件也照样排、照样做：先前那次暂停不管它。
      place.told = [];
      const here = server();
      const where = await conversation();
      const first = say(here, where, "核对昨天的账单");
      const checking = await begun(where, 1);
      const second = await waitsIn(here, where, "顺便发给老王");
      checking.finish();
      await first;
      (await begun(where, 2)).finish();
      expect((await second.over).kind).toBe("replied");
    }, 20_000);

  test("暂停以前、恢复以后各说了两句：以前的不做、说一次；恢复以后的自己成一批，照做", async () => {
    const here = server();
    const where = await conversation();
    // 网页上交代的一件，暂停不掐断它，也还挡在前面。
    void inPage(where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const heard: string[] = [];
    const acknowledge = async (text: string) => void heard.push(text);
    const before = await waitsIn(here, where, "顺便发给老王", { acknowledge });
    await kept(where, "顺便发给老王");
    expect((await say(here, where, "抄送我")).kind).toBe("merged");
    await presses("pause");
    await presses("resume");
    const after = await waitsIn(here, where, "再查一下库存", { acknowledge });
    await kept(where, "顺便发给老王", "再查一下库存");
    expect((await say(here, where, "列个表")).kind).toBe("merged");
    checking.finish();
    expect(await before.over).toMatchObject({
      kind: "failed",
      message: PAUSED,
    });
    const next = await begun(where, 2);
    expect(next.text).toBe("再查一下库存\n列个表");
    next.finish();
    expect((await after.over).kind).toBe("replied");
    expect(heard).toHaveLength(2);
    expect(await states(where)).toEqual([
      "顺便发给老王：failed",
      "抄送我：failed",
      "再查一下库存：sent",
      "列个表：sent",
    ]);
    expect(await queued(where)).toEqual([]);
  }, 20_000);

  test("收到前一句的服务器崩了，暂停又恢复以后在另一台上再说一句：也照做", async () => {
    const where = await conversation();
    const left = await leftByCrash(where, "顺便发给老王");
    await presses("pause");
    await presses("resume");
    const here = server();
    const second = await waitsIn(here, where, "再查一下库存");
    await due(left);
    await sweep(here);
    expect(sent).toEqual([PAUSED]);
    const next = await begun(where, 1);
    expect(next.text).toBe("再查一下库存");
    next.finish();
    expect((await second.over).kind).toBe("replied");
    expect(await states(where)).toEqual([
      "顺便发给老王：failed",
      "再查一下库存：sent",
    ]);
  }, 20_000);

  test("是同事暂停了他自己的那一份：本人排着的照做", async () => {
    const bob = {
      id: `dl-bob-${suite}`,
      email: `dl-bob-${suite}@example.test`,
    };
    await runAsTenant(bob.id, () =>
      database.insert(users).values({ ...bob, name: "同事" }),
    );
    const here = server();
    const where = await conversation();
    const first = say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    const second = await waitsIn(here, where, "顺便发给老王");
    await presses("pause", bob);
    checking.finish();
    await first;
    (await begun(where, 2)).finish();
    expect((await second.over).kind).toBe("replied");
    await runAsTenant(bob.id, () =>
      database.delete(users).where(eq(users.id, bob.id)),
    );
  }, 20_000);
});

describe("从队列里接着做的那一边", () => {
  test("等满两个小时还没轮到：在原来的聊天软件里告诉他", async () => {
    const here = server();
    const where = await conversation();
    void say(here, where, "核对昨天的账单");
    const checking = await begun(where, 1);
    await kept(where);
    await leftByCrash(where, "顺便发给老王");
    await touch({
      runAt: sql`now()`,
      payload: sql`${workItems.payload} || ${JSON.stringify({
        waitingSince: Date.now() - WAIT_AT_MOST_MS - 1_000,
        askedAt: Date.now(),
      })}::text::jsonb`,
    });
    await sweep(here);
    expect(sent).toEqual([NEVER_FREE_REASON]);
    expect((await states(where))[1]).toBe("顺便发给老王：failed");
    expect(await queued(where)).toEqual([]);
    expect(checking.state).toBe("running");
  }, 20_000);

  const LEFT_UNDONE = expect.stringContaining("这件事没有做完");

  test("轮到时熊宝账号断开了：不开工，在原来的聊天软件里告诉他", async () => {
    const where = await conversation();
    const left = await leftByCrash(where, "顺便发给老王");
    configureQueuedSignIn({ stoppedAtCut: async ({ key }) => key === left });
    await due(left);
    const here = server();
    for (let nth = 0; nth < 3; nth += 1) await sweep(here);
    expect(sent).toEqual([QUEUED_CUT_REASON]);
    expect(turnsOf(where)).toEqual([]);
  }, 20_000);

  test("轮到以前暂停过又恢复了：不开工，在原来的聊天软件里告诉他", async () => {
    const where = await conversation();
    await leftByCrash(where, "顺便发给老王");
    const developer = { id: alice, email: DEV_ACTOR_EMAIL };
    await presses("pause", developer);
    await presses("resume", developer);
    await due();
    await sweep(server());
    expect(turnsOf(where)).toHaveLength(0);
    expect(sent).toEqual([PAUSED]);
    expect(await states(where)).toEqual(["顺便发给老王：failed"]);
    expect(await queued(where)).toEqual([]);
  }, 20_000);

  test("没做成：告诉他，不自己再做一遍，也不占着后面的", async () => {
    const here = server();
    const where = await conversation();
    await leftByCrash(where, UNDOABLE);
    await onPhone(here, where, "顺便发给老王");
    await due();
    await expect(sweep(here)).rejects.toThrow("the model is away");
    await here.router.sweep("delivery.outbound");
    expect(sent).toEqual([LEFT_UNDONE]);
    const swept = sweep(here);
    (await begun(where, 1)).finish();
    await swept;
    expect(await states(where)).toEqual([
      `${UNDOABLE}：failed`,
      "顺便发给老王：sent",
    ]);
  }, 20_000);

  test("拿在手里、还没开工就又崩了：说不准做到哪里，告诉他，不重做", async () => {
    const here = server();
    const where = await conversation();
    const left = await leftByCrash(where, "顺便发给老王");
    await as(() => line.take(left, GONE));
    await due();
    await sweep(here);
    expect(sent).toEqual([LEFT_UNDONE]);
    expect(await states(where)).toEqual(["顺便发给老王：unknown"]);
    expect(given).toEqual([]);
    expect(await queued(where)).toEqual([]);
  }, 20_000);

  test("停下来等他批准：记成等人，不算没做成", async () => {
    const here = server();
    const where = await conversation();
    await leftByCrash(where, NEEDS_APPROVAL);
    await due();
    await sweep(here);
    expect(await states(where)).toEqual([`${NEEDS_APPROVAL}：accepted`]);
    expect(sent).toEqual([]);
    expect(await queued(where)).toEqual([]);
  }, 20_000);

  test("群里说的，接着做时也当成群里说的", async () => {
    const here = server();
    const where = await conversation();
    await leftByCrash(where, "统计报名人数", "im_group");
    await due();
    const swept = sweep(here);
    (await begun(where, 1)).finish();
    await swept;
    expect(given.map(({ audience }) => audience)).toEqual(["im_group"]);
  }, 20_000);
});

test("停在等他批准的那件，后来又做了别的，再批准：结果照样回原来的聊天软件，还在等的另一件不跟着收尾", async () => {
  const here = server();
  const where = await conversation();
  const asked: string[] = [];
  for (const text of [`${NEEDS_APPROVAL}一`, `${NEEDS_APPROVAL}二`]) {
    const waiting = await say(here, where, text);
    expect(waiting.kind).toBe("waiting");
    asked.push((waiting as { inboxId: string }).inboxId);
  }
  const after = say(here, where, "再查下库存");
  (await begun(where, 1)).finish();
  expect((await after).kind).toBe("replied");

  await as(() =>
    here.router.notify(scopeOf(where), {
      id: randomUUID(),
      text: "款付好了",
      kind: "reply",
      turn: asked[0] ?? "",
    }),
  );
  await here.router.sweep("delivery.outbound");
  expect(sent).toEqual(["款付好了"]);
  expect(await states(where)).toEqual([
    `${NEEDS_APPROVAL}一：sent`,
    `${NEEDS_APPROVAL}二：accepted`,
    "再查下库存：sent",
  ]);
}, 20_000);
