import { randomUUID } from "node:crypto";
import {
  and,
  eq,
  exists,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { takeBackAcpTurns } from "../agents/acp/account-cut";
import { FINAL_ACP_TURN_STATUSES } from "../agents/acp/turns";
import { createAuditStore, recordAuditEvent } from "../audit";
import { takeBackWaits } from "../computer/account-cut";
import type { Database } from "../db/client";
import {
  acpTurns,
  approvalConversationGrants,
  approvalRequests,
  approvalRules,
  teamBotConsents,
  workItems,
} from "../db/schema";
import { dropWaitingActions } from "../devices/queue";
import { endCarriedOnGoals, lockGoals } from "../responsibilities/account-cut";
import { holdCards } from "../tasks/account-cut";
import type { TaskProjector } from "../tasks/projector";
import { runAsTenant } from "../tenant/context";
import { ownAlsoEnds, stopQueuedTurns } from "../xiongbao-account/sign-in";
import { ATTEMPTS } from "./lines";
import {
  personQuestionSchema,
  questionAnswerId,
  questionCardRef,
} from "./questions";
import type { ApprovalRecord } from "./types";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** 退回重批的那一条，卡片上在原来的理由前面写的话。 */
export const REOPENED_REASON =
  "你之前批准过，但还没执行，熊宝账号就停用或注销了，那次批准已作废。看过没问题就重新批准，不会自己执行。";

/**
 * 这一条是退回重批的。还在等、却有决定过的时间，只有 {@link takeBackUndone} 会这样写。
 */
export const wasReopened = (
  request: Pick<ApprovalRecord, "status" | "decidedAt">,
): boolean => request.status === "pending" && request.decidedAt !== null;

/** 外部员工要的许可，它那一轮还在等什么状态。 */
const ofAcpTurn = (transaction: Transaction, status: SQL | undefined) =>
  exists(
    transaction
      .select({ one: sql`1` })
      .from(acpTurns)
      .where(
        and(
          sql`${approvalRequests.action}->>'toolRef' like 'acp/%'`,
          sql`${acpTurns.turnId} = ${approvalRequests.action}->'target'->'acp'->>'turnId'`,
          status,
        ),
      ),
  );

/** 答复已经写给电脑、还不知道到没到的许可，断开时在动作上记的一笔（{@link reopenLostAnswer}）。 */
const SENT_BEFORE_CUT = "accountCut";
export const sentBeforeCut = ({
  status,
  consumedAt,
  action,
}: Pick<ApprovalRecord, "status" | "consumedAt" | "action">): boolean =>
  status === "approved" && consumedAt !== null && SENT_BEFORE_CUT in action;

/**
 * 绑着的熊宝账号断开时，把这个人已经批准、还没执行的动作退回「等本人批准」。
 *
 * 批准上没记是用哪种登录点的，分不出是不是熊宝那条，所以都要他用原来的登录重新看一遍。动作、对话和停着的那一轮
 * 都原样留着，原来那次批准在审计里；已经开始执行的不动。「总是允许」和「这次对话里都允许」连同那次存下的规则一起
 * 收回，不然员工再试一次就放行了。
 *
 * 只认还排着队要执行的（`approval.resume`），和外部员工还在等、答复没送到电脑的许可（批准时他的电脑不在线）。队列里的
 * 那一项删掉而不是标记做完：重新批准时用的是同一个编号，留着就排不进去了。正拿着它的那个副本去领取时会看到又在等，
 * 不会执行；没送到的许可再送之前也会重看一眼（`agents/acp/permissions.ts`）。
 *
 * 在这个人自己的帧里、和断开同一笔事务里调。答提交以后要做的事：把看板上的卡停回去。
 */
async function reopenUnrunApprovals(
  transaction: Transaction,
  ownerUserId: string,
  board?: TaskProjector,
): Promise<() => void> {
  const queued = and(
    eq(workItems.kind, "approval.resume"),
    eq(workItems.key, approvalRequests.id),
    isNull(workItems.finishedAt),
  );
  const waiting = await transaction
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.ownerUserId, ownerUserId),
        eq(approvalRequests.status, "approved"),
        isNull(approvalRequests.result),
        sql`${approvalRequests.decision} <> 'handled'`,
        or(
          exists(
            transaction.select({ one: sql`1` }).from(workItems).where(queued),
          ),
          and(
            isNull(approvalRequests.consumedAt),
            ofAcpTurn(transaction, eq(acpTurns.status, "awaiting")),
          ),
        ),
      ),
    )
    .for("update");
  for (const request of waiting)
    await withdrawDecision(transaction, ownerUserId, request);
  await transaction
    .update(approvalRequests)
    .set({
      action: sql`${approvalRequests.action} || jsonb_build_object(${SENT_BEFORE_CUT}::text, true)`,
    })
    .where(
      and(
        eq(approvalRequests.ownerUserId, ownerUserId),
        eq(approvalRequests.status, "approved"),
        isNull(approvalRequests.result),
        isNotNull(approvalRequests.consumedAt),
        ofAcpTurn(
          transaction,
          notInArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES]),
        ),
      ),
    );
  return () => {
    for (const request of waiting) waitAgain(request, board);
  };
}

/** 退回以后，看板上的卡停回去等本人。 */
const waitAgain = (
  {
    id,
    ownerUserId,
    action,
  }: Pick<ApprovalRecord, "id" | "ownerUserId" | "action">,
  board?: TaskProjector,
) =>
  void board
    ?.needsAction({
      tenantId: ownerUserId,
      runRef: action.runId,
      approvalId: id,
      ...(action.continuation?.cardRef
        ? { cardRef: action.continuation.cardRef }
        : {}),
    })
    .catch((error) => console.error("task projection failed", error));

type Withdrawn = Pick<typeof approvalRequests.$inferSelect, "id" | "action">;

/** 一条批准退回「等本人批准」，连同那次存下的「这次对话里都允许」和「总是允许」。 */
async function withdrawDecision(
  transaction: Transaction,
  ownerUserId: string,
  { id, action }: Withdrawn,
): Promise<void> {
  await transaction
    .update(approvalConversationGrants)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(approvalConversationGrants.ownerUserId, ownerUserId),
        eq(approvalConversationGrants.approvalId, id),
        isNull(approvalConversationGrants.revokedAt),
      ),
    );
  // 规则上没记是哪条请求存下的，但和那次决定在同一笔事务里，时间一模一样。
  await transaction
    .update(approvalRules)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(approvalRules.ownerUserId, ownerUserId),
        eq(approvalRules.botId, action.botId),
        eq(approvalRules.toolRef, action.toolRef),
        isNull(approvalRules.revokedAt),
        sql`${approvalRules.createdAt} = (select r.decided_at from approval_requests r where r.id = ${id} and r.decision = 'allow_always')`,
      ),
    );
  await transaction
    .delete(workItems)
    .where(and(eq(workItems.kind, "approval.resume"), eq(workItems.key, id)));
  await transaction
    .update(approvalRequests)
    .set({
      status: "pending",
      decision: null,
      consumedAt: null,
      action: sql`${approvalRequests.action} - ${SENT_BEFORE_CUT}::text`,
    })
    .where(eq(approvalRequests.id, id));
  await recordAuditEvent(createAuditStore(transaction as unknown as Database), {
    eventType: "approval.withdrawn",
    targetType: "approval",
    targetId: id,
    initiator: { kind: "deployment" },
    payload: {
      bot: action.botId,
      tool: action.toolRef,
      reason: REOPENED_REASON,
    },
  });
}

/** 一条还算数的批准单独退回；已经不在了、已经执行了的答 null。`more` 是还要满足的。 */
const withdrawOne = (
  database: Database,
  { id, ownerUserId }: Pick<ApprovalRecord, "id" | "ownerUserId">,
  more: SQL | undefined,
): Promise<ApprovalRecord | null> =>
  runAsTenant(ownerUserId, () =>
    database.transaction(async (transaction) => {
      const [request] = await transaction
        .select()
        .from(approvalRequests)
        .where(
          and(
            eq(approvalRequests.id, id),
            eq(approvalRequests.ownerUserId, ownerUserId),
            eq(approvalRequests.status, "approved"),
            isNull(approvalRequests.result),
            more,
          ),
        )
        .for("update");
      if (!request) return null;
      await withdrawDecision(transaction, ownerUserId, request);
      return {
        ...request,
        status: "pending",
        decision: null,
        consumedAt: null,
      };
    }),
  );

/**
 * 外部员工的电脑又报了同一个许可：上次的答复写出去了却没到。那次批准是熊宝账号断开以前点的，就不再用，退回等本人再批，
 * 账号恢复或换绑了也一样；断开以后才点的照旧再送一遍。答退回后的那一条，不用退的答 null。
 */
export const reopenLostAnswer = (
  database: Database,
  request: Pick<ApprovalRecord, "id" | "ownerUserId">,
): Promise<ApprovalRecord | null> =>
  withdrawOne(
    database,
    request,
    sql`${approvalRequests.action} ? ${SENT_BEFORE_CUT}`,
  );

/**
 * 和断开撞在同一刻提交的批准：断开没看见它，它排的队却记上了断开。轮到它时还没执行的，一样退回去，不当作结束。
 * 答退了没有。
 */
export async function reopenStoppedApproval(
  database: Database,
  request: Pick<ApprovalRecord, "id" | "ownerUserId">,
  board?: TaskProjector,
): Promise<boolean> {
  const reopened = await withdrawOne(
    database,
    request,
    and(
      isNull(approvalRequests.consumedAt),
      sql`${approvalRequests.decision} <> 'handled'`,
    ),
  );
  if (reopened) waitAgain(reopened, board);
  return reopened !== null;
}

/**
 * 一次回答退回没回答，原来答的写在说明里，不用重想。答提交以后要做的事：把看板上的卡停回去。
 *
 * 再答的那次换一个消息 id：停下的那一轮可能已经把原来的回答记进对话，同一个 id 只认先记的那条，员工会照旧
 * 的回答做。
 */
async function reopenAnswer(
  transaction: Transaction,
  ownerUserId: string,
  { key, payload }: { key: string; payload: unknown },
  board?: TaskProjector,
): Promise<() => void> {
  const { question, response } = payload as {
    question: unknown;
    response: string;
  };
  const parsed = personQuestionSchema.safeParse(question);
  if (!parsed.success) return () => {};
  const why = [
    `你之前答过「${response.slice(0, 1000)}」，还没处理完，熊宝账号就停用或注销了。请再答一次，不会自己接着做。`,
    parsed.data.why ?? "",
  ]
    .join("")
    .slice(0, 6000);
  await transaction
    .update(workItems)
    .set({
      finishedAt: null,
      payload: sql`${workItems.payload} || jsonb_build_object('why', ${why}::text, 'reopened', true, 'answerId', ${questionAnswerId(`${key}:${randomUUID()}`)}::text)`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(workItems.kind, "person.question"),
        eq(workItems.tenantId, ownerUserId),
        eq(workItems.key, key),
      ),
    );
  const runRef = questionCardRef(parsed.data);
  return () =>
    void board
      ?.needsAction({ tenantId: ownerUserId, runRef, approvalId: key })
      .catch((error) => console.error("task projection failed", error));
}

/**
 * 已经回答、还没轮到接着跑的问题，退回没回答。那次回答是凭哪种登录给的没记下来，由本人用原来的登录再答一次。
 * 正在跑的由断开停下，停下以后由拿着它的那一边退（{@link reopenStoppedAnswer}）。
 */
async function reopenUnrunAnswers(
  transaction: Transaction,
  ownerUserId: string,
  board?: TaskProjector,
): Promise<() => void> {
  const answers = await transaction
    .delete(workItems)
    .where(
      and(
        eq(workItems.kind, "person.response"),
        eq(workItems.tenantId, ownerUserId),
        isNull(workItems.finishedAt),
        isNull(workItems.claimedBy),
        // 早先试过、没成的不会再接着跑，和这次断开无关，不动。
        lt(workItems.attempts, ATTEMPTS["person.response"]),
      ),
    )
    .returning({ key: workItems.key, payload: workItems.payload });
  const after: (() => void)[] = [];
  for (const answer of answers)
    after.push(await reopenAnswer(transaction, ownerUserId, answer, board));
  return () => {
    for (const each of after) each();
  };
}

/** 断开时正在处理、被停下的那次回答，退回去。只有还拿着它的（`claimedBy`）才能退。 */
export async function reopenStoppedAnswer(
  database: Database,
  item: { key: string; tenantId: string; claimedBy: string },
  board?: TaskProjector,
): Promise<void> {
  const after = await runAsTenant(item.tenantId, () =>
    database.transaction(async (transaction) => {
      const [answer] = await transaction
        .delete(workItems)
        .where(
          and(
            eq(workItems.kind, "person.response"),
            eq(workItems.tenantId, item.tenantId),
            eq(workItems.key, item.key),
            eq(workItems.claimedBy, item.claimedBy),
          ),
        )
        .returning({ key: workItems.key, payload: workItems.payload });
      return answer && reopenAnswer(transaction, item.tenantId, answer, board);
    }),
  );
  after?.();
}

/**
 * 绑着的熊宝账号断开时，这个人已经定了、还没做的都收回来：批准和回答退回去等他本人再定，还排着队的不再开新的
 * 一轮，正要接着做的长期目标写明停在哪，等着电脑上线的操作作废，停在电脑前等他的到此为止，在跟的活不再自动催，对共享员工点过、还没用掉的「允许
 * 一次」重新问。都在断开的那一笔事务里，答提交以后要做的事。`tell`：停在电脑前等他的那一轮，在原来的对话里说一声。
 */
export async function takeBackUndone(
  transaction: Transaction,
  ownerUserId: string,
  board?: TaskProjector,
  tell?: Parameters<typeof takeBackWaits>[2]["tell"],
): Promise<() => void> {
  const keepOwn = !(await ownAlsoEnds(ownerUserId, transaction));
  await lockGoals(transaction, ownerUserId);
  await dropWaitingActions(transaction, ownerUserId, { keepOwn });
  await takeBackAcpTurns(transaction, ownerUserId, { keepOwn });
  await holdCards(transaction, ownerUserId);
  const waits = await takeBackWaits(transaction, ownerUserId, {
    keepOwn,
    board,
    tell,
  });
  const goals = await endCarriedOnGoals(transaction, ownerUserId, {
    keepOwn,
    board,
    tell,
  });
  const approvals = await reopenUnrunApprovals(transaction, ownerUserId, board);
  const answers = await reopenUnrunAnswers(transaction, ownerUserId, board);
  await stopQueuedTurns(transaction, ownerUserId);
  await transaction
    .delete(teamBotConsents)
    .where(
      and(
        eq(teamBotConsents.userId, ownerUserId),
        eq(teamBotConsents.decision, "once"),
      ),
    );
  return () => {
    waits();
    goals();
    approvals();
    answers();
  };
}
