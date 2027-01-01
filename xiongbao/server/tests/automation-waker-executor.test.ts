import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { eq } from "drizzle-orm";
import type { WakerFlowPlan } from "../../shared/wakerflows";
import { BotPausedError } from "../src/agents/lifecycle";
import {
  automationFiringInitiator,
  firingOfInitiator,
} from "../src/automations/initiator";
import {
  type AutomationFiring,
  createAutomationStore,
} from "../src/automations/store";
import { ABANDONED_FIRING_MS } from "../src/automations/sweep";
import { createAutomationTargetRegistry } from "../src/automations/types";
import {
  AUTOMATION_BREAKER_LIMIT,
  AUTOMATION_FLOW_GONE,
  AUTOMATION_FLOW_INPUTS_CHANGED,
  AUTOMATION_FLOW_NOT_READY,
  AUTOMATION_FLOW_UNAVAILABLE,
  AUTOMATION_ONCE_CONSENT_DUE,
  AUTOMATION_SKIPPED_ACCESS_REVOKED,
  AUTOMATION_SKIPPED_BOT_PAUSED,
  AUTOMATION_SKIPPED_SWITCHED_OFF,
  automationInstruction,
  breakerMessage,
  createWakerAutomationExecutor,
  type WakerAutomationExecutorDeps,
  wakerflowAutomationTarget,
} from "../src/automations/waker-executor";
import type { AgentChannel } from "../src/channels/routes";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import { NOBODY_CAME } from "../src/computer/nobody-came";
import { createDatabase } from "../src/db/client";
import {
  agents,
  automationFirings,
  automations,
  automationTriggers,
  tasks,
} from "../src/db/schema";
import { CONSENT_DUE_MESSAGE, configureConsentGate } from "../src/legal/gate";
import { QuotaExceeded } from "../src/quota/limits";
import type { TurnRunner } from "../src/routines/runner";
import { createTaskProjector } from "../src/tasks/projector";
import { currentTenant, runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import type { WakerFlowStore } from "../src/wakerflows/store";
import {
  endRunsAtCut,
  QUEUED_CUT_REASON,
  WORK_CUT_REASON,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * D06 AUT3 + C2 + C3: one automation firing whose target is a Waker, against real PostgreSQL (the
 * automation store and the real task projector, as the application role under forced row security)
 * with a fake turn runner and a fake conversation. No model is dialled.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createAutomationStore(database);
const board = createTaskProjector(database);
const suite = randomUUID().slice(0, 8);
const tenant = `aut-exec-${suite}`;
const waker = `aut-exec-${suite}-waker`;
const channel: AgentChannel = {
  id: `aut-exec-${suite}-channel`,
  name: "熊宝",
  agentIds: [waker],
  threadId: `aut-exec-${suite}-thread`,
  active: true,
} as AgentChannel;

const as = <T>(run: () => Promise<T>): Promise<T> => runAsTenant(tenant, run);

/**
 * Wait until `probe` holds, for at most `ms`. A fixed sleep is a race on a loaded runner: the first
 * firing may simply not have reached its turn yet, which says nothing about the lane.
 */
async function until(probe: () => boolean, what: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > deadline)
      throw new Error(`Timed out after ${ms} ms waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** How long the second firing is given to (wrongly) start while the first holds the gate. */
const HOLD_MS = 150;

let said: string[] = [];
let turns: { input: Parameters<TurnRunner>[0]; tenant: string }[] = [];
let calls: string[] = [];
let turnOutcome: () => Promise<{ replyText: string }> = async () => ({
  replyText: "今天的巡检已完成。",
});

const runTurn: TurnRunner = async (input) => {
  calls.push("turn");
  turns.push({ input, tenant: currentTenant() });
  return await turnOutcome();
};

function executor(overrides: Partial<WakerAutomationExecutorDeps> = {}) {
  return createWakerAutomationExecutor({
    store,
    channels: {
      forAutomation: async (actor, automation, agentId) => {
        calls.push(`automation:${actor.id}:${automation.id}:${agentId}`);
        return channel;
      },
      recordActivity: async (_actor, channelId, activity) => {
        expect(channelId).toBe(channel.id);
        said.push(activity.text);
      },
    },
    actorFor: async (id) => ({ id, role: "user" }),
    runTurn,
    board,
    isBotPaused: async () => false,
    ...overrides,
  });
}

beforeAll(async () => {
  await as(async () => {
    await database.insert(agents).values({
      id: waker,
      tenantId: tenant,
      name: "巡检熊宝",
      type: "built_in",
      configuration: {},
    });
  });
});

beforeEach(() => {
  said = [];
  turns = [];
  calls = [];
  turnOutcome = async () => ({ replyText: "今天的巡检已完成。" });
});

/** The terms are published and the owner has not agreed to them, until `agree`. */
function consentDueUntilAgreed() {
  let agreed = false;
  configureConsentGate({
    version: `aut-exec-${suite}`,
    contentDigest: "",
    due: async (id) => id === tenant && !agreed,
  });
  return {
    agree: () => {
      agreed = true;
    },
  };
}

afterEach(() => configureConsentGate(undefined));

async function newAutomation() {
  const automation = await as(() =>
    store.create({
      name: `每日巡检 ${randomUUID().slice(0, 4)}`,
      target: { kind: "waker", agentId: waker },
    }),
  );
  const { trigger } = await as(() =>
    store.addTrigger(automation.id, {
      kind: "schedule",
      cron: "0 9 * * *",
      timezone: "Asia/Shanghai",
    }),
  );
  return { automation, trigger };
}

async function begin(automationId: string, triggerId: string) {
  const begun = await as(() =>
    store.beginFiring({
      automationId,
      triggerId,
      externalId: `test:${randomUUID()}`,
      fingerprint: "test",
    }),
  );
  if (begun.status !== "started")
    throw new Error(`not started: ${begun.status}`);
  return begun.firing;
}

async function fire(
  firing: AutomationFiring,
  deps: Partial<WakerAutomationExecutorDeps> = {},
) {
  await as(() => executor(deps).run(firing));
}

async function firingRow(id: string) {
  const [row] = await as(async () => {
    return await database
      .select()
      .from(automationFirings)
      .where(eq(automationFirings.id, id));
  });
  return row;
}

async function cardFor(firingId: string) {
  return await as(async () => {
    return await database
      .select()
      .from(tasks)
      .where(eq(tasks.runRef, firingId));
  });
}

async function automationRow(id: string) {
  const [row] = await as(async () => {
    return await database
      .select()
      .from(automations)
      .where(eq(automations.id, id));
  });
  return row;
}

describe("a firing that runs (AUT3, C2)", () => {
  test("opens its own card, runs the Waker as the owner, and lands the reply", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    await fire(firing);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.tenant).toBe(tenant);
    expect(turns[0]?.input).toMatchObject({
      ownerUserId: tenant,
      agentId: waker,
      threadId: channel.threadId,
      routineId: `automation:${automation.id}`,
      instruction: automationInstruction(automation.name),
      // Names the firing, so an approval it stops for can settle it.
      initiator: automationFiringInitiator(firing.id),
      // One firing, one card: the runner is told not to file its own.
      cardOwnedByCaller: true,
    });
    expect(said).toEqual(["今天的巡检已完成。"]);
    expect((await firingRow(firing.id))?.status).toBe("succeeded");

    const cards = await cardFor(firing.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      tenantId: tenant,
      title: automation.name,
      executorAgentId: waker,
      source: "routine",
      triggerSource: "automation:schedule",
      channelRef: channel.id,
      status: "awaiting_review",
    });
  });

  test("passes target.instruction to the turn while keeping the short name on the board card", async () => {
    const detail = "1. 读取本周反馈表\n2. 按严重度排序输出 Markdown 汇总";
    const automation = await as(() =>
      store.create({
        name: `周报汇总 ${randomUUID().slice(0, 4)}`,
        target: { kind: "waker", agentId: waker, instruction: detail },
      }),
    );
    const { trigger } = await as(() =>
      store.addTrigger(automation.id, {
        kind: "schedule",
        cron: "0 9 * * 1",
        timezone: "Asia/Shanghai",
      }),
    );
    const firing = await begin(automation.id, trigger.id);
    await fire(firing);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.input.instruction).toBe(
      automationInstruction(automation.name, undefined, detail),
    );
    const cards = await cardFor(firing.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.title).toBe(automation.name);
  });

  test("a turn its person stopped half-way is a failed firing, and its half reply is not said", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    turnOutcome = async () => ({ replyText: "先看了", stopped: true });
    await fire(firing);
    expect((await cardFor(firing.id))[0]?.status).toBe("failed");
    expect(await firingRow(firing.id)).toMatchObject({
      status: "failed",
      error: RUN_ENDED_EARLY,
    });
    expect(said.join()).not.toContain("先看了");
  });

  test("a turn waiting on a person is recorded as waiting and goes to review", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    turnOutcome = async () => {
      throw new HeadlessToolSuspension("这个动作等你批准", {
        kind: "approval",
        requestId: "req-1",
      });
    };
    await fire(firing);

    expect((await firingRow(firing.id))?.status).toBe("waiting");
    expect((await cardFor(firing.id))[0]?.status).toBe("awaiting_review");
    expect(said).toEqual(["这个动作等你批准"]);

    // Answered (allowed or declined), the approval-resume path settles the firing it names.
    const named = firingOfInitiator(turns[0]?.input.initiator);
    expect(named).toBe(firing.id);
    expect(await as(() => store.settleWaitingFiring(named ?? ""))).toBe(true);
    expect((await firingRow(firing.id))?.status).toBe("succeeded");
    // Once only, and never a firing that was not waiting.
    expect(await as(() => store.settleWaitingFiring(firing.id))).toBe(false);
    expect(firingOfInitiator({ kind: "routine", id: "routine-1" })).toBeNull();
    expect(firingOfInitiator({ kind: "person" })).toBeNull();
  });

  test("请本人到电脑前，没等到：这一次记成没做完，不一直写着等待中；请他做什么照样说", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    turnOutcome = async () => {
      throw new HeadlessToolSuspension("请登录", {
        kind: "computer_handoff",
        waitId: "wait-1",
      });
    };
    await fire(firing);

    const row = await firingRow(firing.id);
    expect([row?.status, row?.error]).toEqual(["failed", NOBODY_CAME]);
    expect((await cardFor(firing.id))[0]?.status).toBe("failed");
    expect(said).toEqual(["请登录"]);
  });

  test("a waiting firing whose carried-on turn started and failed is settled as failed, with the error", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    turnOutcome = async () => {
      throw new HeadlessToolSuspension("等你批准", { kind: "approval" });
    };
    await fire(firing);
    expect(
      await as(() =>
        store.settleWaitingFiring(firing.id, "The model provider is down."),
      ),
    ).toBe(true);
    const row = await firingRow(firing.id);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("The model provider is down.");
  });

  test("another person cannot settle this owner's waiting firing", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    turnOutcome = async () => {
      throw new HeadlessToolSuspension("等你批准", { kind: "approval" });
    };
    await fire(firing);
    expect(
      await runAsTenant(`aut-exec-${suite}-stranger`, () =>
        store.settleWaitingFiring(firing.id),
      ),
    ).toBe(false);
    expect((await firingRow(firing.id))?.status).toBe("waiting");
  });

  test("a firing closed before it was taken up does not run", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    await as(() => store.finishFiring(firing.id, "failed", "reaped"));
    await fire(firing);
    expect(turns).toHaveLength(0);
    expect(calls).toEqual([]);
    expect((await firingRow(firing.id))?.error).toBe("reaped");
  });

  test("what the turn drew or handed over is kept on the card, and the card is the turn's run", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    const components = [{ name: "show_table", args: { rows: [["周一", 3]] } }];
    turnOutcome = async () => ({
      replyText: "周报已生成。",
      components,
      attachments: ["attachment-1", "attachment-1"],
    });
    await fire(firing);

    expect(turns[0]?.input.runRef).toBe(firing.id);
    const card = (await cardFor(firing.id))[0];
    expect(card?.status).toBe("awaiting_review");
    expect(card?.deliverableRef).toEqual({
      kind: "deliverable",
      components,
      attachments: ["attachment-1"],
    });
  });

  test("a reply with nothing drawn leaves the card without a deliverable", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    await fire(firing);
    expect((await cardFor(firing.id))[0]?.deliverableRef).toBeNull();
  });

  test("a firing waiting for its thread keeps its clock fresh, so the reaper leaves it", async () => {
    const { automation, trigger } = await newAutomation();
    const first = await begin(automation.id, trigger.id);
    const second = await begin(automation.id, trigger.id);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    turnOutcome = async () => {
      if (turns.length === 1) await gate;
      return { replyText: "好了" };
    };
    const shared = executor({ laneHeartbeatMs: 20 });
    const both = Promise.all([
      as(() => shared.run(first)),
      as(() => shared.run(second)),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Made to look long abandoned while it waits behind the first turn ...
    await as(async () => {
      await database
        .update(automationFirings)
        .set({ updatedAt: new Date(Date.now() - ABANDONED_FIRING_MS - 60_000) })
        .where(eq(automationFirings.id, second.id));
    });
    // ... its heartbeat restarts the clock before the reaper looks.
    await new Promise((resolve) => setTimeout(resolve, 80));
    const stale = new Date(Date.now() - ABANDONED_FIRING_MS);
    expect(
      ((await firingRow(second.id))?.updatedAt.getTime() ?? 0) >
        stale.getTime(),
    ).toBe(true);
    await store.reapAbandonedFirings(ABANDONED_FIRING_MS, "reaped");
    expect((await firingRow(second.id))?.status).toBe("running");

    release();
    await both;
    expect(turns).toHaveLength(2);
    expect((await firingRow(second.id))?.status).toBe("succeeded");
  });

  test("firings that share a thread run one at a time, in arrival order", async () => {
    const { automation, trigger } = await newAutomation();
    const first = await begin(automation.id, trigger.id);
    const second = await begin(automation.id, trigger.id);
    let running = 0;
    let most = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    turnOutcome = async () => {
      running += 1;
      most = Math.max(most, running);
      if (turns.length === 1) await gate;
      running -= 1;
      return { replyText: "好了" };
    };
    const shared = executor();
    const both = Promise.all([
      as(() => shared.run(first)),
      as(() => shared.run(second)),
    ]);
    await until(() => turns.length >= 1, "the first firing's turn");
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
    // The second is still waiting for the thread while the first turn is held open.
    expect(turns).toHaveLength(1);
    release();
    await both;
    expect(most).toBe(1);
    expect(turns).toHaveLength(2);
    expect((await firingRow(first.id))?.status).toBe("succeeded");
    expect((await firingRow(second.id))?.status).toBe("succeeded");
  });
  test("firings of two automations of the same Waker do not wait for each other", async () => {
    const daily = await newAutomation();
    const weekly = await newAutomation();
    const first = await begin(daily.automation.id, daily.trigger.id);
    const second = await begin(weekly.automation.id, weekly.trigger.id);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    turnOutcome = async () => {
      if (turns.length === 1) await gate;
      return { replyText: "好了" };
    };
    const shared = executor();
    const both = Promise.all([
      as(() => shared.run(first)),
      as(() => shared.run(second)),
    ]);
    // Each automation has its own conversation, so the second starts while the first is held.
    await until(() => turns.length >= 2, "the second automation's turn");
    release();
    await both;
    expect((await firingRow(first.id))?.status).toBe("succeeded");
    expect((await firingRow(second.id))?.status).toBe("succeeded");
  });
});

describe("the gates, in the routine runner's order", () => {
  test("a revoked account is skipped before a paused Waker, with no card and no turn", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    await fire(firing, {
      accessRevokedOf: async () => true,
      isBotPaused: async () => true,
    });

    const row = await firingRow(firing.id);
    expect(row?.status).toBe("skipped");
    expect(row?.error).toBe(AUTOMATION_SKIPPED_ACCESS_REVOKED);
    expect(turns).toHaveLength(0);
    expect(await cardFor(firing.id)).toHaveLength(0);
    // The conversation is resolved first, as the routine runner reads its channel first.
    // The automation's own conversation, never the person's direct one with the Waker.
    expect(calls).toEqual([`automation:${tenant}:${automation.id}:${waker}`]);
  });

  test("an account disabled under the turn leaves the firing void, and the breaker counts nothing", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    let out = false;
    turnOutcome = async () => {
      out = true;
      throw new Error("The headless turn was cancelled.");
    };
    await fire(firing, { accessRevokedOf: async () => out });

    expect(await firingRow(firing.id)).toMatchObject({
      status: "skipped",
      error: VOIDED_REASON,
    });
    expect(await cardFor(firing.id)).toMatchObject([
      { status: "failed", lastError: VOIDED_REASON },
    ]);
    expect(said).toEqual([]);
    expect(await as(() => store.consecutiveFailures(automation.id))).toBe(0);
  });

  test("请本人到电脑前的时候账号停用了：这一次作废，不写成没等到他", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    let out = false;
    turnOutcome = async () => {
      out = true;
      throw new HeadlessToolSuspension("请登录", {
        kind: "computer_handoff",
        waitId: "wait-1",
      });
    };
    await fire(firing, { accessRevokedOf: async () => out });

    expect(await firingRow(firing.id)).toMatchObject({
      status: "skipped",
      error: VOIDED_REASON,
    });
    expect(await cardFor(firing.id)).toMatchObject([
      { status: "failed", lastError: VOIDED_REASON },
    ]);
    expect(said).toEqual([]);
  });

  test("a turn refused at the door as the account was disabled leaves the firing void and costs no task", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    let out = false;
    turnOutcome = async () => {
      out = true;
      throw new BotPausedError(VOIDED_REASON);
    };
    await fire(firing, { accessRevokedOf: async () => out });

    expect(await cardFor(firing.id)).toMatchObject([
      { status: "failed", lastError: VOIDED_REASON, quotaUnits: 0 },
    ]);
  });

  test("its owner's account disabled and back before it answered: the answer does not reopen the void card", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    turnOutcome = async () => {
      // What the restore leaves (`tenant/void-waiting.ts`).
      await store.finishFiring(firing.id, "skipped", VOIDED_REASON);
      await board.finished({
        tenantId: tenant,
        runRef: firing.id,
        failed: true,
        voided: "begun",
      });
      return { replyText: "看过了" };
    };
    await fire(firing);

    expect(await firingRow(firing.id)).toMatchObject({
      status: "skipped",
      error: VOIDED_REASON,
    });
    expect(await cardFor(firing.id)).toMatchObject([
      { status: "failed", lastError: VOIDED_REASON },
    ]);
  });

  test("a paused Waker is skipped", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    await fire(firing, { isBotPaused: async () => true });

    const row = await firingRow(firing.id);
    expect(row?.status).toBe("skipped");
    expect(row?.error).toBe(AUTOMATION_SKIPPED_BOT_PAUSED);
    expect(turns).toHaveLength(0);
    expect(await cardFor(firing.id)).toHaveLength(0);
  });

  test("an owner who has yet to agree to the terms is skipped with that sentence, not as a pause, until they agree", async () => {
    const { automation, trigger } = await newAutomation();
    const { agree } = consentDueUntilAgreed();
    const early = await begin(automation.id, trigger.id);
    // The pause switch answers yes for them too (`agents/lifecycle.ts`).
    await fire(early, { isBotPaused: async () => true });

    expect(await firingRow(early.id)).toMatchObject({
      status: "skipped",
      error: CONSENT_DUE_MESSAGE,
    });
    expect(turns).toHaveLength(0);
    expect(await cardFor(early.id)).toHaveLength(0);
    expect(await as(() => store.consecutiveFailures(automation.id))).toBe(0);

    agree();
    const next = await begin(automation.id, trigger.id);
    await fire(next);
    expect((await firingRow(next.id))?.status).toBe("succeeded");
    expect(turns).toHaveLength(1);
  });

  test("a full month is skipped and said, before any card is filed", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    const full = new QuotaExceeded("tasksPerMonth", 50, 50, "free");
    await fire(firing, {
      quota: {
        assertCapacity: async () => {
          throw full;
        },
      },
    });

    expect((await firingRow(firing.id))?.status).toBe("skipped");
    expect(said).toEqual([full.message]);
    expect(turns).toHaveLength(0);
    expect(await cardFor(firing.id)).toHaveLength(0);
  });

  test("a conversation that cannot be reached is a failure, without a turn", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    await fire(firing, {
      channels: {
        forAutomation: async () => {
          throw new Error("那位 Waker 已不存在");
        },
        recordActivity: async () => {},
      },
    });

    const row = await firingRow(firing.id);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("那位 Waker 已不存在");
    expect(turns).toHaveLength(0);
  });

  test("a gate that cannot be asked is a counted failure, not an uncounted crash", async () => {
    for (const broken of [
      {
        accessRevokedOf: async () => {
          throw new Error("封禁名单暂时读不到");
        },
      },
      {
        isBotPaused: async () => {
          throw new Error("暂停状态暂时读不到");
        },
      },
      {
        quota: {
          assertCapacity: async () => {
            throw new Error("本月用量暂时读不到");
          },
        },
      },
    ] satisfies Partial<WakerAutomationExecutorDeps>[]) {
      const { automation, trigger } = await newAutomation();
      const firing = await begin(automation.id, trigger.id);
      await fire(firing, broken);
      expect((await firingRow(firing.id))?.status).toBe("failed");
      expect(turns).toHaveLength(0);
      // Counted by the breaker, like any other failure.
      expect(await as(() => store.consecutiveFailures(automation.id))).toBe(1);
    }
  });

  test("an owner who can no longer be resolved is a counted failure, without a turn", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    await fire(firing, {
      actorFor: async () => {
        throw new Error("这个账号已无权使用自动任务");
      },
    });

    const row = await firingRow(firing.id);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("这个账号已无权使用自动任务");
    expect(turns).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(await as(() => store.consecutiveFailures(automation.id))).toBe(1);
  });
});

describe("failures and the breaker (C3)", () => {
  test("one failure fails its card and is said once; the automation stays on", async () => {
    const { automation, trigger } = await newAutomation();
    turnOutcome = async () => {
      throw new Error("Notion 授权已过期");
    };
    const first = await begin(automation.id, trigger.id);
    await fire(first);
    const second = await begin(automation.id, trigger.id);
    await fire(second);

    expect((await firingRow(first.id))?.status).toBe("failed");
    expect((await firingRow(second.id))?.status).toBe("failed");
    const card = (await cardFor(first.id))[0];
    expect(card?.status).toBe("failed");
    expect(card?.deliverableRef).toBeNull();
    expect(said).toEqual([
      `自动任务「${automation.name}」执行失败：Notion 授权已过期`,
    ]);
    expect((await automationRow(automation.id))?.enabled).toBe(true);
  });

  test("ten failures in a row switch it off and mark the tenth card as the breaker", async () => {
    const { automation, trigger } = await newAutomation();
    turnOutcome = async () => {
      throw new Error("Notion 授权已过期");
    };
    const firings: AutomationFiring[] = [];
    for (let index = 0; index < AUTOMATION_BREAKER_LIMIT - 1; index += 1) {
      const firing = await begin(automation.id, trigger.id);
      firings.push(firing);
      await fire(firing);
    }
    expect((await automationRow(automation.id))?.enabled).toBe(true);

    // A skipped firing neither counts nor breaks the streak.
    const skipped = await begin(automation.id, trigger.id);
    await fire(skipped, { isBotPaused: async () => true });
    expect((await automationRow(automation.id))?.enabled).toBe(true);
    expect(await as(() => store.consecutiveFailures(automation.id))).toBe(
      AUTOMATION_BREAKER_LIMIT - 1,
    );

    const tenth = await begin(automation.id, trigger.id);
    await fire(tenth);

    expect((await automationRow(automation.id))?.enabled).toBe(false);
    expect((await firingRow(tenth.id))?.status).toBe("circuit_breaker");
    const card = (await cardFor(tenth.id))[0];
    // 已结束-失败, not archived: it sits in 需要关注 until a person files it away.
    expect(card?.status).toBe("failed");
    expect(card?.source).toBe("routine");
    expect(card?.triggerSource).toBe("automation:schedule");
    expect(card?.deliverableRef).toEqual({
      kind: "circuit_breaker",
      automationId: automation.id,
      failures: AUTOMATION_BREAKER_LIMIT,
      reason: "Notion 授权已过期",
    });
    // The earlier cards are plain failures.
    expect((await cardFor(firings[0]?.id ?? ""))[0]?.deliverableRef).toBeNull();
    expect(said).toEqual([
      `自动任务「${automation.name}」执行失败：Notion 授权已过期`,
      breakerMessage(automation.name),
    ]);

    // Switched off, it begins nothing more.
    expect(
      await as(() =>
        store.beginFiring({
          automationId: automation.id,
          triggerId: trigger.id,
          externalId: "after-breaker",
          fingerprint: "after-breaker",
        }),
      ),
    ).toEqual({ status: "stopped", reason: "disabled" });

    // Switched back on, the streak starts again from zero: one more failure does not re-trip.
    await as(() => store.setEnabled(automation.id, true));
    const again = await begin(automation.id, trigger.id);
    await fire(again);
    expect((await firingRow(again.id))?.status).toBe("failed");
    expect((await automationRow(automation.id))?.enabled).toBe(true);
    expect(await as(() => store.consecutiveFailures(automation.id))).toBe(1);
  });

  test("failures racing past the limit trip the breaker once, and it is said once", async () => {
    const { automation, trigger } = await newAutomation();
    turnOutcome = async () => {
      throw new Error("Notion 授权已过期");
    };
    for (let index = 0; index < AUTOMATION_BREAKER_LIMIT - 1; index += 1) {
      await fire(await begin(automation.id, trigger.id));
    }
    said = [];
    const racing = [
      await begin(automation.id, trigger.id),
      await begin(automation.id, trigger.id),
    ];
    // Two executors, so nothing in this process keeps them apart: only the store's lock does.
    await Promise.all(racing.map((firing) => fire(firing)));

    const statuses = await Promise.all(
      racing.map(async (firing) => (await firingRow(firing.id))?.status),
    );
    expect(
      statuses.filter((status) => status === "circuit_breaker"),
    ).toHaveLength(1);
    expect(statuses.filter((status) => status === "failed")).toHaveLength(1);
    expect(
      said.filter((line) => line === breakerMessage(automation.name)),
    ).toHaveLength(1);
    expect((await automationRow(automation.id))?.enabled).toBe(false);
  });

  test("tripping the breaker is single-winner in the store itself", async () => {
    const { automation, trigger } = await newAutomation();
    turnOutcome = async () => {
      throw new Error("超时");
    };
    const firings: AutomationFiring[] = [];
    for (let index = 0; index < AUTOMATION_BREAKER_LIMIT; index += 1) {
      const firing = await begin(automation.id, trigger.id);
      firings.push(firing);
      // Recorded as failed without the executor, so nothing has tripped yet.
      await as(() => store.finishFiring(firing.id, "failed", "超时"));
    }
    const [last, previous] = [firings.at(-1), firings.at(-2)];
    const tries = await Promise.all([
      as(() =>
        store.tripBreaker(
          automation.id,
          last?.id ?? "",
          AUTOMATION_BREAKER_LIMIT,
        ),
      ),
      as(() =>
        store.tripBreaker(
          automation.id,
          previous?.id ?? "",
          AUTOMATION_BREAKER_LIMIT,
        ),
      ),
    ]);
    expect(tries.filter(Boolean)).toHaveLength(1);
    expect(
      await as(() =>
        store.tripBreaker(
          automation.id,
          last?.id ?? "",
          AUTOMATION_BREAKER_LIMIT,
        ),
      ),
    ).toBe(false);
  });

  /** 每天都要本人登录一下、他每次晚点才来的，员工来了照样做完：任务没有坏，关掉了后面的就都不做了。 */
  test("没等到本人的不算连续失败：再多次也不自动关掉，也不让别的失败凑满", async () => {
    const { automation, trigger } = await newAutomation();
    const nobody = async () => {
      throw new HeadlessToolSuspension("请登录", {
        kind: "computer_handoff",
        waitId: "wait-1",
      });
    };
    const broken = async () => {
      throw new Error("Notion 授权已过期");
    };
    const fires = async (outcome: typeof nobody, times: number) => {
      turnOutcome = outcome;
      for (let index = 0; index < times; index += 1)
        await fire(await begin(automation.id, trigger.id));
    };
    await fires(nobody, AUTOMATION_BREAKER_LIMIT + 1);
    expect((await automationRow(automation.id))?.enabled).toBe(true);
    await fires(broken, AUTOMATION_BREAKER_LIMIT - 1);
    await fires(nobody, 1);
    const last = await begin(automation.id, trigger.id);
    turnOutcome = broken;
    await fire(last);
    expect((await automationRow(automation.id))?.enabled).toBe(true);
    // 数和关是两处各查一遍，要一样。
    expect(await as(() => store.consecutiveFailures(automation.id))).toBe(1);
    expect(
      await as(() =>
        store.tripBreaker(automation.id, last.id, AUTOMATION_BREAKER_LIMIT),
      ),
    ).toBe(false);
    // 真坏了的，照样连着十次就关掉。
    await fires(broken, AUTOMATION_BREAKER_LIMIT - 1);
    expect((await automationRow(automation.id))?.enabled).toBe(false);
  });

  test("a success ends the streak", async () => {
    const { automation, trigger } = await newAutomation();
    turnOutcome = async () => {
      throw new Error("超时");
    };
    for (let index = 0; index < 3; index += 1) {
      await fire(await begin(automation.id, trigger.id));
    }
    turnOutcome = async () => ({ replyText: "好了" });
    await fire(await begin(automation.id, trigger.id));
    expect(await as(() => store.consecutiveFailures(automation.id))).toBe(0);
  });
});

/*
 * AUT3: a WakerFlow target. The firing starts one run through the WakerFlow run-start path (here a
 * stand-in with the store's `inspect` and `start` shape, which records what it was asked and in
 * which frame), under the same ledger, breaker and lane rules as a Waker firing.
 */
describe("a WakerFlow target (AUT3)", () => {
  const flowId = randomUUID();
  /** The Flow's plan as it is now; WF8 checks an automation's saved inputs against it. */
  const planWith = (inputs: WakerFlowPlan["inputs"]): WakerFlowPlan => ({
    name: "周报流程",
    description: "",
    members: [{ agentId: "flow-agent", role: "撰写" }],
    inputs,
    steps: [
      {
        id: "write",
        agentId: "flow-agent",
        instruction: "写周报",
        inputKeys: inputs.map((input) => input.key),
        outputKey: "report",
      },
    ],
  });
  let flow: {
    status: "ready" | "draft";
    revision: number;
    plan?: WakerFlowPlan | null;
  } | null = null;
  let starts: {
    tenantId: string;
    frame: string;
    actor: string;
    id: string;
    input: unknown;
  }[] = [];
  let startOutcome: () => Promise<{ status: string; error: string | null }>;
  const flows = {
    async inspect(tenantId: string, id: string) {
      return tenantId === tenant && id === flowId && flow
        ? {
            id,
            name: "周报流程",
            plan: flow.status === "ready" ? planWith([]) : null,
            ...flow,
          }
        : null;
    },
    async start(tenantId: string, actor: string, id: string, input: unknown) {
      starts.push({ tenantId, frame: currentTenant(), actor, id, input });
      return await startOutcome();
    },
  } as unknown as Pick<WakerFlowStore, "inspect" | "start">;
  const registry = createAutomationTargetRegistry();
  registry.register(wakerflowAutomationTarget(flows));
  const flowStore = createAutomationStore(database, { executors: registry });

  beforeEach(() => {
    flow = { status: "ready", revision: 3 };
    starts = [];
    startOutcome = async () => ({ status: "completed", error: null });
  });

  async function newFlowAutomation(inputs?: Record<string, string>) {
    const automation = await as(() =>
      flowStore.create({
        name: `流程任务 ${randomUUID().slice(0, 4)}`,
        target: { kind: "wakerflow", flowId, ...(inputs ? { inputs } : {}) },
      }),
    );
    const { trigger } = await as(() =>
      flowStore.addTrigger(automation.id, {
        kind: "schedule",
        cron: "0 9 * * *",
        timezone: "Asia/Shanghai",
      }),
    );
    return { automation, trigger };
  }

  const fireFlow = (
    firing: AutomationFiring,
    deps: Partial<WakerAutomationExecutorDeps> = {},
  ) => fire(firing, { wakerflows: flows, ...deps });

  test("only a saved WakerFlow of the owner's own can be chosen", async () => {
    flow = { status: "draft", revision: 1 };
    await expect(
      as(() =>
        flowStore.create({
          name: "草稿流程",
          target: { kind: "wakerflow", flowId },
        }),
      ),
    ).rejects.toThrow(AUTOMATION_FLOW_NOT_READY);
    await expect(
      as(() =>
        flowStore.create({
          name: "别处流程",
          target: { kind: "wakerflow", flowId: randomUUID() },
        }),
      ),
    ).rejects.toThrow("找不到这个 WakerFlow。");
    flow = { status: "ready", revision: 1 };
    const { automation } = await newFlowAutomation();
    expect(automation.target).toEqual({ kind: "wakerflow", flowId });
  });

  test("a firing starts one run as the owner, keyed by the firing, and runs for as long as it does", async () => {
    const { automation, trigger } = await newFlowAutomation();
    const firing = await begin(automation.id, trigger.id);
    await fireFlow(firing);

    expect(starts).toEqual([
      {
        tenantId: tenant,
        frame: tenant,
        actor: tenant,
        id: flowId,
        // The firing's id is the request id: a repeat of this firing can never start a second run.
        input: { requestId: firing.id, revision: 3, inputs: {} },
      },
    ]);
    // Started is not done: how the run ends is written later (`automation-flow-result.integration.test.ts`).
    expect((await firingRow(firing.id))?.status).toBe("running");
    // No Waker turn, and no card of the executor's own: the run's card is the pipeline's.
    expect(turns).toHaveLength(0);
    expect(await cardFor(firing.id)).toHaveLength(0);
  });

  test("a run that could not start, or a flow that is gone, is a counted failure", async () => {
    const { automation, trigger } = await newFlowAutomation();
    startOutcome = async () => ({ status: "failed", error: "请填写 主题。" });
    const refused = await begin(automation.id, trigger.id);
    await fireFlow(refused);
    expect(await firingRow(refused.id)).toMatchObject({
      status: "failed",
      error: "请填写 主题。",
    });

    flow = null;
    const gone = await begin(automation.id, trigger.id);
    await fireFlow(gone);
    expect(await firingRow(gone.id)).toMatchObject({
      status: "failed",
      error: AUTOMATION_FLOW_GONE,
    });
    expect(await as(() => store.consecutiveFailures(automation.id))).toBe(2);
  });

  test("a full month and a revoked account are skipped, not counted", async () => {
    const { automation, trigger } = await newFlowAutomation();
    const full = new QuotaExceeded("tasksPerMonth", 50, 50, "free");
    startOutcome = async () => {
      throw full;
    };
    const capped = await begin(automation.id, trigger.id);
    await fireFlow(capped);
    expect(await firingRow(capped.id)).toMatchObject({
      status: "skipped",
      error: full.message,
    });

    const banned = await begin(automation.id, trigger.id);
    await fireFlow(banned, { accessRevokedOf: async () => true });
    expect(await firingRow(banned.id)).toMatchObject({
      status: "skipped",
      error: AUTOMATION_SKIPPED_ACCESS_REVOKED,
    });
    expect(starts).toHaveLength(1);
    expect(await as(() => store.consecutiveFailures(automation.id))).toBe(0);
  });

  test("an owner who has yet to agree to the terms starts no run, and it is skipped, not counted, until they agree", async () => {
    const { automation, trigger } = await newFlowAutomation();
    const { agree } = consentDueUntilAgreed();
    const early = await begin(automation.id, trigger.id);
    await fireFlow(early);
    expect(await firingRow(early.id)).toMatchObject({
      status: "skipped",
      error: CONSENT_DUE_MESSAGE,
    });
    expect(starts).toHaveLength(0);
    expect(await as(() => store.consecutiveFailures(automation.id))).toBe(0);
    const once = (
      await as(() =>
        store.addTrigger(automation.id, {
          kind: "once",
          at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      )
    ).trigger;
    const at = once.nextRunAt ?? new Date(0);
    const only = await begin(automation.id, once.id);
    await as(() => store.advanceTrigger(once.id, at));
    await fireFlow(only);
    expect(
      await as(() =>
        database
          .select()
          .from(automationTriggers)
          .where(eq(automationTriggers.id, once.id)),
      ),
    ).toMatchObject([
      { enabled: false, lastError: AUTOMATION_ONCE_CONSENT_DUE },
    ]);

    agree();
    const next = await begin(automation.id, trigger.id);
    await fireFlow(next);
    expect(starts).toHaveLength(1);
    expect((await firingRow(next.id))?.status).toBe("running");
    expect(starts.map((start) => start.input)).toMatchObject([
      { requestId: next.id },
    ]);
  });

  test("ten failures in a row trip the breaker, with a breaker card naming the automation", async () => {
    const { automation, trigger } = await newFlowAutomation();
    startOutcome = async () => ({ status: "failed", error: "流程启动失败" });
    let last: AutomationFiring | undefined;
    for (let index = 0; index < AUTOMATION_BREAKER_LIMIT; index += 1) {
      last = await begin(automation.id, trigger.id);
      await fireFlow(last);
    }
    expect((await automationRow(automation.id))?.enabled).toBe(false);
    expect((await firingRow(last?.id ?? ""))?.status).toBe("circuit_breaker");
    const card = (await cardFor(last?.id ?? ""))[0];
    expect(card).toMatchObject({
      status: "failed",
      executorAgentId: null,
      source: "routine",
      triggerSource: "automation:schedule",
    });
    expect(card?.deliverableRef).toMatchObject({
      kind: "circuit_breaker",
      automationId: automation.id,
      failures: AUTOMATION_BREAKER_LIMIT,
    });
  });

  test("firings of one WakerFlow start one at a time", async () => {
    const { automation, trigger } = await newFlowAutomation();
    const first = await begin(automation.id, trigger.id);
    const second = await begin(automation.id, trigger.id);
    let running = 0;
    let most = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    startOutcome = async () => {
      running += 1;
      most = Math.max(most, running);
      if (starts.length === 1) await gate;
      running -= 1;
      return { status: "completed", error: null };
    };
    const shared = executor({ wakerflows: flows });
    const both = Promise.all([
      as(() => shared.run(first)),
      as(() => shared.run(second)),
    ]);
    await until(() => starts.length >= 1, "the first firing's start");
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
    // The second has not started while the first holds the gate.
    expect(starts).toHaveLength(1);
    release();
    await both;
    expect(most).toBe(1);
    expect(
      starts.map((start) => (start.input as { requestId: string }).requestId),
    ).toEqual([first.id, second.id]);
  });

  describe("the Flow's inputs (WF8)", () => {
    const typed = planWith([
      { key: "topic", label: "主题", required: true },
      { key: "count", label: "人数", required: false, type: "number" },
    ]);

    test("a missing required input or a value its type refuses is refused at save time", async () => {
      flow = { status: "ready", revision: 3, plan: typed };
      await expect(
        as(() =>
          flowStore.create({
            name: "缺输入",
            target: { kind: "wakerflow", flowId },
          }),
        ),
      ).rejects.toThrow("请填写 主题。");
      await expect(
        as(() =>
          flowStore.create({
            name: "错类型",
            target: {
              kind: "wakerflow",
              flowId,
              inputs: { topic: "发布", count: "很多" },
            },
          }),
        ),
      ).rejects.toThrow("人数 需要填写数字。");
      await expect(
        as(() =>
          flowStore.create({
            name: "多输入",
            target: {
              kind: "wakerflow",
              flowId,
              inputs: { topic: "发布", extra: "x" },
            },
          }),
        ),
      ).rejects.toThrow("流程没有声明输入 extra。");
      // An update that changes the target is asked the same question.
      const { automation } = await newFlowAutomation({ topic: "发布" });
      await expect(
        as(() =>
          flowStore.update(automation.id, {
            target: { kind: "wakerflow", flowId, inputs: {} },
          }),
        ),
      ).rejects.toThrow("请填写 主题。");
    });

    test("a firing passes the saved inputs to the run exactly as saved", async () => {
      flow = { status: "ready", revision: 3, plan: typed };
      const saved = { topic: "季度复盘", count: "12" };
      const { automation, trigger } = await newFlowAutomation(saved);
      expect(automation.target).toEqual({
        kind: "wakerflow",
        flowId,
        inputs: saved,
      });
      const firing = await begin(automation.id, trigger.id);
      await fireFlow(firing);
      expect(starts.map((start) => start.input)).toEqual([
        { requestId: firing.id, revision: 3, inputs: saved },
      ]);
      expect((await firingRow(firing.id))?.status).toBe("running");
    });

    test("a Flow whose inputs changed since the save fails the firing with the reason and starts nothing", async () => {
      flow = { status: "ready", revision: 3, plan: typed };
      const { automation, trigger } = await newFlowAutomation({
        topic: "季度复盘",
      });
      // The Flow gains a required input; a default does not paper over it.
      flow = {
        status: "ready",
        revision: 4,
        plan: planWith([
          ...typed.inputs,
          { key: "owner", label: "负责人", required: true, default: "我" },
        ]),
      };
      const added = await begin(automation.id, trigger.id);
      await fireFlow(added);
      expect(await firingRow(added.id)).toMatchObject({
        status: "failed",
        error: `${AUTOMATION_FLOW_INPUTS_CHANGED}：请填写 负责人。`,
      });

      // The Flow drops an input the automation still carries.
      flow = { status: "ready", revision: 5, plan: planWith([]) };
      const removed = await begin(automation.id, trigger.id);
      await fireFlow(removed);
      const row = await firingRow(removed.id);
      expect(row?.status).toBe("failed");
      expect(row?.error).toContain("输入已变更");
      expect(row?.error).toContain("topic");

      expect(starts).toHaveLength(0);
      expect(await as(() => store.consecutiveFailures(automation.id))).toBe(2);
    });
  });

  test("a deployment without the WakerFlow path records the firing as failed and starts nothing", async () => {
    const { automation, trigger } = await newFlowAutomation();
    const firing = await begin(automation.id, trigger.id);
    await fire(firing);
    expect(await firingRow(firing.id)).toMatchObject({
      status: "failed",
      error: AUTOMATION_FLOW_UNAVAILABLE,
    });
    expect(starts).toHaveLength(0);
  });
});

afterAll(async () => {
  await database.$client.close();
});

describe("the automation's conversation is in use", () => {
  const taken = () =>
    Object.assign(new Error("in use"), { name: "ThreadBusyError" });
  /** A conversation that is taken until `free` is called; each refusal is counted. */
  function conversation() {
    let busy = true;
    const seen = { refused: 0, held: 0, released: 0 };
    return {
      seen,
      free: () => {
        busy = false;
      },
      hold: async () => {
        if (busy) {
          seen.refused += 1;
          throw taken();
        }
        seen.held += 1;
        return {
          release: async () => {
            seen.released += 1;
          },
        };
      },
    };
  }

  test("the firing waits with no card and no turn, then runs once", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    const { hold, free, seen } = conversation();
    const running = fire(firing, { hold });
    await until(() => seen.refused === 1, "the first refusal");
    await Bun.sleep(50);
    expect(await cardFor(firing.id)).toEqual([]);
    expect(turns).toEqual([]);
    expect((await firingRow(firing.id))?.status).toBe("running");
    free();
    await running;
    expect(turns).toHaveLength(1);
    expect(seen).toEqual({ refused: 1, held: 1, released: 1 });
    expect((await firingRow(firing.id))?.status).toBe("succeeded");
    expect((await cardFor(firing.id)).map((card) => card.status)).toEqual([
      "awaiting_review",
    ]);
  }, 10_000);

  test("switched off while it waits, it does not run, and says why on its record", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    const { hold, free, seen } = conversation();
    const running = fire(firing, { hold });
    await until(() => seen.refused === 1, "the first refusal");
    await as(() =>
      database
        .update(automations)
        .set({ enabled: false })
        .where(eq(automations.id, automation.id)),
    );
    free();
    await running;
    expect(turns).toEqual([]);
    expect(seen.held).toBe(0);
    expect(await firingRow(firing.id)).toMatchObject({
      status: "skipped",
      error: AUTOMATION_SKIPPED_SWITCHED_OFF,
    });
    expect(await cardFor(firing.id)).toEqual([]);
  }, 10_000);

  test("switched off while it is behind another firing of its own, it does not run either", async () => {
    const { automation, trigger } = await newAutomation();
    const first = await begin(automation.id, trigger.id);
    const second = await begin(automation.id, trigger.id);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    turnOutcome = async () => {
      await gate;
      return { replyText: "好了" };
    };
    const shared = executor();
    const both = [as(() => shared.run(first)), as(() => shared.run(second))];
    await until(() => turns.length === 1, "the first turn");
    await as(() =>
      database
        .update(automations)
        .set({ enabled: false })
        .where(eq(automations.id, automation.id)),
    );
    release();
    await Promise.all(both);
    expect(turns).toHaveLength(1);
    expect((await firingRow(first.id))?.status).toBe("succeeded");
    expect(await firingRow(second.id)).toMatchObject({
      status: "skipped",
      error: AUTOMATION_SKIPPED_SWITCHED_OFF,
    });
  });

  test("本人停用以后，排着的几次都不做，截止日期过没过、连着失败几次都一样；做满次数自己关掉的照做", async () => {
    const over = () => ({ endDate: new Date(Date.now() - 1_000) });
    for (const [when, does] of [
      ["截止日期没到", 1],
      ["截止日期过了才停用", 1],
      ["停用以后才过截止日期", 1],
      ["停用以后，正在做的那一次失败，凑满了次数", 1],
      ["做满了，又把次数调大、打开、停用", 1],
      ["做满次数自己关掉", 4],
    ] as const) {
      turns = [];
      const { automation, trigger } = await newAutomation();
      const { id } = automation;
      const spends = when.startsWith("做满");
      if (spends) await as(() => store.update(id, { maxRuns: 4 }));
      const firings: AutomationFiring[] = [];
      if (when.includes("失败"))
        for (let n = 1; n < AUTOMATION_BREAKER_LIMIT; n += 1) {
          const failed = await begin(id, trigger.id);
          await as(() => store.finishFiring(failed.id, "failed", "网站打不开"));
        }
      for (let n = 0; n < 4; n += 1) firings.push(await begin(id, trigger.id));
      const gate = Promise.withResolvers<void>();
      turnOutcome = async () => {
        await gate.promise;
        if (when.includes("失败")) throw new Error("网站打不开");
        return { replyText: "好了" };
      };
      const shared = executor();
      const all = firings.map((firing) => as(() => shared.run(firing)));
      await until(() => turns.length === 1, "the first turn");
      const expire = () =>
        as(() =>
          database
            .update(automations)
            .set(over())
            .where(eq(automations.id, id)),
        );
      if (when === "截止日期过了才停用") await expire();
      if (when.includes("调大")) {
        await as(() => store.update(id, { maxRuns: 9 }));
        await as(() => store.setEnabled(id, true));
      }
      if (when !== "做满次数自己关掉")
        await as(() => store.setEnabled(id, false));
      if (when === "停用以后才过截止日期") await expire();
      gate.resolve();
      await Promise.all(all);
      expect([when, turns.length]).toEqual([when, does]);
      for (const { id: firingId } of firings.slice(1))
        expect(await firingRow(firingId)).toMatchObject(
          does === 1
            ? { status: "skipped", error: AUTOMATION_SKIPPED_SWITCHED_OFF }
            : { status: "succeeded", error: null },
        );
    }
  });

  test("查不到熊宝账号断开没有：记成失败，先开着的卡也收掉，不停在进行中", async () => {
    const { automation, trigger } = await newAutomation();
    const firing = await begin(automation.id, trigger.id);
    // 头一次开了卡，本人正好也在说话，让开了。
    turnOutcome = async () => {
      throw taken();
    };
    await fire(firing, {
      hold: async () => ({ release: async () => undefined }),
      signInOf: async () => {
        if (turns.length > 0) throw new Error("connection terminated");
        return { via: "own", cut: false };
      },
    });
    expect(turns).toHaveLength(1);
    expect(await firingRow(firing.id)).toMatchObject({
      status: "failed",
      error: "connection terminated",
    });
    expect((await cardFor(firing.id)).map((card) => card.status)).toEqual([
      "failed",
    ]);
  }, 15_000);

  test("它做满次数自己关掉了，排着的最后一次照做；等着时熊宝账号断开过就不做，很快又恢复了也一样，凭邮箱安排的照做", async () => {
    // 断开时暂停的，复核后可以恢复；次数用完的打不开，只有熊宝一种登录的没有暂停，不能这样说。
    for (const [ended, via, during, reason] of [
      ["maxRuns", "xiongbao", undefined, undefined],
      ["maxRuns", "xiongbao", "cut", QUEUED_CUT_REASON],
      ["maxRuns", "xiongbao", "cut and back", QUEUED_CUT_REASON],
      ["maxRuns", "own", "cut and back", undefined],
      ["not paused", "xiongbao", "cut", QUEUED_CUT_REASON],
      ["not paused", "xiongbao", "cut and back", QUEUED_CUT_REASON],
      ["paused", "xiongbao", "cut", WORK_CUT_REASON],
      // 断开发生在另一个服务进程里，这里没有记号，只查得到账号断开了。
      ["paused", "xiongbao", "cut elsewhere", WORK_CUT_REASON],
      // 查账号的时候正好断开，自动任务也是这时才停下的。
      ["paused meanwhile", "xiongbao", "cut elsewhere", WORK_CUT_REASON],
      // 本人自己先停的，不用复核就能打开。
      ["", "xiongbao", "cut and back", AUTOMATION_SKIPPED_SWITCHED_OFF],
      ["", "xiongbao", undefined, AUTOMATION_SKIPPED_SWITCHED_OFF],
    ] as const) {
      turns = [];
      const { automation, trigger } = await newAutomation();
      const first = await begin(automation.id, trigger.id);
      const last = await begin(automation.id, trigger.id);
      const gate = Promise.withResolvers<void>();
      turnOutcome = async () => {
        await gate.promise;
        return { replyText: "好了" };
      };
      let cut = false;
      let asked = 0;
      const shared = executor({
        signInOf: async () => {
          asked += 1;
          if (cut && ended === "paused meanwhile")
            await as(() =>
              database
                .update(automations)
                .set({ enabled: false, accountPausedAt: new Date() })
                .where(eq(automations.id, automation.id)),
            );
          return { via, cut };
        },
      });
      const both = [as(() => shared.run(first)), as(() => shared.run(last))];
      await until(() => turns.length === 1 && asked >= 3, "the first turn");
      await as(() =>
        database
          .update(automations)
          .set({
            enabled: ended === "not paused" || ended === "paused meanwhile",
            ...(ended === "maxRuns" ? { maxRuns: 2 } : {}),
            ...(ended === "paused" ? { accountPausedAt: new Date() } : {}),
          })
          .where(eq(automations.id, automation.id)),
      );
      if (during && during !== "cut elsewhere") endRunsAtCut(tenant);
      cut = during === "cut" || during === "cut elsewhere";
      gate.resolve();
      await Promise.all(both);
      expect([ended, via, during, turns.length]).toEqual([
        ended,
        via,
        during,
        reason ? 1 : 2,
      ]);
      expect(await firingRow(last.id)).toMatchObject({
        status: reason ? "skipped" : "succeeded",
        error: reason ?? null,
      });
    }
  });

  test("a person writes as it starts: its one card stays, the month is asked once, and a pause closes the card", async () => {
    let asked = 0;
    const deps = {
      hold: async () => ({ release: async () => undefined }),
      quota: {
        assertCapacity: async () => {
          asked += 1;
        },
      } as unknown as WakerAutomationExecutorDeps["quota"],
    };
    let refusals = 1;
    turnOutcome = async () => {
      if (refusals-- > 0) throw taken();
      return { replyText: "今天的巡检已完成。" };
    };
    const first = await newAutomation();
    const goesOn = await begin(first.automation.id, first.trigger.id);
    refusals = 1;
    const second = await newAutomation();
    const paused = await begin(second.automation.id, second.trigger.id);
    await fire(goesOn, deps);
    expect(asked).toBe(1);
    expect((await cardFor(goesOn.id)).map((card) => card.status)).toEqual([
      "awaiting_review",
    ]);

    refusals = 1;
    let tries = 0;
    await fire(paused, { ...deps, isBotPaused: async () => ++tries > 1 });
    expect(await firingRow(paused.id)).toMatchObject({
      status: "skipped",
      error: AUTOMATION_SKIPPED_BOT_PAUSED,
    });
    expect((await cardFor(paused.id)).map((card) => card.status)).toEqual([
      "failed",
    ]);
  }, 15_000);
});
