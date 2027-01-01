import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { tasks, threads } from "../src/db/schema";
import { agents, channels, users } from "../src/db/schema/core";
import { deliveryInbox, deliveryOutbox } from "../src/db/schema/delivery";
import { workItems } from "../src/db/schema/work";
import { createDeliveryRouter } from "../src/delivery/router";
import { createDeliveryStore } from "../src/delivery/store";
import { runAsTenant } from "../src/tenant/context";
import { WAIT_AT_MOST_MS } from "../src/threads/one-at-a-time";
import { asPersonsMessage } from "../src/threads/unattended-card";
import { createWorkQueue } from "../src/work/queue";
import {
  conversationServer,
  type Workplace,
} from "./support/conversation-server";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 员工正在做本人从聊天软件里交代的事，他又发来一句：前一件接着做完，后来的等着，做完了接着做，等的时候又来的并成一批。
 * 等着的时候服务重启，也不丢、不做两遍。
 *
 * 真的库、收件箱、工作队列和运行器，接法和 `index.ts` 一样；假的只有员工（等测试放行才说完）和发消息的那一头。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createDeliveryStore(database);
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
/** 交代了这一句，那一轮就做不成。 */
const UNDOABLE = "这件做不成";
const stops: AbortController[] = [];
const sent: string[] = [];

/** 一台服务器收发消息的那一半。`kept`：在队列里留底的那一笔写不写得成。 */
function server({ kept = true } = {}) {
  const stop = new AbortController();
  stops.push(stop);
  const router = createDeliveryRouter({
    store: kept
      ? store
      : {
          ...store,
          parkInbox: async () => {
            throw new Error("the database is away");
          },
        },
    queue: createWorkQueue(database),
    owner: `dl-${randomUUID()}`,
    coalesce: { quietMs: 20, maxWaitMs: 200, maxMessages: 10 },
    authoriseScope: async () => true,
    scopeFor: async () => null,
    ownWork: async ({ threadId }) =>
      (await runner.ownWork(threadId)) !== undefined,
    stopWork: ({ threadId }) => runner.stop({ threadId }),
    runTurn: (input) => {
      if (input.text === UNDOABLE) throw new Error("the model is away");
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

/** 一段新的对话，连着一个企业微信账号。 */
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
    const binding = await store.bind({
      ...scope,
      transport: "wecom",
      realm: suite,
      identity,
      address: identity,
    });
    return { ...scope, identity, bindingId: binding.id };
  });
}
type Conversation = Awaited<ReturnType<typeof conversation>>;

const say = (
  { router, stop }: Server,
  { identity }: Conversation,
  text: string,
  audience?: "im_group",
) =>
  router.converse({
    transport: "wecom",
    realm: suite,
    identity,
    externalId: randomUUID(),
    text,
    signal: stop.signal,
    ...(audience ? { audience } : {}),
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
/** 在队列里留着底的那几项。 */
const queued = async (where: Conversation) => {
  const ids = (await inbox(where)).map(({ id }) => id);
  return as(() =>
    database
      .select()
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, "delivery.inbound"),
          inArray(workItems.key, ids),
          sql`${workItems.finishedAt} is null`,
        ),
      ),
  );
};
const kept = (where: Conversation) =>
  until(async () => (await queued(where)).length === 1);
const words = ({ threadId }: Conversation) =>
  as(() =>
    runner
      .getThreadMessages(threadId)
      .map(({ role, content }) => `${role}：${String(content ?? "")}`),
  );
/** 放回队列的那几条都到点了。 */
const due = () =>
  as(() =>
    database
      .update(workItems)
      .set({ runAt: sql`now()` })
      .where(eq(workItems.tenantId, alice)),
  );
/** 换了一台服务器：队列里到点的都做掉。 */
const sweep = async ({ router }: Server) => {
  await router.sweep("delivery.inbound");
  await router.sweep("delivery.outbound");
};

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
});
afterEach(async () => {
  setSystemTime();
  for (const stop of stops.splice(0)) stop.abort();
  for (const turn of place.told) turn.finish();
  // 断言没走到头的那一轮也收住，不留给下一个用例。
  await Bun.sleep(50);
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
  await kept(where);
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
  // 队列里留的底收掉了，没有人会再做一遍。
  expect(await queued(where)).toEqual([]);
  expect(turnsOf(where)).toHaveLength(2);
}, 20_000);

test("没有在做的事：马上开工，不多往队列里写", async () => {
  const here = server();
  const where = await conversation();
  const first = say(here, where, "在吗");
  (await begun(where, 1)).finish();
  expect((await first).kind).toBe("replied");
  const rows = await as(() =>
    database.select().from(workItems).where(eq(workItems.tenantId, alice)),
  );
  expect(
    rows.filter(
      ({ payload }) =>
        (payload as { threadId?: string }).threadId === where.threadId,
    ),
  ).toEqual([]);
});

test("等着的时候服务更新：交给队列，换上来的那台等前一件做完再做，并进来的一起，回复发回原处，只做一遍", async () => {
  const old = server();
  const where = await conversation();
  const first = say(old, where, "核对昨天的账单");
  const checking = await begun(where, 1);
  const second = say(old, where, "顺便发给老王");
  await kept(where);
  const third = say(old, where, "抄送我");
  expect((await third).kind).toBe("merged");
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

test("等着的时候进程崩了：租约到期，队列接着做；原来那个进程要是又活过来，不做第二遍", async () => {
  const old = server();
  const where = await conversation();
  const first = say(old, where, "核对昨天的账单");
  const checking = await begun(where, 1);
  const second = say(old, where, "顺便发给老王");
  await kept(where);
  const fresh = server();
  // 还有人续着租：谁也领不走。
  await sweep(fresh);
  expect(turnsOf(where)).toHaveLength(1);

  await as(() =>
    database
      .update(workItems)
      .set({ leaseUntil: sql`now() - interval '1 second'`, claimedBy: "gone" })
      .where(eq(workItems.tenantId, alice)),
  );
  // 前一件还在做：排到了也放回去，别人的消息不跟着等。
  await sweep(fresh);
  expect(turnsOf(where)).toHaveLength(1);
  const [item] = await queued(where);
  expect(item).toMatchObject({ claimedBy: null, attempts: 0 });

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

test("留底没写成，照样等、照样做", async () => {
  const here = server({ kept: false });
  const where = await conversation();
  const first = say(here, where, "核对昨天的账单");
  const checking = await begun(where, 1);
  const second = say(here, where, "顺便发给老王");
  await Bun.sleep(300);
  checking.finish();
  expect((await first).kind).toBe("replied");
  (await begun(where, 2)).finish();
  expect((await second).kind).toBe("replied");
}, 20_000);

test("留底没写成、服务又要停了：说没成，由来的那一头请他再发一次，不悄悄丢", async () => {
  const here = server({ kept: false });
  const where = await conversation();
  void say(here, where, "核对昨天的账单");
  await begun(where, 1);
  const second = say(here, where, "顺便发给老王").then(
    ({ kind }) => kind,
    () => "told",
  );
  await Bun.sleep(300);
  here.stop.abort();
  expect(await second).toBe("told");
}, 20_000);

test("一直轮不到的：不等了，告诉本人没有开始", async () => {
  const here = server();
  const where = await conversation();
  void say(here, where, "核对昨天的账单");
  const checking = await begun(where, 1);
  const second = say(here, where, "顺便发给老王");
  await kept(where);
  setSystemTime(new Date(Date.now() + WAIT_AT_MOST_MS + 1_000));
  expect(await second).toMatchObject({
    kind: "failed",
    message: expect.stringContaining("这次没有开始"),
  });
  expect(checking.state).toBe("running");
  expect(await queued(where)).toEqual([]);
}, 20_000);

test("只说了「停下」的一句不排队：在做的马上停，说过的话都在", async () => {
  const here = server();
  const where = await conversation();
  const first = say(here, where, "核对昨天的账单");
  const checking = await begun(where, 1);
  const second = say(here, where, "停下！");
  const answering = await begun(where, 2);
  expect(checking.state).toBe("aborted");
  await first;
  answering.finish();
  expect((await second).kind).toBe("replied");
  expect(await words(where)).toEqual([
    "user：核对昨天的账单",
    "assistant：好的，",
    "user：停下！",
    "assistant：好的，停下！做完了",
  ]);
  // 话里提到停，不是叫它停。
  const third = say(here, where, "统计停车费");
  const counting = await begun(where, 3);
  const fourth = say(here, where, "停车场的也算上");
  await kept(where);
  expect(counting.state).toBe("running");
  counting.finish();
  await third;
  (await begun(where, 4)).finish();
  expect((await fourth).kind).toBe("replied");
}, 20_000);

test("群里的几条 @ 各是各的事：一件一件做，不并", async () => {
  const here = server();
  const where = await conversation();
  const asked = ["统计报名人数", "订一间会议室", "把通知发出去"];
  const done = [];
  for (const [nth, text] of asked.entries()) {
    done.push(say(here, where, text, "im_group"));
    if (nth === 0) await begun(where, 1);
    else await until(async () => (await queued(where)).length === nth);
  }
  expect(turnsOf(where)).toHaveLength(1);
  for (const nth of [1, 2, 3]) (await begun(where, nth)).finish();
  for (const one of done) expect((await one).kind).toBe("replied");
  expect(turnsOf(where).map(({ text }) => text)).toEqual(asked);
}, 20_000);

test("短信和手机 App 来的也一样：前一件还在做就放回队列，先来的先做", async () => {
  const here = server();
  const where = await conversation();
  const text = (said: string) =>
    as(() => here.router.receiveNative(where, said, randomUUID()));
  const first = say(here, where, "核对昨天的账单");
  const checking = await begun(where, 1);
  await text("顺便发给老王");
  await sweep(here);
  expect(checking.state).toBe("running");
  checking.finish();
  expect((await first).kind).toBe("replied");
  // 对话空了，先来的那条还没到再看一次的时候：后来的不抢在它前面。
  await text("抄送我");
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

test("没做成的一条不再试，也不占着后面的", async () => {
  const here = server();
  const where = await conversation();
  for (const text of [UNDOABLE, "顺便发给老王"])
    await as(() => here.router.receiveNative(where, text, randomUUID()));
  await expect(sweep(here)).rejects.toThrow("the model is away");
  const swept = sweep(here);
  (await begun(where, 1)).finish();
  await swept;
  expect(await states(where)).toEqual([
    `${UNDOABLE}：failed`,
    "顺便发给老王：sent",
  ]);
}, 20_000);
