import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { createChannelDispatch } from "../src/channels/dispatch";
import { configureTurnArtifacts } from "../src/computer/turn-artifacts";
import {
  channels,
  intelligenceChannelMappings,
  routines,
  tasks,
} from "../src/db/schema";
import { createTurnRunner } from "../src/routines/run-turn";
import { createRoutineRunner } from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import {
  board,
  database,
  firing,
  parkedWait,
  SaysAll,
  Speaks,
  setUp,
  tearDown,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

const COMPUTER = {
  definition: { name: "computer", description: "", parameters: {} },
  execute: async () => "",
} as never;

/** 说完以后列这一轮留下的文件，停在这里。 */
function listingFiles() {
  const listing = Promise.withResolvers<void>();
  const listed = Promise.withResolvers<void>();
  const seat = { key: { kind: "bot", id: "seat" } } as never;
  configureTurnArtifacts({
    gateway: {
      markTurn: async () => undefined as never,
      turnChanges: async () => {
        listing.resolve();
        await listed.promise;
        return null as never;
      },
    },
    seatOf: async () => seat,
  });
  return {
    listing: listing.promise,
    release: () => {
      listed.resolve();
    },
  };
}
const cardsOf = (w: World) =>
  runAsTenant(w.id, () =>
    database
      .select({ status: tasks.status, why: tasks.lastError })
      .from(tasks)
      .where(eq(tasks.tenantId, w.id)),
  );

for (const [looked, restored] of [
  [false, true],
  [true, true],
  [true, false],
] as const)
  test(`派活的一轮已经说完、正在列文件，管理员停用${restored ? "又恢复" : "（还停着）"}，${looked ? "5 秒一次的检查看见了" : "检查还没转到"}：照实记做完`, async () => {
    const w = await world("mail");
    const files = listingFiles();
    try {
      const said: string[] = [];
      const agent = new SaysAll({ agentId: w.bot });
      const turn = createTurnRunner({
        ...w.ports,
        buildAgentFor: async () => agent,
        toolsForTurn: async () => [COMPUTER],
      });
      const dispatch = createChannelDispatch({
        queue: createWorkQueue(database),
        owner: `rv1-${randomUUID()}`,
        board,
        channel: async (_actor, id) => ({
          id,
          threadId: `thread-${w.id}`,
          agentIds: [w.bot],
        }),
        bot: async (_actor, id) => ({ id, name: "小赵" }),
        actorFor: async (id) => ({ id, role: "user" }),
        runTurn: turn,
        activity: async ({ text }) => void said.push(text),
      });
      await runAsTenant(w.id, () =>
        dispatch.submit({ id: w.id, role: "user" }, `c-${w.id}`, {
          id: randomUUID(),
          agentId: w.bot,
          text: "登录商城，把订单提交了",
        }),
      );
      const swept = asPlatform(async () => {
        while (await dispatch.sweep()) {}
      });
      await files.listing;
      await w.ban();
      if (restored) await w.back();
      if (looked) await checkRunningTurnsForTests();
      await Bun.sleep(50);
      files.release();
      await swept;
      await Bun.sleep(300);
      expect(await cardsOf(w)).toEqual([
        { status: "awaiting_review", why: null },
      ]);
    } finally {
      files.release();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);

test("交还以后接着做的一轮已经说完、正在列文件，管理员停用又恢复：例行任务照实记做完", async () => {
  const w = await world("mail");
  const files = listingFiles();
  try {
    w.agent.current = new SaysAll({ agentId: w.bot });
    w.tools.current = [COMPUTER];
    const wait = await parkedWait(w, {
      initiator: { kind: "routine", id: `r-${w.id}` },
      cardRef: `rr-${w.id}`,
    });
    const f = await firing(w, { waitId: wait.id });
    // 这次例行任务所在的对话：接着做的回答会写进去。
    await runAsTenant(w.id, async () => {
      await database.insert(channels).values({
        id: `c-${w.id}`,
        name: "对话",
        description: "",
      } as never);
      await database.insert(intelligenceChannelMappings).values({
        userId: w.id,
        channelId: `c-${w.id}`,
        threadId: `thread-${w.id}`,
      } as never);
    });
    w.handoff.status = "completed";
    const ticked = w.tick();
    await files.listing;
    await w.ban();
    await w.back();
    files.release();
    await ticked;
    await Bun.sleep(300);
    expect(w.recorded.map((r) => r.text)).toEqual(["订单都提交了"]);
    expect(await f.read()).toMatchObject({ status: "succeeded", error: null });
  } finally {
    files.release();
    configureTurnArtifacts(undefined);
  }
}, 30_000);

/** 卡由运行器自己开：恢复那一刻先记成作废，收好尾会改过来。真的进门检查转到时又怎样。 */
for (const looked of [false, true])
  test(`运行器自己开卡的一轮已经说完、正在列文件，管理员停用又恢复，${looked ? "5 秒一次的检查看见了" : "检查还没转到（对照）"}：照实算做完`, async () => {
    const w = await world("mail");
    const files = listingFiles();
    try {
      const agent = new SaysAll({ agentId: w.bot });
      const turn = createTurnRunner({
        ...w.ports,
        buildAgentFor: async () => agent,
        toolsForTurn: async () => [COMPUTER],
      });
      const ended = runAsTenant(w.id, () =>
        turn({
          ownerUserId: w.id,
          routineId: "plain",
          agentId: w.bot,
          threadId: `thread-${w.id}`,
          instruction: "登录商城，把订单提交了",
        }),
      ).then(
        ({ replyText, stopped }) =>
          `${stopped ? "停下" : "做完"}：${replyText}`,
        (error: Error) => `没做完：${error.message}`,
      );
      await files.listing;
      await w.ban();
      await w.back();
      if (looked) await checkRunningTurnsForTests();
      await Bun.sleep(50);
      files.release();
      const said = await ended;
      await Bun.sleep(500);
      expect(said).toBe("做完：订单都提交了");
      expect(await cardsOf(w)).toEqual([
        { status: "awaiting_review", why: null },
      ]);
    } finally {
      files.release();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);

/** 例行任务的第一轮（没有停下来等过谁），真的例行任务运行器。 */
test("例行任务的一轮已经说完、正在列文件，管理员停用又恢复：照实记做完", async () => {
  const w = await world("mail");
  const files = listingFiles();
  try {
    const store = createRoutineStore(database);
    const routineId = `r-${w.id}`;
    await runAsTenant(w.id, () =>
      database.insert(routines).values({
        id: routineId,
        ownerUserId: w.id,
        agentId: w.bot,
        channelId: `c-${w.id}`,
        instruction: "每天去商城提交订单",
        cron: "0 9 * * *",
        nextRunAt: new Date(Date.now() + 3_600_000),
        signedInWith: "own",
      }),
    );
    const agent = new SaysAll({ agentId: w.bot });
    const said: string[] = [];
    const runner = createRoutineRunner({
      routineStore: store,
      channelStore: {
        get: async () => ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }),
        signalBusy: async () => {},
        recordActivity: async (
          _owner: unknown,
          _channel: unknown,
          { text }: { text: string },
        ) => void said.push(text),
      } as never,
      board,
      accessRevokedOf: (userId: string, since?: number) =>
        accessLost(database, userId, since),
      runTurn: createTurnRunner({
        ...w.ports,
        buildAgentFor: async () => agent,
        toolsForTurn: async () => [COMPUTER],
      }),
    } as never);
    const { runId } = await runAsTenant(w.id, () => store.insertRun(routineId));
    const ran = asPlatform(() => runner.run(runId));
    await files.listing;
    await w.ban();
    await w.back();
    files.release();
    await ran;
    await Bun.sleep(300);
    const [run] = await runAsTenant(w.id, () =>
      store.listRuns(w.id, routineId, 1),
    );
    expect({ status: run?.status, error: run?.error ?? null }).toEqual({
      status: "succeeded",
      error: null,
    });
  } finally {
    files.release();
    configureTurnArtifacts(undefined);
  }
}, 30_000);

/** 只有熊宝账号的人，接着做到一半停用（又恢复）。 */
for (const [who, kind] of [
  ["只有熊宝账号的人", "bear"],
  ["管理员停用", "mail"],
] as const)
  for (const at of ["停用着时停下", "停用又马上恢复"] as const)
    test(`${who}：交还以后接着做，做到一半${at}：例行任务写成作废`, async () => {
      const w = await world(kind);
      const agent = new Speaks({ agentId: w.bot });
      w.agent.current = agent;
      const said = agent.half();
      const wait = await parkedWait(w, {
        initiator: { kind: "routine", id: `r-${w.id}` },
        cardRef: `rr-${w.id}`,
      });
      const f = await firing(w, { waitId: wait.id });
      w.handoff.status = "completed";
      const ticked = w.tick();
      await said;
      if (kind === "bear") await w.bear(true);
      else await w.ban();
      if (at === "停用又马上恢复") {
        if (kind === "bear") await w.bear(false);
        else await w.back();
      }
      await checkRunningTurnsForTests();
      await ticked;
      if (at === "停用着时停下") {
        if (kind === "bear") await w.bear(false);
        else await w.back();
      }
      await Bun.sleep(300);
      expect(await f.read()).toEqual({
        status: "skipped",
        error: VOIDED_REASON,
        card: "failed",
        why: VOIDED_REASON,
      });
    }, 30_000);

/** 说完了，正在列文件；只停用，没恢复，也没有人来停这一轮（检查 5 秒才转一次）。 */
for (const restored of [false, true])
  test(`运行器自己开卡的一轮已经说完、正在列文件，管理员停用${restored ? "，收尾以后才恢复" : "（一直停着）"}，检查还没转到：照实记做完`, async () => {
    const w = await world("mail");
    const listing = Promise.withResolvers<void>();
    const listed = Promise.withResolvers<void>();
    configureTurnArtifacts({
      gateway: {
        markTurn: async () => undefined as never,
        turnChanges: async () => {
          listing.resolve();
          await listed.promise;
          return null as never;
        },
      },
      seatOf: async () => ({ key: { kind: "bot", id: "seat" } }) as never,
    });
    try {
      const agent = new SaysAll({ agentId: w.bot });
      const turn = createTurnRunner({
        ...w.ports,
        buildAgentFor: async () => agent,
        toolsForTurn: async () => [
          {
            definition: { name: "computer", description: "", parameters: {} },
            execute: async () => "",
          } as never,
        ],
      });
      const ended = runAsTenant(w.id, () =>
        turn({
          ownerUserId: w.id,
          routineId: "plain",
          agentId: w.bot,
          threadId: `thread-${w.id}`,
          instruction: "登录商城，把订单提交了",
        }),
      ).then(
        ({ replyText }) => `做完：${replyText}`,
        (error: Error) => `没做完：${error.message}`,
      );
      await listing.promise;
      await w.ban();
      listed.resolve();
      const said = await ended;
      await Bun.sleep(300);
      if (restored) await w.back();
      await Bun.sleep(200);
      expect(said).toStartWith("做完");
      expect(await w.cards()).toEqual([
        { status: "awaiting_review", why: null },
      ]);
    } finally {
      listed.resolve();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);
