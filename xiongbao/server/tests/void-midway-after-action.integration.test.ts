import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction, currentApprovalContext } from "../src/approvals/types";
import { automationFiringInitiator } from "../src/automations/initiator";
import { createAutomationStore } from "../src/automations/store";
import {
  createGroupConversations,
  createGroupStore,
} from "../src/channels/group";
import type { ChannelStore } from "../src/channels/routes";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  agents,
  approvalRequests,
  automationFirings,
  automations,
  automationTriggers,
  channelAgents,
  channels,
  groupMessages,
  routineRuns,
  routines,
  tasks,
  usageCounters,
  users,
  workItems,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
} from "../src/tenant/voided";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { carryOnRunnerCard } from "../src/threads/unattended-card";
import { createWorkQueue, type WorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(
  database,
  undefined,
  createQuotaService(database),
);
const store = createApprovalStore(database, board);
const queue = createWorkQueue(database);
const goals = createResponsibilityStore(database, {
  resolveTarget: async (_o, _a, channelId) => ({
    threadId: `${channelId}-thread`,
  }),
});
/*
 * 批准的动作做了，员工正接着往下说或往下做，这时整个账号停用：群里、例行任务、自动任务和对话里各是什么样。群里的话谁都读得到，
 * 不说是谁的账号，也不请人再说一遍；动作做没做写在本人自己的卡上。
 */
const suite = randomUUID().slice(0, 8);
const people: string[] = [];
const stop = (id: string) => suspendTenant(database, id, { id: "boss" });
const back = (id: string) => restoreTenant(database, id);

beforeAll(() =>
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  }),
);
afterAll(async () => {
  resetBotLifecycleForTests();
  await asPlatform(async () => {
    await database.delete(workItems).where(inArray(workItems.tenantId, people));
    await database.delete(tasks).where(inArray(tasks.tenantId, people));
    await database
      .delete(approvalRequests)
      .where(inArray(approvalRequests.ownerUserId, people));
    await database.delete(users).where(inArray(users.id, people));
  });
  await database.$client.close();
});

async function person() {
  const id = `midway-${suite}-${people.length}`;
  people.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
  );
  await runAsTenant(id, async () => {
    await database.insert(agents).values({
      id: `${id}-bot`,
      name: "小赵",
      type: "built_in",
      configuration: {},
    });
    await database
      .insert(channels)
      .values({ id: `${id}-channel`, name: "对话", description: "" });
    await database
      .insert(channelAgents)
      .values({ channelId: `${id}-channel`, agentId: `${id}-bot` });
  });
  return id;
}

const ask = (
  id: string,
  runId: string,
  more: {
    cardRef?: string;
    initiator?: unknown;
    n?: number;
    threadId?: string;
  } = {},
) =>
  runAsTenant(id, () =>
    store.open(
      approvalAction({
        actorId: id,
        botId: `${id}-bot`,
        toolRef: "mcp/mail/send",
        effect: "write",
        scope: "project",
        args: { x: more.n ?? 1 },
        target: {},
        continuation: {
          runId,
          threadId: more.threadId ?? `${id}-thread`,
          toolCallId: randomUUID(),
          toolName: "mcp/mail/send",
          args: { x: more.n ?? 1 },
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
          ...(more.cardRef ? { cardRef: more.cardRef } : {}),
          ...(more.initiator ? { initiator: more.initiator as never } : {}),
        },
      }),
    ),
  );

function loop(
  id: string,
  options: { queue?: WorkQueue; extra?: Record<string, unknown> } = {},
) {
  const told: string[] = [];
  const state = { sent: 0, spoke: 0, busy: true, sentArgs: [] as unknown[] };
  const service = createApprovalService(store, undefined, undefined, {
    settlement: "database",
  });
  const tick = createApprovalResumeTick({
    approvalQueue: options.queue ?? queue,
    approvalOwner: `m-${id}`,
    approvalService: service,
    executeApprovedAction: async (action) => {
      await service.gate({
        actorId: id,
        botId: `${id}-bot`,
        toolRef: "mcp/mail/send",
        effect: "write",
        scope: "project",
        args: (action as { args: unknown }).args as never,
        target: {},
        continuation: currentApprovalContext(),
      });
      state.sent += 1;
      state.sentArgs.push((action as { args: unknown }).args);
      return "发出去了";
    },
    database,
    responsibilityStore: goals,
    groupConversations: { continueWaiting: (_id, run) => run() },
    approvalContinuationRunner: async (turn) => {
      if (state.busy)
        throw Object.assign(new Error("in use"), { name: "ThreadBusyError" });
      turn.onStarted?.();
      state.spoke += 1;
      return { replyText: "" };
    },
    channelStore: {} as ChannelStore,
    actorFor: async () => ({ id }) as never,
    notify: async () => undefined,
    say: async ({ text, tenantId }) => {
      if (await accessLost(database, tenantId)) throw new Error("写不进去");
      if (state.busy) return false;
      told.push(text);
      return true;
    },
    ...options.extra,
  });
  const go = async (rounds = 3) => {
    for (let round = 0; round < rounds; round += 1) {
      await runAsTenant(id, () =>
        database
          .update(workItems)
          .set({ runAt: sql`now() - interval '1 year'` })
          .where(eq(workItems.tenantId, id)),
      );
      await asPlatform(tick);
    }
  };
  return { told, state, go, tick, service };
}
const cards = (id: string) =>
  runAsTenant(id, () =>
    database
      .select({
        ref: tasks.runRef,
        status: tasks.status,
        why: tasks.lastError,
        units: tasks.quotaUnits,
      })
      .from(tasks)
      .where(eq(tasks.tenantId, id)),
  );
const _counted = (id: string) =>
  runAsTenant(id, async () =>
    (
      await database
        .select({ value: usageCounters.value })
        .from(usageCounters)
        .where(
          and(
            eq(usageCounters.tenantId, id),
            eq(usageCounters.metric, "tasks"),
          ),
        )
    ).map(({ value }) => Number(value)),
  );
const _items = (id: string) =>
  runAsTenant(id, () =>
    database
      .select({
        kind: workItems.kind,
        key: workItems.key,
        over: sql<boolean>`${workItems.finishedAt} is not null`,
        inMinutes: sql<number>`round(extract(epoch from (${workItems.runAt} - now())) / 60)::int`,
        why: workItems.lastError,
        attempts: workItems.attempts,
      })
      .from(workItems)
      .where(eq(workItems.tenantId, id)),
  );

const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const identity = createThreadIdentity("test-deployment");
const channelStore = createChannelStore(database, profiles, identity);
const cancelled = () => new Error("The headless turn was cancelled.");

for (const when of [
  "动作做着的时候停用又恢复",
  "动作做着的时候停用，恢复在后",
  "接着说的一轮做到一半停用",
] as const)
  test(`群里，${when}：这一轮收掉，不请人再说一遍，卡上写明动作做了`, async () => {
    const id = await person();
    const colleague = await person();
    const both: string[] = [];
    await runAsTenant(id, async () => {
      for (const name of ["Ada", "Grace"]) {
        const profile = await profiles.create(
          { id, role: "user" },
          {
            name,
            title: "员工",
            roleDescription: "简短",
            visibility: "private",
          },
        );
        both.push(profile.id);
      }
    });
    let approvalId = "";
    const groups = createGroupConversations({
      store: createGroupStore(database, () => identity.mint()),
      queue,
      owner: `m-${id}-group`,
      roster: async (ownerUserId, channelId) => {
        const channel = await channelStore.get(
          { id: ownerUserId, role: "user" },
          channelId,
        );
        if (!channel) return null;
        const found = [];
        for (const one of channel.agentIds) {
          const profile = await profiles.get(
            { id: ownerUserId, role: "user" },
            one,
          );
          if (profile) found.push({ id: one, name: profile.name });
        }
        return found;
      },
      runTurn: async (input) => {
        const request = await runAsTenant(id, () =>
          store.open(
            approvalAction({
              actorId: id,
              botId: input.agentId,
              toolRef: "mcp/mail/send",
              effect: "write",
              scope: "project",
              args: { x: 1 },
              target: {},
              continuation: {
                runId: input.runId as string,
                threadId: input.threadId,
                toolCallId: randomUUID(),
                toolName: "mcp/mail/send",
                args: { x: 1 },
                messages: [],
                state: {},
                context: [],
                forwardedProps: {},
              },
            }),
          ),
        );
        approvalId = request.id;
        throw new HeadlessToolSuspension("等你批准", {
          kind: "approval",
          approvalId: request.id,
        } as never);
      },
      caps: { maxDepth: 1, maxPerRun: 1 },
      mayAddress: async () => true,
      auditStore: { insert: async () => {} },
      createChannel: (ownerUserId, agentIds, options) =>
        channelStore.create(
          { id: ownerUserId, role: "user" },
          agentIds,
          options,
        ),
      progressEveryMs: 0,
      board,
      announce: async () => {},
    });
    const channel = await runAsTenant(id, () =>
      groups.create(id, { agentIds: both }),
    );
    await runAsTenant(id, () =>
      groups.addMember(id, channel.id, { email: `${colleague}@example.test` }),
    );
    const key = `m-${randomUUID()}`;
    await runAsTenant(id, () =>
      groups.send(id, channel.id, { id: key, text: "@Ada 把报价发给客户" }),
    );
    for (let n = 0; n < 30 && !approvalId; n += 1)
      await asPlatform(() => groups.sweep());
    await Bun.sleep(100);
    const lines = () =>
      asPlatform(() =>
        database
          .select({ status: groupMessages.status, text: groupMessages.text })
          .from(groupMessages)
          .where(like(groupMessages.id, `${key}:%`)),
      );
    expect(await lines()).toEqual([{ status: "waiting", text: "" }]);
    await runAsTenant(id, () =>
      store.decide(id, approvalId, "allow_once", "web"),
    );
    const said: { threadId: string; text: string }[] = [];
    let sent = 0;
    const service = createApprovalService(store, undefined, undefined, {
      settlement: "database",
    });
    const work = loop(id, {
      extra: {
        groupConversations: groups,
        approvalService: service,
        executeApprovedAction: async (action: never) => {
          const a = action as { botId: string; args: never };
          await service.gate({
            actorId: id,
            botId: a.botId,
            toolRef: "mcp/mail/send",
            effect: "write",
            scope: "project",
            args: a.args,
            target: {},
            continuation: currentApprovalContext(),
          });
          sent += 1;
          if (when !== "接着说的一轮做到一半停用") await stop(id);
          if (when === "动作做着的时候停用又恢复") await back(id);
          return "发出去了";
        },
        approvalContinuationRunner: async (turn: {
          onStarted?: () => void;
        }) => {
          turn.onStarted?.();
          await stop(id);
          throw cancelled();
        },
        say: async (line: {
          threadId: string;
          text: string;
          tenantId: string;
        }) => {
          if (await accessLost(database, line.tenantId))
            throw new Error("写不进去");
          said.push({ threadId: line.threadId, text: line.text });
          return true;
        },
      },
    });
    await work.go(2);
    const colleagueSees = await runAsTenant(colleague, () =>
      database
        .select({ status: groupMessages.status, text: groupMessages.text })
        .from(groupMessages)
        .where(like(groupMessages.id, `${key}:%`)),
    );
    expect(colleagueSees).toEqual([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    await back(id);
    await work.go(3);
    expect(sent).toBe(1);
    expect(await lines()).toEqual([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await cards(id)).toMatchObject([
      { status: "failed", why: VOIDED_ACTION_REASONS.done, units: 1 },
    ]);
    // 员工在群里用的那条线只有它自己读：不往里说。
    expect(said).toEqual([]);
  }, 30_000);

for (const kind of ["routine", "automation"] as const)
  test(`${kind === "routine" ? "例行任务" : "自动任务"}：动作做了，员工接着往下做到一半停用又恢复`, async () => {
    const id = await person();
    const automationStore = createAutomationStore(database);
    let runRef = "";
    let request: { id: string };
    if (kind === "routine") {
      runRef = randomUUID();
      await runAsTenant(id, async () => {
        await database.insert(routines).values({
          id: runRef,
          ownerUserId: id,
          agentId: `${id}-bot`,
          channelId: `${id}-channel`,
          instruction: "发报价",
          cron: "0 9 * * *",
          nextRunAt: new Date(Date.now() + 86_400_000),
        });
      });
      await board.opened({
        tenantId: id,
        title: "发报价",
        source: "routine",
        runRef,
      });
      request = await ask(id, randomUUID(), {
        cardRef: runRef,
        initiator: { kind: "routine", id: runRef },
      });
      await runAsTenant(id, () =>
        database.insert(routineRuns).values({
          id: runRef,
          routineId: runRef,
          status: "waiting",
          waiting: { kind: "approval", approvalId: request.id } as never,
        }),
      );
    } else {
      const made = await runAsTenant(id, async () => {
        const [automation] = await database
          .insert(automations)
          .values({
            name: "盯着上新",
            target: {
              kind: "waker",
              agentId: `${id}-bot`,
              instruction: "看一眼",
            },
          } as never)
          .returning();
        const [trigger] = await database
          .insert(automationTriggers)
          .values({
            automationId: automation?.id,
            config: {
              kind: "schedule",
              cron: "0 9 * * *",
              timezone: "Asia/Shanghai",
            },
            nextRunAt: new Date(Date.now() + 86_400_000),
          } as never)
          .returning();
        const [firing] = await database
          .insert(automationFirings)
          .values({
            automationId: automation?.id,
            triggerId: trigger?.id,
            externalId: randomUUID(),
            fingerprint: "f",
            target: {},
            status: "waiting",
          } as never)
          .returning();
        return firing as { id: string };
      });
      runRef = made.id;
      await board.opened({
        tenantId: id,
        title: "盯着上新",
        source: "routine",
        runRef,
      });
      request = await ask(id, randomUUID(), {
        cardRef: runRef,
        initiator: automationFiringInitiator(runRef),
      });
    }
    await Bun.sleep(100);
    await runAsTenant(id, () =>
      store.decide(id, request.id, "allow_once", "web"),
    );
    const work = loop(id, {
      extra: {
        automations: automationStore,
        approvalContinuationRunner: async (turn: {
          onStarted?: () => void;
        }) => {
          turn.onStarted?.();
          await stop(id);
          throw cancelled();
        },
      },
    });
    await work.go(1);
    await back(id);
    await work.go(2);
    const run = await runAsTenant(id, async () =>
      kind === "routine"
        ? database
            .select({ status: routineRuns.status, why: routineRuns.error })
            .from(routineRuns)
            .where(eq(routineRuns.id, runRef))
        : database
            .select({
              status: automationFirings.status,
              why: automationFirings.error,
            })
            .from(automationFirings)
            .where(eq(automationFirings.id, runRef)),
    );
    const { done } = VOIDED_ACTION_REASONS;
    expect(work.state.sent).toBe(1);
    expect(run).toEqual([{ status: "skipped", why: done }]);
    expect(await cards(id)).toMatchObject([
      { status: "failed", why: done, units: 1 },
    ]);
  }, 30_000);

test("对话里的活：动作做了，接着说的一轮（真的对话运行器）说到一半停用又恢复：卡上写明动作做了，也跟本人说一声", async () => {
  const id = await person();
  const first = randomUUID();
  await board.opened({
    tenantId: id,
    title: "发报价",
    source: "chat",
    runRef: first,
  });
  const request = await ask(id, first);
  await Bun.sleep(100);
  await runAsTenant(id, () =>
    store.decide(id, request.id, "allow_once", "web"),
  );
  const runner = new PostgresAgentRunner(
    database,
    board,
    createQuotaService(database),
  );
  const work = loop(id, {
    extra: {
      approvalContinuationRunner: async (turn: {
        onStarted?: () => void;
        threadId: string;
      }) => {
        await new Promise<void>((resolve, reject) => {
          let abort = () => {};
          const aborted = new Promise<void>((done) => {
            abort = done;
          });
          const agent = {
            agentId: `${id}-bot`,
            messages: [],
            abortRun: () => abort(),
            runAgent: async () => {
              turn.onStarted?.();
              await stop(id);
              await aborted;
            },
          };
          runAsTenant(id, () =>
            carryOnRunnerCard(first, () =>
              runner
                .run({
                  threadId: turn.threadId,
                  agent: agent as never,
                  input: {
                    runId: randomUUID(),
                    threadId: turn.threadId,
                    state: {},
                    tools: [],
                    context: [],
                    forwardedProps: {},
                    messages: [
                      { id: randomUUID(), role: "user", content: "继续" },
                    ],
                  } as never,
                })
                .subscribe({ complete: () => resolve(), error: reject }),
            ),
          );
        });
        throw cancelled();
      },
    },
  });
  await work.go(1);
  await Bun.sleep(300);
  await back(id);
  await work.go(2);
  expect(await cards(id)).toMatchObject([
    { status: "failed", why: VOIDED_ACTION_REASONS.done, units: 1 },
  ]);
  work.state.busy = false;
  await work.go(2);
  expect(work.state.sent).toBe(1);
  expect(work.told).toEqual([VOIDED_ACTION_REASONS.done]);
}, 60_000);
