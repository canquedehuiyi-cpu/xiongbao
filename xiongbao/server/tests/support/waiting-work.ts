import { randomUUID } from "node:crypto";
import { asc, eq, type SQL, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Database } from "../../src/db/client";
import {
  acpTurns,
  agentProfiles,
  agents,
  approvalRequests,
  automationFirings,
  automations,
  automationTriggers,
  boardCards,
  channels,
  computerWaits,
  deliveryInbox,
  deliveryOutbox,
  groupBotThreads,
  groupMessagePrivate,
  groupMessages,
  groupTaskRuns,
  heartbeatRuns,
  knowledgeNotebooks,
  localLearningState,
  memorySources,
  phoneTasks,
  proactiveCheckInRuns,
  proactivePings,
  proactiveSettings,
  proactiveSuggestions,
  projectWikiJobs,
  registeredDevices,
  resourceProjects,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  routineRuns,
  routines,
  signInRequests,
  staffingProposals,
  taskEvents,
  tasks,
  usageCounters,
  users,
  wakerFlows,
  wakerGroups,
  wechatBindAttempts,
  wechatPrompts,
  workItems,
} from "../../src/db/schema";
import { asPlatform, runAsTenant } from "../../src/tenant/context";
import { ENDED_KINDS } from "../../src/tenant/void-waiting";

/** 一个人手上每一种排着队、正在做、等本人决定的活各一件，放在各自真的表里。 */
export type Waiting = Awaited<ReturnType<typeof seedWaitingWork>>;

const MINUTE = 60_000;
const step = (id: string, state: string, more: Record<string, unknown> = {}) =>
  ({ id, agentId: "a", instruction: "做这一步", state, ...more }) as never;

export async function seedWaitingWork(
  database: Database,
  person: string,
  email = `${person}@example.test`,
) {
  const id = (name: string) => `${name}-${person}`;
  const agentId = id("agent");
  const channelId = id("channel");
  const threadId = id("thread");
  const past = new Date(Date.now() - MINUTE);
  const later = new Date(Date.now() + 60 * MINUTE);
  const device = randomUUID();
  const as = <T>(work: () => Promise<T>) => runAsTenant(person, work);
  const row = async (
    table: PgTable,
    values: Record<string, unknown>,
  ): Promise<string> => {
    const [made] = (await as(() =>
      database
        .insert(table)
        .values({ tenantId: person, ...values } as never)
        .returning(),
    )) as { id?: string }[];
    return String(made?.id ?? "");
  };
  const item = (
    kind: string,
    key: string,
    payload: Record<string, unknown> = {},
    more: Record<string, unknown> = {},
  ) =>
    row(workItems, {
      kind,
      key,
      payload,
      runAt: past,
      ...more,
    });
  const card = (runRef: string, more: Record<string, unknown> = {}) =>
    row(tasks, {
      title: "排着的活",
      executorAgentId: agentId,
      source: "chat",
      status: "running",
      runRef,
      ...more,
    });
  const approval = (name: string, more: Record<string, unknown> = {}) =>
    row(approvalRequests, {
      id: id(name),
      ownerUserId: person,
      runId: id(`run-${name}`),
      toolCallId: "call-1",
      actionDigest: "digest",
      action: { toolRef: "mail/send", agentId, threadId, title: "发一封邮件" },
      ...more,
    });

  await as(() =>
    database
      .insert(users)
      .values({ id: person, email, name: person })
      .onConflictDoNothing(),
  );
  await row(agents, {
    id: agentId,
    name: "小赵",
    type: "built_in",
    configuration: {},
  });
  await row(agentProfiles, {
    agentId,
    ownerUserId: person,
    title: "助理",
    roleDescription: "助理",
    avatarSeed: "1",
    visibility: "private",
  });
  await row(channels, {
    id: channelId,
    name: "群",
    description: "",
    lastMessage: "小赵 在等你批准",
    lastMessageSourceId: `dispatch:${id("run-ask")}`,
  });

  // 等着电脑上线的一步，和发出去了还没有结果的一步。
  const deviceKind = `runner.action/${person}/${device}`;
  await item(deviceKind, id("unsent"), {
    tenantId: person,
    deviceId: device,
    action: "files.write",
    payload: {},
    origin: { botId: agentId, actorId: person, threadId },
  });
  await item(
    deviceKind,
    id("sent"),
    { tenantId: person, deviceId: device, action: "files.write", payload: {} },
    { attempts: 1, claimedBy: "gone", leaseUntil: later },
  );

  // 等本人决定的，和决定了还没做的。
  await approval("ask");
  await approval("allowed", {
    status: "approved",
    decision: "allow_once",
    decidedAt: past,
  });
  await item("approval.resume", id("allowed"));
  await approval("refused", {
    status: "denied",
    decision: "deny",
    decidedAt: past,
  });
  await item("approval.resume", id("refused"));
  // 本人自己做了的、最后复核没放行的：结果已经有了，只差员工接着说。
  await approval("handled", {
    status: "approved",
    decision: "handled",
    decidedAt: past,
    result: { content: "本人自己做了" },
  });
  await item("approval.resume", id("handled"));
  // 刚说自己做了，结果还没写上。
  await approval("handled-just-now", {
    status: "approved",
    decision: "handled",
    decidedAt: past,
  });
  await item("approval.resume", id("handled-just-now"));
  await approval("not-let-through", {
    status: "approved",
    decision: "allow_once",
    decidedAt: past,
    result: { content: "没有放行", error: "没有放行" },
  });
  await item("approval.resume", id("not-let-through"));
  // 已经动手做了的：做没做成不知道，不归作废。
  await approval("begun", {
    status: "consumed",
    decision: "allow_once",
    decidedAt: past,
    consumedAt: past,
  });
  await item("approval.resume", id("begun"));
  // 早就办完的，不动。
  await approval("old", {
    status: "completed",
    decision: "allow_once",
    decidedAt: past,
    completedAt: past,
    result: { content: "发出去了" },
  });
  await approval("old-refused", {
    status: "denied",
    decision: "deny",
    decidedAt: past,
    result: { error: "本人没有同意" },
  });
  await item("person.question", id("question"), {
    actorId: person,
    botId: agentId,
    threadId,
    runId: id("run-question"),
    question: "发给谁？",
    mode: "completed_question",
  });
  await item("person.response", id("answer"));
  await item("person.decision", id("decision"), { actorId: person });
  await row(signInRequests, {
    id: id("sign-in"),
    ownerUserId: person,
    botId: agentId,
    origin: "https://site.example",
    continuation: { threadId },
    expiresAt: later,
  });
  const waitId = await row(computerWaits, {
    ownerUserId: person,
    botId: agentId,
    kind: "help",
    label: "请接手",
    toolCallId: "call-2",
    threadId,
    continuation: {},
  });
  for (const more of [
    {},
    {
      status: "applying",
      result: [{ step: "写说明", outcome: "done" }],
    },
    {
      status: "partially_applied",
      result: [{ step: "建员工", outcome: "done" }],
    },
  ])
    await row(staffingProposals, {
      ownerId: person,
      proposedByAgentId: agentId,
      kind: "employee",
      draft: {},
      expiresAt: later,
      ...more,
    });

  // 外部员工排着的一轮，和正在做的一轮；正在做的那轮里有一个允许了、还没告诉它的动作。
  const acpTurn = (turnId: string, status: string, prompt: unknown) =>
    row(acpTurns, {
      agentId,
      threadId,
      deviceId: device,
      turnId,
      status,
      prompt,
    });
  await acpTurn(id("acp-queued"), "queued", {
    content: [],
    runRef: id("acp-run"),
  });
  await acpTurn(id("acp-running"), "running", { content: [] });
  await row(groupBotThreads, {
    ownerUserId: person,
    channelId,
    agentId,
    threadId,
  });
  await approval("acp-allowed", {
    runId: `acp:${id("acp-running")}`,
    status: "approved",
    decision: "allow_once",
    decidedAt: past,
  });

  // 员工之间交代的、自己约的、从对话里派的、群里的、入口来的。
  await item("bot.message", id("hop"), {
    actorId: person,
    fromBotId: agentId,
    toBotId: "second",
    toName: "小钱",
    task: "核对发票",
    threadId,
  });
  await item(
    "bot.wakeup",
    id("wake"),
    {
      ownerUserId: person,
      agentId,
      reason: "过会儿再看",
      text: "过会儿再看",
    },
    { runAt: later },
  );
  await item("channel.dispatch", id("dispatch"), {
    channelId,
    agentId,
    text: "写周报",
  });
  await item("proactive.task", id("task"), { taskId: "t" });
  const messageId = id("message");
  await row(groupMessages, {
    id: messageId,
    channelId,
    ownerUserId: person,
    text: "大家看一下",
    details: { agentIds: [agentId, "second"] },
  });
  await item("group.turn", messageId, {
    messageId,
    channelId,
    text: "大家看一下",
    agentIds: [agentId, "second"],
  });
  await row(groupMessages, {
    id: `${messageId}:${agentId}`,
    channelId,
    ownerUserId: person,
    agentId,
    threadId,
    text: "",
    status: "waiting",
  });
  await row(groupMessagePrivate, {
    messageId: `${messageId}:${agentId}`,
    ownerUserId: person,
    text: "还没给大家看的",
    details: { approvalId: id("ask") },
  });
  // 员工在群里交给另一位员工的：排队的号码不是哪一句话的。
  await item("group.turn", `${id("reply")}>third`, {
    messageId: `${id("reply")}>third`,
    channelId,
    text: "@小孙 请核对",
    agentIds: ["third"],
  });
  const inbound = async (name: string, state: string) => {
    await row(deliveryInbox, {
      id: id(name),
      ownerUserId: person,
      channelId,
      agentId,
      threadId,
      source: "sms",
      realm: "r",
      externalId: id(name),
      text: "帮我查一下",
      state,
    });
    await item("delivery.inbound", id(name));
  };
  await inbound("in", "queued");
  const outbound = async (name: string, state: string) => {
    await row(deliveryOutbox, {
      id: id(name),
      ownerUserId: person,
      channelId,
      agentId,
      threadId,
      dedupeKey: id(name),
      transport: "sms",
      text: "请批准",
      kind: "decision",
      state,
    });
    await item("delivery.outbound", id(name));
  };
  await outbound("out", "queued");
  await outbound("sending", "running");
  await row(phoneTasks, {
    id: id("phone"),
    ownerUserId: person,
    requestId: id("request"),
    inputHash: "h",
    kind: "research",
    request: "查一下",
    status: "queued",
  });
  await item("phone.task", id("phone"), { taskId: id("phone") });
  await row(wechatPrompts, {
    id: id("prompt"),
    userId: person,
    code: "1",
    kind: "approval",
    refId: id("ask"),
    state: "open",
  });
  await row(wechatPrompts, {
    id: id("pick"),
    userId: person,
    code: "2",
    kind: "pick_agent",
    refId: id("pick"),
    state: "open",
  });
  await row(wechatBindAttempts, {
    id: id("bind"),
    userId: person,
    qrcode: "q",
    status: "wait",
    expiresAt: later,
  });
  await row(proactivePings, {
    id: id("ping"),
    ownerUserId: person,
    itemCount: 1,
    text: "有事找你",
    pushBody: "有事找你",
  });

  // 周期的：停用期间到点了一次。
  const routine = async (name: string, nextRunAt: Date) =>
    await row(routines, {
      id: id(name),
      ownerUserId: person,
      agentId,
      channelId,
      instruction: "写日报",
      cron: "0 9 * * *",
      timezone: "Asia/Shanghai",
      nextRunAt,
    });
  await routine("routine", past);
  await routine("routine-later", later);
  await item("routine.fire", id("fire"), {
    routineId: id("routine"),
    scheduledFor: past.toISOString(),
  });
  // The occurrence before that one, still going.
  await row(routineRuns, {
    id: id("routine-run"),
    routineId: id("routine"),
    startedAt: past,
  });
  const automationId = await row(automations, {
    name: "盯着上新",
    target: { kind: "waker", agentId, instruction: "看一眼" },
  });
  const trigger = (config: unknown, more: Record<string, unknown>) =>
    row(automationTriggers, { automationId, config, ...more });
  const schedule = {
    kind: "schedule",
    cron: "0 9 * * *",
    timezone: "Asia/Shanghai",
  };
  const triggerId = await trigger(schedule, { nextRunAt: past });
  const onceMissed = await trigger(
    { kind: "once", at: past.toISOString() },
    { nextRunAt: past },
  );
  const onceQueued = await trigger(
    { kind: "once", at: past.toISOString() },
    { enabled: false },
  );
  const onceLater = await trigger(
    { kind: "once", at: later.toISOString() },
    { nextRunAt: later },
  );
  for (const [name, triggered] of [
    ["auto-fire", triggerId],
    ["once-fire", onceQueued],
  ] as const)
    await item("automation.fire", id(name), {
      automationId,
      triggerId: triggered,
      scheduledFor: past.toISOString(),
    });
  await row(automationFirings, {
    automationId,
    triggerId,
    externalId: "waiting",
    fingerprint: "f",
    target: {},
    status: "waiting",
  });
  await row(responsibilities, {
    id: id("goal"),
    ownerUserId: person,
    agentId,
    channelId,
    threadId,
    title: "目标",
    instruction: "盯着",
    successCriteria: "做到",
  });
  for (const [name, status] of [
    ["goal-queued", "queued"],
    ["goal-waiting", "waiting"],
  ] as const) {
    await row(responsibilityEvents, {
      id: id(`event-${name}`),
      ownerUserId: person,
      source: "s",
      externalId: id(name),
      type: "t",
      payload: {},
    });
    await row(responsibilityRuns, {
      id: id(name),
      responsibilityId: id("goal"),
      eventId: id(`event-${name}`),
      status,
      ...(status === "waiting" ? { waiting: { approvalId: id("ask") } } : {}),
    });
  }
  await item("responsibility.run", id("goal-queued"), {
    runId: id("goal-queued"),
  });
  await item("heartbeat.run", id("beat"), { agentId });
  await item("heartbeat.run", id("beat-later"), { agentId }, { runAt: later });
  await row(heartbeatRuns, {
    ownerUserId: person,
    agentId,
    scheduledFor: past,
  });
  await row(proactiveSettings, {
    id: id("setting"),
    ownerUserId: person,
    agentId,
    channelId,
    threadId,
    enabled: true,
    intervalMinutes: 60,
    nextRunAt: past,
    lastStatus: "running",
  });
  await row(proactiveCheckInRuns, {
    id: id("check-in"),
    settingId: id("setting"),
    ownerUserId: person,
    agentId,
    trigger: "schedule",
  });
  await item("proactive.run", id("round"), { settingId: id("setting") });
  await row(proactiveSuggestions, {
    id: id("found"),
    ownerUserId: person,
    agentId,
    settingId: id("setting"),
    runId: id("check-in"),
    title: "查到一件事",
    detail: "要你看一下",
  });
  await row(localLearningState, { nextRunAt: past });
  await row(memorySources, {
    id: id("source"),
    ownerUserId: person,
    agentId,
    toolRef: "mail/list",
    title: "邮件",
    nextSyncAt: past,
  });

  // 一组员工接力做的，停在等批准的第二步。
  const groupId = await row(wakerGroups, { name: "小组" });
  const crewId = await row(groupTaskRuns, {
    groupId,
    status: "awaiting_action",
    cursor: 1,
    steps: [
      step("one", "done", { output: "做好了" }),
      step("two", "awaiting_action", {
        approvalId: id("ask"),
        question: "行吗",
      }),
      step("three", "pending"),
    ],
  });
  const flowId = await row(wakerFlows, { name: "流程" });
  const flowRunId = await row(groupTaskRuns, {
    groupId,
    flowId,
    status: "running",
    cursor: 0,
    advanceOwner: "gone",
    steps: [step("one", "running")],
  });

  // 看板。
  await card(id("dispatch"));
  await card(id("acp-run"));
  await card(id("chat-run"), {
    status: "needs_action",
    pendingApprovalId: id("ask"),
  });
  await card(id("done-run"), { status: "awaiting_review" });
  const followed = await card(id("followed"), {
    tracked: true,
    activeRunRef: "round-1",
  });
  const followedWaiting = await card(id("followed-waiting"), {
    tracked: true,
    status: "needs_action",
    pendingApprovalId: id("question"),
  });
  // 在跟的一件，头一轮还排着没开始。
  await card(id("followed-queued"), { tracked: true });
  await acpTurn(id("acp-followed"), "queued", {
    content: [],
    runRef: id("followed-queued"),
  });
  await row(boardCards, {
    ownerUserId: person,
    title: "等人领",
    role: "助理",
    createdBy: person,
  });
  await row(usageCounters, {
    period: new Date().toISOString().slice(0, 7),
    metric: "tasks",
    value: 10,
  });

  // 项目说明书，排着等电脑。
  const deviceRow = await row(registeredDevices, {
    deviceId: device,
    name: "电脑",
    tokenHash: randomUUID(),
  });
  const projectId = randomUUID();
  await row(resourceProjects, {
    id: projectId,
    deviceId: deviceRow,
    scope: "public",
    name: "项目",
    source: {
      kind: "git",
      url: "https://git.example.test/a.git",
      branch: "main",
      rootRef: null,
      writable: true,
      syncedAt: null,
      commit: null,
    },
  });
  const notebookId = randomUUID();
  await row(knowledgeNotebooks, {
    id: notebookId,
    ownerUserId: person,
    title: "说明书",
  });
  await row(projectWikiJobs, {
    id: randomUUID(),
    ownerUserId: person,
    notebookId,
    projectId,
    agentId,
    kind: "generate",
    status: "queued",
    waitingForDevice: true,
  });

  // 早就试完了没做成的：队列就让它这样留着，它的原因和时间就是历史。
  for (const [kind, attempts] of Object.entries({
    ...ENDED_KINDS,
    "proactive.task": 2,
  }))
    await item(
      kind,
      id(`spent-${kind}`),
      {
        ownerUserId: person,
        actorId: person,
        channelId,
        messageId: id(`spent-${kind}`),
        agentIds: [agentId],
      },
      {
        attempts,
        lastError: "电脑连不上",
        updatedAt: new Date(Date.now() - 30 * 24 * 60 * MINUTE),
      },
    );

  return {
    person,
    agentId,
    channelId,
    threadId,
    id,
    device,
    deviceKind,
    messageId,
    automationId,
    triggerId,
    onceMissed,
    onceQueued,
    onceLater,
    crewId,
    flowRunId,
    waitId,
    followed,
    followedWaiting,
    past,
    later,
  };
}

const OWNED: Record<string, [PgTable, (person: string) => SQL, string]> = {
  acpTurns: [acpTurns, (p) => eq(acpTurns.tenantId, p), "turn_id"],
  approvals: [
    approvalRequests,
    (p) => eq(approvalRequests.ownerUserId, p),
    "id",
  ],
  automationFirings: [
    automationFirings,
    (p) => eq(automationFirings.tenantId, p),
    "fingerprint",
  ],
  automations: [automations, (p) => eq(automations.tenantId, p), "id"],
  automationTriggers: [
    automationTriggers,
    (p) => eq(automationTriggers.tenantId, p),
    "id",
  ],
  boardCards: [boardCards, (p) => eq(boardCards.ownerUserId, p), "id"],
  computerWaits: [computerWaits, (p) => eq(computerWaits.ownerUserId, p), "id"],
  inbox: [deliveryInbox, (p) => eq(deliveryInbox.ownerUserId, p), "id"],
  outbox: [deliveryOutbox, (p) => eq(deliveryOutbox.ownerUserId, p), "id"],
  groupMessages: [groupMessages, (p) => eq(groupMessages.ownerUserId, p), "id"],
  groupPrivate: [
    groupMessagePrivate,
    (p) => eq(groupMessagePrivate.ownerUserId, p),
    "message_id",
  ],
  channels: [channels, (p) => eq(channels.tenantId, p), "id"],
  crews: [groupTaskRuns, (p) => eq(groupTaskRuns.tenantId, p), "id"],
  heartbeatRuns: [heartbeatRuns, (p) => eq(heartbeatRuns.ownerUserId, p), "id"],
  learning: [
    localLearningState,
    (p) => eq(localLearningState.tenantId, p),
    "tenant_id",
  ],
  memorySources: [memorySources, (p) => eq(memorySources.ownerUserId, p), "id"],
  phoneTasks: [phoneTasks, (p) => eq(phoneTasks.ownerUserId, p), "id"],
  checkIns: [
    proactiveCheckInRuns,
    (p) => eq(proactiveCheckInRuns.ownerUserId, p),
    "id",
  ],
  pings: [proactivePings, (p) => eq(proactivePings.ownerUserId, p), "id"],
  checkInSettings: [
    proactiveSettings,
    (p) => eq(proactiveSettings.ownerUserId, p),
    "id",
  ],
  wikiJobs: [projectWikiJobs, (p) => eq(projectWikiJobs.ownerUserId, p), "id"],
  goals: [responsibilities, (p) => eq(responsibilities.ownerUserId, p), "id"],
  goalRuns: [
    responsibilityRuns,
    (p) => eq(responsibilityRuns.tenantId, p),
    "id",
  ],
  routineRuns: [routineRuns, (p) => eq(routineRuns.tenantId, p), "id"],
  routines: [routines, (p) => eq(routines.ownerUserId, p), "id"],
  signIns: [signInRequests, (p) => eq(signInRequests.ownerUserId, p), "id"],
  proposals: [staffingProposals, (p) => eq(staffingProposals.ownerId, p), "id"],
  taskEvents: [taskEvents, (p) => eq(taskEvents.tenantId, p), "created_at"],
  cards: [tasks, (p) => eq(tasks.tenantId, p), "run_ref"],
  usage: [usageCounters, (p) => eq(usageCounters.tenantId, p), "period"],
  bindAttempts: [
    wechatBindAttempts,
    (p) => eq(wechatBindAttempts.userId, p),
    "id",
  ],
  prompts: [wechatPrompts, (p) => eq(wechatPrompts.userId, p), "id"],
  suggestions: [
    proactiveSuggestions,
    (p) => eq(proactiveSuggestions.ownerUserId, p),
    "id",
  ],
  queue: [workItems, (p) => eq(workItems.tenantId, p), "key"],
};

/** 这个人在上面每张表里的每一行，现在什么样。 */
export async function readWork(
  database: Database,
  person: string,
): Promise<Record<keyof typeof OWNED, Record<string, unknown>[]>> {
  const read: Record<string, Record<string, unknown>[]> = {};
  for (const [name, [table, mine, by]] of Object.entries(OWNED))
    read[name] = (await runAsTenant(person, () =>
      database
        .select()
        .from(table)
        .where(mine(person))
        .orderBy(asc(sql.identifier(by))),
    )) as Record<string, unknown>[];
  return read as never;
}

/** 清掉一个人的活；靠本人那一行连带删掉的不用管。 */
export async function clearWaitingWork(database: Database, person: string) {
  await asPlatform(async () => {
    await database.delete(workItems).where(eq(workItems.tenantId, person));
    await database
      .delete(automationFirings)
      .where(eq(automationFirings.tenantId, person));
    await database
      .delete(automationTriggers)
      .where(eq(automationTriggers.tenantId, person));
    await database.delete(automations).where(eq(automations.tenantId, person));
    await database.delete(tasks).where(eq(tasks.tenantId, person));
    // 没有连到本人那一行的：留着的话，别的测试的巡查会先领到它们。
    await database
      .delete(computerWaits)
      .where(eq(computerWaits.tenantId, person));
    await database.delete(users).where(eq(users.id, person));
    await database.delete(agents).where(eq(agents.tenantId, person));
    await database.delete(channels).where(eq(channels.tenantId, person));
  });
}

const OPEN: Record<string, (row: Record<string, unknown>) => boolean> = {
  acpTurns: ({ status }) =>
    !["succeeded", "failed", "cancelled", "interrupted"].includes(
      String(status),
    ),
  approvals: ({ status }) => status === "pending" || status === "approved",
  automationFirings: ({ status }) =>
    ["queued", "running", "waiting"].includes(String(status)),
  boardCards: ({ status }) => status === "open",
  cards: ({ status, tracked }) =>
    status === "needs_action" || (status === "running" && !tracked),
  computerWaits: ({ status }) => status !== "done",
  crews: ({ status }) => status === "running" || status === "awaiting_action",
  goalRuns: ({ status }) =>
    ["queued", "running", "waiting"].includes(String(status)),
  inbox: ({ state }) => state === "queued" || state === "running",
  outbox: ({ state }) => state === "queued",
  phoneTasks: ({ status }) => status === "queued" || status === "running",
  proposals: ({ status }) => status === "pending",
  prompts: ({ state, kind }) => state === "open" && kind === "pick_agent",
  queue: ({ finishedAt, attempts, leaseUntil, kind }) =>
    finishedAt === null &&
    kind !== "heartbeat.run" &&
    // 次数用完、也没人拿着的，再没人会领。
    (Number(attempts) <
      (({ ...ENDED_KINDS, "proactive.task": 2 } as Record<string, number>)[
        String(kind)
      ] ?? Number.MAX_SAFE_INTEGER) ||
      Number(leaseUntil) > Date.now()),
  routineRuns: ({ status }) => status === null || status === "waiting",
  signIns: ({ status }) => status === "pending",
  wikiJobs: ({ status }) => status === "queued" || status === "running",
};

/**
 * 还会接着做、还在等本人决定的，按表列出来。已经发出去、已经动手的几件不算：`begun`、`sending`、`sent`
 * 各由自己的巡查收尾。
 */
export function stillOpen(
  work: Awaited<ReturnType<typeof readWork>>,
): string[] {
  return Object.entries(OPEN).flatMap(([table, open]) =>
    (work[table] ?? [])
      .filter(open)
      .map((row) => `${table} ${row.kind ?? ""} ${row.key ?? row.id ?? ""}`)
      .filter((name) => !/ (begun|sending|sent)-/.test(name)),
  );
}
