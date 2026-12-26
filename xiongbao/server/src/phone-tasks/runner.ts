import { randomUUID } from "node:crypto";
import type { HeadlessTool } from "@xiongbao/toolkit/headless-tools";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { z } from "zod";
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

  async function run(task: PhoneTask, attempt: number, lost: AbortSignal) {
    const { id, ownerUserId } = task;
    const cancelled = new AbortController();
    const timeout = AbortSignal.timeout(config.timeoutMs);
    running.set(id, cancelled);
    // 取消可能发生在别的进程里，所以也看数据库。
    const beat = setInterval(() => {
      void store.beat(ownerUserId, id).then(
        (live) => {
          if (!live) cancelled.abort();
        },
        () => {},
      );
    }, deps.beatMs ?? BEAT_MS);
    beat.unref?.();
    const seen = new Set<string>();
    try {
      const tools = await toolsFor(task, seen);
      const { replyText } = await inPhoneTaskTurn(tools, () =>
        deps.runTurn({
          ownerUserId,
          tenantId: ownerUserId,
          routineId: `phone-task:${id}`,
          agentId: avatarAgentId(ownerUserId),
          threadId: phoneTaskThread(id, attempt),
          instruction: phoneTaskInstruction(task),
          initiator: phoneTaskInitiator(id),
          // 建任务时已经记过次数，也不进任务看板。
          cardOwnedByCaller: true,
          signal: AbortSignal.any([cancelled.signal, timeout, lost]),
        }),
      );
      const reply = readReply(task, replyText, seen);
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
    // 派的时候同意过，排着队时协议换了版本、改了内容，或换绑了熊宝账号：不开工、不花钱，说清楚原因。
    if (await consentDue(ownerUserId)) {
      await store.finish(ownerUserId, taskId, {
        status: "failed",
        errorCode: "consent_required",
      });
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
            error: error instanceof Error ? error.message : String(error),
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

    /** 一分钟一次：接上被打断的，收掉没人管的，清掉过期的。 */
    async sweep(): Promise<void> {
      for (const task of await store.quiet(QUIET_MS)) {
        // 总开关关着：关之前没做完的收成失败，不再花钱。
        if (!config.enabled)
          await store.finish(task.ownerId, task.id, {
            status: "failed",
            errorCode: "paused",
          });
        else if (Date.now() - task.updatedAt.getTime() > LOST_MS)
          await store.finish(task.ownerId, task.id, {
            status: "failed",
            errorCode: "interrupted",
          });
        // 建好任务、还没排队就断了的，这里补排；已经排着的不会重复。
        else await offer(task.ownerId, task.id);
      }
      if (config.enabled) startSoon();
      await store.purgeExpired();
      await queue.purge({
        kind: PHONE_TASK_KIND,
        olderThanMs: 24 * 60 * 60_000,
        maxAttempts: PHONE_TASK_RUNS,
      });
    },

    /** 都跑完之后答（测试和退出时用）。 */
    async idle(): Promise<void> {
      while (kicked.size > 0) await Promise.allSettled([...kicked]);
    },
  };
}
