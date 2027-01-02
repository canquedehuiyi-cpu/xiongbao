import { randomUUID } from "node:crypto";
import type { HeadlessTool } from "@xiongbao/toolkit/headless-tools";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { z } from "zod";
import { reasonWithoutStatement } from "../db/query-failure";
import { consentDue } from "../legal/gate";
import type { GrantedTool } from "../plugins/tools";
import { QuotaExceeded, TokenBudgetExceeded } from "../quota/limits";
import { asPlatform, runAsClaimedTenant, runAsTenant } from "../tenant/context";
import { avatarAgentId } from "../tenant/provisioning";
import type { WorkQueue } from "../work/queue";
import type { PhoneTasksConfig } from "../xiongbao-account/config";
import { phoneTaskInstruction, readReply, urlsIn } from "./reply";
import { PHONE_TASK_RUNS, type PhoneTask, type PhoneTaskStore } from "./store";
import {
  inPhoneTaskTurn,
  phoneTaskInitiator,
  phoneTaskThread,
} from "./turn-scope";

/**
 * 跑手机派来的任务：主人自己的小管家跑一轮，只带这类任务的工具，结果写回任务。
 *
 * 排在工作队列里，队列只存编号，不存内容。服务重启打断的由巡查接着跑一次；这一轮只读不写，重跑没有副作用。
 */
export const PHONE_TASK_KIND = "phone.task";
/** 比线程锁的两分钟长，接手时上一次的锁已经放开。 */
const LEASE_MS = 3 * 60_000;
const BEAT_MS = 5_000;
/** 排着的等这么久还没人领，巡查就再叫一次。 */
const QUIET_MS = 60_000;
/** 这么久没动静，就是没人会再管它了。 */
const LOST_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** 一个进程同时跑几件。 */
const AT_ONCE = 4;

const payloadSchema = z.object({
  ownerUserId: z.string().min(1),
  taskId: z.string().min(1),
});

export type PhoneTaskRunner = ReturnType<typeof createPhoneTaskRunner>;

export function createPhoneTaskRunner(deps: {
  store: PhoneTaskStore;
  queue: WorkQueue;
  owner: string;
  runTurn: TurnRunner;
  /** 这个人的小管家能用的搜索和读网页；他关掉的不在里面。 */
  webTools: (ownerId: string, agentId: string) => Promise<GrantedTool[]>;
  isRevoked: (ownerId: string) => Promise<boolean>;
  /** 这个对话用不着了：还在跑的停下，等它停稳、最后那次存档也写完。等太久就不等了。 */
  windDown?: (threadId: string) => Promise<unknown>;
  config: Pick<PhoneTasksConfig, "enabled" | "timeoutMs" | "webCalls">;
  beatMs?: number;
}) {
  const { store, queue, config } = deps;
  /** 这个进程里在跑的，按任务。 */
  const running = new Map<string, AbortController>();
  const kicked = new Set<Promise<unknown>>();
  let drains = 0;

  /** 搜索和读网页：合起来数次数，记下出现过的网址（来源只认它们）。 */
  async function toolsFor(task: PhoneTask, seen: Set<string>) {
    if (task.kind !== "research") return [];
    const agentId = avatarAgentId(task.ownerUserId);
    let calls = 0;
    return (await deps.webTools(task.ownerUserId, agentId)).map(
      (tool): HeadlessTool => ({
        definition: {
          name: tool.name,
          description: tool.description,
          parameters: z.toJSONSchema(tool.parameters) as Record<
            string,
            unknown
          >,
        },
        concurrent: true,
        execute: async (args, execution) => {
          calls += 1;
          if (calls > config.webCalls)
            return "这次查资料的次数用完了，请用已经查到的内容写答复。";
          const output = await tool.execute(args, execution);
          for (const url of urlsIn(String(output))) seen.add(url);
          return output;
        },
      }),
    );
  }

  const leftoverFailed = (taskId: string) => (error: unknown) =>
    console.error(
      JSON.stringify({
        type: "phone-task-leftover",
        taskId,
        error: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  /** 删过的任务又存回来的对话，再删一次。删不成的记一行，下次巡查再来。 */
  const clearLeftover = (ownerUserId: string, taskId: string) =>
    store.clearLeftover(ownerUserId, taskId).catch(leftoverFailed(taskId));
  /** 每次巡查都看所有删过的：删了很久才存回来的、一直没删成的，也不用等服务重启。 */
  async function clearLeftovers() {
    for (const task of await store.leftovers())
      await clearLeftover(task.ownerId, task.id);
  }

  async function run(task: PhoneTask, attempt: number, lost: AbortSignal) {
    const { id, ownerUserId } = task;
    const thread = phoneTaskThread(id, attempt);
    const cancelled = new AbortController();
    const timeout = AbortSignal.timeout(config.timeoutMs);
    running.set(id, cancelled);
    // 取消可能发生在别的进程里，停用时的取消也可能没做成，所以都看数据库。
    const look = async () => {
      if (await deps.isRevoked(ownerUserId)) await store.cancel(ownerUserId);
      if (!(await store.beat(ownerUserId, id))) cancelled.abort();
    };
    const beat = setInterval(() => {
      void look().catch(() => {});
    }, deps.beatMs ?? BEAT_MS);
    beat.unref?.();
    /** 停用时对话自己先停下的，还没轮到取消：是停用取消的，不是没做成，也不是做成了。查不到的不算停用。 */
    const endedByDisable = async () => {
      if (!(await deps.isRevoked(ownerUserId).catch(() => false))) return false;
      await store.cancel(ownerUserId);
      return true;
    };
    const seen = new Set<string>();
    try {
      const tools = await toolsFor(task, seen);
      const { replyText, stopped } = await inPhoneTaskTurn(tools, () =>
        deps.runTurn({
          ownerUserId,
          tenantId: ownerUserId,
          routineId: `phone-task:${id}`,
          agentId: avatarAgentId(ownerUserId),
          threadId: thread,
          instruction: phoneTaskInstruction(task),
          initiator: phoneTaskInitiator(id),
          // 建任务时已经记过次数，也不进任务看板。
          cardOwnedByCaller: true,
          signal: AbortSignal.any([cancelled.signal, timeout, lost]),
        }),
      );
      // 停用时对话也可能好好地停下，只写了一半：不能当成做成了。
      if (await endedByDisable()) return;
      const reply = stopped ? undefined : readReply(task, replyText, seen);
      await store.finish(
        ownerUserId,
        id,
        reply
          ? { status: "succeeded", ...reply }
          : { status: "failed", errorCode: "no_answer" },
      );
    } catch (error) {
      // 租约没了：别的进程会接手，这里什么都不写。
      if (lost.aborted) throw error;
      if (cancelled.signal.aborted) return;
      if (await endedByDisable()) return;
      const errorCode = timeout.aborted
        ? "timeout"
        : error instanceof QuotaExceeded || error instanceof TokenBudgetExceeded
          ? "budget"
          : "failed";
      console.error(
        JSON.stringify({
          type: "phone-task-failed",
          taskId: id,
          kind: task.kind,
          code: errorCode,
          error: error instanceof Error ? error.name : "UnknownError",
        }),
      );
      await store.finish(ownerUserId, id, { status: "failed", errorCode });
    } finally {
      clearInterval(beat);
      running.delete(id);
      // 取消是马上答的，对话要过一会儿才停稳，停稳时整段存一遍。这中间删掉的任务，再删一次；没删到的由巡查补。
      // 在别的进程里删的，这边不一定知道，所以每次都看。
      await runAsTenant(ownerUserId, async () => deps.windDown?.(thread)).catch(
        leftoverFailed(id),
      );
      await clearLeftover(ownerUserId, id);
    }
  }

  async function runClaimed(
    payload: Record<string, unknown>,
    attempt: number,
    lost: AbortSignal,
  ) {
    const { ownerUserId, taskId } = payloadSchema.parse(payload);
    if (await deps.isRevoked(ownerUserId)) {
      await store.cancel(ownerUserId);
      return;
    }
    // 派的时候同意过，排着队时协议换了版本、改了内容，或换绑了熊宝账号：不开工、不花钱，说清楚原因，退回次数。
    if (await consentDue(ownerUserId)) {
      await store.stopShort(ownerUserId, taskId, "consent_required");
      return;
    }
    const task = await store.start(ownerUserId, taskId);
    if (task) await run(task, attempt, lost);
  }

  /** 领一件跑完。没有可领的答 false。 */
  async function drain(): Promise<boolean> {
    const owner = `${deps.owner}:${randomUUID()}`;
    const [item] = await queue.claim({
      kind: PHONE_TASK_KIND,
      owner,
      leaseMs: LEASE_MS,
      limit: 1,
      maxAttempts: PHONE_TASK_RUNS,
    });
    if (!item) return false;
    const held = { kind: PHONE_TASK_KIND, key: item.key, owner };
    const lost = new AbortController();
    const renew = setInterval(() => {
      void queue.renew({ ...held, leaseMs: LEASE_MS }).then(
        (kept) => {
          if (!kept) lost.abort();
        },
        () => lost.abort(),
      );
    }, LEASE_MS / 3);
    renew.unref?.();
    try {
      const claimed = await runAsClaimedTenant(
        item,
        item.payload.ownerUserId,
        () => runClaimed(item.payload, item.attempts, lost.signal),
      );
      if (!claimed.ran)
        console.error(
          JSON.stringify({
            type: "phone-task-untrusted-tenant",
            key: item.key,
            reason: claimed.reason,
          }),
        );
      await queue.finish(held);
    } catch (error) {
      await queue.release({
        ...held,
        delayMs: 0,
        reason: error instanceof Error ? error.name : "UnknownError",
      });
      throw error;
    } finally {
      clearInterval(renew);
    }
    return true;
  }

  /** 马上开始领，不等巡查；一个进程最多同时跑 {@link AT_ONCE} 件，跑完一件接着领。 */
  function startSoon() {
    if (drains >= AT_ONCE) return;
    drains += 1;
    const work = asPlatform(async () => {
      while (await drain());
    })
      .catch((error: unknown) =>
        console.error(
          JSON.stringify({
            type: "phone-task-drain-error",
            error: reasonWithoutStatement(error),
          }),
        ),
      )
      .finally(() => {
        drains -= 1;
        kicked.delete(work);
      });
    kicked.add(work);
  }

  const offer = (ownerUserId: string, taskId: string) =>
    runAsTenant(ownerUserId, () =>
      queue.offer({
        kind: PHONE_TASK_KIND,
        key: taskId,
        payload: { ownerUserId, taskId },
      }),
    );

  /** 没动静的：被打断的接着跑，等太久的收成失败。 */
  async function takeOver(): Promise<void> {
    for (const task of await store.quiet(QUIET_MS)) {
      const lost = Date.now() - task.updatedAt.getTime() > LOST_MS;
      const over = lost || !config.enabled;
      // 停得太久的、总开关关着的不接着做，收成失败。换了协议或停得太久的，还没开工的退回次数。
      if (over && (await consentDue(task.ownerId)))
        await store.stopShort(task.ownerId, task.id, "consent_required");
      else if (lost)
        await store.stopShort(task.ownerId, task.id, "interrupted", LOST_MS);
      else if (over)
        await store.finish(task.ownerId, task.id, {
          status: "failed",
          errorCode: "paused",
        });
      // 建好任务、还没排队就断了的，这里补排；已经排着的不会重复。
      else await offer(task.ownerId, task.id);
    }
    if (config.enabled) startSoon();
  }

  return {
    async kick(ownerUserId: string, taskId: string): Promise<void> {
      await offer(ownerUserId, taskId);
      startSoon();
    },

    /** 取消；在本进程跑着的立刻停，在别的进程跑着的几秒内停。 */
    async cancel(ownerUserId: string, taskId?: string): Promise<void> {
      for (const id of await store.cancel(ownerUserId, taskId))
        running.get(id)?.abort();
    },

    /** 一分钟一次：接上被打断的，收掉没人管的，清掉过期的和删了又存回来的。 */
    async sweep(): Promise<void> {
      const steps = [
        takeOver,
        () => store.purgeExpired(),
        clearLeftovers,
        () =>
          queue.purge({
            kind: PHONE_TASK_KIND,
            olderThanMs: DAY_MS,
            maxAttempts: PHONE_TASK_RUNS,
          }),
      ];
      // 一步出错不挡后面的：不然前面一直出错，内容就一直清不掉。
      const failures: unknown[] = [];
      for (const step of steps)
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      if (failures.length > 0)
        throw new AggregateError(
          failures,
          failures.map(reasonWithoutStatement).join("；"),
        );
    },

    /** 都跑完之后答（测试和退出时用）。 */
    async idle(): Promise<void> {
      while (kicked.size > 0) await Promise.allSettled([...kicked]);
    },
  };
}
