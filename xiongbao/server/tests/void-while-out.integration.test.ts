import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq, inArray, like } from "drizzle-orm";
import { createHandoffRunner } from "../src/agents/handoff-runner";
import {
  BotPausedError,
  checkRunningTurnsForTests,
  configureBotLifecycle,
  createBotLifecycleStore,
  guardBotTurn,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createWakeUpRunner, WAKE_UP_KIND } from "../src/agents/wake-up";
import {
  CHANNEL_DISPATCH_KIND,
  createChannelDispatch,
} from "../src/channels/dispatch";
import {
  createGroupConversations,
  createGroupStore,
} from "../src/channels/group";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  channels,
  groupMessages,
  intelligenceChannelMappings,
  revokedAccess,
  tasks,
  usageCounters,
  users,
  workItems,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { createResponsibilityEngine } from "../src/responsibilities/engine";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost, isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_IN_GROUP, VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * 停用期间，领活的那一圈照常转：停用前排着的活在这时就被领走，等不到恢复那一刻（`tenant/void-waiting.ts`）。
 * 这样了结的也要写明是作废、没开始的退回次数，和恢复时才作废的看起来一样。
 * 真的：数据库、队列、看板、额度、停用和恢复。假的：模型。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const prefix = `out-${randomUUID()}`;
const board = createTaskProjector(
  database,
  undefined,
  createQuotaService(database),
);
const queue = createWorkQueue(database);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const identity = createThreadIdentity("test-deployment");
const channelStore = createChannelStore(database, profiles, identity);
const people: string[] = [];
const bots: string[] = [];
const rooms: string[] = [];
const ran: { user: string; bot: string }[] = [];
const said: { user: string; text: string }[] = [];
const announced: { channelId: string; memberIds: readonly string[] }[] = [];
/** 外部员工是谁招的。 */
const hirers = new Map<string, string>();
type Moment = (user: string, bot: string) => Promise<void>;
/** 这一轮进门以前，和开始以后、回答以前，要发生的事。 */
let ahead: Moment = async () => {};
let during: Moment = async () => {};
/** 巡查还没转到：停用又恢复，正在答的这一轮没察觉。 */
let unnoticed = false;
let answer = "做完了";

const stop = (id: string) => suspendTenant(database, id, { id: "boss" });
const back = (id: string) => restoreTenant(database, id);

/** 真的一轮进门先过这道关，中途停用会被它打断（`routines/run-turn.ts`）。 */
const turn = async (input: { ownerUserId: string; agentId: string }) => {
  await ahead(input.ownerUserId, input.agentId);
  const signal = await guardBotTurn(input);
  ran.push({ user: input.ownerUserId, bot: input.agentId });
  await during(input.ownerUserId, input.agentId);
  if (!unnoticed) await checkRunningTurnsForTests();
  signal.throwIfAborted();
  return { replyText: answer };
};

const dispatch = createChannelDispatch({
  queue,
  owner: `${prefix}-dispatch`,
  board,
  channel: async (actor, id) => ({
    id,
    threadId: `${id}-thread`,
    agentIds: [`${actor.id}-bot`],
  }),
  // 和 index.ts 一样：停着的人没有员工可用。
  bot: async (actor, id) =>
    (await isAccessRevoked(database, actor.id)) ? null : { id, name: "小赵" },
  actorFor: async (id) => ({ id, role: "user" }),
  runTurn: turn,
  activity: async ({ actor, text }) => {
    said.push({ user: actor.id, text });
  },
});

const groups = createGroupConversations({
  store: createGroupStore(database, () => identity.mint()),
  queue,
  owner: `${prefix}-group`,
  roster: async (ownerUserId, channelId) => {
    const actor: AgentActor = { id: ownerUserId, role: "user" };
    const channel = await channelStore.get(actor, channelId);
    if (!channel || channel.agentIds.length < 2) return null;
    const found = [];
    for (const id of channel.agentIds) {
      const profile = await profiles.get(actor, id);
      const hiredBy = hirers.get(id);
      if (profile)
        found.push({ id, name: profile.name, ...(hiredBy ? { hiredBy } : {}) });
    }
    return found;
  },
  runTurn: turn,
  caps: { maxDepth: 1, maxPerRun: 1 },
  mayAddress: async () => true,
  auditStore: { insert: async () => {} },
  createChannel: async (ownerUserId, agentIds, options) => {
    const channel = await channelStore.create(
      { id: ownerUserId, role: "user" },
      agentIds,
      options,
    );
    rooms.push(channel.id);
    return channel;
  },
  progressEveryMs: 0,
  board,
  announce: async ({ channelId, memberIds }) => {
    announced.push({ channelId, memberIds });
  },
});

/** 两圈都转到没活为止。 */
const loop = () =>
  asPlatform(async () => {
    while ((await dispatch.sweep()) || (await groups.sweep())) {}
  });

/** 查停用名单的那一下出不出错。 */
let reading = async () => {};
beforeAll(() =>
  configureBotLifecycle({
    database,
    accessRevokedOf: async (userId, since) => {
      await reading();
      return accessLost(database, userId, since);
    },
  }),
);
afterEach(() => {
  ahead = async () => {};
  during = async () => {};
  reading = async () => {};
  unnoticed = false;
  answer = "做完了";
});
afterAll(async () => {
  resetBotLifecycleForTests();
  await asPlatform(async () => {
    for (const id of people) {
      await database.delete(workItems).where(eq(workItems.tenantId, id));
      await database.delete(tasks).where(eq(tasks.tenantId, id));
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, `${id}@example.test`));
    }
    for (const id of rooms) {
      await database
        .delete(intelligenceChannelMappings)
        .where(eq(intelligenceChannelMappings.channelId, id));
      await database.delete(channels).where(eq(channels.id, id));
    }
    await database
      .delete(agentProfiles)
      .where(inArray(agentProfiles.agentId, bots));
    await database.delete(agents).where(inArray(agents.id, bots));
    await database.delete(users).where(inArray(users.id, people));
  });
  await database.$client.end({ timeout: 5 });
});

async function person() {
  const id = `${prefix}-${people.length}`;
  people.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
  );
  await runAsTenant(id, () =>
    database.insert(agents).values({
      id: `${id}-bot`,
      name: "小赵",
      type: "built_in",
      configuration: {},
    }),
  );
  bots.push(`${id}-bot`);
  return id;
}

/** 本月还记着几次。 */
const counted = async (id: string) => {
  const [row] = await runAsTenant(id, () =>
    database
      .select({ value: usageCounters.value })
      .from(usageCounters)
      .where(
        and(eq(usageCounters.tenantId, id), eq(usageCounters.metric, "tasks")),
      ),
  );
  return Number(row?.value ?? 0);
};
const cards = (id: string) =>
  runAsTenant(id, () =>
    database
      .select({ status: tasks.status, lastError: tasks.lastError })
      .from(tasks)
      .where(eq(tasks.tenantId, id)),
  );
const queued = async (id: string, kind: string) =>
  runAsTenant(id, () =>
    database
      .select({ finishedAt: workItems.finishedAt, why: workItems.lastError })
      .from(workItems)
      .where(and(eq(workItems.tenantId, id), eq(workItems.kind, kind))),
  );
const voidCard = { status: "failed" as const, lastError: VOIDED_REASON };
const voidItem = { finishedAt: expect.any(Date), why: VOIDED_REASON };

describe("从对话里派的活", () => {
  const submit = (id: string) =>
    runAsTenant(id, () =>
      dispatch.submit({ id, role: "user" }, `channel-${id}`, {
        id: randomUUID(),
        agentId: `${id}-bot`,
        text: "查一下订单",
      }),
    );

  test("停用期间被领走：卡上写着作废，次数退回，恢复以后不补做；别人的照做", async () => {
    const id = await person();
    const other = await person();
    await submit(id);
    await submit(other);
    expect(await counted(id)).toBe(1);
    await stop(id);
    await loop();
    // 还停着就已经写明白了。
    expect(await cards(id)).toEqual([voidCard]);
    expect(await queued(id, CHANNEL_DISPATCH_KIND)).toEqual([voidItem]);
    expect(await counted(id)).toBe(0);
    await back(id);
    await loop();
    expect(await cards(id)).toEqual([voidCard]);
    expect(await counted(id)).toBe(0);
    expect(ran.filter(({ user }) => user === id)).toEqual([]);

    expect(await cards(other)).toEqual([
      { status: "awaiting_review", lastError: null },
    ]);
    expect(await counted(other)).toBe(1);

    // 重新交代的算新的一次，照做。
    await submit(id);
    await loop();
    expect(await counted(id)).toBe(1);
    expect(ran.filter(({ user }) => user === id)).toHaveLength(1);
  }, 30_000);

  test("停用时已经领在手里、还没开工，恢复抢在前面：只退一次", async () => {
    const id = await person();
    await submit(id);
    await submit(id);
    expect(await counted(id)).toBe(2);
    await stop(id);
    let restored = false;
    // 领到以后、开工以前，人回来了：恢复那一刻已经替它收了尾。
    const late = createChannelDispatch({
      queue: {
        ...queue,
        claim: async (input) => {
          const items = await queue.claim(input);
          if (!restored) {
            restored = true;
            await back(id);
          }
          return items;
        },
      },
      owner: `${prefix}-late`,
      board,
      channel: async (_actor, channelId) => ({
        id: channelId,
        threadId: `${channelId}-thread`,
        agentIds: [`${id}-bot`],
      }),
      bot: async (_actor, botId) => ({ id: botId, name: "小赵" }),
      actorFor: async (userId) => ({ id: userId, role: "user" }),
      runTurn: turn,
    });
    await asPlatform(async () => {
      while (await late.sweep()) {}
    });
    expect(await cards(id)).toEqual([voidCard, voidCard]);
    expect(await queued(id, CHANNEL_DISPATCH_KIND)).toEqual([
      voidItem,
      voidItem,
    ]);
    expect(await counted(id)).toBe(0);
    expect(ran.filter(({ user }) => user === id)).toEqual([]);
  }, 30_000);

  test("做到一半停用：写明作废，开始过的照算一次", async () => {
    const id = await person();
    await submit(id);
    during = async (user) => {
      if (user === id) await stop(id);
    };
    await loop();
    expect(await cards(id)).toEqual([voidCard]);
    expect(await queued(id, CHANNEL_DISPATCH_KIND)).toEqual([voidItem]);
    expect(await counted(id)).toBe(1);
    await back(id);
    expect(await cards(id)).toEqual([voidCard]);
    expect(await counted(id)).toBe(1);
  }, 30_000);

  test("领到以后、进门以前停用：没开工，次数退回", async () => {
    const id = await person();
    await submit(id);
    ahead = async (user) => {
      if (user === id) await stop(id);
    };
    await loop();
    expect(ran.filter(({ user }) => user === id)).toEqual([]);
    expect(await cards(id)).toEqual([voidCard]);
    expect(await counted(id)).toBe(0);
    // 对话列表里的这一句别人也可能看得到：不说是谁的账号停用过。
    const [line] = said.filter(({ user }) => user === id);
    expect(line?.text).toContain(VOIDED_IN_GROUP);
  }, 30_000);

  test("停用期间领走时，停用名单头一下没读出来：再读一次，照样写明作废", async () => {
    const id = await person();
    await submit(id);
    await stop(id);
    let failed = false;
    reading = async () => {
      if (failed) return;
      failed = true;
      throw new Error("连接断了一下");
    };
    await loop();
    expect(failed).toBe(true);
    expect(await cards(id)).toEqual([voidCard]);
    expect(await counted(id)).toBe(0);
  }, 30_000);

  test("本人只是把员工暂停了：不说成作废", async () => {
    const id = await person();
    await submit(id);
    const store = createBotLifecycleStore(database);
    await runAsTenant(id, () => store.pause(id, `${id}-bot`));
    await loop();
    const [card] = await cards(id);
    expect(card?.status).toBe("failed");
    expect(card?.lastError).not.toBe(VOIDED_REASON);
    const [item] = await queued(id, CHANNEL_DISPATCH_KIND);
    expect(item?.why).not.toBe(VOIDED_REASON);
  }, 30_000);
});

describe("群里的一轮", () => {
  /** 共用的群，停用的人看不到；自己拉几位员工的对话，停用了也还看得到。 */
  async function room(shared = true) {
    const id = await person();
    const actor: AgentActor = { id, role: "user" };
    const both: string[] = [];
    await runAsTenant(id, async () => {
      for (const name of ["Ada", "Grace"]) {
        const profile = await profiles.create(actor, {
          name,
          title: "员工",
          roleDescription: "回答简短。",
          visibility: "private",
        });
        bots.push(profile.id);
        both.push(profile.id);
      }
    });
    const channel = await runAsTenant(id, () =>
      shared
        ? groups.create(id, { agentIds: both })
        : channelStore.create(actor, both),
    );
    if (!shared) rooms.push(channel.id);
    const ask = async (text = "@Ada @Grace 查一下") => {
      const key = `${prefix}-${randomUUID()}`;
      await runAsTenant(id, () =>
        groups.send(id, channel.id, { id: key, text }),
      );
      return key;
    };
    // 停着的人看不到共用的群，群里别的人看得到：按平台读。
    const lines = async (key: string) => {
      const rows = await asPlatform(() =>
        database
          .select({
            agentId: groupMessages.agentId,
            status: groupMessages.status,
            text: groupMessages.text,
          })
          .from(groupMessages)
          .where(like(groupMessages.id, `${key}:%`)),
      );
      return both.map((agentId) => rows.find((row) => row.agentId === agentId));
    };
    return { id, channelId: channel.id, both, ask, lines };
  }
  const notDone = (agentId: string | undefined) => ({
    agentId: agentId ?? null,
    status: "failed" as const,
    text: VOIDED_IN_GROUP,
  });

  test.each([
    ["共用的群", true],
    ["自己拉几位员工的对话", false],
  ])(
    "%s，停用期间被领走：每位员工各有一句话，不说是谁停了；恢复以后不多说一遍，也不补做",
    async (_name, shared) => {
      const { id, both, ask, lines } = await room(shared);
      const key = await ask();
      await stop(id);
      await loop();
      expect(await lines(key)).toEqual(both.map(notDone));
      expect(await queued(id, "group.turn")).toEqual([voidItem]);
      await back(id);
      await loop();
      expect(await lines(key)).toEqual(both.map(notDone));
      expect(await counted(id)).toBe(0);
      expect(ran.filter(({ user }) => user === id)).toEqual([]);
    },
    30_000,
  );

  test.each([
    ["共用的群", true],
    ["自己拉几位员工的对话", false],
  ])(
    "%s，前一位正答着，人停用了：前一位和没轮到的那位都说没接着做，卡上写着作废",
    async (_name, shared) => {
      const { id, both, ask, lines } = await room(shared);
      const key = await ask();
      during = async (user) => {
        if (user === id) await stop(id);
      };
      await loop();
      expect(await lines(key)).toEqual(both.map(notDone));
      expect(await cards(id)).toEqual([voidCard]);
      expect(await queued(id, "group.turn")).toEqual([voidItem]);
      await back(id);
      await loop();
      expect(await lines(key)).toEqual(both.map(notDone));
      expect(ran.filter(({ user }) => user === id)).toHaveLength(1);
    },
    30_000,
  );

  test("前一位已经答完，才停用：答过的留着，算过的照算，没轮到的说没接着做", async () => {
    const { id, both, ask, lines } = await room();
    const key = await ask();
    // 第一位的话已经存下，轮到第二位的时候停用。
    during = async (user, bot) => {
      if (user === id && bot === both[1]) await stop(id);
    };
    await loop();
    expect(await lines(key)).toEqual([
      { agentId: both[0], status: "completed", text: "做完了" },
      notDone(both[1]),
    ]);
    expect(
      (await cards(id)).toSorted((a, b) => a.status.localeCompare(b.status)),
    ).toEqual([{ status: "awaiting_review", lastError: null }, voidCard]);
    expect(await counted(id)).toBe(2);
  }, 30_000);

  test("开了卡、进门以前停用：没开工的这一位退回次数", async () => {
    const { id, both, ask, lines } = await room();
    const key = await ask();
    ahead = async (user) => {
      if (user === id) await stop(id);
    };
    await loop();
    expect(ran.filter(({ user }) => user === id)).toEqual([]);
    expect(await lines(key)).toEqual(both.map(notDone));
    expect(await cards(id)).toEqual([voidCard]);
    expect(await counted(id)).toBe(0);
  }, 30_000);

  test("答着的时候停用又恢复，这一轮没察觉：答的话不算数，不转给别的员工，卡不翻回来", async () => {
    const { id, both, ask, lines } = await room(false);
    const key = await ask("@Ada 查一下");
    unnoticed = true;
    answer = "@Grace 请核对";
    during = async (user) => {
      if (user !== id) return;
      await stop(id);
      await back(id);
    };
    await loop();
    during = async () => {};
    await loop();
    expect(ran.filter(({ user }) => user === id)).toEqual([
      { user: id, bot: both[0] ?? "" },
    ]);
    expect((await lines(key))[0]).toEqual(notDone(both[0]));
    expect(await cards(id)).toEqual([voidCard]);
    expect(await counted(id)).toBe(1);
  }, 30_000);

  test("等着本人办一件事的一轮，停用以后被接着做：群里只说没接着做，不说谁的账号停用过", async () => {
    const { id, both, ask, lines } = await room(false);
    const key = await ask("@Ada 查一下");
    const waitId = randomUUID();
    during = async () => {
      throw new HeadlessToolSuspension("等你到电脑前", {
        kind: "computer",
        waitId,
      });
    };
    await loop();
    expect((await lines(key))[0]).toMatchObject({ status: "waiting" });
    during = async () => {};
    await stop(id);
    await expect(
      runAsTenant(id, () =>
        groups.continueWaiting(waitId, () =>
          turn({ ownerUserId: id, agentId: both[0] ?? "" }),
        ),
      ),
    ).rejects.toThrow(BotPausedError);
    expect((await lines(key))[0]).toEqual(notDone(both[0]));
  }, 30_000);

  test("作废的话写进共用的群，群里别的人收到重读的通知；同事招的外部员工，它的卡也收尾", async () => {
    const { id, both, channelId, ask, lines } = await room();
    const colleague = await person();
    await runAsTenant(id, () =>
      groups.addMember(id, channelId, { email: `${colleague}@example.test` }),
    );
    hirers.set(both[0] ?? "", colleague);
    const key = await ask();
    ahead = async (user) => {
      if (user === id) await stop(id);
    };
    await loop();
    expect(await lines(key)).toEqual(both.map(notDone));
    expect(
      announced.filter((event) => event.channelId === channelId).at(-1)
        ?.memberIds,
    ).toEqual([colleague]);
    expect((await cards(colleague)).map(({ status }) => status)).toEqual([
      "failed",
    ]);
  }, 30_000);

  test("停用名单只读得出一次：轮到这一位时读到了停用，就按作废收尾", async () => {
    const { id, both, ask, lines } = await room();
    const key = await ask();
    await stop(id);
    let reads = 0;
    reading = async () => {
      reads += 1;
      if (reads > 1) throw new Error("连接断了");
    };
    await loop();
    expect(await lines(key)).toEqual(both.map(notDone));
    expect(await queued(id, "group.turn")).toEqual([voidItem]);
  }, 30_000);
});

describe("没人在场的几种：停用时写作废，暂停时还写暂停", () => {
  const item = (
    id: string,
    kind: string,
    payload: Record<string, unknown>,
  ) => ({
    kind,
    key: `${kind}:${id}`,
    tenantId: id,
    payload,
    attempts: 1,
    createdAt: new Date(),
  });
  type Item = ReturnType<typeof item>;
  /** 只有这一件的队列，记下它怎么了结的。 */
  const holding = (only: Item) => {
    const finished: (string | null | undefined)[] = [];
    return {
      finished,
      queue: {
        ...queue,
        claim: async () => (finished.length ? [] : [only]),
        renew: async () => true,
        finish: async ({ reason }: { reason?: string | null }) => {
          finished.push(reason);
          return true;
        },
      },
    };
  };
  const outcomes = {
    转交: async (id: string) => {
      const work = item(id, "bot.message", {
        fromBotId: "first",
        toBotId: `${id}-bot`,
        actorId: id,
        threadId: "thread",
        runId: "run",
        depth: 1,
        task: "核对发票",
      });
      const held = holding(work);
      const trail: Record<string, unknown>[] = [];
      const runner = createHandoffRunner({
        queue: held.queue,
        owner: prefix,
        sign: () => "signed",
        auditStore: {
          insert: async (event) => {
            trail.push(event.payload as Record<string, unknown>);
          },
        },
        delivery: { deliver: () => Promise.reject(new Error("送出去了")) },
      });
      await asPlatform(() => runner.sweep());
      expect(trail).toHaveLength(1);
      expect(held.finished).toHaveLength(1);
      return {
        why: String(trail[0]?.reason).replace("not delivered: ", ""),
        item: held.finished[0],
      };
    },
    自己约的跟进: async (id: string) => {
      const held = holding(
        item(id, WAKE_UP_KIND, {
          ownerUserId: id,
          agentId: `${id}-bot`,
          reason: "过会儿再看",
          dueAt: new Date().toISOString(),
          scheduledAt: new Date().toISOString(),
        }),
      );
      const settled: { status: string; detail?: string }[] = [];
      const runner = createWakeUpRunner({
        queue: held.queue,
        owner: prefix,
        store: {
          settle: async (_key: string, outcome: (typeof settled)[number]) => {
            settled.push(outcome);
          },
        } as never,
        actorFor: async () => ({ id, role: "user" }),
        channels: {
          get: async () => null,
          // 和真的一样：停着的人找不到自己的对话。
          direct: async () => {
            if (await isAccessRevoked(database, id))
              throw new Error("Channel not found.");
            return { id: "channel", threadId: "thread" } as never;
          },
          recordActivity: async () => {},
        },
        runTurn: turn,
      });
      await asPlatform(() => runner.sweep());
      expect(settled).toHaveLength(1);
      expect(settled[0]?.status).toBe("skipped");
      return { why: settled[0]?.detail };
    },
    目标: async (id: string) => {
      const held = holding(item(id, "responsibility.run", { runId: "run" }));
      const settled: { status: string; error?: string }[] = [];
      const engine = createResponsibilityEngine({
        queue: held.queue,
        store: {
          beginRun: async () => ({
            runId: "run",
            ownerUserId: id,
            tenantId: id,
            agentId: `${id}-bot`,
          }),
          settleRun: async (_id: string, outcome: (typeof settled)[number]) => {
            settled.push(outcome);
          },
        } as never,
        accessRevokedOf: (userId, since) => accessLost(database, userId, since),
        runTurn: () => Promise.reject(new Error("跑起来了")),
      });
      await asPlatform(() => engine.dispatch({ owner: prefix }));
      expect(settled).toHaveLength(1);
      expect(settled[0]?.status).toBe("skipped");
      return { why: settled[0]?.error };
    },
  };
  test("自己约的跟进，做到一半停用：写作废，不写成失败", async () => {
    const id = await person();
    const settled: { status: string; detail?: string }[] = [];
    const runner = createWakeUpRunner({
      queue: holding(
        item(id, WAKE_UP_KIND, {
          ownerUserId: id,
          agentId: `${id}-bot`,
          reason: "过会儿再看",
          dueAt: new Date().toISOString(),
          scheduledAt: new Date().toISOString(),
        }),
      ).queue,
      owner: prefix,
      store: {
        settle: async (_key: string, outcome: (typeof settled)[number]) => {
          settled.push(outcome);
        },
      } as never,
      actorFor: async () => ({ id, role: "user" }),
      channels: {
        get: async () => null,
        direct: async () => ({ id: "channel", threadId: "thread" }) as never,
        recordActivity: async () => {},
      },
      runTurn: async () => {
        await stop(id);
        throw new Error("The headless turn was cancelled.");
      },
    });
    await asPlatform(() => runner.sweep());
    expect(settled).toMatchObject([
      { status: "skipped", detail: VOIDED_REASON },
    ]);
  }, 30_000);

  test("转交，最后一次做到一半停用又马上恢复：写作废，不再叫交办的员工跑一轮去说没做成", async () => {
    const id = await person();
    const held = holding(
      item(id, "bot.message", {
        fromBotId: "first",
        toBotId: `${id}-bot`,
        actorId: id,
        threadId: "thread",
        runId: "run",
        depth: 1,
        task: "核对发票",
      }),
    );
    const offered: string[] = [];
    const runner = createHandoffRunner({
      queue: {
        ...held.queue,
        offer: async ({ key }) => {
          offered.push(key);
          return "queued";
        },
      },
      owner: prefix,
      sign: () => "signed",
      auditStore: { insert: async () => {} },
      maxAttempts: 1,
      delivery: {
        deliver: async () => {
          await stop(id);
          await back(id);
          throw new Error("The headless turn was cancelled.");
        },
      },
    });
    await asPlatform(() => runner.sweep());
    expect({ offered, finished: held.finished }).toEqual({
      offered: [],
      finished: [VOIDED_REASON],
    });
  }, 30_000);

  for (const [name, sweep] of Object.entries(outcomes))
    test(name, async () => {
      const id = await person();
      const store = createBotLifecycleStore(database);
      await runAsTenant(id, () => store.pause(id, `${id}-bot`));
      expect((await sweep(id)).why).toBe(
        "The Bot is paused, so it did not run.",
      );
      // 暂停着的员工，人又停用了：这件是作废，不是「等你恢复员工」。
      await stop(id);
      expect(await sweep(id)).toMatchObject({ why: VOIDED_REASON });
      await runAsTenant(id, () => store.resume(id, `${id}-bot`));
      const voided = await sweep(id);
      expect(voided.why).toBe(VOIDED_REASON);
      if ("item" in voided) expect(voided.item).toBe(VOIDED_REASON);
    }, 30_000);
});
