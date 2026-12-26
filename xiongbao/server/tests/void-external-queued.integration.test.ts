import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import {
  createDroppedTurnNotices,
  DROPPED_TURN,
  takeBackAcpTurns,
} from "../src/agents/acp/account-cut";
import { acpPromptOf, createAcpTurnStore } from "../src/agents/acp/turns";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction } from "../src/approvals/types";
import { createAuditStore } from "../src/audit";
import {
  createGroupConversations,
  createGroupStore,
} from "../src/channels/group";
import { createDatabase } from "../src/db/client";
import {
  acpTurns,
  agents,
  approvalRequests,
  channelAgents,
  channelMemberships,
  channels,
  groupBotThreads,
  groupMessages,
  revokedAccess,
  tasks,
  usageCounters,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { dropWaitingActions } from "../src/devices/queue";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { createDelivery } from "../src/tasks/delivery";
import { createTaskProjector } from "../src/tasks/projector";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_IN_GROUP,
  VOIDED_QUEUED,
  VOIDED_QUEUED_ACTED,
  VOIDED_REASON,
} from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import type { AccountClient } from "../src/xiongbao-account/client";
import { createAccountService } from "../src/xiongbao-account/service";
import { configureSignIn, ownAlsoEnds } from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(
  database,
  undefined,
  createQuotaService(database),
);
const turns = createAcpTurnStore(database);
const delivery = createDelivery(database);
const prefix = `queued-out-${randomUUID().slice(0, 8)}`;
const people: string[] = [];
const aigc = new Map<string, boolean>();
const answer = async (id: string) => ({
  id,
  userName: "熊宝用户",
  disabled: aigc.get(id) ?? true,
});

const store = createGroupStore(database, () => randomUUID());
const groups = createGroupConversations({
  store,
  queue: createWorkQueue(database),
  owner: `${prefix}-o`,
  // 和 index.ts 一样：能看见这个群的人才有名单。
  roster: async (ownerUserId, channelId) => {
    const rows = await runAsTenant(ownerUserId, () =>
      database
        .select({ id: channelAgents.agentId })
        .from(channelAgents)
        .innerJoin(channels, eq(channels.id, channelAgents.channelId))
        .innerJoin(
          channelMemberships,
          and(
            eq(channelMemberships.channelId, channels.id),
            eq(channelMemberships.userId, ownerUserId),
          ),
        )
        .where(eq(channelAgents.channelId, channelId)),
    );
    if (rows.length === 0) return null;
    return rows.map(({ id }) => ({
      id,
      name: "小赵",
      hiredBy: id.replace(/-bot$/, ""),
    }));
  },
  runTurn: async () => ({ replyText: "" }),
  caps: { maxDepth: 1, maxPerRun: 1 },
  mayAddress: async () => true,
  auditStore: { insert: async () => {} },
});

// 照 src/index.ts 的 `sayWhereAsked`：群里说不成的写进单聊；停着的人单聊写不进去。
const dm: string[] = [];
const tell = createDroppedTurnNotices({
  database,
  closeCard: (tenantId, runRef) =>
    board.finished({ tenantId, runRef, failed: true, onlyUnsettled: true }),
  tell: async ({ tenantId, agentId, threadId, turnId, text }) => {
    const line = {
      tenantId,
      agentId,
      threadId,
      id: `acp-dropped-${turnId}`,
      text,
    };
    if (await runAsTenant(tenantId, () => groups.sayFixed(line))) return true;
    if (await isAccessRevoked(database, tenantId)) throw new Error("写不进去");
    dm.push(`${threadId}: ${line.text}`);
    return true;
  },
});
const service = createAccountService({
  database,
  client: {
    exchange: answer,
    user: answer,
    entitlement: async () => ({ plan: "free", expiresAt: null }),
  } as unknown as AccountClient,
  createUser: async ({ email, name }) => {
    const id = `${prefix}-${randomUUID().slice(0, 8)}`;
    await database.insert(users).values({ id, email, name });
    return id;
  },
  auditStore: createAuditStore(database),
  // 逐句照 src/index.ts 的 onDisabled。
  onDisabled: async (userId) => {
    const keepOwn =
      !(await isAccessRevoked(database, userId)) &&
      !(await ownAlsoEnds(userId));
    await runAsTenant(userId, () =>
      database.transaction(async (transaction) => {
        await dropWaitingActions(transaction, userId, { keepOwn });
        await takeBackAcpTurns(transaction, userId, { keepOwn });
      }),
    );
    await tell(userId);
  },
});
configureSignIn({ database });

afterAll(async () => {
  configureSignIn({});
  await asPlatform(async () => {
    await database.delete(channels).where(like(channels.id, `${prefix}%`));
    await database.delete(tasks).where(inArray(tasks.tenantId, people));
    await database.delete(acpTurns).where(inArray(acpTurns.tenantId, people));
    await database
      .delete(revokedAccess)
      .where(like(revokedAccess.email, `%${prefix}%`));
    await database
      .delete(xiongbaoAccountLinks)
      .where(inArray(xiongbaoAccountLinks.userId, people));
  });
  await database.$client.close();
});

async function bear() {
  const accountId = randomUUID();
  aigc.set(accountId, false);
  const id = await service.enter(accountId);
  people.push(id);
  return { id, accountId };
}
async function mail() {
  const id = `${prefix}-${randomUUID().slice(0, 8)}`;
  people.push(id);
  await asPlatform(() =>
    database
      .insert(users)
      .values({ id, email: `${id}@acme.test`, name: "老用户" }),
  );
  return id;
}
/** 他的外部员工在一个共享群里，同事在群里交代了一件，排在他的电脑前。 */
async function asked(hirer: string, colleague: string) {
  const channelId = `${prefix}-ch-${randomUUID().slice(0, 8)}`;
  const agentId = `${hirer}-bot`;
  const turnId = randomUUID();
  const threadId = `${channelId}-thread`;
  await asPlatform(async () => {
    await database
      .insert(agents)
      .values({
        id: agentId,
        tenantId: hirer,
        name: "小赵",
        type: "built_in",
        configuration: {},
      } as never)
      .onConflictDoNothing();
    await database.insert(channels).values({
      id: channelId,
      tenantId: "team",
      name: "群",
      description: "",
      createdBy: colleague,
    } as never);
    await database
      .insert(channelAgents)
      .values({ channelId, agentId, tenantId: "team" } as never);
    for (const userId of new Set([hirer, colleague]))
      await database
        .insert(channelMemberships)
        .values({ channelId, userId, tenantId: "team" } as never);
    await database.insert(groupBotThreads).values({
      tenantId: "team",
      ownerUserId: colleague,
      channelId,
      agentId,
      threadId,
    } as never);
  });
  await runAsTenant(hirer, async () => {
    await board.opened({
      tenantId: hirer,
      title: "改一下说明",
      executorAgentId: agentId,
      source: "chat",
      runRef: `run-${turnId}`,
    });
    await turns.enqueue({
      tenantId: hirer,
      agentId,
      threadId,
      deviceId: "laptop",
      turnId,
      prompt: { content: [], runRef: `run-${turnId}` },
    });
  });
  return { channelId, turnId, threadId };
}
const left = async (id: string, channelId: string, reader: string) => ({
  card: await runAsTenant(id, () =>
    database
      .select({
        status: tasks.status,
        why: tasks.lastError,
        units: tasks.quotaUnits,
      })
      .from(tasks)
      .where(eq(tasks.tenantId, id)),
  ),
  counted: (
    await runAsTenant(id, () =>
      database
        .select({ value: usageCounters.value })
        .from(usageCounters)
        .where(
          and(
            eq(usageCounters.tenantId, id),
            eq(usageCounters.metric, "tasks"),
          ),
        ),
    )
  ).map(({ value }) => Number(value)),
  // 群里的同事自己读到的。
  group: await runAsTenant(reader, () =>
    database
      .select({ text: groupMessages.text, status: groupMessages.status })
      .from(groupMessages)
      .where(eq(groupMessages.channelId, channelId)),
  ),
});

for (const by of ["管理员", "熊宝账号"] as const)
  test(`${by}停用整个人：外部员工还排着的一轮留到恢复那一刻作废，退回次数、写明原因，群里不说是谁的账号`, async () => {
    const colleague = await mail();
    const { id, accountId } = await bear();
    const { channelId, turnId } = await asked(id, colleague);
    const status = () =>
      runAsTenant(id, () => turns.get(id, turnId)).then((row) => row?.status);
    const waiting = {
      card: [{ status: "running" as const, why: null, units: 1 }],
      counted: [1],
      group: [],
    };
    expect(await left(id, channelId, colleague)).toEqual(waiting);
    const turn = async (disabled: boolean) => {
      if (by === "熊宝账号") {
        aigc.set(accountId, disabled);
        await service.check(accountId);
      } else if (disabled) await suspendTenant(database, id, { id: "boss" });
      else await restoreTenant(database, id);
      expect(await isAccessRevoked(database, id)).toBe(disabled);
    };
    await turn(true);
    expect(await status()).toBe("queued");
    expect(await left(id, channelId, colleague)).toEqual(waiting);
    await turn(false);
    await tell(id);
    expect(await status()).toBe("cancelled");
    expect(await left(id, channelId, colleague)).toEqual({
      card: [{ status: "failed", why: VOIDED_REASON, units: 0 }],
      counted: [0],
      group: [{ status: "failed", text: VOIDED_IN_GROUP }],
    });
    expect(dm).toEqual([]);
  }, 60_000);

for (const by of ["管理员", "熊宝账号"] as const)
  test(`${by}停用整个人又恢复：单聊里排着的第二件，以前说过前面的做完会自动继续，现在说明它作废了、没有做`, async () => {
    const { id, accountId } = await bear();
    const agentId = `${id}-bot`;
    const threadId = `${prefix}-dm-${randomUUID().slice(0, 8)}`;
    const [first, second] = [randomUUID(), randomUUID()];
    await runAsTenant(id, async () => {
      for (const turnId of [first, second]) {
        await board.opened({
          tenantId: id,
          title: "改一下说明",
          executorAgentId: agentId,
          source: "chat",
          runRef: `run-${turnId}`,
        });
        await turns.enqueue({
          tenantId: id,
          agentId,
          threadId,
          deviceId: "laptop",
          turnId,
          prompt: { content: [], runRef: `run-${turnId}` },
        });
      }
      await turns.claim(id, first);
      await turns.setStatus(id, first, "running");
    });
    const turn = async (disabled: boolean) => {
      if (by === "熊宝账号") {
        aigc.set(accountId, disabled);
        await service.check(accountId);
      } else if (disabled) await suspendTenant(database, id, { id: "boss" });
      else await restoreTenant(database, id);
    };
    const said = () => dm.filter((line) => line.startsWith(threadId));
    await turn(true);
    await tell(id);
    expect(said()).toEqual([]);
    await turn(false);
    await tell(id);
    await tell(id);
    expect(said()).toEqual([`${threadId}: ${VOIDED_QUEUED}`]);
    const cards = await runAsTenant(id, () =>
      database
        .select({
          run: tasks.runRef,
          why: tasks.lastError,
          units: tasks.quotaUnits,
        })
        .from(tasks)
        .where(eq(tasks.tenantId, id)),
    );
    // 正做着的那件开过工，次数不退。
    expect(new Map(cards.map(({ run, ...card }) => [run, card]))).toEqual(
      new Map([
        [`run-${first}`, { why: VOIDED_REASON, units: 1 }],
        [`run-${second}`, { why: VOIDED_REASON, units: 0 }],
      ]),
    );
  }, 60_000);

test("只断开熊宝的老用户：单聊里排着的照旧说熊宝断开了，不说账号停用过", async () => {
  const id = await mail();
  const turnId = randomUUID();
  const threadId = `${prefix}-dm-${randomUUID().slice(0, 8)}`;
  await runAsTenant(id, async () => {
    await turns.enqueue({
      tenantId: id,
      agentId: `${id}-bot`,
      threadId,
      deviceId: "laptop",
      turnId,
      prompt: { content: [], signedInWith: "xiongbao" },
    });
    await takeBackAcpTurns(database, id, { keepOwn: true });
  });
  await tell(id);
  expect(dm.filter((line) => line.startsWith(threadId))).toEqual([
    `${threadId}: ${DROPPED_TURN}`,
  ]);
}, 60_000);

test("已经交给电脑的一轮：熊宝账号停用整个人时照旧记下要停", async () => {
  const { id, accountId } = await bear();
  const { turnId } = await asked(id, await mail());
  await runAsTenant(id, () => turns.setStatus(id, turnId, "running"));
  aigc.set(accountId, true);
  await service.check(accountId);
  const row = await runAsTenant(id, () => turns.get(id, turnId));
  expect(row && acpPromptOf(row).accountCut).toBe(true);
}, 60_000);

const approvals = createApprovalStore(database, board);
/** 外部员工在这一轮里问，本人允许了。`sent`：答复已经送到它那台电脑。 */
async function allows(
  id: string,
  {
    turnId,
    threadId,
    sent = true,
  }: { turnId: string; threadId: string; sent?: boolean },
) {
  const { id: approvalId } = await approvals.open(
    approvalAction({
      actorId: id,
      botId: `${id}-bot`,
      toolRef: "acp/execute",
      effect: "write",
      scope: "project",
      args: { command: "git push" },
      target: {},
      continuation: {
        runId: `acp:${turnId}`,
        threadId,
        toolCallId: "call-1",
        toolName: "acp/execute",
        args: {},
        messages: [],
        state: {},
        context: [],
        forwardedProps: {},
      },
    } as never),
  );
  await approvals.decide(id, approvalId, "allow_once", "web");
  if (sent) await approvals.answerSent?.(id, approvalId);
}

/**
 * 还在跟的卡：第一轮里允许的动作已经交给电脑，没有交成果；电脑离线，催办的那一轮排着队。「这件活」指的就是整件活：说
 * 「什么都没有做，请重新交代」，做过的就做了两次。`ago`：第一轮是几天以前的。
 */
for (const sent of [true, false])
  for (const place of ["单聊", "群"] as const)
    for (const ago of sent ? [0, 3] : [0])
      test(`外部员工${ago ? `${ago} 天前` : ""}接下的卡，前一轮允许的动作${sent ? "已经" : "还没"}交给电脑，催办的一轮在${place}里排着队，停用又恢复：${sent ? "叫他先看看，不请人再说一遍" : "什么都没做，请人重新交代"}`, async () => {
        const colleague = await mail();
        const { id } = await bear();
        const at = await asked(id, colleague);
        const { channelId, turnId: first } = at;
        const threadId =
          place === "群"
            ? at.threadId
            : `${prefix}-dm-${randomUUID().slice(0, 8)}`;
        await runAsTenant(id, async () => {
          const [card] = await database
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.runRef, `run-${first}`));
          const cardId = card?.id as string;
          const runId = `acp-${first}-${randomUUID().slice(0, 8)}`;
          await turns.setStatus(id, first, "running");
          await delivery.accept(id, cardId, {
            runId,
            threadRef: threadId,
            dueAt: null,
            actor: `agent:${id}-bot`,
          });
          await allows(id, { turnId: first, threadId, sent });
          await delivery.runEnded(id, cardId, {
            runId,
            workRef: `run-${first}`,
            failed: false,
          });
          await turns.setStatus(id, first, "done");
          if (ago) {
            const then = sql`now() - ${`${ago} days`}::interval`;
            await database
              .update(tasks)
              .set({ createdAt: then })
              .where(eq(tasks.id, cardId));
            await database
              .update(approvalRequests)
              .set({ consumedAt: then })
              .where(eq(approvalRequests.ownerUserId, id));
          }
          const second = randomUUID();
          await turns.enqueue({
            tenantId: id,
            agentId: `${id}-bot`,
            threadId,
            deviceId: "laptop",
            turnId: second,
            prompt: { content: [], runRef: `run-${second}` },
          });
          await delivery.attachRun(id, cardId, `run-${second}`);
        });
        await suspendTenant(database, id, { id: "boss" });
        await restoreTenant(database, id);
        await tell(id);
        const { card, group } = await left(id, channelId, colleague);
        expect({
          why: card.map(({ why }) => why === VOIDED_REASON),
          group: group.map(({ text }) => text),
          said: dm.filter((line) => line.startsWith(threadId)),
        }).toEqual({
          why: [!sent],
          group:
            place === "群"
              ? [sent ? GROUP_WAITING_ENDED : VOIDED_IN_GROUP]
              : [],
          said:
            place === "群"
              ? []
              : [`${threadId}: ${sent ? VOIDED_QUEUED_ACTED : VOIDED_QUEUED}`],
        });
      }, 60_000);

/**
 * 同事只读得到群里那一行：动作可能已经做了，还叫他「重新说一遍」，照着说就做了两次。`tracked`：员工接下了这张卡，从队列里
 * 领出来的那一轮挂在卡上，用的是它自己的编号。
 */
for (const [what, sent, said, why, tracked] of [
  [
    "已经交给电脑：群里只说没有接着做，不请人再说一遍",
    true,
    GROUP_WAITING_ENDED,
    VOIDED_ACTION_REASONS.unsure,
    false,
  ],
  [
    "已经交给电脑，员工接下的卡还在跟：卡上叫他先看看有没有生效",
    true,
    GROUP_WAITING_ENDED,
    VOIDED_ACTION_REASONS.unsure,
    true,
  ],
  [
    "还没交给电脑（对照）：什么也没做，请人重新说一遍",
    false,
    VOIDED_IN_GROUP,
    VOIDED_REASON,
    false,
  ],
] as const)
  test(`外部员工正做着的一轮，停用又恢复，本人允许的动作${what}`, async () => {
    const colleague = await mail();
    const { id } = await bear();
    const { channelId, turnId, threadId } = await asked(id, colleague);
    await runAsTenant(id, async () => {
      await turns.setStatus(id, turnId, "running");
      if (tracked) {
        const [card] = await database
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.runRef, `run-${turnId}`));
        await delivery.accept(id, card?.id as string, {
          runId: `acp-${turnId}-${randomUUID().slice(0, 8)}`,
          threadRef: threadId,
          dueAt: null,
          actor: `agent:${id}-bot`,
        });
      }
      await allows(id, { turnId, threadId, sent });
    });
    await suspendTenant(database, id, { id: "boss" });
    await restoreTenant(database, id);
    await tell(id);
    expect(await left(id, channelId, colleague)).toEqual({
      card: [{ status: tracked ? "running" : "failed", why, units: 1 }],
      counted: [1],
      group: [{ status: "failed", text: said }],
    });
  }, 60_000);

for (const [acts, why] of [
  ["后一轮", VOIDED_ACTION_REASONS.unsure],
  // 那是前一轮的事，后一轮什么都没做：不说「没有确认做成」，也不让他照原样再交代一遍。
  ["前一轮", VOIDED_ACTION_REASONS.maybe],
] as const)
  test(`外部员工接下的卡，群里又交代了一句，${acts}里允许过动作，停用又恢复：卡上叫他先看看`, async () => {
    const { id } = await bear();
    const { turnId: first, threadId } = await asked(id, await mail());
    await runAsTenant(id, async () => {
      const [card] = await database
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.runRef, `run-${first}`));
      const cardId = card?.id as string;
      /** 从队列里领出来的一轮，用的是它自己的编号；群里那一句的编号不写在卡上。 */
      const round = async (
        turnId: string,
        take: (runId: string) => unknown,
      ) => {
        const runId = `acp-${turnId}-${randomUUID().slice(0, 8)}`;
        await turns.setStatus(id, turnId, "running");
        await take(runId);
        if (acts === (turnId === first ? "前一轮" : "后一轮"))
          await allows(id, { turnId, threadId });
        await delivery.runEnded(id, cardId, {
          runId,
          workRef: `run-${turnId}`,
          failed: false,
        });
        await turns.setStatus(id, turnId, "done");
      };
      await round(first, (runId) =>
        delivery.accept(id, cardId, {
          runId,
          threadRef: threadId,
          dueAt: null,
          actor: `agent:${id}-bot`,
        }),
      );
      const second = randomUUID();
      await turns.enqueue({
        tenantId: id,
        agentId: `${id}-bot`,
        threadId,
        deviceId: "laptop",
        turnId: second,
        prompt: { content: [], runRef: `run-${second}` },
      });
      await round(second, (runId) => delivery.attachRun(id, cardId, runId));
    });
    await suspendTenant(database, id, { id: "boss" });
    await restoreTenant(database, id);
    const cards = await runAsTenant(id, () =>
      database
        .select({ why: tasks.lastError })
        .from(tasks)
        .where(eq(tasks.tenantId, id)),
    );
    expect(cards).toEqual([{ why }]);
  }, 60_000);
