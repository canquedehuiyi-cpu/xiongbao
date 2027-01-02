/**
 * 熊宝账号断开的人请同事的员工做、还等着同事那台电脑的：不做了。电脑和排的队都是同事的，要不在断开时收回，同事的电脑一连上
 * 就照做，账号恢复以后才连上的也一样。凭原来的登录请的照做。
 *
 * 真的：数据库、断开、设备的队列和通道、外部员工的队列。假的：电脑，叫它做什么都说做了。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Message } from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { createDroppedTurnNotices } from "../src/agents/acp/account-cut";
import { createAcpTurnStore } from "../src/agents/acp/turns";
import { computerActionOrigin } from "../src/computer/action-identity";
import { groupBotThreads, threads } from "../src/db/schema";
import { endAskedElsewhere } from "../src/devices/asked-elsewhere";
import { createDeviceChannel } from "../src/devices/channel";
import {
  ACTION_CUT,
  ASKED_ACTION_CUT,
  createDeviceQueue,
} from "../src/devices/queue";
import {
  createQueuedResultNotices,
  createThreadResultPoster,
} from "../src/devices/queued-results";
import { runAsTenant } from "../src/tenant/context";
import { type SignedInWith, withWorkSignIn } from "../src/tenant/sign-in-frame";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import {
  database,
  type Person,
  person,
  setUp,
  tearDown,
} from "./support/account-cut-world";

beforeAll(() => setUp());
afterAll(tearDown);

const queue = createDeviceQueue(database);
const runner = new PostgresAgentRunner(database);
const turns = createAcpTurnStore(database);

/** 同事 `owner` 的电脑，现在没开；`asker` 用他的员工，和这位员工说话的对话是 `asker` 自己的。 */
async function away(
  asker: Person,
  owner: Person,
  /** 问过断没断以后、排进去以前，先等它。 */
  beforeQueueing?: () => Promise<void>,
) {
  const target = { tenantId: owner.id, deviceId: `laptop-${randomUUID()}` };
  const threadId = randomUUID();
  await runAsTenant(asker.id, () =>
    database.insert(threads).values({
      id: threadId,
      tenantId: asker.id,
      agentId: owner.bot,
      messagesSnapshot: [{ id: randomUUID(), role: "user", content: "跑一下" }],
    }),
  );
  const results = createQueuedResultNotices({
    queue,
    post: createThreadResultPoster({ database, runner }),
  });
  const channel = createDeviceChannel({
    queue: {
      ...queue,
      enqueue: async (...item) => {
        await beforeQueueing?.();
        return queue.enqueue(...item);
      },
    },
    afterFlush: (which) => results.announce(which),
  });
  const ran: string[] = [];
  let connection = "";
  return {
    target,
    ran,
    /** `until`：这一轮已经收下了，做到这一步以前等着的。 */
    ask: (
      command: string,
      via: SignedInWith,
      actorId = asker.id,
      until?: Promise<void>,
      key?: string,
    ) =>
      withWorkSignIn(actorId, via, async () => {
        await until;
        return computerActionOrigin.run(
          { botId: owner.bot, actorId, threadId },
          () => channel.dispatch(target, "exec", { command }, undefined, key),
        );
      }),
    /** 电脑开了：排着的都发给它，做完、说完才答。 */
    open: async () => {
      connection = channel.attach(target, {
        send(raw) {
          const { id, type, payload } = JSON.parse(raw);
          if (type !== "action") return;
          ran.push(payload.command);
          queueMicrotask(() =>
            channel.settle(target, {
              id,
              ok: true,
              output: { exitCode: 0, stdout: "做了" },
            }),
          );
        },
      });
      await channel.flush(target);
      for (let i = 0; i < 100 && (await queue.pending(target)) > 0; i += 1)
        await Bun.sleep(20);
      await results.announce(target);
    },
    /** 电脑连到了另一个服务进程，收下了排着的，还没做完。 */
    startsElsewhere: async () => {
      const there = createDeviceChannel({ queue });
      there.attach(target, {
        send(raw) {
          const { type, payload } = JSON.parse(raw);
          if (type === "action") ran.push(payload.command);
        },
      });
      void there.flush(target).catch(() => undefined);
      for (let i = 0; i < 100 && ran.length === 0; i += 1) await Bun.sleep(20);
    },
    /** 电脑又关了。 */
    close: () => channel.detach(connection),
    /** 他自己的对话里说作废了的几句；等到有这么多句为止。 */
    dropped: async (enough: number) => {
      for (let tries = 0; ; tries += 1) {
        const lines = await runAsTenant(asker.id, async () => {
          const [row] = await database
            .select({ messages: threads.messagesSnapshot })
            .from(threads)
            .where(eq(threads.id, threadId));
          return ((row?.messages ?? []) as Message[])
            .map(({ content }) => String(content))
            .filter((line) => line.includes("已经作废，没有执行"));
        });
        if (lines.length >= enough || tries === 100) return lines;
        await Bun.sleep(20);
      }
    },
  };
}

test.each([
  ["断开着", false],
  ["已经恢复了", true],
])(
  "断开以前请同事的员工做、排在同事电脑上的一步，电脑连上时账号%s：不做，在他自己的对话里说明",
  async (_when, back) => {
    const [asker, owner, other] = [
      await person({ bound: true }),
      await person({ bound: true }),
      await person({ bound: true }),
    ];
    const at = await away(asker, owner);
    expect(await at.ask("echo bear", "xiongbao")).toMatchObject({
      queued: true,
    });
    await at.ask("echo nobody-knows", "unknown");
    await at.ask("echo mail", "own");
    await at.ask("echo other", "xiongbao", other.id);
    await at.ask("echo owner", "xiongbao", owner.id);
    await asker.cut();
    if (back) await asker.uncut();
    await at.open();
    expect(at.ran).toEqual(["echo mail", "echo other", "echo owner"]);
    // 每一步说一次，不说是谁的账号。
    const dropped = await at.dropped(2);
    expect(dropped.map((line) => line.match(/`(.+)`/)?.[1]).sort()).toEqual([
      "echo bear",
      "echo nobody-knows",
    ]);
    expect(dropped.join()).not.toContain("熊宝账号");
    await at.open();
    expect(at.ran).toHaveLength(3);
  },
);

test.each([
  ["只断开熊宝账号", false, "xiongbao"],
  ["看不出凭什么登录的", false, "unknown"],
  ["只留熊宝账号登录", true, "own"],
] as const)(
  "断开以后才要排到同事电脑上的一步（在别处收下的那一轮还没停），%s：不收，不说是谁的账号",
  async (_how, accountOnly, via) => {
    setUp(accountOnly);
    try {
      const [asker, owner] = [
        await person({ bound: true }),
        await person({ bound: true }),
      ];
      const at = await away(asker, owner);
      const late = (command: string, until?: Promise<void>) =>
        at.ask(command, via, asker.id, until).then(
          () => "queued",
          (error: Error) => error.message,
        );
      const held = [0, 1].map(() => Promise.withResolvers<void>());
      const before = held.map(({ promise }, n) => late(`echo ${n}`, promise));
      await asker.cut();
      held[0]?.resolve();
      expect(await before[0]).toBe(ASKED_ACTION_CUT);
      // 同事的员工在群里照着说，大家都看得到。
      expect(ASKED_ACTION_CUT).not.toContain("账号");
      // 断开以后收下的：写明凭这个账号的不收；看不出的是他用原来的登录交代的，或者批准过的。
      expect(await late("echo cut")).toBe(
        via === "unknown" ? "queued" : ASKED_ACTION_CUT,
      );
      await asker.uncut();
      held[1]?.resolve();
      expect(await before[1]).toBe(ASKED_ACTION_CUT);
      expect(await late("echo new")).toBe("queued");
      await at.open();
      expect(at.ran).toEqual([
        ...(via === "unknown" ? ["echo cut"] : []),
        "echo new",
      ]);
    } finally {
      setUp();
    }
  },
);

test.each([
  ["只有熊宝账号的人，看不出凭什么登录的", false, false, "unknown"],
  ["只有熊宝账号的人，写明凭熊宝账号的", false, false, "xiongbao"],
  ["只留熊宝账号登录，绑着的人，看不出凭什么登录的", true, true, "unknown"],
] as const)(
  "整个人停着时才要排到同事电脑上的一步，%s：不收",
  async (_who, accountOnly, bound, via) => {
    setUp(accountOnly);
    try {
      const [asker, owner] = [
        await person({ bound }),
        await person({ bound: true }),
      ];
      const at = await away(asker, owner);
      await asker.cut();
      // 断开以后才领到的也一样：他一处都进不来，不会是他用原来的登录交代的。
      await expect(at.ask("echo cut", via)).rejects.toThrow(ASKED_ACTION_CUT);
      await at.open();
      expect(at.ran).toEqual([]);
    } finally {
      setUp();
    }
  },
);

test.each([
  ["凭熊宝登录的", "xiongbao", false],
  ["看不出凭什么登录的", "unknown", false],
  ["凭原来的登录的", "own", true],
] as const)(
  "问的时候还没断、排到同事电脑上以前断开了，收也收过两遍，%s：%p，照做：%p",
  async (_who, via, done) => {
    const [asker, owner] = [
      await person({ bound: true }),
      await person({ bound: true }),
    ];
    const at = await away(asker, owner, async () => {
      await asker.cut();
      await endAskedElsewhere(database, asker.id, { keepOwn: true });
    });
    const asked = at.ask("echo late", via);
    if (done) expect(await asked).toMatchObject({ queued: true });
    else await expect(asked).rejects.toThrow(ASKED_ACTION_CUT);
    await at.open();
    expect(at.ran).toEqual(done ? ["echo late"] : []);
  },
);

test("断开以前已经做过的一步，断开以后同一个编号又来一次：照它的结果答，不说没有执行", async () => {
  const [asker, owner] = [
    await person({ bound: true }),
    await person({ bound: true }),
  ];
  const at = await away(asker, owner);
  const again = (key: string) =>
    at.ask(`echo ${key}`, "xiongbao", asker.id, undefined, key);
  await again("done");
  await at.open();
  expect(at.ran).toEqual(["echo done"]);
  at.close();
  await asker.cut();
  expect(await again("done")).toEqual({ exitCode: 0, stdout: "做了" });
  await expect(again("new")).rejects.toThrow(ASKED_ACTION_CUT);
});

test.each(["同事的电脑", "自己的电脑"])(
  "%s，断开以前发出去、还没有结果的一步，同一个编号又来一次：不说没有执行；还没发就作废了的，才说没有执行",
  async (whose) => {
    const [asker, colleague] = [
      await person({ bound: true }),
      await person({ bound: true }),
    ];
    const owner = whose === "同事的电脑" ? colleague : asker;
    const [at, asleep] = [await away(asker, owner), await away(asker, owner)];
    const notDone = whose === "同事的电脑" ? ASKED_ACTION_CUT : ACTION_CUT;
    const ask = (to: typeof at, key: string) =>
      to.ask(`echo ${key}`, "xiongbao", asker.id, undefined, key);
    await ask(at, "sent");
    await at.startsElsewhere();
    expect(at.ran).toEqual(["echo sent"]);
    await ask(asleep, "waiting");
    await asker.cut();
    expect(await ask(at, "sent")).toEqual({ queued: true, key: "sent" });
    await expect(ask(asleep, "waiting")).rejects.toThrow(notDone);
    await expect(ask(asleep, "new")).rejects.toThrow(notDone);
    // 恢复以后再问，答的还是那一步怎么了。
    await asker.uncut();
    await expect(ask(asleep, "waiting")).rejects.toThrow(notDone);
    // 电脑后来开着的时候问，也一样：它没收到过，不是它拒绝的。
    await asleep.open();
    await expect(ask(asleep, "waiting")).rejects.toThrow(ASKED_ACTION_CUT);
    expect(asleep.ran).toEqual([]);
  },
);

test("同事自己断开：别人请他的员工做的，凭什么登录请的不算数，照旧按看不出的作废", async () => {
  const [asker, owner] = [
    await person({ bound: true }),
    await person({ bound: true }),
  ];
  const at = await away(asker, owner);
  await at.ask("echo asked", "own");
  await at.ask("echo mine", "own", owner.id);
  await owner.cut();
  await at.open();
  // 他的电脑，他自己那一半怎么收没有变（`dropWaitingActions`）。
  expect(at.ran).toEqual(["echo mine"]);
});

test("断开和同事的电脑刚连上撞在一起：要么作废，要么照常执行一次", async () => {
  for (let round = 0; round < 8; round += 1) {
    const [asker, owner] = [
      await person({ bound: true }),
      await person({ bound: true }),
    ];
    const at = await away(asker, owner);
    for (const command of ["1", "2", "3"]) await at.ask(command, "xiongbao");
    await Promise.all([asker.cut(), at.open()]);
    await at.open();
    expect(at.ran.length + (await at.dropped(3 - at.ran.length)).length).toBe(
      3,
    );
    expect(new Set(at.ran).size).toBe(at.ran.length);
  }
});

test("在群里请同事的外部员工做、还排着的一轮：作废，在群里说一次；已经开始的、别人请的不动", async () => {
  const [asker, owner, other] = [
    await person({ bound: true }),
    await person({ bound: true }),
    await person({ bound: true }),
  ];
  const threadOf = async (who: Person) => {
    const threadId = randomUUID();
    await runAsTenant(who.id, () =>
      database.insert(groupBotThreads).values({
        ownerUserId: who.id,
        channelId: who.channel,
        agentId: owner.bot,
        threadId,
      }),
    );
    return threadId;
  };
  const [asked, others, owners] = [
    await threadOf(asker),
    await threadOf(other),
    await threadOf(owner),
  ];
  const turn = async (threadId: string, begun = false) => {
    const turnId = randomUUID();
    await turns.enqueue({
      tenantId: owner.id,
      agentId: owner.bot,
      threadId,
      deviceId: "laptop",
      turnId,
      prompt: { content: [], runRef: `run-${turnId}` },
    });
    if (begun) await turns.setStatus(owner.id, turnId, "running");
    return turnId;
  };
  const [begun, waiting, theirs, mine] = [
    await turn(asked, true),
    await turn(asked),
    await turn(others),
    await turn(owners),
  ];
  const statusOf = async (turnId: string) =>
    (await turns.get(owner.id, turnId))?.status;
  await asker.cut();
  expect(
    await Promise.all([begun, waiting, theirs, mine].map(statusOf)),
  ).toEqual(["running", "cancelled", "queued", "queued"]);
  // 断开提交以后、停下他的对话以前，又排进去一轮。
  const late = await turn(asked);
  const hirers = () => endAskedElsewhere(database, asker.id, { keepOwn: true });
  expect(await hirers()).toEqual([owner.id]);
  expect(await statusOf(late)).toBe("cancelled");
  const told: string[] = [];
  const closed: string[] = [];
  const tell = createDroppedTurnNotices({
    database,
    closeCard: async (_tenant, runRef) => void closed.push(runRef),
    tell: async ({ turnId }) => {
      told.push(turnId);
      return true;
    },
  });
  for (const hirer of await hirers()) await tell(hirer);
  expect(new Set(told)).toEqual(new Set([waiting, late]));
  expect(new Set(closed)).toEqual(new Set([`run-${waiting}`, `run-${late}`]));
  expect(await hirers()).toEqual([]);
});
