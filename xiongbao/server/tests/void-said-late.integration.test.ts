import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createChannelDispatch } from "../src/channels/dispatch";
import { configureTurnArtifacts } from "../src/computer/turn-artifacts";
import { routines } from "../src/db/schema";
import { createTurnRunner } from "../src/routines/run-turn";
import { createRoutineRunner } from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import {
  board,
  COMPUTER,
  database,
  firing,
  listingFiles,
  parkedWait,
  runner,
  SaysHalf,
  setUp,
  talks,
  tearDown,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

/** 一次例行任务停在电脑前，本人交还以后接着做，正说到一半。 */
async function goingOn() {
  const w = await world("mail");
  await talks(w);
  const agent = new SaysHalf({ agentId: w.bot });
  w.agent.current = agent;
  const wait = await parkedWait(w, {
    initiator: { kind: "routine", id: `r-${w.id}` },
    cardRef: `rr-${w.id}`,
  });
  const f = await firing(w, { waitId: wait.id });
  w.handoff.status = "completed";
  return { w, agent, f };
}

for (const late of [true, false])
  test(`交还以后接着做的一轮，停用${late ? "期间才" : "以前就"}说完，正在列文件时恢复：${late ? "运行记录和卡都是作废" : "照实记做完（对照）"}`, async () => {
    const { w, agent, f } = await goingOn();
    const files = listingFiles();
    try {
      w.tools.current = [COMPUTER];
      const ticked = w.tick();
      await agent.half;
      if (late) await w.ban();
      agent.goOn();
      await files.listing;
      await Bun.sleep(50);
      if (!late) await w.ban();
      await w.back();
      files.release();
      await ticked;
      await Bun.sleep(300);
      const { status, card } = await f.read();
      expect({ status, card, said: w.recorded.length }).toEqual(
        late
          ? { status: "skipped", card: "failed", said: 0 }
          : { status: "succeeded", card: "awaiting_review", said: 1 },
      );
    } finally {
      files.release();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);

test("交还以后接着做到一半被停用停下，正在列文件时恢复：对话里不说成熊宝账号断开", async () => {
  const { w, agent, f } = await goingOn();
  const files = listingFiles();
  try {
    w.tools.current = [COMPUTER];
    const ticked = w.tick();
    await agent.half;
    await w.ban();
    await runner.stopTenant(w.id);
    agent.goOn();
    await files.listing;
    await w.back();
    files.release();
    await ticked;
    const { status, card } = await f.read();
    expect({ status, card, said: w.recorded }).toEqual({
      status: "skipped",
      card: "failed",
      said: [],
    });
  } finally {
    files.release();
    configureTurnArtifacts(undefined);
  }
}, 30_000);

test("交还以后接着做的一轮，停用期间才说完，收尾以后才恢复：运行记录和卡都是作废", async () => {
  const { w, agent, f } = await goingOn();
  const ticked = w.tick();
  await agent.half;
  await w.ban();
  agent.goOn();
  await ticked;
  await Bun.sleep(300);
  await w.back();
  const { status, card } = await f.read();
  expect({ status, card, said: w.recorded.length }).toEqual({
    status: "skipped",
    card: "failed",
    said: 0,
  });
}, 30_000);

/** 说到一半时停用，最后一句话是停用期间说的；5 秒一次的检查还没转到，这一轮就收了尾。 */
for (const kind of ["例行任务", "派活"] as const)
  test(`${kind}的一轮，停用期间才说完，收尾以后才恢复：不记成做完`, async () => {
    const w = await world("mail");
    const agent = new SaysHalf({ agentId: w.bot });
    const turn = createTurnRunner({
      ...w.ports,
      buildAgentFor: async () => agent,
    });
    const routineStore = createRoutineStore(database);
    const routineId = `r-${w.id}`;
    const start = async () => {
      if (kind === "派活") {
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
          activity: async () => {},
        });
        await runAsTenant(w.id, () =>
          dispatch.submit({ id: w.id, role: "user" }, `c-${w.id}`, {
            id: randomUUID(),
            agentId: w.bot,
            text: "登录商城，把订单提交了",
          }),
        );
        return async () => {
          while (await dispatch.sweep()) {}
        };
      }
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
      const runner = createRoutineRunner({
        routineStore,
        channelStore: {
          get: async () => ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }),
          signalBusy: async () => {},
          recordActivity: async () => {},
        } as never,
        board,
        accessRevokedOf: (userId: string, since?: number) =>
          accessLost(database, userId, since),
        runTurn: turn,
      } as never);
      const { runId } = await runAsTenant(w.id, () =>
        routineStore.insertRun(routineId),
      );
      return () => runner.run(runId);
    };
    const run = await start();
    const ran = asPlatform<unknown>(run);
    await agent.half;
    await w.ban();
    agent.goOn();
    await ran;
    await Bun.sleep(300);
    await w.back();
    expect((await w.cards()).map(({ status }) => status)).toEqual(["failed"]);
    if (kind === "例行任务") {
      const runs = await runAsTenant(w.id, () =>
        routineStore.listRuns(w.id, routineId, 1),
      );
      expect(runs[0]?.status).toBe("skipped");
    }
  }, 30_000);
