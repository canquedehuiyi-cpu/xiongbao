import { afterAll, beforeAll, expect, test } from "bun:test";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { eq } from "drizzle-orm";
import { routineRuns } from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import {
  asking,
  board,
  database,
  firing,
  parkedWait,
  Speaks,
  setUp,
  signInsOf,
  submitSignIn,
  talks,
  tearDown,
  until,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

/** (b) 接着做的一轮已经说完，只差记结果，这时停用又恢复。 */
for (const [who, kind, stop] of [
  ["管理员停用", "mail", "ban"],
  ["只有熊宝账号的人，熊宝账号停用", "bear", "bear"],
  ["只断开绑着的熊宝账号（对照）", "bound", "bear"],
] as const)
  for (const how of ["电脑前交还", "登录请求"] as const)
    test(`${who}：${how}后接着做的一轮说完了、只差记结果时停用又恢复：例行任务算做完了`, async () => {
      const w = await world(kind);
      const off = async () => {
        if (stop === "ban") {
          await w.ban();
          await w.back();
        } else {
          await w.bear(true);
          await w.bear(false);
        }
      };
      const go = w.resumeDeps.continueTurn;
      w.resumeDeps.continueTurn = async (input) => {
        const result = await go(input);
        await off();
        return result;
      };
      let f: Awaited<ReturnType<typeof firing>>;
      if (how === "电脑前交还") {
        const wait = await parkedWait(w, {
          initiator: { kind: "routine", id: `r-${w.id}` },
          cardRef: `rr-${w.id}`,
        });
        f = await firing(w, { waitId: wait.id });
        w.handoff.status = "completed";
        await w.tick();
      } else {
        const signIns = signInsOf(w);
        const f0 = await firing(w, null);
        const a = await asking(w, {
          maxMs: 0,
          signIns,
          initiator: { kind: "routine", id: f0.routineId },
          cardOwnedByCaller: true,
          runRef: f0.runId,
        });
        const s = await runAsTenant(w.id, a.start).catch((e: unknown) => e);
        if (!(s instanceof HeadlessToolSuspension)) throw s;
        const row = await w.signIn();
        await runAsTenant(w.id, async () => {
          await database
            .update(routineRuns)
            .set({
              status: "waiting",
              waiting: { signInRequestId: row?.id ?? "" },
            })
            .where(eq(routineRuns.id, f0.runId));
        });
        await board.finished({ tenantId: w.id, runRef: f0.runId });
        f = f0;
        await submitSignIn(w, signIns, row?.id ?? "");
        await until(
          async () => w.recorded.length,
          (n) => n > 0,
          1_000,
        );
      }
      await Bun.sleep(100);
      expect({ ran: w.ran(), replies: w.replies }).toEqual({
        ran: 1,
        replies: ["我接着把订单提交了"],
      });
      expect((await f.read()).status).toBe("succeeded");
    }, 30_000);

/** (c) 登录好了，员工还在备好，停用又恢复。 */
for (const [how, kind, bear] of [
  ["登录请求", "mail", false],
  ["登录请求", "bear", false],
  ["登录请求", "bear", true],
  ["电脑前交还", "mail", false],
] as const)
  test(`${how}：接着做的员工还在备好时${bear ? "熊宝账号" : "管理员"}停用又恢复（${kind}）：不接着做`, async () => {
    const w = await world(kind);
    const held = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    w.building.held = held.promise;
    w.building.began = began.resolve;
    let done: Promise<unknown>;
    if (how === "登录请求") {
      const signIns = signInsOf(w);
      const a = await asking(w, { maxMs: 0, signIns });
      await runAsTenant(w.id, a.start).catch(() => {});
      const row = await w.signIn();
      done = submitSignIn(w, signIns, row?.id ?? "").catch(() => {});
    } else {
      await parkedWait(w);
      w.handoff.status = "completed";
      done = w.tick();
    }
    await began.promise;
    if (bear) {
      await w.bear(true);
      await w.bear(false);
    } else {
      await w.ban();
      await w.back();
    }
    held.resolve();
    await done;
    await Bun.sleep(100);
    expect(w.ran()).toBe(0);
  }, 30_000);

/** (b') 登录请求接着做，做到一半停用又恢复，5 秒一次的那一眼还没看。 */
for (const disabled of [true, false])
  test(`登录后接着做，做到一半时${disabled ? "停用又恢复" : "没有停用（对照）"}，随后说完：${disabled ? "回答不当成做完写进对话" : "回答写进对话"}`, async () => {
    const w = await world("mail");
    await talks(w);
    const signIns = signInsOf(w);
    const a = await asking(w, { maxMs: 0, signIns });
    await runAsTenant(w.id, a.start).catch(() => {});
    const row = await w.signIn();
    const agent = new Speaks({ agentId: w.bot });
    const said = agent.half();
    w.agent.current = agent;
    const done = submitSignIn(w, signIns, row?.id ?? "").catch(() => {});
    await said;
    if (disabled) {
      await w.ban();
      await w.back();
    }
    agent.release?.();
    await done;
    expect(w.recorded).toHaveLength(disabled ? 0 : 1);
  }, 30_000);
