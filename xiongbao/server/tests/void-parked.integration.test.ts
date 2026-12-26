import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { eq } from "drizzle-orm";
import { createChannelDispatch } from "../src/channels/dispatch";
import { personSeat } from "../src/computer/computer-key";
import {
  createComputerWaitStore,
  createComputerWaitSweep,
} from "../src/computer/waits";
import {
  approvalRequests,
  computerWaits,
  routines,
  tasks,
} from "../src/db/schema";
import { createWaitResumer } from "../src/passwords/resume";
import { createRoutineRunner } from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import {
  asking,
  board,
  database,
  parkedWait,
  setUp,
  signInsOf,
  tearDown,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

const queue = createWorkQueue(database);
const cardsOf = (w: World) =>
  runAsTenant(w.id, () =>
    database
      .select({ status: tasks.status, why: tasks.lastError })
      .from(tasks)
      .where(eq(tasks.tenantId, w.id)),
  );

/** 交给员工的一张卡，停在电脑前等本人（或等他登录一个网站）；停用又恢复：等的作废了，卡要说清楚。 */
for (const how of ["电脑前", "登录网站"] as const)
  for (const [who, kind, bear] of [
    ["管理员停用", "mail", false],
    ["只断开绑着的熊宝账号（对照）", "bound", true],
  ] as const)
    test(`派活的卡停在${how}等本人，${who}又恢复：等的作废了，卡不写可以查收，写明要重新交代`, async () => {
      const w = await world(kind);
      const signIns = how === "登录网站" ? signInsOf(w) : undefined;
      const said: string[] = [];
      let help: Awaited<ReturnType<typeof asking>>;
      const dispatch = createChannelDispatch({
        queue,
        owner: `rv1-${randomUUID()}`,
        board,
        channel: async (_actor, id) => ({
          id,
          threadId: `thread-${w.id}`,
          agentIds: [w.bot],
        }),
        bot: async (_actor, id) => ({ id, name: "小赵" }),
        actorFor: async (id) => ({ id, role: "user" }),
        runTurn: (input) => help.turn(input),
        activity: async ({ text }) => void said.push(text),
      });
      help = await asking(w, { maxMs: 0, signIns });
      await runAsTenant(w.id, () =>
        dispatch.submit({ id: w.id, role: "user" }, `c-${w.id}`, {
          id: randomUUID(),
          agentId: w.bot,
          text: "登录商城，把订单提交了",
        }),
      );
      await asPlatform(async () => {
        while (await dispatch.sweep()) {}
      });
      if (bear) {
        await w.bear(true);
        await w.bear(false);
      } else {
        await w.ban();
        await w.back();
      }
      const [card] = await cardsOf(w);
      expect(card?.status).toBe("failed");
      if (!bear) expect(card?.why).toBe(VOIDED_REASON);
    }, 30_000);

/** 例行任务：等人的那一行刚写下，运行记录还没改成「在等」，停用又恢复。 */
for (const [who, kind] of [["管理员停用", "mail"]] as const)
  test(`例行任务刚写下在等本人、还没收尾时${who}又恢复：卡还是作废，不又变成可以查收`, async () => {
    const w = await world(kind);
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
    let banned = false;
    const help = await asking(w, {
      maxMs: 0,
      looked: async (parked) => {
        if (!parked || banned) return;
        banned = true;
        // 这一轮刚开始时那一眼先看过了，下一眼在 5 秒以后。
        await Bun.sleep(300);
        await w.ban();
        await w.back();
      },
    });
    const said: string[] = [];
    const runner = createRoutineRunner({
      routineStore: store,
      channelStore: {
        get: async () => ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }),
        signalBusy: async () => {},
        recordActivity: async (
          _o: unknown,
          _c: unknown,
          { text }: { text: string },
        ) => void said.push(text),
      } as never,
      board,
      accessRevokedOf: (userId: string, since?: number) =>
        accessLost(database, userId, since),
      runTurn: (input: Parameters<typeof help.turn>[0]) => help.turn(input),
    } as never);
    const { runId } = await runAsTenant(w.id, () => store.insertRun(routineId));
    await asPlatform(() => runner.run(runId));
    const [run] = await runAsTenant(w.id, () =>
      store.listRuns(w.id, routineId, 1),
    );
    expect(banned).toBe(true);
    expect({ status: run?.status, error: run?.error }).toEqual({
      status: "skipped",
      error: VOIDED_REASON,
    });
    expect(await cardsOf(w)).toEqual([
      { status: "failed", why: VOIDED_REASON },
    ]);
  }, 30_000);

/** 例行任务：真的运行器，工具在恢复以后才写下在等人。 */
test("例行任务的真运行器：停用又恢复以后才写下在等本人，记录是作废，交还以后不接着做", async () => {
  const w = await world("mail");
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
  let banned = false;
  const help = await asking(w, {
    maxMs: 0,
    looked: async (parked) => {
      if (parked || banned) return;
      banned = true;
      // 这一轮刚开始时那一眼先看过了，下一眼在 5 秒以后。
      await Bun.sleep(300);
      await w.ban();
      await w.back();
    },
  });
  const said: string[] = [];
  const runner = createRoutineRunner({
    routineStore: store,
    channelStore: {
      get: async () => ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }),
      signalBusy: async () => {},
      recordActivity: async (
        _o: unknown,
        _c: unknown,
        { text }: { text: string },
      ) => void said.push(text),
    } as never,
    board,
    accessRevokedOf: (userId: string, since?: number) =>
      accessLost(database, userId, since),
    runTurn: (input: Parameters<typeof help.turn>[0]) => help.turn(input),
  } as never);
  const { runId } = await runAsTenant(w.id, () => store.insertRun(routineId));
  await asPlatform(() => runner.run(runId));
  const [run] = await runAsTenant(w.id, () =>
    store.listRuns(w.id, routineId, 1),
  );
  w.handoff.status = "completed";
  await w.tick();
  expect(w.ran()).toBe(0);
  expect(run?.status).toBe("skipped");
}, 30_000);

/** 停在批准上也一样。 */
for (const restored of [true, false])
  test(`例行任务停在一个批准上，收尾以前停用${restored ? "又恢复" : "，收尾以后才恢复"}：卡是作废`, async () => {
    const w = await world("mail");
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
    const said: string[] = [];
    const runner = createRoutineRunner({
      routineStore: store,
      channelStore: {
        get: async () => ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }),
        signalBusy: async () => {},
        recordActivity: async (
          _o: unknown,
          _c: unknown,
          { text }: { text: string },
        ) => void said.push(text),
      } as never,
      board,
      accessRevokedOf: (userId: string, since?: number) =>
        accessLost(database, userId, since),
      runTurn: async (input: { runRef?: string }) => {
        const approvalId = randomUUID();
        await database.insert(approvalRequests).values({
          id: approvalId,
          ownerUserId: w.id,
          runId: `run-${w.id}`,
          toolCallId: approvalId,
          actionDigest: approvalId,
          action: {} as never,
        });
        await board.needsAction({
          tenantId: w.id,
          runRef: input.runRef ?? "",
          approvalId,
        });
        await w.ban();
        if (restored) await w.back();
        throw new HeadlessToolSuspension("等你批准", {
          kind: "approval",
          approvalId,
        });
      },
    } as never);
    const { runId } = await runAsTenant(w.id, () => store.insertRun(routineId));
    await asPlatform(() => runner.run(runId));
    if (!restored) await w.back();
    const [run] = await runAsTenant(w.id, () =>
      store.listRuns(w.id, routineId, 1),
    );
    expect(run?.status).toBe("skipped");
    expect(await w.cards()).toEqual([{ status: "failed", why: VOIDED_REASON }]);
  }, 30_000);

/** 运行器自己开的卡（没有派活、没有例行任务），停在电脑前。 */
test("运行器自己开卡的一轮停在电脑前等本人，停用又恢复：卡写明作废", async () => {
  const w = await world("mail");
  const a = await asking(w, { maxMs: 0 });
  await runAsTenant(w.id, a.start).catch(() => {});
  await Bun.sleep(300);
  await w.ban();
  await w.back();
  expect(await w.cards()).toEqual([{ status: "failed", why: VOIDED_REASON }]);
}, 30_000);

/** 停用期间，请求在电脑那头过期了，等人的巡查照常转：那不算试过没做成，等着的那一条留到恢复时和卡一起作废。 */
for (const expires of [true, false])
  test(`派活的卡停在电脑前，管理员停用，${expires ? "停用期间请求过期、巡查转了几圈" : "巡查没转到（对照）"}，然后恢复：卡写明作废`, async () => {
    const w = await world("mail");
    let help: Awaited<ReturnType<typeof asking>> | undefined;
    const dispatch = createChannelDispatch({
      queue,
      owner: `rv1-${randomUUID()}`,
      board,
      channel: async (_actor, id) => ({
        id,
        threadId: `thread-${w.id}`,
        agentIds: [w.bot],
      }),
      bot: async (_actor, id) => ({ id, name: "小赵" }),
      actorFor: async (id) => ({ id, role: "user" }),
      runTurn: async (input) => {
        if (!help) throw new Error("员工还没准备好");
        return help.turn(input);
      },
      activity: async () => {},
    });
    help = await asking(w, { maxMs: 0 });
    await runAsTenant(w.id, () =>
      dispatch.submit({ id: w.id, role: "user" }, `c-${w.id}`, {
        id: randomUUID(),
        agentId: w.bot,
        text: "登录商城，把订单提交了",
      }),
    );
    await asPlatform(async () => {
      while (await dispatch.sweep()) {}
    });
    expect((await w.waits())[0]?.status).toBe("waiting");
    await w.ban();
    if (expires) {
      w.handoff.status = "expired";
      for (let round = 0; round < 6; round += 1) await w.tick();
    }
    await w.back();
    expect(w.ran()).toBe(0);
    expect((await w.waits())[0]?.status).toBe("done");
    expect(await cardsOf(w)).toEqual([
      { status: "failed", why: VOIDED_REASON },
    ]);
  }, 30_000);

/** 巡查一次只看最早的十条：停用着的人留下的要是占着，没停用过的人答了，一直轮不到他。 */
test("十个人停用着，各有一条等人的请求过期了：没停用过的人答了，他的一轮照常接着做", async () => {
  const worlds: World[] = [];
  for (let n = 0; n < 10; n += 1) {
    const w = await world("mail");
    await parkedWait(w);
    w.handoff.status = "expired";
    await w.ban();
    worlds.push(w);
  }
  const ordinary = await world("mail");
  await parkedWait(ordinary);
  ordinary.handoff.status = "completed";
  worlds.push(ordinary);
  const byRequest = new Map(worlds.map((w) => [w.handoff.id, w]));
  const byOwner = new Map(worlds.map((w) => [w.id, w]));
  // 和 index.ts 一样接的：一次看几条用它自己的默认。
  const sweep = createComputerWaitSweep({
    store: createComputerWaitStore(database, { graceMs: 0 }),
    gateway: {
      seatFor: async (bot: string, person: string) => personSeat(person, bot),
      control: async (_seat: unknown, id: string) => ({
        request: { ...byRequest.get(id)?.handoff },
      }),
      snapshot: async () => ({ snapshotId: 1, elements: [] }),
    } as never,
    resume: (record, content) =>
      createWaitResumer((byOwner.get(record.ownerUserId) as World).resumeDeps)({
        key: "waitId",
        id: record.id,
        ownerUserId: record.ownerUserId,
        botId: record.botId,
        continuation: record.continuation as Record<string, unknown>,
        content,
        messageId: (snapshot) =>
          `computer-wait-result:${record.id}:${snapshot.toolCallId}`,
      }),
    log: () => {},
  });
  for (let round = 0; round < 20; round += 1)
    await Promise.all(await sweep.tick());
  const [left] = await asPlatform(() =>
    database
      .select({ status: computerWaits.status })
      .from(computerWaits)
      .where(eq(computerWaits.ownerUserId, ordinary.id)),
  );
  expect({ status: left?.status, ran: ordinary.ran() }).toEqual({
    status: "done",
    ran: 1,
  });
}, 60_000);
