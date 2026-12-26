import { and, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { knowledgeNotebooks, projectWikiJobs } from "../db/schema";

const CUT_NOTE =
  "熊宝账号停用或注销了，说明书停在这里，不会自己接着写。写好的页都留着，要写完请再点一次。";

/**
 * 断开熊宝账号的那笔事务里：排着的、正在写的说明书都到此为止，电脑连上了也不再自己开工。正在写的那一轮随后由对话
 * 运行器停下，跑它的那条链看到任务已经结束，不再往下开。
 *
 * 任务没有记凭哪种登录点的，证明不了是原来的登录，所以都停；本人再点一次，从没写完的那几页接着写。
 */
export async function endWikiAtCut(
  transaction: Pick<Database, "select" | "update">,
  userId: string,
): Promise<void> {
  // 照编号的先后锁，和领取、放回队里一样（`jobs.ts` 的 `lockLive`），不会互相等住。
  const live = await transaction
    .select({ id: projectWikiJobs.id })
    .from(projectWikiJobs)
    .where(
      and(
        eq(projectWikiJobs.tenantId, userId),
        eq(projectWikiJobs.ownerUserId, userId),
        inArray(projectWikiJobs.status, ["queued", "running"]),
      ),
    )
    .orderBy(projectWikiJobs.id)
    .for("update");
  if (live.length === 0) return;
  const ended = await transaction
    .update(projectWikiJobs)
    .set({
      status: "incomplete",
      waitingForDevice: false,
      note: CUT_NOTE,
      updatedAt: new Date(),
    })
    .where(
      inArray(
        projectWikiJobs.id,
        live.map(({ id }) => id),
      ),
    )
    .returning({ notebookId: projectWikiJobs.notebookId });
  await transaction
    .update(knowledgeNotebooks)
    .set({
      projectWiki: sql`${knowledgeNotebooks.projectWiki} || ${JSON.stringify({ state: "incomplete" })}::text::jsonb`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(knowledgeNotebooks.tenantId, userId),
        inArray(
          knowledgeNotebooks.id,
          ended.map(({ notebookId }) => notebookId),
        ),
      ),
    );
}
