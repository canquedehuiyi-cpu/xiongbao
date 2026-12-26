import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { from, mergeMap } from "rxjs";
import { configureTurnArtifacts } from "../src/computer/turn-artifacts";
import { runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import { VOIDED_REASON } from "../src/tenant/voided";
import { testDatabaseUrl } from "./support/database";
import {
  asking,
  board,
  COMPUTER,
  firing,
  listingFiles,
  parkedWait,
  SaysAll,
  setUp,
  signInsOf,
  submitSignIn,
  talks,
  tearDown,
  until,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

/** 停用、马上恢复，工具正好这时等完：它写下的那一行在恢复以后，恢复时的作废收不到它。 */
for (const [kind, by] of [
  ["mail", "管理员"],
  ["bound", "管理员"],
  ["bear", "管理员"],
  ["bear", "熊宝账号（对照）"],
] as const)
  test(`${kind}：${by}停用又马上恢复，工具随后才写下在等人：交还以后不接着做`, async () => {
    const w = await world(kind);
    let banned = false;
    const a = await asking(w, {
      maxMs: 0,
      looked: async (parked) => {
        if (parked || banned) return;
        banned = true;
        // 这一轮刚开始时那一眼先看过了，下一眼在 5 秒以后。
        await Bun.sleep(300);
        if (by === "管理员") {
          await w.ban();
          await w.back();
        } else {
          await w.bear(true);
          await w.bear(false);
        }
      },
    });
    await runAsTenant(w.id, a.start).catch(() => {});
    w.handoff.status = "completed";
    await w.tick();
    expect(w.ran()).toBe(0);
  }, 30_000);

test("例行任务：那一次已经写成作废，交还以后不接着做", async () => {
  const w = await world("mail");
  const f = await firing(w, null);
  let banned = false;
  const a = await asking(w, {
    maxMs: 0,
    initiator: { kind: "routine", id: f.routineId },
    cardOwnedByCaller: true,
    runRef: f.runId,
    looked: async (parked) => {
      if (parked || banned) return;
      banned = true;
      // 这一轮刚开始时那一眼先看过了，下一眼在 5 秒以后。
      await Bun.sleep(300);
      await w.ban();
      await w.back();
    },
  });
  await runAsTenant(w.id, a.start).catch(() => {});
  expect(await f.read()).toEqual({
    status: "skipped",
    error: VOIDED_REASON,
    card: "failed",
    why: VOIDED_REASON,
  });
  w.handoff.status = "completed";
  await w.tick();
  expect(w.ran()).toBe(0);
}, 30_000);

test("到了这一轮自己的时限、读电脑还没回来时停用又恢复：随后写下的不接着做", async () => {
  const w = await world("mail");
  const back = Promise.withResolvers<void>();
  const looking = Promise.withResolvers<void>();
  let looks = 0;
  const a = await asking(w, {
    maxMs: 60_000,
    turnTimeoutMs: 100,
    abortGraceMs: 100,
    looked: async () => {
      looks += 1;
      if (looks === 1) {
        looking.resolve();
        await back.promise;
      }
    },
  });
  const ended = runAsTenant(w.id, a.start).catch(() => {});
  await looking.promise;
  await Bun.sleep(1_000);
  await w.ban();
  await w.back();
  // 停用和恢复都过去很久了，中间的检查也都转过了。
  await Bun.sleep(6_000);
  back.resolve();
  await ended;
  await until(w.waits, (rows) => rows.length > 0, 1_000);
  w.handoff.status = "completed";
  await w.tick();
  expect(w.ran()).toBe(0);
}, 60_000);

/** 停用以前开始的一轮，恢复以后（5 秒一次的检查还没转到）才请本人登录网站。 */
test("停用又恢复以后才请本人登录网站：登录好了也不接着做", async () => {
  const w = await world("mail");
  const signIns = signInsOf(w);
  const a = await asking(w, { maxMs: 0, signIns });
  const run = a.agent.run.bind(a.agent);
  a.agent.run = (input) =>
    from(
      Bun.sleep(300)
        .then(() => w.ban())
        .then(() => w.back()),
    ).pipe(mergeMap(() => run(input)));
  await runAsTenant(w.id, a.start).catch(() => {});
  const row = await w.signIn();
  if (row?.status === "pending")
    await submitSignIn(w, signIns, row.id).catch(() => {});
  await Bun.sleep(300);
  expect(w.ran()).toBe(0);
}, 30_000);

/** 只有熊宝账号的人，网页上只能是熊宝账号的登录。 */
const submitVia = (
  w: World,
  signIns: ReturnType<typeof signInsOf>,
  id: string,
  via: "own" | "xiongbao",
) =>
  withSignInFrame(
    async () => ({ userId: w.id, via }),
    () =>
      runAsTenant(w.id, () =>
        signIns.submit(
          w.id,
          id,
          { id: w.id, userId: w.id, initiator: { kind: "person" } } as never,
          { username: "u", password: "p-123456" },
        ),
      ),
  );

for (const by of ["管理员", "熊宝账号"] as const)
  test(`只有熊宝账号的人，凭熊宝账号登录交的表单，备员工时${by}停用又恢复：不接着做`, async () => {
    const w = await world("bear");
    const held = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    w.building.held = held.promise;
    w.building.began = began.resolve;
    const signIns = signInsOf(w);
    const a = await asking(w, { maxMs: 0, signIns });
    await runAsTenant(w.id, a.start).catch(() => {});
    const row = await w.signIn();
    const done = submitVia(w, signIns, row?.id ?? "", "xiongbao").catch(
      (e: unknown) => e,
    );
    await began.promise;
    if (by === "管理员") {
      await w.ban();
      await w.back();
    } else {
      await w.bear(true);
      await w.bear(false);
    }
    held.resolve();
    await done;
    await Bun.sleep(100);
    expect(w.ran()).toBe(0);
    // 没有哪一轮来收它的卡了。
    expect(await w.cards()).toEqual([{ status: "failed", why: VOIDED_REASON }]);
  }, 30_000);

/** 接着做的一轮说到一半，5 秒一次的检查看见了：停不停、怎么记。 */

/** 恢复由另一个服务进程处理：同一个数据库，那边不知道这边哪一轮已经说完。 */
async function backFromAnotherProcess(tenantId: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { createDatabase } from "./src/db/client";
       import { restoreTenant } from "./src/platform/store";
       const database = createDatabase(process.env.SAME_DATABASE, { max: 2 });
       await restoreTenant(database, process.argv.at(-1));
       await database.$client.close();
       process.exit(0);`,
      tenantId,
    ],
    {
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, SAME_DATABASE: testDatabaseUrl() },
      stderr: "pipe",
    },
  );
  const said = await new Response(child.stderr).text();
  expect({ code: await child.exited, said }).toEqual({ code: 0, said: "" });
}

test("交还电脑以后接着做的一轮说完了、正在列文件，停用，由另一个进程恢复：回答在对话里，卡是待查收，不叫他重新交代", async () => {
  const w = await world("mail");
  const agent = new SaysAll({ agentId: w.bot });
  w.agent.current = agent;
  w.tools.current = [COMPUTER];
  await talks(w);
  const first = randomUUID();
  await runAsTenant(w.id, () =>
    board.opened({
      tenantId: w.id,
      title: "登录商城，把订单提交了",
      source: "chat",
      runRef: first,
      executorAgentId: w.bot,
      channelRef: `thread-${w.id}`,
    }),
  );
  await parkedWait(w, { runId: first });
  await board.finished({ tenantId: w.id, runRef: first });
  w.handoff.status = "completed";
  const files = listingFiles();
  try {
    const ticked = w.tick();
    await files.listing;
    await w.ban();
    await backFromAnotherProcess(w.id);
    files.release();
    await ticked;
    await Bun.sleep(300);
    expect({
      ran: agent.ran,
      said: w.recorded.map((line) => line.text),
      cards: await w.cards(),
    }).toEqual({
      ran: 1,
      said: ["订单都提交了"],
      cards: [{ status: "awaiting_review", why: null }],
    });
  } finally {
    files.release();
    configureTurnArtifacts(undefined);
  }
}, 40_000);
