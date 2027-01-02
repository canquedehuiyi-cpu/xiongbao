import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  ACP_DELIVERY_LATE_NOTE,
  createAcpGroupTurn,
  createAcpTurnStarter,
  DeviceAcpAgent,
  type DeviceAcpEmployee,
  routeExternalTurns,
} from "../src/agents/acp/agent";
import {
  type AcpDelivery,
  cancelExternalTurns,
  createAcpDelivery,
  extensionSaidIn,
  externalProtocol,
  externalTurnWaiting,
} from "../src/agents/acp/delivery";
import {
  externalEmployeesAmong,
  isExternalEmployee,
} from "../src/agents/acp/external";
import { createAcpRelay } from "../src/agents/acp/relay";
import { type AcpTurnRow, createAcpTurnStore } from "../src/agents/acp/turns";
import { rosterLineFrom } from "../src/agents/handoff-wiring";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createAgentProfileStore } from "../src/agents/profile-store";
import {
  CHANNEL_DISPATCH_KIND,
  channelDispatched,
  createChannelDispatch,
} from "../src/channels/dispatch";
import {
  createGroupConversations,
  createGroupStore,
} from "../src/channels/group";
import { createGroupRoster } from "../src/channels/group-roster";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  acpTurns,
  agentProfiles,
  agents,
  channelAgents,
  channels,
  groupBotThreads,
  intelligenceChannelMappings,
  taskEvents,
  tasks,
  threadRunEvents,
  threadRuns,
  threads,
  usageCounters,
  users,
  workItems,
} from "../src/db/schema";
import { endAskedElsewhere } from "../src/devices/asked-elsewhere";
import { createQuotaService } from "../src/quota/limits";
import { createTurnRunner } from "../src/routines/run-turn";
import {
  ASKED_CARD_UNHEARD_REASON,
  heldSinceCut,
} from "../src/tasks/account-cut";
import { createCardTurns } from "../src/tasks/card-turns";
import { createDelivery, stageOf } from "../src/tasks/delivery";
import {
  type DeliveryNotice,
  runDeliveryCheck,
  threadRunning,
} from "../src/tasks/delivery-checker";
import {
  deliveryProtocol,
  EXTERNAL_DELIVERY_GUIDE,
} from "../src/tasks/delivery-tools";
import { dueSaidIn } from "../src/tasks/due-time";
import { listTaskEvents } from "../src/tasks/events";
import { createEvidenceGate } from "../src/tasks/evidence-gate";
import { createNudgeRuns, handoverText } from "../src/tasks/nudge-run";
import { createTaskProjector } from "../src/tasks/projector";
import { returnTaskWithReason } from "../src/tasks/return-task";
import { runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { createWorkQueue } from "../src/work/queue";
import { person, setUp, tearDown } from "./support/account-cut-world";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * 外部员工按交付规约走三步（spec 2026-11-15-delivery-loop §1、§9）：外部员工调不了熊宝的工具，由服务器替它走。
 * 只有派给它的活进三步（在群里派任务、在一对一对话里用 @ 派活、你点「当作一件活来跟」），在它自己的单聊里
 * 一问一答照普通对话走。派给它的活排队即「派出 · 待接下」，轮次开始即接下，第一轮的提示前加四条规约（每张卡一次），回复里第一次出现的
 * 「预计 HH:MM / N 分钟」记作预计时间，结束时有改动汇总就当交付物过证据门，没有就留在「已接下」并说一句
 * 「它没交东西」；取消卡片连排队的轮次一起取消。
 *
 * 服务器这一侧都是真的：PostgresAgentRunner、看板投影、交付闭环、证据门、relay、数据库里的轮次存储、
 * DeviceAcpAgent；电脑那一侧是测试自己按剧本回帧。
 */

type Frame = Record<string, unknown>;

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const quota = createQuotaService(database);
const projector = createTaskProjector(database, undefined, quota);
const delivery = createDelivery(database);
const gate = createEvidenceGate(database);
const turns = createAcpTurnStore(database);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const suite = randomUUID().slice(0, 8);
const tenants: string[] = [];
const hired: string[] = [];
/**
 * Each harness's runs still going when the file ends, stopped. A nudge's round reaches the computer
 * and waits there for ever (nothing here answers it); left running, its writer flushes every five
 * seconds through this file's database, which `afterAll` closes, and every later file of the shard
 * logs `ERR_POSTGRES_CONNECTION_CLOSED` for it.
 */
const leftRunning: (() => Promise<void>)[] = [];
configureBotLifecycle({ database });
/** The tools an external employee does not hold, which nothing it is told may name. */
const TOOL_NAMES = /accept_task|deliver_task|request_extension/;
/** 2026-11-16 10:00 in Shanghai: the clock the server reads 「预计」 on. */
const NOW = new Date("2026-11-16T02:00:00.000Z");

const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function until(
  predicate: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await predicate()) return;
    await settle(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

afterAll(async () => {
  // A stop that does not land is waited for some seconds per conversation: more than a hook's default 5.
  for (const stop of leftRunning.splice(0)) await stop();
  // The pause switch reads this file's database, which closes below: later suites must not inherit it.
  resetBotLifecycleForTests();
  for (const id of tenants) {
    await runAsTenant(id, async () => {
      await database.delete(acpTurns).where(eq(acpTurns.tenantId, id));
      await database
        .delete(threadRunEvents)
        .where(eq(threadRunEvents.tenantId, id));
      await database.delete(threadRuns).where(eq(threadRuns.tenantId, id));
      await database.delete(threads).where(eq(threads.tenantId, id));
      await database.delete(tasks).where(eq(tasks.tenantId, id));
      await database.delete(channels).where(eq(channels.tenantId, id));
      await database
        .delete(usageCounters)
        .where(eq(usageCounters.tenantId, id));
    });
  }
  await runAsTenant("platform", async () => {
    await database
      .delete(workItems)
      .where(inArray(workItems.tenantId, tenants));
    if (hired.length) {
      await database
        .delete(agentProfiles)
        .where(inArray(agentProfiles.agentId, hired));
      await database.delete(agents).where(inArray(agents.id, hired));
    }
  });
  // `task_events` is append-only for the application role; its rows stay, under tenants nobody has.
  await runAsTenant("platform", () =>
    database.delete(users).where(inArray(users.id, tenants)),
  );
  await database.$client.close();
}, 30_000);

/** A hirer with an external employee on a computer, and the server that runs it. */
async function harness(
  options: {
    /** Stands in for the delivery loop's end hook (a slow one, say). */
    ended?: AcpDelivery["ended"];
    deliverySettleMs?: number;
    /** What the card's 接下 waits for before it is written. */
    beforeAccept?: () => Promise<void>;
  } = {},
) {
  const tenantId = `acpdl-${suite}-${randomUUID().slice(0, 8)}`;
  await runAsTenant(tenantId, () =>
    database
      .insert(users)
      .values({ id: tenantId, email: `${tenantId}@example.test` }),
  );
  tenants.push(tenantId);
  // Hired from a computer, as the hiring flow leaves it: a `device_acp` Bot of this person's.
  const profile = await runAsTenant(tenantId, () =>
    profiles.create(
      { id: tenantId, role: "user" },
      {
        name: "小码",
        title: "Coder",
        roleDescription: "Fix things.",
        visibility: "private",
      },
    ),
  );
  hired.push(profile.id);
  await runAsTenant("platform", () =>
    database
      .update(agents)
      .set({
        type: "device_acp",
        configuration: {
          deviceId: "laptop",
          harness: "codex",
          workdirRef: "fld_work",
        },
      })
      .where(eq(agents.id, profile.id)),
  );
  const agentId = profile.id;
  const employee: DeviceAcpEmployee = {
    id: agentId,
    name: "小码",
    ownerUserId: tenantId,
    deviceId: "laptop",
    harness: "codex",
    workdirRef: "fld_work",
    persona: "",
  };
  const down: Frame[] = [];
  const state = { reachable: true };
  const target = { tenantId, deviceId: "laptop" };
  let starter: ReturnType<typeof createAcpTurnStarter> | undefined;
  const relay = createAcpRelay({
    channel: {
      notify: (_target, frame) => {
        if (!state.reachable) return false;
        down.push(frame);
        return true;
      },
      isReachable: () => state.reachable,
      connectionOf: () => "conn-1",
    },
    turns,
    startQueuedTurn: async (row) => {
      if (!starter) throw new Error("not yet");
      await starter(row);
    },
    log: () => undefined,
  });
  const realDelivery = createAcpDelivery({
    delivery: {
      ...delivery,
      accept: async (...card) => {
        await options.beforeAccept?.();
        return delivery.accept(...card);
      },
    },
    gate,
    dispatched: channelDispatched(database),
    timeZone: async () => "Asia/Shanghai",
    now: () => NOW,
    log: () => undefined,
  });
  const acpDelivery: AcpDelivery = options.ended
    ? { ...realDelivery, ended: options.ended }
    : realDelivery;
  const runner = new PostgresAgentRunner(database, projector, quota);
  const agentOf = (claimed?: AcpTurnRow) =>
    new DeviceAcpAgent({
      agentId,
      ownerUserId: tenantId,
      tenantId,
      deviceId: "laptop",
      harness: "codex",
      workdirRef: "fld_work",
      name: "小码",
      relay,
      turns,
      reachable: () => state.reachable,
      context: async () => [],
      every: () => () => undefined,
      delivery: acpDelivery,
      ...(options.deliverySettleMs
        ? { deliverySettleMs: options.deliverySettleMs }
        : {}),
      ...(claimed ? { claimed } : {}),
      log: () => undefined,
    });
  /** What the runs its queue started had to say, where nobody waited for them. */
  const told: { text: string }[] = [];
  starter = createAcpTurnStarter({
    database,
    turns,
    runner,
    employeeFor: async () => employee,
    agentFor: (_employee, row) => agentOf(row),
    announce: async (answer) => void told.push(answer),
    log: () => undefined,
  });
  const from = { ...target, connectionId: "conn-1" };
  const device = async (frame: Frame) => {
    relay.fromRunner(from, { agentId, ...frame });
    await relay.drain(from);
  };
  /** Every conversation a turn was asked in: a nudge's round runs in its card's, which is one of them. */
  const conversations = new Set<string>();
  leftRunning.push(() =>
    runAsTenant(tenantId, async () => {
      for (const threadId of conversations) {
        // Best effort: a cleanup that cannot stop a run says so and does not fail the file.
        try {
          if (await runner.isRunning({ threadId })) {
            await runner.stop({ threadId });
            await until(
              async () => !(await runner.isRunning({ threadId })),
              "a run left going to stop",
            );
          }
          // Every run's last write lands before the database closes.
          const runs = await database
            .select({ id: threadRuns.id })
            .from(threadRuns)
            .where(eq(threadRuns.threadId, threadId));
          for (const run of runs) await whenRunPersisted(run.id);
        } catch (error) {
          console.warn(
            `a run left going in ${threadId} was not stopped`,
            error,
          );
        }
      }
    }),
  );

  /**
   * The person says `text` in `threadId`; resolves with the run's id and, once it ends, its events.
   * `dispatched`: the run is a 派活's (`POST /api/channels/:id/dispatch`), which files its run in the
   * dispatch ledger before anything runs -- written here as the dispatch worker leaves it once it took
   * the item (finished), so no sweep in this file can take it again. The test of the dispatch itself,
   * below, goes through the real route's service end to end.
   */
  const say = (
    threadId: string,
    text: string,
    options: { dispatched?: boolean } = {},
  ) => {
    const runId = `acpdl-run-${randomUUID().slice(0, 8)}`;
    conversations.add(threadId);
    const events: BaseEvent[] = [];
    const filed = options.dispatched
      ? runAsTenant(tenantId, () =>
          database.insert(workItems).values({
            kind: CHANNEL_DISPATCH_KIND,
            key: runId,
            attempts: 1,
            finishedAt: new Date(),
            payload: { ownerUserId: tenantId, agentId, text },
          }),
        )
      : Promise.resolve();
    // As the runtime hands it over: the agent's own thread is the conversation's.
    const agent = agentOf();
    const message = {
      id: `msg-${randomUUID()}`,
      role: "user" as const,
      content: text,
    };
    agent.threadId = threadId;
    agent.setMessages([message]);
    const done = new Promise<void>((resolve) => {
      void filed.then(() =>
        runAsTenant(tenantId, () =>
          runner
            .run({
              threadId,
              agent,
              input: {
                runId,
                threadId,
                state: {},
                tools: [],
                context: [],
                forwardedProps: {},
                messages: [message],
              } as unknown as RunAgentInput,
            })
            .subscribe({
              next: (event) => events.push(event),
              complete: () => resolve(),
              error: () => resolve(),
            }),
        ),
      );
    }).then(async () => {
      // The runner writes the run through one macrotask after it ends.
      await settle(30);
      await until(
        async () =>
          !(await runAsTenant(tenantId, () => runner.isRunning({ threadId }))),
        "the thread to be idle",
      );
    });
    return { runId, events, done };
  };

  /** The computer's side of one turn, once its prompt is down: what it said, then the end. */
  const frameAfter = async (type: string, threadId: string, from = 0) => {
    let found: Frame | undefined;
    await until(() => {
      found = down
        .slice(from)
        .find((frame) => frame.type === type && frame.threadId === threadId);
      return found !== undefined;
    }, type);
    return found as Frame;
  };
  const open = async (threadId: string, from: number, loaded = false) => {
    await frameAfter("acp.open", threadId, from);
    await device({
      type: "acp.session",
      threadId,
      sessionId: `s-${threadId}`,
      loaded,
    });
    const prompt = await frameAfter("acp.prompt", threadId, from);
    const turnId = prompt.turnId as string;
    await device({ type: "acp.turn.ack", threadId, turnId });
    return {
      turnId,
      content: prompt.content as { type: string; text?: string }[],
    };
  };
  let seq = 0;
  const update = (threadId: string, turnId: string, value: unknown) =>
    device({ type: "acp.update", threadId, turnId, seq: ++seq, update: value });
  const said = (threadId: string, turnId: string, text: string) =>
    update(threadId, turnId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    });
  const end = (threadId: string, turnId: string, how: Partial<Frame> = {}) =>
    device({
      type: "acp.turn.end",
      threadId,
      turnId,
      stopReason: "end_turn",
      interrupted: false,
      ...how,
    });

  const cards = () =>
    runAsTenant(tenantId, () =>
      database
        .select()
        .from(tasks)
        .where(
          and(eq(tasks.tenantId, tenantId), eq(tasks.executorAgentId, agentId)),
        )
        .orderBy(asc(tasks.createdAt)),
    );
  const cardOf = async (threadId: string) =>
    (await cards()).find((card) => card.threadRef === threadId);
  const history = (taskId: string) =>
    runAsTenant(tenantId, () => listTaskEvents(database, { tenantId, taskId }));

  /*
   * The delivery checker as index.ts wires it, on a clock of the test's own: the nudge is the real
   * nudge round (an unattended turn on the real runner, with this employee's transport, so it reaches
   * the computer), the person's notices are recorded.
   */
  const notices: DeliveryNotice[] = [];
  const nudges: string[] = [];
  const runTurn = createTurnRunner({
    intelligence: {
      getOrCreateThread: async (params: { threadId: string }) => ({
        thread: { id: params.threadId },
        created: false,
      }),
      getThreadMessages: async () => ({ messages: [] }),
      ɵacquireThreadLock: async (params: {
        threadId: string;
        runId: string;
      }) => ({
        threadId: params.threadId,
        runId: params.runId,
        joinToken: "test",
      }),
      ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
      ɵcleanupThreadLock: async () => undefined,
    } as never,
    runner: runner as never,
    buildAgentFor: async () => agentOf(),
  });
  const nudgeRuns = createNudgeRuns({
    database,
    runTurn,
    runner,
    isExternal: (tenant, agent) => isExternalEmployee(database, tenant, agent),
  });
  const check = (now: Date) =>
    runDeliveryCheck(
      {
        database,
        workHours: async () => ({
          start: "00:00",
          end: "24:00",
          weekends: true,
          timeZone: "Asia/Shanghai",
        }),
        notify: async (_tenant, notice) => {
          notices.push(notice);
          return "sent";
        },
        nudge: async (tenant, taskId, text) => {
          nudges.push(text);
          return nudgeRuns.startNudgeRun(tenant, taskId, text);
        },
        turnRunning: threadRunning(runner),
        turnQueued: externalTurnWaiting({
          turns,
          reachable: async () => state.reachable,
        }),
        isExternal: (tenant, agent) =>
          isExternalEmployee(database, tenant, agent),
        agentName: async () => "小码",
        onlyTenants: [tenantId],
      },
      now,
    );

  return {
    tenantId,
    agentId,
    employee,
    acpDelivery,
    runTurn,
    told,
    state,
    target,
    relay,
    runner,
    down,
    notices,
    nudges,
    nudgeRuns,
    check,
    frameAfter,
    say,
    open,
    said,
    update,
    end,
    cards,
    cardOf,
    history,
  };
}

const textOf = (events: readonly BaseEvent[]) =>
  events
    .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => (event as BaseEvent & { delta: string }).delta)
    .join("");

describe("external employees in the delivery loop", () => {
  test("work handed to it by 派活 is pending_accept once queued; turn start sets accepted_at", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    h.state.reachable = false;
    const queued = h.say(threadId, "帮我把登录页的报错修一下", {
      dispatched: true,
    });
    await queued.done;
    expect(textOf(queued.events)).toContain("这件活已排队");

    const [card] = await h.cards();
    if (!card) throw new Error("the queued work opened no card");
    expect(card.tracked).toBe(true);
    expect(card.threadRef).toBe(threadId);
    expect(card.acceptedAt).toBeNull();
    expect(stageOf(card)).toBe("pending_accept");
    expect((await h.history(card.id)).map((row) => row.kind)).toEqual([
      "dispatched",
    ]);

    // The computer comes back: the queued turn starts, and starting it is taking the work on.
    h.state.reachable = true;
    const from = h.down.length;
    // Resolves once the prompt is on the computer, which needs the computer's answers below.
    const resumed = h.relay.resumeQueued(h.target);
    const { turnId } = await h.open(threadId, from);
    await resumed;
    await until(
      async () => (await h.cardOf(threadId))?.acceptedAt != null,
      "accepted_at",
    );
    const accepted = await h.cardOf(threadId);
    if (!accepted) throw new Error("the card is gone");
    expect(accepted.id).toBe(card.id);
    expect(stageOf(accepted)).toBe("accepted");
    expect(accepted.dueReported).toBe(false);
    expect((await h.history(card.id)).map((row) => row.kind)).toEqual([
      "dispatched",
      "accepted",
    ]);
    await h.said(threadId, turnId, "好的，我来看。");
    await h.end(threadId, turnId);
    await until(
      async () =>
        (await h.history(card.id)).some((row) => row.kind === "run_ended"),
      "the round's end",
    );
    // One card for the piece of work, whatever queued and ran it.
    expect(await h.cards()).toHaveLength(1);
  });

  test("protocol prefix is added once per card, not on resumed turns", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const first = h.say(threadId, "把首页的按钮改成蓝色", {
      dispatched: true,
    });
    const one = await h.open(threadId, 0);
    expect(one.content[0]).toEqual({
      type: "text",
      text: expect.stringContaining(deliveryProtocol()),
    });
    expect(one.content.at(-1)).toEqual({
      type: "text",
      text: "把首页的按钮改成蓝色",
    });
    await h.said(threadId, one.turnId, "收到，在改。");
    await h.end(threadId, one.turnId);
    await first.done;

    /*
     * The person's follow-up in the conversation is the same card's next turn (一件活一张卡), even in a
     * new session on the computer: no rules again.
     */
    const from = h.down.length;
    const second = h.say(threadId, "顺便把字号也调大一点");
    const two = await h.open(threadId, from, false);
    expect(two.content).toEqual([
      { type: "text", text: "顺便把字号也调大一点" },
    ]);
    await h.said(threadId, two.turnId, "好。");
    await h.end(threadId, two.turnId);
    await second.done;
    expect(await h.cards()).toHaveLength(1);
    const texts = h.down
      .filter((frame) => frame.type === "acp.prompt")
      .flatMap((frame) => frame.content as { text?: string }[])
      .map((block) => block.text ?? "");
    expect(
      texts.filter((text) => text.includes(deliveryProtocol())),
    ).toHaveLength(1);
  });

  test("预计 16:00 / 预计 40 分钟 in the reply sets due_at and due_reported", async () => {
    const h = await harness();
    const clockThread = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const clock = h.say(clockThread, "把发票导出做完", {
      dispatched: true,
    });
    const a = await h.open(clockThread, 0);
    await h.said(clockThread, a.turnId, "已接下，预计 16:00 交。");
    // Only the first 「预计」 counts.
    await h.update(clockThread, a.turnId, {
      sessionUpdate: "tool_call",
      toolCallId: "read-1",
      kind: "read",
      title: "读 invoices.ts",
      status: "completed",
    });
    await h.said(clockThread, a.turnId, "看了下可能要预计 17:30。");
    await h.end(clockThread, a.turnId);
    await clock.done;
    const byClock = await h.cardOf(clockThread);
    if (!byClock) throw new Error("no card");
    expect(byClock.dueReported).toBe(true);
    expect(byClock.dueAt?.toISOString()).toBe("2026-11-16T08:00:00.000Z");
    expect(byClock.originalDueAt?.toISOString()).toBe(
      "2026-11-16T08:00:00.000Z",
    );

    const spanThread = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const from = h.down.length;
    const span = h.say(spanThread, "整理一下周报", {
      dispatched: true,
    });
    const b = await h.open(spanThread, from);
    await h.said(spanThread, b.turnId, "收到，预计 40 分钟。");
    await h.end(spanThread, b.turnId);
    await span.done;
    const bySpan = await h.cardOf(spanThread);
    if (!bySpan) throw new Error("no card");
    expect(bySpan.dueReported).toBe(true);
    expect(bySpan.dueAt?.toISOString()).toBe(
      new Date(NOW.getTime() + 40 * 60_000).toISOString(),
    );
  });

  test("edit diffs become a deliverable and pass the gate", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "修一下登录页的校验", {
      dispatched: true,
    });
    const { turnId } = await h.open(threadId, 0);
    await h.update(threadId, turnId, {
      sessionUpdate: "tool_call",
      toolCallId: "edit-1",
      kind: "edit",
      title: "改 login.ts",
      status: "completed",
      content: [
        {
          type: "diff",
          path: "src/login.ts",
          oldText: "a\n",
          newText: "a\nb\nc\n",
        },
      ],
    });
    await h.said(
      threadId,
      turnId,
      "改好了。\n自查：跑了登录页的单测，全部通过。",
    );
    await h.end(threadId, turnId);
    await work.done;

    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");
    expect(card.status).toBe("awaiting_review");
    expect(stageOf(card)).toBe("delivered");
    expect(card.deliverableRef).toEqual({
      kind: "deliverable",
      diffs: [{ files: 1, added: 2, removed: 0, ref: work.runId }],
      checks: ["自查：跑了登录页的单测，全部通过。"],
    });
    const lines = await h.history(card.id);
    expect(lines.map((row) => row.kind)).toContain("delivered");
    // The 交付卡 is in the conversation, with the change in one line.
    const shown = work.events.find(
      (event) =>
        event.type === EventType.CUSTOM &&
        (event as { name?: string }).name === "delivery.delivered",
    ) as { value?: { taskId?: string } } | undefined;
    expect(shown?.value?.taskId).toBe(card.id);
    expect(textOf(work.events)).not.toContain("它没交东西");
  });

  test("an edit that failed is not a change: the turn ends normally but nothing is handed in", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "修一下登录页的校验", {
      dispatched: true,
    });
    const { turnId } = await h.open(threadId, 0);
    // The diff it meant to write, and then the edit failed.
    await h.update(threadId, turnId, {
      sessionUpdate: "tool_call",
      toolCallId: "edit-1",
      kind: "edit",
      title: "改 login.ts",
      status: "in_progress",
      content: [
        {
          type: "diff",
          path: "src/login.ts",
          oldText: "a\n",
          newText: "a\nb\nc\n",
        },
      ],
    });
    await h.update(threadId, turnId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "edit-1",
      status: "failed",
    });
    await h.said(
      threadId,
      turnId,
      "改好了。\n自查：跑了登录页的单测，全部通过。",
    );
    await h.end(threadId, turnId);
    await work.done;

    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");
    expect(card.status).toBe("running");
    expect(stageOf(card)).toBe("accepted");
    expect(card.deliverableRef).toBeNull();
    const kinds = (await h.history(card.id)).map((row) => row.kind);
    expect(kinds).not.toContain("delivered");
    expect(textOf(work.events)).toContain("它没交东西");
  });

  test("a turn with no diff or attachment stays accepted and posts 它没交东西", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "查一下为什么构建变慢了", {
      dispatched: true,
    });
    const { turnId } = await h.open(threadId, 0);
    await h.said(threadId, turnId, "我看了一下，还在查。");
    await h.end(threadId, turnId);
    await work.done;

    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");
    expect(card.status).toBe("running");
    expect(stageOf(card)).toBe("accepted");
    expect(card.deliverableRef).toBeNull();
    const kinds = (await h.history(card.id)).map((row) => row.kind);
    expect(kinds).not.toContain("delivered");
    expect(kinds).not.toContain("bounced");
    expect(textOf(work.events)).toContain("它没交东西");
  });

  test("cancelling the card cancels the queued ACP turn", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    h.state.reachable = false;
    const queued = h.say(threadId, "把旧接口下线", {
      dispatched: true,
    });
    await queued.done;
    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");
    const lane = await turns.openInThread(h.tenantId, threadId, h.agentId);
    expect(lane.map((row) => row.status)).toEqual(["queued"]);

    // What `POST /api/tasks/:id/cancel` does: the card, then the round on it, through the card turns.
    const cardTurns = createCardTurns({
      database,
      runTurn: (async () => {
        throw new Error("no turn is started by a cancel");
      }) as never,
      runner: h.runner,
      cancelExternalTurn: cancelExternalTurns({ turns, relay: h.relay }),
    });
    const cancelled = await delivery.cancelTask(
      h.tenantId,
      card.id,
      `user:${h.tenantId}`,
    );
    if (!cancelled?.threadRef) throw new Error("the card was not cancelled");
    await cardTurns.stopRound(h.tenantId, {
      threadId: cancelled.threadRef,
      agentId: cancelled.agentId,
      runId: cancelled.runId,
    });
    expect(
      (await turns.openInThread(h.tenantId, threadId, h.agentId)).map(
        (row) => row.turnId,
      ),
    ).toEqual([]);
    expect(
      lane[0] && (await turns.get(h.tenantId, lane[0].turnId))?.status,
    ).toBe("cancelled");

    // The computer comes back: nothing of the cancelled work goes to it.
    h.state.reachable = true;
    await h.relay.resumeQueued(h.target);
    await settle(50);
    expect(h.down.filter((frame) => frame.threadId === threadId)).toEqual([]);
    expect((await h.cardOf(threadId))?.status).toBe("cancelled");
  });
  test("an employee repeating the rules back sets no due time", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "把首页的按钮改成蓝色", {
      dispatched: true,
    });
    const { turnId, content } = await h.open(threadId, 0);
    expect(content[0]).toEqual({ type: "text", text: externalProtocol() });
    // It says the rules back, examples and all, before it gives a time of its own.
    await h.said(threadId, turnId, `收到规约：\n${externalProtocol()}`);
    await h.end(threadId, turnId);
    await work.done;
    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");
    expect(card.dueReported).toBe(false);
    expect(card.dueAt).toBeNull();
    expect(card.originalDueAt).toBeNull();
    // Nor a time it only quotes, as a nudge or a hand-over puts the card's time to it.
    expect(dueSaidIn("原定预计 16:00 交，我接着做。")).toBeUndefined();
    expect(dueSaidIn("原定预计 16:00，现在预计 17:30 交。")).toBe("17:30");
  });

  test("a words-only answer with 自查 is handed in, and is not nudged again", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "查一下为什么构建变慢了", {
      dispatched: true,
    });
    const { turnId } = await h.open(threadId, 0);
    await h.said(
      threadId,
      turnId,
      "结论：构建变慢是因为 CI 的缓存键每次都变。\n自查：对比了最近 20 次构建的日志。",
    );
    await h.end(threadId, turnId);
    await work.done;
    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");
    expect(card.status).toBe("awaiting_review");
    expect(card.deliverableRef).toEqual({
      kind: "deliverable",
      notes: ["构建变慢是因为 CI 的缓存键每次都变。"],
      checks: ["自查：对比了最近 20 次构建的日志。"],
    });
    expect(textOf(work.events)).not.toContain("它没交东西");
    // Hours past anything due: a card handed in waits for the person, nobody nudges it.
    await h.check(new Date(NOW.getTime() + 6 * 60 * 60_000));
    expect(h.nudges).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  test("「延到 18:00」 in the reply is its 延期申请", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "把支付回调接上", {
      dispatched: true,
    });
    const { turnId } = await h.open(threadId, 0);
    await h.said(
      threadId,
      turnId,
      "交不了：缺测试环境的商户号，要延到 18:00。",
    );
    await h.end(threadId, turnId);
    await work.done;
    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");
    const asked = (await h.history(card.id)).filter(
      (row) => row.kind === "extension_requested",
    );
    expect(asked.map((row) => row.detail)).toEqual([
      {
        runId: work.runId,
        dueAt: "2026-11-16T10:00:00.000Z",
        reason: "交不了：缺测试环境的商户号，要延到 18:00",
      },
    ]);
    // Asked for, not granted: the due time is the person's to move.
    expect(card.dueAt).toBeNull();
    expect(textOf(work.events)).not.toContain("它没交东西");
    // Only its own request: not a spread, a postponement nobody asked for, or a change it describes.
    expect(extensionSaidIn("问题蔓延到 18:00 的那批订单。")).toBeUndefined();
    expect(extensionSaidIn("会议顺延到 18:00。")).toBeUndefined();
    expect(extensionSaidIn("我把超时延到 30 分钟了。")).toBeUndefined();
    expect(extensionSaidIn("需要延到明早 10 点。")?.due).toBe("明早 10 点");
  });

  test("「交不了，延到 18:00。自查：…」 is only a 延期申请, never a hand-in", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "把支付回调接上", {
      dispatched: true,
    });
    const { turnId } = await h.open(threadId, 0);
    await h.said(
      threadId,
      turnId,
      "交不了，缺商户号，延到 18:00。\n自查：确认了测试环境里没有商户号配置。",
    );
    await h.end(threadId, turnId);
    await work.done;
    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");
    expect(card.status).toBe("running");
    expect(card.deliverableRef).toBeNull();
    const kinds = (await h.history(card.id)).map((row) => row.kind);
    expect(kinds).toContain("extension_requested");
    expect(kinds).not.toContain("delivered");
    // Still with the employee: the checker goes on watching it.
    await h.check(new Date(NOW.getTime() + 3 * 60 * 60_000));
    expect(h.nudges).toHaveLength(1);
  });

  test("progress with a 自查 line is not a hand-in", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "把导出改成异步", {
      dispatched: true,
    });
    const { turnId } = await h.open(threadId, 0);
    await h.said(threadId, turnId, "还在改。\n自查：已经跑了一半测试。");
    await h.end(threadId, turnId);
    await work.done;
    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");
    expect(card.status).toBe("running");
    expect(card.deliverableRef).toBeNull();
    expect((await h.history(card.id)).map((row) => row.kind)).not.toContain(
      "delivered",
    );
    expect(textOf(work.events)).toContain("它没交东西");
  });

  test("a hand-in too slow to wait for ends the round all the same, and says so", async () => {
    const h = await harness({
      ended: () => new Promise<string | undefined>(() => undefined),
      deliverySettleMs: 50,
    });
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "把导出改成异步", {
      dispatched: true,
    });
    const { turnId } = await h.open(threadId, 0);
    await h.said(threadId, turnId, "改好了。");
    await h.end(threadId, turnId);
    await work.done;
    expect(textOf(work.events)).toContain(ACP_DELIVERY_LATE_NOTE);
    expect(
      work.events.filter((event) => event.type === EventType.RUN_FINISHED),
    ).toHaveLength(1);
  });

  test.each([
    ["cancelled there", { stopReason: "cancelled" }, "failed"],
    [
      "cut off as the computer shut down",
      { stopReason: "interrupted", interrupted: true },
      "failed",
    ],
    ["finished", {}, "awaiting_review"],
  ] as const)(
    "what a turn's card says once it is %s",
    async (_, how, status) => {
      const h = await harness();
      const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
      const work = h.say(threadId, "把导出改成异步");
      const { turnId } = await h.open(threadId, 0);
      await h.said(threadId, turnId, "我先看看。");
      await h.end(threadId, turnId, how);
      await work.done;
      const closed = async () =>
        (await h.cards()).find((card) => card.runRef === work.runId)?.status;
      await until(async () => (await closed()) !== "running", "the card's end");
      expect(await closed()).toBe(status);
    },
  );

  test("stopped as it starts, before the card has it down as taken on: the card has no round on any more, and says that it stopped", async () => {
    const taking = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const h = await harness({
      beforeAccept: async () => {
        taking.resolve();
        await stopped.promise;
      },
    });
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "把导出改成异步", { dispatched: true });
    await h.open(threadId, 0);
    await taking.promise;
    await runAsTenant(h.tenantId, () => h.runner.stop({ threadId }));
    await work.done;
    stopped.resolve();
    const card = async () =>
      (await h.cards()).find((row) => row.runRef === work.runId);
    await until(async () => Boolean((await card())?.lastError), "the card");
    expect(await card()).toMatchObject({
      tracked: true,
      activeRunRef: null,
      lastError: RUN_ENDED_EARLY,
    });
  });

  test("stopped once it is done, while its hand-in is still being settled: it did finish", async () => {
    const h = await harness({
      ended: () => new Promise<string | undefined>(() => undefined),
      deliverySettleMs: 30_000,
    });
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "把导出改成异步");
    const { turnId } = await h.open(threadId, 0);
    await h.said(threadId, turnId, "改好了。");
    await h.end(threadId, turnId);
    await runAsTenant(h.tenantId, () => h.runner.stop({ threadId }));
    await work.done;
    const closed = async () =>
      (await h.cards()).find((card) => card.runRef === work.runId)?.status;
    await until(async () => (await closed()) !== "running", "the card's end");
    expect(await closed()).toBe("awaiting_review");
  });

  test("an overdue external card is nudged in its own words, naming no tool it does not have", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "把发票导出做完", {
      dispatched: true,
    });
    const first = await h.open(threadId, 0);
    await h.said(threadId, first.turnId, "已接下，预计 16:00 交。");
    await h.end(threadId, first.turnId);
    await work.done;
    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");

    // 16:40 in Shanghai: five minutes past due, the nudge; thirty-five, overdue and the hirer told.
    const from = h.down.length;
    await h.check(new Date("2026-11-16T08:40:00.000Z"));
    expect(h.nudges).toHaveLength(1);
    // The nudge round reaches the computer, and what it carries names no tool and says what to write.
    const nudge = await h.open(threadId, from, true);
    const told = nudge.content.map((block) => block.text ?? "").join("\n");
    expect(told).not.toMatch(TOOL_NAMES);
    expect(told).toContain(
      "【系统催办】『把发票导出做完』原定 16:00 交，已经过了 40 分钟。",
    );
    expect(told).toContain(EXTERNAL_DELIVERY_GUIDE);
    expect(told).toContain("「自查：」");
    expect(told).toContain("「延到 HH:MM」");
    await h.said(threadId, nudge.turnId, "在改，还差导出格式。");
    await h.end(threadId, nudge.turnId);
    await until(
      async () =>
        (await h.history(card.id)).filter((row) => row.kind === "run_ended")
          .length === 2,
      "the nudge round's end",
    );
    expect(h.notices.map((notice) => notice.kind)).toEqual(["overdue"]);
    const overdue = await h.cardOf(threadId);
    if (!overdue) throw new Error("no card");
    expect(overdue.overdueAt?.toISOString()).toBe("2026-11-16T08:40:00.000Z");

    // A hand-over to an external employee is told the same way.
    const handover = handoverText(
      {
        title: "把发票导出做完",
        criteria: null,
        deliverable: {
          kind: "deliverable",
          diffs: [{ files: 2, added: 10, removed: 3, ref: "run-1" }],
        },
        progress: "在改",
      },
      { external: true },
    );
    expect(handover).not.toMatch(TOOL_NAMES);
    expect(handover).toContain(EXTERNAL_DELIVERY_GUIDE);
    expect(handover).toContain("改动 2 个文件 · +10 −3");
  });

  test("a plain question in its own conversation is not followed: no rules, no 它没交东西, never nudged or told", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const asked = h.say(threadId, "这个报错是什么意思？");
    const { turnId, content } = await h.open(threadId, 0);
    // The question as asked, nothing in front of it.
    expect(content).toEqual([{ type: "text", text: "这个报错是什么意思？" }]);
    await h.said(threadId, turnId, "这是类型不匹配：把 a 改成数字就好。");
    await h.end(threadId, turnId);
    await asked.done;
    expect(textOf(asked.events)).toContain("这是类型不匹配");
    expect(textOf(asked.events)).not.toContain("它没交东西");

    const [card] = await h.cards();
    if (!card) throw new Error("the turn opened no card");
    expect(card.tracked).toBe(false);
    expect(stageOf(card)).toBeNull();
    expect(card.acceptedAt).toBeNull();
    expect(await h.history(card.id)).toEqual([]);

    // Asked while the computer is away: queued, and still only a question.
    h.state.reachable = false;
    const later = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const queued = h.say(later, "顺便问下这个配置项干嘛的？");
    await queued.done;
    expect(textOf(queued.events)).toContain("已排队");
    const waiting = await h.cards();
    expect(waiting.map((row) => row.tracked)).toEqual([false, false]);

    // Hours on: nobody is nudged, the person is told nothing.
    for (const hours of [3, 6, 24])
      await h.check(new Date(NOW.getTime() + hours * 60 * 60_000));
    expect(h.nudges).toEqual([]);
    expect(h.notices).toEqual([]);
    expect(
      h.down.filter(
        (frame) =>
          frame.type === "acp.prompt" &&
          JSON.stringify(frame.content).includes(deliveryProtocol()),
      ),
    ).toEqual([]);
  });

  test("a conversation the person follows (当作一件活来跟) walks the three steps from its next turn", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const asked = h.say(threadId, "看看登录页为什么慢");
    const one = await h.open(threadId, 0);
    expect(one.content).toEqual([{ type: "text", text: "看看登录页为什么慢" }]);
    await h.said(threadId, one.turnId, "主要是首屏请求太多。");
    await h.end(threadId, one.turnId);
    await asked.done;
    const [card] = await h.cards();
    if (!card) throw new Error("no card");
    expect(card.tracked).toBe(false);

    // What `POST /api/tasks/:id/track` does.
    const followed = await delivery.track(
      h.tenantId,
      card.id,
      `user:${h.tenantId}`,
    );
    expect(followed).toEqual({ ok: true, threadRef: threadId });
    expect(stageOf((await h.cardOf(threadId)) ?? card)).toBe("pending_accept");

    const from = h.down.length;
    const next = h.say(threadId, "那就把请求合并一下");
    const two = await h.open(threadId, from);
    expect(two.content[0]).toEqual({ type: "text", text: externalProtocol() });
    await until(
      async () => (await h.cardOf(threadId))?.acceptedAt != null,
      "accepted_at",
    );
    await h.said(threadId, two.turnId, "在改，还没好。");
    await h.end(threadId, two.turnId);
    await next.done;
    expect(textOf(next.events)).toContain("它没交东西");
    const taken = await h.cardOf(threadId);
    expect(taken?.id).toBe(card.id);
    expect(stageOf(taken ?? card)).toBe("accepted");
    expect(await h.cards()).toHaveLength(1);
    expect((await h.history(card.id)).map((row) => row.kind)).toEqual([
      "dispatched",
      "accepted",
      "progress",
      "run_ended",
    ]);
  });

  test("work handed to it with @ in another conversation (派活) walks the three steps", async () => {
    const h = await harness();
    const channelId = `acpdl-ch-${randomUUID().slice(0, 8)}`;
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    // The real dispatch service, its real work queue and board; the conversation is another coworker's.
    const dispatch = createChannelDispatch({
      queue: createWorkQueue(database),
      owner: `acpdl-dispatch-${suite}`,
      board: projector,
      channel: async () => ({
        id: channelId,
        threadId,
        agentIds: ["acpdl-pinned"],
      }),
      bot: async (_actor, agentId) =>
        agentId === h.agentId ? { id: h.agentId, name: "小码" } : null,
      actorFor: async (id) => ({ id, role: "user" }),
      runTurn: h.runTurn,
    });
    const submitted = await runAsTenant(h.tenantId, () =>
      dispatch.submit({ id: h.tenantId, role: "user" }, channelId, {
        id: `msg-${randomUUID()}`,
        agentId: h.agentId,
        text: "把发票导出做完",
      }),
    );
    const ran = dispatch.sweep();
    const turn = await h.open(threadId, 0);
    expect(turn.content[0]).toEqual({ type: "text", text: externalProtocol() });
    await h.said(threadId, turn.turnId, "已接下，预计 16:00 交。");
    await h.end(threadId, turn.turnId);
    expect(await ran).toBe(true);
    const card = (await h.cards()).find((row) => row.id === submitted.taskId);
    if (!card) throw new Error("the dispatch opened no card");
    expect(card.tracked).toBe(true);
    expect(card.threadRef).toBe(threadId);
    expect(stageOf(card)).toBe("accepted");
    expect(card.dueAt?.toISOString()).toBe("2026-11-16T08:00:00.000Z");
    expect((await h.history(card.id)).map((row) => row.kind)).toEqual(
      expect.arrayContaining(["dispatched", "accepted"]),
    );
  });

  test("the same while its computer is away: begun in that conversation once it is back, and answered there", async () => {
    const h = await harness();
    const channelId = `acpdl-ch-${randomUUID().slice(0, 8)}`;
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const pinned = `acpdl-pinned-${suite}`;
    await runAsTenant(h.tenantId, async () => {
      await database.insert(agents).values({
        id: pinned,
        name: "小助",
        type: "built_in",
        configuration: {},
      });
      await database.insert(threads).values({ id: threadId, agentId: pinned });
      await database
        .insert(channels)
        .values({ id: channelId, name: "小助", description: "" });
      await database
        .insert(channelAgents)
        .values({ channelId, agentId: pinned });
      await database
        .insert(intelligenceChannelMappings)
        .values({ userId: h.tenantId, channelId, threadId });
    });
    const dispatch = createChannelDispatch({
      queue: createWorkQueue(database),
      owner: `acpdl-dispatch-${randomUUID()}`,
      board: projector,
      channel: async () => ({ id: channelId, threadId, agentIds: [pinned] }),
      bot: async () => ({ id: h.agentId, name: "小码" }),
      actorFor: async (id) => ({ id, role: "user" }),
      runTurn: h.runTurn,
    });
    h.state.reachable = false;
    const submitted = await runAsTenant(h.tenantId, () =>
      dispatch.submit({ id: h.tenantId, role: "user" }, channelId, {
        id: `msg-${randomUUID()}`,
        agentId: h.agentId,
        text: "把发票导出做完",
      }),
    );
    expect(await dispatch.sweep()).toBe(true);

    h.state.reachable = true;
    const resumed = h.relay.resumeQueued(h.target);
    const turn = await h.open(threadId, 0);
    await resumed;
    await h.said(
      threadId,
      turn.turnId,
      "结论：发票导出做完了。\n自查：导出过一次。",
    );
    await h.end(threadId, turn.turnId);
    await until(
      async () =>
        (await h.cards()).find((row) => row.id === submitted.taskId)?.status ===
        "awaiting_review",
      "the card",
    );
    const read = async () => {
      const [row] = await runAsTenant(h.tenantId, () =>
        database
          .select({ messages: threads.messagesSnapshot })
          .from(threads)
          .where(eq(threads.id, threadId)),
      );
      return JSON.stringify(row?.messages);
    };
    await until(
      async () => (await read()).includes("发票导出做完了。"),
      "the answer",
    );
    expect(h.told.map(({ text }) => text)).toEqual([
      "结论：发票导出做完了。\n自查：导出过一次。",
    ]);
    // On the roster that conversation is the other employee's, so the line says whose answer it is.
    const roster = (agentId: string) =>
      runAsTenant(h.tenantId, () =>
        rosterLineFrom(database)({ threadId, agentId, text: "做完了" }),
      );
    expect(await roster(h.agentId)).toEqual({
      channelId,
      agentId: pinned,
      text: "小码：做完了",
    });
    expect(await roster(pinned)).toMatchObject({ text: "做完了" });
    // Whoever its first run was of: the person may have begun it with the work they gave with @.
    await runAsTenant(h.tenantId, () =>
      database
        .update(threads)
        .set({ agentId: h.agentId })
        .where(eq(threads.id, threadId)),
    );
    expect(await roster(h.agentId)).toEqual({
      channelId,
      agentId: pinned,
      text: "小码：做完了",
    });
  });

  test("work asked of it in a group is followed; a peer's 转交 is not", async () => {
    const h = await harness();
    const groupTurn = createAcpGroupTurn({
      turns,
      relay: h.relay,
      channel: { isReachable: () => false },
      employeeFor: async () => h.employee,
      delivery: h.acpDelivery,
      log: () => undefined,
    });
    const groupThread = `acpdl-group-${randomUUID().slice(0, 8)}`;
    const opened = async (runId: string) =>
      runAsTenant(h.tenantId, () =>
        projector.opened({
          tenantId: h.tenantId,
          title: "把发票导出做完",
          executorAgentId: h.agentId,
          source: "chat",
          channelRef: `acpdl-group-channel-${suite}`,
          runRef: runId,
        }),
      );
    const asked = `acpdl-run-${randomUUID().slice(0, 8)}`;
    const askedCard = await opened(asked);
    await groupTurn({
      agentId: h.agentId,
      threadId: groupThread,
      instruction: "@小码 把发票导出做完",
      runId: asked,
    });
    const handed = `acpdl-run-${randomUUID().slice(0, 8)}`;
    const handedCard = await opened(handed);
    await groupTurn({
      agentId: h.agentId,
      threadId: `${groupThread}-hop`,
      instruction: "@小码 你帮看下",
      runId: handed,
      initiator: { kind: "handoff" },
    });
    const byId = new Map((await h.cards()).map((row) => [row.id, row]));
    expect(byId.get(askedCard)?.tracked).toBe(true);
    expect(byId.get(askedCard)?.threadRef).toBe(groupThread);
    expect(byId.get(handedCard)?.tracked).toBe(false);
  });

  test("an offline, queued external card is still recorded overdue and its hirer told, but not nudged", async () => {
    const h = await harness();
    const threadId = `acpdl-thread-${randomUUID().slice(0, 8)}`;
    const work = h.say(threadId, "把发票导出做完", {
      dispatched: true,
    });
    const first = await h.open(threadId, 0);
    await h.said(threadId, first.turnId, "已接下，预计 16:00 交。");
    await h.end(threadId, first.turnId);
    await work.done;
    // The computer goes away; the person's follow-up waits in its queue.
    h.state.reachable = false;
    const followUp = h.say(threadId, "进展怎么样？");
    await followUp.done;
    expect(
      (await turns.openInThread(h.tenantId, threadId)).map((row) => row.status),
    ).toEqual(["queued"]);

    await h.check(new Date("2026-11-16T08:40:00.000Z"));
    const card = await h.cardOf(threadId);
    if (!card) throw new Error("no card");
    expect(card.overdueAt?.toISOString()).toBe("2026-11-16T08:40:00.000Z");
    expect(h.notices).toEqual([
      {
        kind: "overdue",
        taskId: card.id,
        text: "『把发票导出做完』已逾期 40 分钟（小码，催过 0 次，电脑离线，活还在排队）",
      },
    ]);
    expect(h.nudges).toEqual([]);
    expect((await h.history(card.id)).map((row) => row.kind)).not.toContain(
      "nudged",
    );
  });
});

/*
 * 一位绑着熊宝账号的同事在群里请这位外部员工做事：那一轮和那张卡都在招聘人名下，对话是同事的。他断开熊宝以后，招聘人这边的
 * 检查交付不能又自己开一轮去做他那件活；招聘人自己交代的不受影响。
 */
describe("在群里请他做事的同事断开了熊宝", () => {
  beforeAll(() => setUp());
  afterAll(tearDown);

  /** 同事在群里交代的一件活，招聘人的电脑没开，排着。 */
  async function asked() {
    const h = await harness();
    const colleague = await person({ bound: true });
    const threadId = `acpdl-group-${randomUUID().slice(0, 8)}`;
    await runAsTenant(colleague.id, () =>
      database.insert(groupBotThreads).values({
        ownerUserId: colleague.id,
        channelId: colleague.channel,
        agentId: h.agentId,
        threadId,
      }),
    );
    const opens = (title: string, runRef: string) =>
      runAsTenant(h.tenantId, () =>
        projector.opened({
          tenantId: h.tenantId,
          title,
          executorAgentId: h.agentId,
          source: "chat",
          channelRef: colleague.channel,
          runRef,
        }),
      );
    const runId = `acpdl-run-${randomUUID().slice(0, 8)}`;
    const cardId = await opens("把工资表发给财务", runId);
    const ask = (run: string) =>
      colleague.own(() =>
        createAcpGroupTurn({
          turns,
          relay: h.relay,
          channel: { isReachable: () => h.state.reachable },
          employeeFor: async () => h.employee,
          delivery: h.acpDelivery,
          log: () => undefined,
        })({
          agentId: h.agentId,
          threadId,
          instruction: "@小码 把工资表发给财务",
          runId: run,
        }),
      );
    h.state.reachable = false;
    await ask(runId);
    const card = async () => {
      const row = (await h.cards()).find(({ id }) => id === cardId);
      if (!row) throw new Error("no card");
      return row;
    };
    return {
      ...h,
      colleague,
      threadId,
      cardId,
      card,
      ask,
      /** 又交代了另外一件，是另一张卡。 */
      askAnother: async () => {
        const run = `acpdl-run-${randomUUID().slice(0, 8)}`;
        const id = await opens("整理一月的考勤表", run);
        await ask(run);
        return async () => (await h.cards()).find((row) => row.id === id);
      },
      /** 断开，和服务器随后再收的一遍。 */
      cut: async () => {
        await colleague.cut();
        await endAskedElsewhere(database, colleague.id, { keepOwn: true });
      },
      waiting: async () =>
        (await turns.openInThread(h.tenantId, threadId)).map(
          ({ status }) => status,
        ),
      /** 这段对话里有没有一轮正开着，排队的那一轮自己收尾以前也算。 */
      talking: () =>
        runAsTenant(h.tenantId, () => h.runner.isRunning({ threadId })),
      /** 招聘人的电脑开了，排着的都发过去。 */
      turnOn: () => {
        h.state.reachable = true;
        // 做完才答，不等它。
        void runAsTenant(h.tenantId, () =>
          h.relay.resumeQueued(h.target),
        ).catch(() => undefined);
      },
      /** 招聘人凭自己的登录做的。 */
      hirer: <T>(work: () => Promise<T>) =>
        withSignInFrame(
          async () => ({ userId: h.tenantId, via: "own" as const }),
          () => runAsTenant(h.tenantId, work),
        ),
    };
  }
  const NEXT_YEAR = () => new Date(Date.now() + 365 * 24 * 3_600_000);
  const stopsHere = (h: Awaited<ReturnType<typeof asked>>) =>
    runAsTenant(h.tenantId, () => heldSinceCut(database, h.tenantId, h.cardId));

  test("排着的一轮作废，卡也停住，不再自己催出一轮；招聘人点「再催」才接着做，以后照常检查", async () => {
    const h = await asked();
    const other = await runAsTenant(h.tenantId, async () => {
      const [row] = await database
        .insert(tasks)
        .values({
          tenantId: h.tenantId,
          title: "招聘人自己的活",
          executorAgentId: h.agentId,
          source: "chat",
          status: "running",
          threadRef: `acpdl-other-${randomUUID().slice(0, 8)}`,
        })
        .returning({ id: tasks.id });
      return row?.id;
    });
    await h.cut();
    expect(await h.waiting()).toEqual([]);
    const held = await h.card();
    expect(held.status).toBe("running");
    expect(held.lastError).toContain("先停在这里，不催员工接着做");
    expect((await h.cards()).find(({ id }) => id === other)?.lastError).toBe(
      null,
    );
    // 招聘人和群里的人都看得到这张卡：不说是谁的账号怎么了。
    expect(JSON.stringify([held, await h.history(h.cardId)])).not.toContain(
      "账号",
    );
    await h.check(new Date(Date.now() + 10 * 60_000));
    expect(h.nudges).toEqual([]);
    expect(await h.waiting()).toEqual([]);

    await h.hirer(() =>
      h.nudgeRuns.nudgeNow(h.tenantId, h.cardId, {
        actor: `user:${h.tenantId}`,
        now: new Date(),
        timeZone: "Asia/Shanghai",
      }),
    );
    await until(async () => (await h.waiting()).length === 1, "the nudge");
    // 已经催了、排着等电脑：不再叫他去点「再催」。
    expect((await h.card()).lastError).toBeNull();
    h.turnOn();
    const round = await h.open(h.threadId, 0);
    await h.said(h.threadId, round.turnId, "已接下，预计 10 分钟。");
    await h.end(h.threadId, round.turnId);
    await until(async () => (await h.waiting()).length === 0, "the round");
    await until(
      async () => (await h.card()).activeRunRef === null,
      "the card to hear of it",
    );
    void h.check(NEXT_YEAR()).catch(() => undefined);
    await until(() => h.nudges.length === 1, "the next check");
  }, 30_000);

  test.each(["网页", "飞书"])(
    "招聘人在%s上退回、还排着的一轮留着，卡上不说停住；电脑开了，退回的原因员工收得到",
    async (where) => {
      const h = await asked();
      h.turnOn();
      const first = await h.open(h.threadId, 0);
      await h.said(
        h.threadId,
        first.turnId,
        "已接下，预计 10 分钟。\n结论：工资表发给财务了。\n自查：逐行核对过。",
      );
      await h.end(h.threadId, first.turnId);
      await until(
        async () => (await h.card()).status === "awaiting_review",
        "the hand-in",
      );
      h.state.reachable = false;
      const cardTurns = createCardTurns({
        database,
        runTurn: h.runTurn,
        runner: h.runner,
        failureHandoffs: delivery,
      });
      const returns = (fromPage: boolean) =>
        returnTaskWithReason(
          { delivery, turns: cardTurns },
          h.tenantId,
          h.cardId,
          {
            actor: `user:${h.tenantId}`,
            reason: "表头写错了，改成一月再交",
            ...(fromPage ? { fromPage } : {}),
          },
        );
      // 飞书里按的没有登录可查。
      const returned =
        where === "网页"
          ? await h.hirer(() => returns(true))
          : await returns(false);
      expect(returned.ok).toBe(true);
      await until(async () => (await h.waiting()).length === 1, "the return");

      await h.cut();
      expect(await h.waiting()).toEqual(["queued"]);
      expect((await h.card()).lastError).toBeNull();
      const from = h.down.length;
      h.turnOn();
      const again = await h.open(h.threadId, from);
      expect(JSON.stringify(again.content)).toContain("改成一月再交");
    },
    30_000,
  );

  test("招聘人在飞书上点的「再催」，还排着时同事断开：那一轮留着，卡上不说停住", async () => {
    const h = await asked();
    h.turnOn();
    const first = await h.open(h.threadId, 0);
    await ends(h, first.turnId, "已接下，预计 10 分钟。");
    h.state.reachable = false;
    await h.nudgeRuns.nudgeNow(h.tenantId, h.cardId, {
      actor: `user:${h.tenantId}`,
      now: new Date(),
      timeZone: "Asia/Shanghai",
    });
    await until(async () => (await h.waiting()).length === 1, "the nudge");
    await h.cut();
    expect(await h.waiting()).toEqual(["queued"]);
    expect((await h.card()).lastError).toBeNull();
  }, 30_000);

  test("卡上记着的一轮早就没了：断开时当场写明停住，不说还在做", async () => {
    const h = await asked();
    h.turnOn();
    const first = await h.open(h.threadId, 0);
    await ends(h, first.turnId, "已接下，预计 10 分钟。");
    await runAsTenant(h.tenantId, () =>
      delivery.attachRun(h.tenantId, h.cardId, "acp-lost-1"),
    );
    await h.cut();
    expect((await h.card()).lastError).toContain("先停在这里，不催员工接着做");
    expect(JSON.stringify(await h.history(h.cardId))).not.toContain("照常做完");
  }, 30_000);

  test("停住的卡又接上一轮，那一轮没有收尾就没了：检查交付时把停住的原因写回去，不催", async () => {
    const h = await asked();
    h.turnOn();
    const first = await h.open(h.threadId, 0);
    await ends(h, first.turnId, "已接下，预计 10 分钟。");
    await h.cut();
    await runAsTenant(h.tenantId, () =>
      delivery.attachRun(h.tenantId, h.cardId, "acp-lost-1"),
    );
    expect((await h.card()).lastError).toBeNull();
    await h.check(NEXT_YEAR());
    expect((await h.card()).lastError).toContain("先停在这里，不催员工接着做");
    expect(h.nudges).toEqual([]);
  }, 30_000);

  test("员工说完了、服务器还在替它交活时断开：卡上不说停住了，交的东西照收", async () => {
    const h = await asked();
    const ended = h.acpDelivery.ended;
    const settling = Promise.withResolvers<void>();
    h.acpDelivery.ended = async (...turn) => {
      await settling.promise;
      return ended(...turn);
    };
    h.turnOn();
    const round = await h.open(h.threadId, 0);
    await h.said(
      h.threadId,
      round.turnId,
      "已接下，预计 10 分钟。\n结论：工资表发给财务了。\n自查：逐行核对过。",
    );
    await h.end(h.threadId, round.turnId);
    expect(await h.waiting()).toEqual([]);
    await h.cut();
    expect((await h.card()).lastError).toBeNull();
    settling.resolve();
    await until(
      async () => (await h.card()).activeRunRef === null,
      "the hand-in to be settled",
    );
    expect(await h.card()).toMatchObject({
      status: "awaiting_review",
      lastError: null,
    });
  }, 30_000);

  test("员工正在做的那一轮照常做完；它没交东西，以后也不再自己催", async () => {
    const h = await asked();
    h.turnOn();
    const round = await h.open(h.threadId, 0);
    await h.said(h.threadId, round.turnId, "已接下，预计 10 分钟。");
    await h.cut();
    expect(await h.waiting()).toEqual(["running"]);
    expect((await h.card()).lastError).toBeNull();

    await h.end(h.threadId, round.turnId);
    await until(
      async () => (await h.card()).lastError !== null,
      "the card to say so",
    );
    expect((await h.card()).lastError).toContain("先停在这里，不催员工接着做");
    // 网页的接活回执凭这一笔写「已停下」。
    expect((await h.history(h.cardId)).at(-1)).toMatchObject({
      kind: "run_ended",
      detail: { reason: "account_cut" },
    });
    await h.check(NEXT_YEAR());
    expect(h.nudges).toEqual([]);
    expect(await h.waiting()).toEqual([]);
  }, 30_000);

  test("断开以前就来了、要排进去时才断开的：不排；断开以后他凭原来的登录重新交代的，照排", async () => {
    const h = await asked();
    const enqueue = turns.enqueue;
    const late = `acpdl-run-${randomUUID().slice(0, 8)}`;
    try {
      turns.enqueue = async (turn) => {
        await h.cut();
        return enqueue(turn);
      };
      await h.ask(late).catch(() => undefined);
    } finally {
      turns.enqueue = enqueue;
    }
    expect(await h.waiting()).toEqual([]);
    await h.ask(`acpdl-run-${randomUUID().slice(0, 8)}`);
    expect(await h.waiting()).toEqual(["queued"]);
  }, 30_000);

  /** 员工做着的那一轮答一句、收尾，没交东西。 */
  async function ends(
    h: Awaited<ReturnType<typeof asked>>,
    turnId: string,
    says: string,
  ) {
    await h.said(h.threadId, turnId, says);
    await h.end(h.threadId, turnId);
    await until(
      async () => (await h.card()).activeRunRef === null,
      "the card to hear the round is over",
    );
  }

  test("断开过一次、停住的卡，恢复后他又交代了一轮：做着的时候卡上不说停住；这一轮正做着时又断开，它做完以后照样不自己催", async () => {
    const h = await asked();
    h.turnOn();
    const first = await h.open(h.threadId, 0);
    await ends(h, first.turnId, "已接下，预计 10 分钟。");
    await h.cut();
    expect((await h.card()).lastError).toContain("先停在这里，不催员工接着做");

    await h.colleague.uncut();
    const from = h.down.length;
    await h.ask(`acpdl-run-${randomUUID().slice(0, 8)}`);
    const again = await h.open(h.threadId, from);
    await until(
      async () => (await h.card()).activeRunRef !== null,
      "the card to be on the new round",
    );
    expect((await h.card()).lastError).toBeNull();

    await h.cut();
    expect(await h.waiting()).toEqual(["running"]);
    await ends(h, again.turnId, "还在做。");
    await until(
      async () => (await h.card()).lastError !== null,
      "the card to say so",
    );
    expect((await h.card()).lastError).toContain("先停在这里，不催员工接着做");
    await h.check(NEXT_YEAR());
    expect(h.nudges).toEqual([]);
    expect(await h.waiting()).toEqual([]);
  }, 30_000);

  /** 一个真的群：招聘人、他的外部员工、另一位员工和这位同事。 */
  async function inGroup() {
    const h = await harness();
    const colleague = await person({ bound: true });
    const identity = createThreadIdentity("test-deployment");
    const channelStore = createChannelStore(database, profiles, identity);
    const store = createGroupStore(database, () => identity.mint());
    const conversations = createGroupConversations({
      store,
      queue: createWorkQueue(database),
      owner: `acpdl-${randomUUID()}`,
      roster: createGroupRoster({
        actorFor: async (id) => ({ id, role: "user" }),
        channel: (actor, channelId) => channelStore.get(actor, channelId),
        profile: (actor, agentId) => profiles.get(actor, agentId),
        externalEmployees: (ids) => externalEmployeesAmong(database, ids),
        members: (channelId) => store.members(channelId),
      }),
      runTurn: routeExternalTurns({
        isExternal: async (id) => id === h.agentId,
        normal: async () => ({ replyText: "看过了。" }),
        external: createAcpGroupTurn({
          turns,
          relay: h.relay,
          channel: { isReachable: () => h.state.reachable },
          employeeFor: async () => h.employee,
          delivery: h.acpDelivery,
          log: () => undefined,
        }),
      }),
      caps: { maxDepth: 1, maxPerRun: 2 },
      mayAddress: async () => true,
      auditStore: { insert: async () => undefined },
      progressEveryMs: 0,
      board: projector,
      delivery,
      createChannel: async (id, agentIds, options) =>
        channelStore.create({ id, role: "user" }, agentIds, options),
    });
    const writer = await runAsTenant(h.tenantId, () =>
      profiles.create(
        { id: h.tenantId, role: "user" },
        {
          name: "Writer",
          title: "T",
          roleDescription: "Answer briefly.",
          visibility: "private",
        },
      ),
    );
    hired.push(writer.id);
    const group = await runAsTenant(h.tenantId, () =>
      conversations.create(h.tenantId, { agentIds: [h.agentId, writer.id] }),
    );
    await runAsTenant(h.tenantId, () =>
      conversations.addMember(h.tenantId, group.id, {
        email: `${colleague.id}@example.test`,
      }),
    );
    const says = (text: string) =>
      colleague.own(async () => {
        await conversations.send(colleague.id, group.id, {
          id: `acpdl-${randomUUID()}`,
          text: `@小码 ${text}`,
        });
      });
    const sweep = async () => {
      for (let i = 0; i < 10 && (await conversations.sweep()); i += 1) {}
    };
    const queued = () =>
      runAsTenant(h.tenantId, async () =>
        (
          await database
            .select({ status: acpTurns.status })
            .from(acpTurns)
            .where(eq(acpTurns.tenantId, h.tenantId))
        ).map(({ status }) => status),
      );
    return { ...h, colleague, says, sweep, queued };
  }

  test("他在群里又说了一句，排进去以前断开：没排上的这一句不算有人接着做，停住的卡还停着", async () => {
    const h = await inGroup();
    const { colleague, says, sweep, queued } = h;
    h.state.reachable = false;
    await says("把工资表发给财务");
    await sweep();
    expect(await queued()).toEqual(["queued"]);
    const [card] = await h.cards();
    if (!card) throw new Error("no card");

    await says("再抄送一份给老板");
    const enqueue = turns.enqueue;
    try {
      turns.enqueue = async (turn) => {
        await colleague.cut();
        await endAskedElsewhere(database, colleague.id, { keepOwn: true });
        return enqueue(turn);
      };
      await sweep();
    } finally {
      turns.enqueue = enqueue;
    }
    expect(await queued()).toEqual(["cancelled"]);
    expect(
      (await h.cards()).map(({ id, lastError }) => [
        id,
        lastError?.includes("先停在这里，不催员工接着做"),
      ]),
    ).toEqual([[card.id, true]]);
    await h.check(new Date(Date.now() + 10 * 60_000));
    expect(h.nudges).toEqual([]);
    expect(await queued()).toEqual(["cancelled"]);
  }, 30_000);

  test("招聘人催的一轮做完了没交，同事刚在群里改了要求、还没排上就断开：卡停住，不照旧要求自己开工", async () => {
    const h = await inGroup();
    await h.says("把工资表发给财务");
    await h.sweep();
    const [card] = await h.cards();
    if (!card?.threadRef) throw new Error("no card");
    const threadId = card.threadRef;
    const round = async (from: number, says: string) => {
      const { turnId } = await h.open(threadId, from);
      await h.said(threadId, turnId, says);
      await h.end(threadId, turnId);
      await until(
        async () => (await h.cards())[0]?.activeRunRef === null,
        "the round to be over",
      );
    };
    await round(0, "已接下，预计 10 分钟。");
    const from = h.down.length;
    await h.nudgeRuns.nudgeNow(h.tenantId, card.id, {
      actor: `user:${h.tenantId}`,
      now: new Date(),
      timeZone: "Asia/Shanghai",
    });
    await round(from, "还在核对，晚点发。");
    await h.says("收件人改成财务二部，不要发给财务");
    await h.colleague.cut();
    await endAskedElsewhere(database, h.colleague.id, { keepOwn: true });
    await h.sweep();
    expect((await h.cards()).map(({ lastError }) => lastError)).toEqual([
      expect.stringContaining("先停在这里，不催员工接着做"),
    ]);
    await h.check(NEXT_YEAR());
    expect(h.nudges).toEqual([]);
  }, 30_000);

  test("招聘人自己在飞书上催的一轮还排着，同事的下一句没排上：招聘人的那一轮留着，卡上什么都不写", async () => {
    const h = await inGroup();
    h.state.reachable = false;
    await h.says("把工资表发给财务");
    await h.sweep();
    const [card] = await h.cards();
    if (!card) throw new Error("no card");
    await h.says("再抄送一份给老板");
    const enqueue = turns.enqueue;
    try {
      turns.enqueue = async (turn) => {
        turns.enqueue = enqueue;
        await h.nudgeRuns.nudgeNow(h.tenantId, card.id, {
          actor: `user:${h.tenantId}`,
          now: new Date(),
          timeZone: "Asia/Shanghai",
        });
        await until(async () => (await h.queued()).length === 2, "the nudge");
        await h.colleague.cut();
        await endAskedElsewhere(database, h.colleague.id, { keepOwn: true });
        return enqueue(turn);
      };
      await h.sweep();
    } finally {
      turns.enqueue = enqueue;
    }
    expect((await h.queued()).sort()).toEqual(["cancelled", "queued"]);
    expect((await h.cards()).map(({ lastError }) => lastError)).toEqual([null]);
    expect((await h.history(card.id)).map(({ kind }) => kind)).not.toContain(
      "run_failed",
    );
  }, 30_000);

  test("断开以前他说的两句员工都没收到：卡上写明「再催」只带得上标题，请把要求再说一遍；经过里也是这一句", async () => {
    const h = await inGroup();
    h.state.reachable = false;
    await h.says("把工资表发给财务。金额超过十万的不要发，先来问我");
    await h.sweep();
    await h.says("收件人改成财务二部");
    await h.sweep();
    expect(await h.queued()).toEqual(["queued", "queued"]);
    await h.colleague.cut();
    await endAskedElsewhere(database, h.colleague.id, { keepOwn: true });
    const [card] = await h.cards();
    if (!card) throw new Error("no card");
    expect(card.lastError).toBe(ASKED_CARD_UNHEARD_REASON);
    expect((await h.history(card.id)).at(-1)?.detail).toMatchObject({
      reason: "account_cut",
      error: ASKED_CARD_UNHEARD_REASON,
    });
  }, 30_000);

  test("招聘人退回以后的一轮做完了、没交，这时同事断开：招聘人自己安排的不停，照常检查", async () => {
    const h = await asked();
    h.turnOn();
    const first = await h.open(h.threadId, 0);
    await h.said(
      h.threadId,
      first.turnId,
      "已接下，预计 10 分钟。\n结论：工资表发给财务了。\n自查：逐行核对过。",
    );
    await h.end(h.threadId, first.turnId);
    await until(
      async () => (await h.card()).status === "awaiting_review",
      "the hand-in",
    );
    const turnsOfCards = createCardTurns({
      database,
      runTurn: h.runTurn,
      runner: h.runner,
      failureHandoffs: delivery,
    });
    const from = h.down.length;
    const returned = await h.hirer(() =>
      returnTaskWithReason(
        { delivery, turns: turnsOfCards },
        h.tenantId,
        h.cardId,
        {
          actor: `user:${h.tenantId}`,
          reason: "表头写错了",
          fromPage: true,
        },
      ),
    );
    expect(returned.ok).toBe(true);
    const again = await h.open(h.threadId, from);
    await ends(h, again.turnId, "还在改，晚点交。");
    await h.cut();
    expect((await h.card()).lastError).toBeNull();
    void h.check(NEXT_YEAR()).catch(() => undefined);
    await until(() => h.nudges.length === 1, "the next check");
  }, 30_000);

  /** 招聘人催他交代的头一件。 */
  const urges = (h: Awaited<ReturnType<typeof asked>>, now = new Date()) =>
    h.hirer(() =>
      h.nudgeRuns.nudgeNow(h.tenantId, h.cardId, {
        actor: `user:${h.tenantId}`,
        now,
        timeZone: "Asia/Shanghai",
      }),
    );
  /** 下一轮答一句就收尾，哪张卡上都没有在做的了。 */
  async function nextRound(
    h: Awaited<ReturnType<typeof asked>>,
    from: number,
    says: string,
  ) {
    const { turnId } = await h.open(h.threadId, from);
    await h.said(h.threadId, turnId, says);
    await h.end(h.threadId, turnId);
    await until(
      async () =>
        (await h.cards()).every(({ activeRunRef }) => activeRunRef === null),
      "no round on any card",
    );
  }

  test.each([
    ["那一件已经取消了", true],
    ["那一件也还排着", false],
  ])(
    "招聘人催的是他交代的另一件，%s：新的一件照样停住，不自己开工",
    async (_, earlier) => {
      const h = await asked();
      h.turnOn();
      const first = await h.open(h.threadId, 0);
      await ends(h, first.turnId, "已接下，预计 10 分钟。");
      if (earlier) {
        const from = h.down.length;
        await urges(h);
        await ends(
          h,
          (await h.open(h.threadId, from)).turnId,
          "还在改，晚点交。",
        );
        await h.hirer(() =>
          delivery.cancelTask(h.tenantId, h.cardId, `user:${h.tenantId}`),
        );
      }
      h.state.reachable = false;
      const another = await h.askAnother();
      if (!earlier) {
        await urges(h);
        await until(async () => (await h.waiting()).length === 2, "the nudge");
      }
      await h.cut();
      expect((await another())?.lastError).toBe(ASKED_CARD_UNHEARD_REASON);
      // 招聘人自己催的那一件不停。
      expect((await h.card()).lastError).toBeNull();
      expect(await h.waiting()).toEqual(earlier ? [] : ["queued"]);
      const nudged = h.nudges.length;
      await h.check(new Date(Date.now() + 10 * 60_000));
      expect(h.nudges).toHaveLength(nudged);
    },
    30_000,
  );

  test.each(["做完了没交", "正做着", "还排着"])(
    "招聘人催的一轮%s，同事又改了要求、排在后面，这时断开：改的那一句作废，以后不照旧要求自己开工；招聘人再催才接着做",
    async (stage) => {
      const h = await asked();
      h.turnOn();
      await nextRound(h, 0, "已接下，预计 10 分钟。");
      let from = h.down.length;
      if (stage === "还排着") h.state.reachable = false;
      await urges(h);
      const going = stage === "正做着" && (await h.open(h.threadId, from));
      if (stage === "做完了没交") {
        await nextRound(h, from, "还在改，晚点交。");
        h.state.reachable = false;
      }
      await h.ask(`acpdl-run-${randomUUID().slice(0, 8)}`);
      await h.cut();
      if (going) await ends(h, going.turnId, "还在改，晚点交。");
      if (stage === "还排着") {
        expect(await h.waiting()).toEqual(["queued"]);
        from = h.down.length;
        h.turnOn();
        await nextRound(h, from, "还在改，晚点交。");
      }
      expect(await h.waiting()).toEqual([]);
      expect((await h.card()).lastError).toContain(
        "先停在这里，不催员工接着做",
      );
      expect(await stopsHere(h)).toBe(true);
      h.state.reachable = true;
      await h.check(NEXT_YEAR());
      expect(h.nudges).toEqual([]);

      from = h.down.length;
      // 一分钟里催过的不再催。
      const again = await urges(h, new Date(Date.now() + 5 * 60_000));
      expect(again.ok).toBe(true);
      await nextRound(h, from, "还在改，晚点交。");
      expect((await h.card()).lastError).toBeNull();
      expect(await stopsHere(h)).toBe(false);
    },
    30_000,
  );

  test.each([
    ["断开以前催的", false, false],
    ["断开以后催的", true, false],
    ["那一件随后交了、验收了", false, true],
  ])(
    "招聘人催他交代的头一件，催的那一轮排着（%s），电脑开了才做：新的一件照样停着",
    async (_, later, accepted) => {
      const h = await asked();
      if (accepted) {
        await urges(h);
        await until(async () => (await h.waiting()).length === 2, "the nudge");
        // 催的那一轮自己先收尾：对话还占着时电脑开了不做，正式的服务器下一次心跳再试，这里只试一次。
        await until(async () => !(await h.talking()), "the nudge to be over");
        h.turnOn();
        const { turnId } = await h.open(h.threadId, 0);
        h.state.reachable = false;
        await h.said(
          h.threadId,
          turnId,
          "已接下，预计 10 分钟。\n结论：工资表发给财务了。\n自查：逐行核对过。",
        );
        await h.end(h.threadId, turnId);
        await until(
          async () => (await h.card()).status === "awaiting_review",
          "the hand-in",
        );
        await h.hirer(() =>
          delivery.review(h.tenantId, h.cardId, `user:${h.tenantId}`, "review"),
        );
      } else {
        h.turnOn();
        await nextRound(h, 0, "已接下，预计 10 分钟。");
        h.state.reachable = false;
      }
      const another = await h.askAnother();
      if (!later && !accepted) await urges(h);
      await h.cut();
      if (later) await urges(h);
      await until(async () => (await h.waiting()).length === 1, "the nudge");
      expect((await another())?.lastError).toBe(ASKED_CARD_UNHEARD_REASON);
      const from = h.down.length;
      h.turnOn();
      await nextRound(h, from, "还在改，晚点交。");
      const card = await another();
      // 它自己的卡还在就记在那一张上、接着做那一件（`cardOf`，agents/acp/agent.ts）；已经验收了的才记到新的一件上。
      expect(
        (await h.history(card?.id as string)).some(({ detail }) =>
          String(detail.runId).startsWith("acp-"),
        ),
      ).toBe(accepted);
      if (!accepted) expect(await stopsHere(h)).toBe(false);
      expect(card?.lastError).toContain("先停在这里，不催员工接着做");
      expect(
        await runAsTenant(h.tenantId, () =>
          heldSinceCut(database, h.tenantId, card?.id as string),
        ),
      ).toBe(true);
    },
    30_000,
  );

  test("他交代的两件都做过一轮，招聘人又催头一件、排过队才做：断开以后第二件停住，头一件不停", async () => {
    const h = await asked();
    h.turnOn();
    await nextRound(h, 0, "已接下，预计 10 分钟。");
    let from = h.down.length;
    const another = h.askAnother();
    await nextRound(h, from, "已接下，预计 20 分钟。");
    const second = await another;
    h.state.reachable = false;
    await urges(h);
    await until(async () => (await h.waiting()).length === 1, "the nudge");
    from = h.down.length;
    h.turnOn();
    await nextRound(h, from, "还在改，晚点交。");
    await h.cut();
    expect((await second())?.lastError).toContain("先停在这里，不催员工接着做");
    expect((await h.card()).lastError).toBeNull();
  }, 30_000);

  test("头一件最后一轮是招聘人催的，他又交代了第二件、也做过一轮：断开以后头一件不停", async () => {
    const h = await asked();
    h.turnOn();
    await nextRound(h, 0, "已接下，预计 10 分钟。");
    let from = h.down.length;
    await urges(h);
    await nextRound(h, from, "还在改，晚点交。");
    from = h.down.length;
    const another = h.askAnother();
    await nextRound(h, from, "已接下，预计 20 分钟。");
    await h.cut();
    expect((await h.card()).lastError).toBeNull();
    expect((await (await another)())?.lastError).toContain(
      "先停在这里，不催员工接着做",
    );
  }, 30_000);

  test("停住以后招聘人只改了时间：不算叫员工接着做，照样停着", async () => {
    const h = await asked();
    await h.cut();
    await h.hirer(() =>
      delivery.editTask(h.tenantId, h.cardId, {
        dueAt: new Date(Date.now() + 3_600_000),
        actor: `user:${h.tenantId}`,
      }),
    );
    expect((await h.history(h.cardId)).at(-1)?.kind).toBe("edited");
    expect(await stopsHere(h)).toBe(true);
    await h.check(NEXT_YEAR());
    expect(h.nudges).toEqual([]);
    expect(await h.waiting()).toEqual([]);
  }, 30_000);

  test.each(["grant", "deny"] as const)(
    "停住以后招聘人处理了员工早先申请的延期（%s）：不算叫员工接着做，照样停着",
    async (decision) => {
      const h = await asked();
      h.turnOn();
      await nextRound(
        h,
        0,
        "已接下，预计 10 分钟。\n这件活要延到 18:00，数据还没齐。",
      );
      await h.cut();
      const decided = await h.hirer(() =>
        delivery.decideExtension(h.tenantId, h.cardId, {
          decision,
          actor: `user:${h.tenantId}`,
          now: NOW,
          timeZone: "Asia/Shanghai",
        }),
      );
      expect(decided.ok).toBe(true);
      expect((await h.card()).lastError).toContain(
        "先停在这里，不催员工接着做",
      );
      expect(await stopsHere(h)).toBe(true);
      await h.check(NEXT_YEAR());
      expect(h.nudges).toEqual([]);
    },
    30_000,
  );

  test("恢复以后他重新交代、还排着：卡上不再叫招聘人去催；没开始又断开，那一句写回去", async () => {
    const h = await asked();
    await h.cut();
    expect((await h.card()).lastError).toBe(ASKED_CARD_UNHEARD_REASON);
    await h.colleague.uncut();
    await h.ask(`acpdl-run-${randomUUID().slice(0, 8)}`);
    expect(await h.waiting()).toEqual(["queued"]);
    expect((await h.card()).lastError).toBeNull();
    await h.cut();
    expect(await h.waiting()).toEqual([]);
    expect((await h.card()).lastError).toBe(ASKED_CARD_UNHEARD_REASON);
    await h.check(NEXT_YEAR());
    expect(h.nudges).toEqual([]);
  }, 30_000);

  test("他那一轮的收尾和停住记在同一毫秒里，收尾在前：照样停着", async () => {
    const h = await asked();
    h.turnOn();
    const first = await h.open(h.threadId, 0);
    await ends(h, first.turnId, "已接下，预计 10 分钟。");
    const now = new Date().toISOString();
    const write = (
      kind: "run_ended" | "run_failed",
      detail: Record<string, unknown>,
      micros: number,
    ) =>
      runAsTenant(h.tenantId, () =>
        database.insert(taskEvents).values({
          tenantId: h.tenantId,
          taskId: h.cardId,
          kind,
          actor: "system",
          detail,
          createdAt: sql`${now}::timestamptz + ${micros} * interval '1 microsecond'`,
        }),
      );
    await write("run_ended", { runId: `acp-${first.turnId}-x` }, 100);
    await write("run_failed", { reason: "account_cut", going: [] }, 200);
    expect(await stopsHere(h)).toBe(true);
  }, 30_000);
});
