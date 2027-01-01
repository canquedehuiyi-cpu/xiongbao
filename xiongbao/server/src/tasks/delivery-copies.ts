import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { FILE_VERSION_MAX_BYTES } from "../../../shared/file-version";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import { attachments, tasks } from "../db/schema";
import { runAsTenant } from "../tenant/context";
import {
  type DeliverableRef,
  isDeliverableRef,
  type TaskProjector,
} from "./projector";

/**
 * 交付时把文件另存一份。
 *
 * 同一个员工的所有对话共用一个工作区，交付卡上又只记相对路径：在另一段对话里写一份同名的文件，旧卡打开的
 * 就是别的客户的内容；文件被改、被删，当时交的那一份也找不回来。所以交付那一刻从员工电脑上把文件读出来，
 * 算好摘要、留一份底，卡上的下载和预览都认这一份（`computer/artifact-access.ts` 的 `resolveKeptArtifact`）。
 *
 * 存在 `attachments` 表里：文件字节本来就按对话存在那里，跟着对话一起删、一起备份，行级权限只让卡的主人读到。
 * 这些行带着 {@link DELIVERY_COPY_GROUP} 这个标记、一存下就有 `attached_at`（不会被清扫）；附件自己的读取路由
 * 和发给模型的那条路都不认它们（`channels/attachments.ts`），只能经交付卡、过了下载规则才打得开。
 *
 * 留底不能拖住或弄坏交付：读不到、太大、存失败，都只是少一份底。摘要照记，卡上的链接就先核对工作区里现在的
 * 那一份，不一样就如实说「后来改过」；连摘要都没有的（太大、读不到、这之前的旧卡），页面写明没有留底。
 */

/** `attachments.upload_group` 上的标记：这一行是交付留底，不是谁上传的附件。 */
export const DELIVERY_COPY_GROUP = "delivery-copy";

/** 一次交付最多留这么多字节的底；再多的文件只记摘要。单个文件的上限是 {@link FILE_VERSION_MAX_BYTES}。 */
export const DELIVERY_COPY_TOTAL_BYTES = 32 * 1024 * 1024;

/** 一次交付读文件总共最多等这么久：到点就不再读，交付照常往下走。 */
const READ_BUDGET_MS = 20_000;

/** 找这件活属于哪段对话时，最多往上找几层上级任务。 */
const PARENTS_MAX = 5;

type KeptFile = NonNullable<DeliverableRef["keptFiles"]>[number];

/** 从员工电脑上读到的：要记进交付物的 `files`，和先拿在手里、等交付成立才存下的字节。 */
export type TakenCopies = {
  tenantId: string;
  taskId: string;
  files: KeptFile[];
  rows: { id: string; channelId: string; path: string; bytes: Uint8Array }[];
};

export type DeliveryCopies = {
  /** 交付成立之前读文件。从不抛错：什么都没读到就是 `undefined`。 */
  take(input: {
    tenantId: string;
    /** 卡的 id；只知道是哪一轮时给 `runRef`，只认还没人跟、还没结束的卡。 */
    card: { taskId: string; agentId: string } | { runRef: string };
    paths: readonly string[];
  }): Promise<TakenCopies | undefined>;
  /** 交付成立之后存下。卡上没写着这一份的不存；从不抛错。 */
  store(taken: TakenCopies | undefined): Promise<void>;
};

/** 读员工工作区里的一份文件（`ComputerGateway.readForCheck`）：太大、没有、读不了各有各的答案。 */
export type CopyReader = (input: {
  tenantId: string;
  agentId: string;
  path: string;
  maxBytes: number;
  signal: AbortSignal;
}) => Promise<Uint8Array | "too-large" | null>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 一行日志。失败原因一律写 `reasonWithoutStatement(error)`：查询出错时 `error.message` 带着全部绑定参数，
 * 存底那一句的参数里就有文件全文，客户的内容会整份进日志。
 */
function log(type: string, detail: Record<string, unknown>) {
  console.error(
    JSON.stringify({ type, ...detail, timestamp: new Date().toISOString() }),
  );
}

/** 到点就不等了，哪怕下面那一层没理会 `signal`。 */
function within<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const give = () => reject(signal.reason);
    if (signal.aborted) return give();
    signal.addEventListener("abort", give, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", give);
    });
  });
}

/** 一份交付物里登记的留底；形状不对的不算。 */
function keptFilesOf(value: unknown): KeptFile[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (file): file is KeptFile =>
      typeof file === "object" &&
      file !== null &&
      typeof (file as KeptFile).path === "string" &&
      typeof (file as KeptFile).sha256 === "string",
  );
}

export function createDeliveryCopies(
  database: Database,
  read: CopyReader,
  options: { totalBytes?: number; budgetMs?: number } = {},
): DeliveryCopies {
  const totalBytes = options.totalBytes ?? DELIVERY_COPY_TOTAL_BYTES;
  const budgetMs = options.budgetMs ?? READ_BUDGET_MS;

  /** 这一轮收尾要推进的那张卡（`projector.ts` 的 `finished` 认的同一种）：有人跟着的、已经结束的都不是。 */
  async function cardOfRun(tenantId: string, runRef: string) {
    const [card] = await database
      .select({ taskId: tasks.id, agentId: tasks.executorAgentId })
      .from(tasks)
      .where(
        and(
          eq(tasks.tenantId, tenantId),
          eq(tasks.runRef, runRef),
          eq(tasks.tracked, false),
          notInArray(tasks.status, ["done", "cancelled"]),
        ),
      )
      .limit(1);
    return card?.agentId
      ? { taskId: card.taskId, agentId: card.agentId }
      : undefined;
  }

  /**
   * 这件活在哪段对话里：卡上记的频道或线程，没有就看它的上级任务（交接出去的活、流程里的一步）。
   * 都找不到就没有地方可存，只记摘要。
   */
  async function channelOf(tenantId: string, taskId: string) {
    const rows = (await database.execute(sql`
      with recursive line as (
        select id, parent_task_id, channel_ref, thread_ref, 0 as up
        from tasks where tenant_id = ${tenantId} and id = ${taskId}::uuid
        union all
        select above.id, above.parent_task_id, above.channel_ref, above.thread_ref, line.up + 1
        from tasks above join line on above.id = line.parent_task_id
        where above.tenant_id = ${tenantId} and line.up < ${PARENTS_MAX}::integer
      ), refs as (
        select up, unnest(array[channel_ref, thread_ref]) as ref from line
      )
      select channels.id as "id"
      from refs
      left join intelligence_channel_mappings own
        on own.thread_id = refs.ref and own.user_id = ${tenantId}
      left join group_bot_threads shared
        on shared.thread_id = refs.ref and shared.owner_user_id = ${tenantId}
      join channels
        on channels.id = coalesce(own.channel_id, shared.channel_id, refs.ref)
        and channels.deleted_at is null
      order by refs.up
      limit 1
    `)) as unknown as { id: string }[];
    return rows[0]?.id;
  }

  /** 这张卡已经留过底、字节也确实在的文件：同一份内容再交一次，不再存第二份。 */
  async function heldOn(tenantId: string, taskId: string) {
    const [card] = await database
      .select({ ref: tasks.deliverableRef })
      .from(tasks)
      .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)))
      .limit(1);
    const held = keptFilesOf(
      (card?.ref as DeliverableRef | null | undefined)?.keptFiles,
    ).filter((file) => file.id !== undefined && UUID.test(file.id));
    if (held.length === 0) return [];
    const there = new Set(
      (
        await database
          .select({ id: attachments.id })
          .from(attachments)
          .where(
            inArray(
              attachments.id,
              held.map((file) => file.id as string),
            ),
          )
      ).map((row) => row.id),
    );
    return held.filter((file) => there.has(file.id as string));
  }

  return {
    async take({ tenantId, card, paths }) {
      if (paths.length === 0) return undefined;
      try {
        const found =
          "runRef" in card
            ? await runAsTenant(tenantId, () =>
                cardOfRun(tenantId, card.runRef),
              )
            : card;
        if (!found) return undefined;
        const { taskId, agentId } = found;
        const { channelId, held } = await runAsTenant(tenantId, async () => ({
          channelId: await channelOf(tenantId, taskId),
          held: await heldOn(tenantId, taskId),
        }));
        const taken: TakenCopies = { tenantId, taskId, files: [], rows: [] };
        const signal = AbortSignal.timeout(budgetMs);
        let total = 0;
        for (const path of new Set(paths)) {
          let bytes: Awaited<ReturnType<CopyReader>>;
          try {
            bytes = await within(
              signal,
              read({
                tenantId,
                agentId,
                path,
                maxBytes: FILE_VERSION_MAX_BYTES,
                signal,
              }),
            );
          } catch (error) {
            // 电脑没应答或者超时：剩下的也不再等。
            log("delivery-copy-unreadable", {
              taskId,
              path,
              reason: reasonWithoutStatement(error),
            });
            break;
          }
          if (!(bytes instanceof Uint8Array)) continue;
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          const again = held.find(
            (file) => file.path === path && file.sha256 === sha256,
          );
          if (again) {
            taken.files.push(again);
            continue;
          }
          if (!channelId || total + bytes.byteLength > totalBytes) {
            taken.files.push({ path, sha256 });
            continue;
          }
          const id = randomUUID();
          total += bytes.byteLength;
          taken.files.push({ path, sha256, id });
          taken.rows.push({ id, channelId, path, bytes });
        }
        return taken.files.length > 0 ? taken : undefined;
      } catch (error) {
        log("delivery-copy-failed", {
          tenantId,
          reason: reasonWithoutStatement(error),
        });
        return undefined;
      }
    },

    async store(taken) {
      if (!taken) return;
      const { tenantId, taskId } = taken;
      for (const { id, channelId, path, bytes } of taken.rows) {
        try {
          /*
           * 卡上写着这一份、而且真的交了（等验收，或已经验收）才存：这句话自己查，不靠调用方记得。
           * 一轮停在审批上时卡还在「需要操作」，不算交付，不留。
           */
          await runAsTenant(tenantId, () =>
            database.execute(sql`
              insert into attachments
                (id, channel_id, uploaded_by, upload_group, name, mime_type, size_bytes, bytes, attached_at)
              select
                ${id}::uuid, ${channelId}::text, ${tenantId}::text, ${DELIVERY_COPY_GROUP}::text,
                ${path.split("/").pop() || path}::text, 'application/octet-stream',
                ${bytes.byteLength}::integer, ${Buffer.from(bytes)}::bytea, now()
              from tasks
              where tasks.tenant_id = ${tenantId} and tasks.id = ${taskId}::uuid
                and tasks.status in ('awaiting_review', 'done')
                and jsonb_path_exists(
                  tasks.deliverable_ref, '$.keptFiles[*] ? (@.id == $id)',
                  jsonb_build_object('id', ${id}::text))
            `),
          );
        } catch (error) {
          log("delivery-copy-not-stored", {
            taskId,
            path,
            reason: reasonWithoutStatement(error),
          });
        }
      }
    },
  };
}

/**
 * 没调用 `deliver_task` 就结束的一轮也会把卡推到等验收、带上它写过的文件（`auto-delivery.ts`）：那也是交付，
 * 一样留底。包在看板外面，派活和群聊两处收尾都不用改。
 */
export function withDeliveryCopies(
  board: TaskProjector,
  copies: DeliveryCopies,
): TaskProjector {
  return {
    ...board,
    async finished(input) {
      const ref = input.deliverableRef;
      const taken =
        !input.failed && !input.stopped && isDeliverableRef(ref)
          ? await copies.take({
              tenantId: input.tenantId,
              card: { runRef: input.runRef },
              paths: ref.workspaceFiles ?? [],
            })
          : undefined;
      await board.finished(
        taken
          ? {
              ...input,
              deliverableRef: {
                ...(ref as DeliverableRef),
                keptFiles: taken.files,
              },
            }
          : input,
      );
      await copies.store(taken);
    },
  };
}

/**
 * 这张卡交付时留下的某一份文件，没有就是 null。
 *
 * 只在这个人自己的租户里找：卡是他的，留底才是他的。卡上现在记着的、和每一次交付那一行流水里记着的都算：
 * 退回重做以后，旧交付卡还是要打开当时那一份。员工对得上才给（卡现在的负责员工，或当时交付的那位）。
 */
export function readDeliveryCopy(
  database: Database,
  tenantId: string,
  wanted: { taskId: string; agentId: string; path: string; sha256: string },
): Promise<Uint8Array | null> {
  return runAsTenant(tenantId, async () => {
    if (!UUID.test(wanted.taskId)) return null;
    const lists = (await database.execute(sql`
      select deliverable_ref->'keptFiles' as "files" from tasks
      where tenant_id = ${tenantId} and id = ${wanted.taskId}::uuid
        and executor_agent_id = ${wanted.agentId}
      union all
      select detail->'deliverable'->'keptFiles' from task_events
      where tenant_id = ${tenantId} and task_id = ${wanted.taskId}::uuid
        and kind = 'delivered' and actor = ${`agent:${wanted.agentId}`}
    `)) as unknown as { files: unknown }[];
    const ids = lists
      .flatMap((list) => keptFilesOf(list.files))
      .filter(
        (file) => file.path === wanted.path && file.sha256 === wanted.sha256,
      )
      .flatMap((file) => (file.id && UUID.test(file.id) ? [file.id] : []));
    if (ids.length === 0) return null;
    const [copy] = await database
      .select({ bytes: attachments.bytes })
      .from(attachments)
      .where(
        and(
          eq(attachments.tenantId, tenantId),
          eq(attachments.uploadGroup, DELIVERY_COPY_GROUP),
          inArray(attachments.id, ids),
        ),
      )
      .limit(1);
    return copy?.bytes ?? null;
  });
}
