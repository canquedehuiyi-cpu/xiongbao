import { expect, test } from "bun:test";
import { createTaskTurn } from "../src/tasks/turn";
import {
  ASK_AGAIN_MS,
  askAgainIn,
  backToWaiting,
  conversationBusy,
  heldLock,
  NEVER_FREE_REASON,
  oneAtATime,
  steadyRunId,
  waitingFrom,
} from "../src/threads/one-at-a-time";

/** 一段对话的占位：占着时别人占不到，记下占过和还过的每一次。 */
function conversation() {
  const log: string[] = [];
  let holder: string | null = null;
  const taken = () =>
    Object.assign(new Error("Thread already running"), {
      name: "ThreadBusyError",
    });
  return {
    log,
    taken,
    holder: () => holder,
    take: (runId: string | null) => {
      holder = runId;
    },
    hold: async ({ runId }: { runId: string }) => {
      if (holder) throw taken();
      holder = runId;
      log.push("占");
      return {
        release: async () => {
          holder = null;
          log.push("还");
        },
      };
    },
  };
}
const TURN = { threadId: "t-1", agentId: "bot" };

test("做的时候占着，做完、做坏都还回去；占位和这一轮是同一个编号", async () => {
  const { hold, holder, log } = conversation();
  const during: (string | null)[] = [];
  const turn = oneAtATime(
    hold,
    async (input: typeof TURN & { runId?: string }) => {
      during.push(holder(), input.runId ?? null);
      return "好了";
    },
  );
  expect(await turn(TURN)).toBe("好了");
  expect(await turn({ ...TURN, runId: "r-1" })).toBe("好了");
  expect(during[0]).toBeString();
  expect(during[0]).toBe(during[1] ?? "");
  expect(during.slice(2)).toEqual(["r-1", "r-1"]);

  const broken = oneAtATime(hold, async () => {
    throw new Error("模型没有回答");
  });
  await expect(broken(TURN)).rejects.toThrow("模型没有回答");
  expect(log).toEqual(["占", "还", "占", "还", "占", "还"]);
});

test("没说怎么等，就当场退回，由来处的队列再问", async () => {
  const { hold, take } = conversation();
  take("别的活");
  let turns = 0;
  const error = await oneAtATime(hold, async () => {
    turns += 1;
  })(TURN).catch((caught) => caught);
  expect(conversationBusy(error)).toBe(true);
  expect(turns).toBe(0);
});

test("就地等：每次再问之前先问还要不要做，不要了就不做", async () => {
  const { hold, take } = conversation();
  take("别的活");
  let asked = 0;
  let waiting = 0;
  let turns = 0;
  const run = (stillWanted: () => Promise<void>) =>
    oneAtATime(
      hold,
      async () => {
        turns += 1;
        return "好了";
      },
      {
        stillWanted,
        onWaiting: () => {
          waiting += 1;
        },
        everyMs: 1,
      },
    )(TURN);
  expect(
    await run(async () => {
      asked += 1;
      if (asked === 3) take(null);
    }),
  ).toBe("好了");
  expect({ asked, waiting, turns }).toEqual({ asked: 3, waiting: 1, turns: 1 });

  take("别的活");
  await expect(
    run(async () => {
      throw new Error("已经停用");
    }),
  ).rejects.toThrow("已经停用");
  expect(turns).toBe(1);
});

test("一直等不到：到时候说清楚没有开始，而且不再当成「忙」去重试", async () => {
  const { hold, take } = conversation();
  take("别的活");
  const error = await oneAtATime(hold, async () => "好了", {
    stillWanted: async () => {},
    waitMs: 20,
    everyMs: 5,
  })(TURN).catch((caught) => caught);
  expect(error.message).toBe(NEVER_FREE_REASON);
  expect(conversationBusy(error)).toBe(false);
});

test("看板任务再试的那一轮：对话里有别的活就等，不顶掉它；租约没了就不等了", async () => {
  const { hold, take, log } = conversation();
  const turns: (string | undefined)[] = [];
  const said: string[] = [];
  const task = createTaskTurn({
    channels: {
      recordActivity: async (_actor, _channelId, { text }) => {
        said.push(text);
      },
      signalBusy: async () => undefined,
    },
    actorFor: async (id) => ({ id, role: "user" }),
    runTurn: async ({ runId }) => {
      turns.push(runId);
      return { replyText: "做完了" };
    },
    hold,
  });
  const run = (signal: AbortSignal) =>
    task(
      { ownerUserId: "p", channelId: "c", agentId: "bot", threadId: "t-1" },
      { runId: "task-1", askId: "ask-1", text: "做这个", signal, final: false },
    );
  take("别的活");
  setTimeout(() => take(null), 500);
  await run(new AbortController().signal);
  expect(turns).toEqual([expect.any(String)]);
  expect(said).toEqual(["做这个", "做完了"]);
  expect(log).toEqual(["占", "还"]);

  take("别的活");
  const lease = new AbortController();
  const waiting = run(lease.signal);
  await Bun.sleep(20);
  lease.abort(new Error("lease lost"));
  await expect(waiting).rejects.toThrow("lease lost");
  expect(turns).toHaveLength(1);
}, 10_000);

test("问得越来越慢，但不会慢过二十秒", () => {
  expect([0, 1, 2, 3, 4, 50].map(askAgainIn)).toEqual([
    2_000, 4_000, 8_000, 16_000, 20_000, 20_000,
  ]);
});

test("等了多久，只算一直在问的时候：安静时段、停机这样断开很久的，从头算起", () => {
  const longAgo = Date.now() - 100 * 60_000;
  const lately = Date.now() - 20_000;
  expect(waitingFrom({ waitingSince: longAgo, askedAt: lately })).toBe(longAgo);
  for (const payload of [
    {},
    { waitingSince: longAgo },
    { waitingSince: longAgo, askedAt: Date.now() - 30 * 60_000 },
    { askedAt: lately },
  ])
    expect(Date.now() - waitingFrom(payload)).toBeLessThan(1_000);
});

test("放回去等：不算一次尝试；连接断一下就再放一次，已经不归它了就算了", async () => {
  const asked: Record<string, unknown>[] = [];
  let failures = 2;
  let mine = true;
  const queue = {
    release: async (input: Record<string, unknown>) => {
      asked.push(input);
      if (failures-- > 0) throw new Error("connection lost");
      return mine;
    },
  };
  const item = { kind: "k", key: "a", owner: "me", tenantId: "someone" };
  expect(
    await backToWaiting(queue, item, { since: 5, payload: { tries: 1 } }),
  ).toBe(true);
  expect(asked).toHaveLength(3);
  expect(asked[2]).toEqual({
    kind: "k",
    key: "a",
    owner: "me",
    delayMs: ASK_AGAIN_MS,
    reason: "the conversation is in use",
    uncounted: true,
    payload: { tries: 1, waitingSince: 5, askedAt: expect.any(Number) },
  });
  mine = false;
  expect(await backToWaiting(queue, item, { since: 5 })).toBe(false);
  failures = 100;
  asked.length = 0;
  await expect(backToWaiting(queue, item, { since: 5 })).rejects.toThrow(
    "connection lost",
  );
  expect(asked).toHaveLength(5);
}, 10_000);

test("同一件活每次再来都是同一个编号，不同的活不同", () => {
  const id = steadyRunId("wake", "a", 1);
  expect(id).toBe(steadyRunId("wake", "a", 1));
  expect(id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(
    new Set([id, steadyRunId("wake", "a", 2), steadyRunId("wake", "a1")]).size,
  ).toBe(3);
});

test("锁和占位一起拿：占不到等于锁被别人拿着；锁没拿到，占位也还回去", async () => {
  const { hold, take, holder, log } = conversation();
  let answer: () => Promise<{ runId: string } | null> = async () => ({
    runId: "r-1",
  });
  const released: string[] = [];
  const lock = heldLock(
    {
      acquire: (_input: typeof TURN & { runId: string }) => answer(),
      release: async ({ runId }: { threadId: string; runId: string }) => {
        released.push(runId);
      },
    },
    hold,
  );
  const mine = { ...TURN, runId: "r-1" };
  take("别的活");
  expect(await lock.acquire(mine)).toBeNull();
  take(null);
  expect(await lock.acquire(mine)).toEqual({ runId: "r-1" });
  expect(holder()).toBe("r-1");
  await lock.release(mine);
  expect(holder()).toBeNull();
  expect(released).toEqual(["r-1"]);

  answer = async () => null;
  expect(await lock.acquire(mine)).toBeNull();
  expect(holder()).toBeNull();
  answer = async () => {
    throw new Error("平台没有回答");
  };
  await expect(lock.acquire(mine)).rejects.toThrow("平台没有回答");
  expect(holder()).toBeNull();
  expect(log).toEqual(["占", "还", "占", "还", "占", "还"]);
});
