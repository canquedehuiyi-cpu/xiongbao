import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { TURN_ARTIFACTS_EVENT } from "@xiongbao/shared/turn-artifacts";
import { and, eq, like } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { reopenStoppedApproval } from "../src/approvals/reopen";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction } from "../src/approvals/types";
import {
  createGroupConversations,
  createGroupStore,
} from "../src/channels/group";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import {
  approvalRequests,
  channelMemberships,
  channels,
  groupMessagePrivate,
  groupMessages,
  tasks,
  users,
  workItems,
} from "../src/db/schema";
import {
  createPrivateShareCheck,
  type PrivateShareInput,
} from "../src/proactive/private-share";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createDelivery } from "../src/tasks/delivery";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import { GROUP_WAITING_ENDED } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import {
  board,
  database,
  setUp,
  tearDown,
  world,
} from "./support/parked-world";

const SECRET_TEXT = "PRIVATE_SECRET_RESULT @Grace";
const SECRET_FILE = "secret-plan.pptx";
const colleagues: string[] = [];

async function addColleague() {
  const id = `colleague-${randomUUID()}`;
  const email = `${id}@example.test`;
  colleagues.push(id);
  await asPlatform(() =>
    database.insert(users).values({
      id,
      email,
      name: "Colleague",
    }),
  );
  return { id, email };
}

function makeArtifacts(botId: string) {
  return {
    botId,
    files: [
      {
        path: SECRET_FILE,
        bytes: 42,
        modifiedMs: 1_700_000_000_000,
        change: "new" as const,
      },
    ],
    scanned: 1,
    scanTruncated: false,
    omitted: 0,
  };
}

async function setupHeldPrivateShare(options?: {
  text?: string;
  withFiles?: boolean;
  heldFailure?: boolean;
  toolApprovalFirst?: boolean;
}) {
  await asPlatform(() => database.delete(workItems));
  const w = await world();
  const colleague = await addColleague();
  const ownerActor = { id: w.id, role: "user" as const };
  const profiles = createAgentProfileStore(
    database,
    new URL("https://managed.example.test/ag-ui"),
  );
  const identity = createThreadIdentity("test-deployment");
  const channelStore = createChannelStore(database, profiles, identity);
  const names = ["Ada", "Grace", "Hal"];
  const botIds: string[] = [];
  await runAsTenant(w.id, async () => {
    for (const name of names) {
      botIds.push(
        (
          await profiles.create(ownerActor, {
            name,
            title: "员工",
            roleDescription: "回答简短。",
            visibility: "private",
          })
        ).id,
      );
    }
  });
  const [ada, grace, hal] = botIds as [string, string, string];
  const queue = createWorkQueue(database);
  const approvals = createApprovalStore(database, board);
  const service = createApprovalService(approvals, undefined, undefined, {
    settlement: "database",
  });
  const realPrivateShare = createPrivateShareCheck({ approvals });

  const activity: { text: string; agentId: string | null }[] = [];
  const announced: unknown[] = [];
  const notified: unknown[] = [];
  const audit: { eventType: string; payload?: unknown }[] = [];
  const shareInputs: PrivateShareInput[] = [];
  let executedCount = 0;
  let runnerCalls = 0;
  let onShareCheck:
    | ((input: PrivateShareInput) => Promise<void> | void)
    | undefined;
  let allowAfterHook = false;
  let toolApprovalId = "";

  const groups = createGroupConversations({
    store: createGroupStore(database, () => identity.mint()),
    queue,
    owner: `group-ps-${w.id}`,
    roster: async () =>
      botIds.map((bot, idx) => ({ id: bot, name: names[idx] as string })),
    runTurn: async (input: {
      agentId: string;
      runId: string;
      threadId: string;
      onCustom?: (event: { name: string; value: unknown }) => void;
    }) => {
      if (options?.toolApprovalFirst) {
        const opened = await approvals.open(
          approvalAction({
            actorId: w.id,
            botId: input.agentId,
            toolRef: "mcp/mail/send",
            effect: "write",
            scope: "project",
            args: {},
            target: {},
            continuation: {
              runId: input.runId,
              threadId: input.threadId,
              toolCallId: "call-1",
              toolName: "mcp/mail/send",
              args: {},
              messages: [],
              state: {},
              context: [],
              forwardedProps: {},
              initiator: { kind: "person" },
            },
          } as never),
        );
        toolApprovalId = opened.id;
        throw new (
          await import("@xiongbao/toolkit/headless-tools")
        ).HeadlessToolSuspension("等批准", {
          kind: "approval",
          approvalId: opened.id,
        });
      }
      if (options?.withFiles !== false) {
        input.onCustom?.({
          name: TURN_ARTIFACTS_EVENT,
          value: makeArtifacts(input.agentId),
        });
      }
      if (options?.heldFailure) {
        throw new Error(options.text ?? SECRET_TEXT);
      }
      return { replyText: options?.text ?? SECRET_TEXT };
    },
    caps: { maxDepth: 1, maxPerRun: 1 },
    mayAddress: async () => true,
    auditStore: {
      insert: async (event: { eventType: string; payload?: unknown }) => {
        audit.push(event);
      },
    },
    createChannel: (_o: string, agentIds: string[], opts: never) =>
      channelStore.create(ownerActor, agentIds, opts),
    progressEveryMs: 0,
    board,
    delivery: createDelivery(database),
    announce: async (ev: unknown) => {
      announced.push(ev);
    },
    activity: async (_t: unknown, agentId: string | null, text: string) => {
      activity.push({ text, agentId });
    },
    privateShare: async (input: PrivateShareInput) => {
      shareInputs.push(input);
      if (onShareCheck) await onShareCheck(input);
      if (allowAfterHook) return { status: "allowed", reason: "test-allowed" };
      return realPrivateShare(input);
    },
  } as never);

  const channel = await runAsTenant(w.id, () =>
    groups.create(w.id, { agentIds: [ada, grace, hal] }),
  );
  await runAsTenant(w.id, () =>
    groups.addMember(w.id, channel.id, { email: colleague.email }),
  );

  const key = `group-${randomUUID()}`;
  await runAsTenant(w.id, () =>
    groups.send(w.id, channel.id, { id: key, text: "@Ada 整理并发给大家" }),
  );
  await asPlatform(async () => {
    while (await groups.sweep()) {}
  });

  const approvalId = options?.toolApprovalFirst
    ? toolApprovalId
    : ((
        await asPlatform(() =>
          database
            .select({ id: approvalRequests.id })
            .from(approvalRequests)
            .where(eq(approvalRequests.ownerUserId, w.id)),
        )
      )[0]?.id ?? "");
  expect(approvalId).toBeTruthy();

  await withSignInFrame(
    async () => ({ userId: w.id, via: "own" as const }),
    () =>
      runAsTenant(w.id, () =>
        approvals.decide(w.id, approvalId, "allow_once", "web"),
      ),
  );
  await asPlatform(() =>
    database
      .update(workItems)
      .set({ runAt: new Date(0) })
      .where(eq(workItems.key, approvalId)),
  );

  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: `group-ps-${w.id}`,
    approvalService: service,
    executeApprovedAction: async () => {
      executedCount += 1;
      return "done";
    },
    database,
    responsibilityStore: createResponsibilityStore(database, {
      resolveTarget: async () => ({ threadId: `thread-${w.id}` }),
    }),
    groupConversations: groups,
    approvalContinuationRunner: async (input: { onStarted?: () => void }) => {
      runnerCalls += 1;
      input.onStarted?.();
      return { replyText: options?.text ?? SECRET_TEXT };
    },
    channelStore: { recordActivity: async () => {} } as never,
    actorFor: async () => ({ id: w.id }) as never,
    notify: async (_scope, input) => {
      notified.push(input);
    },
    reopen: (req) => reopenStoppedApproval(database, req, board),
    say: async (line) => {
      notified.push(line);
      return true;
    },
    board,
  });

  const removeAda = () =>
    runAsTenant(w.id, () => groups.removeBots(w.id, channel.id, [ada]));
  const ownerLeaves = () =>
    asPlatform(() =>
      database
        .delete(channelMemberships)
        .where(
          and(
            eq(channelMemberships.channelId, channel.id),
            eq(channelMemberships.userId, w.id),
          ),
        ),
    );
  const softDeleteGroup = () =>
    asPlatform(() =>
      database
        .update(channels)
        .set({ deletedAt: new Date() })
        .where(eq(channels.id, channel.id)),
    );

  const linesAsColleague = () =>
    runAsTenant(colleague.id, () =>
      database
        .select({
          agentId: groupMessages.agentId,
          status: groupMessages.status,
          text: groupMessages.text,
          details: groupMessages.details,
        })
        .from(groupMessages)
        .where(like(groupMessages.id, `${key}:%`)),
    );
  const linesAsPlatform = () =>
    asPlatform(() =>
      database
        .select({
          id: groupMessages.id,
          agentId: groupMessages.agentId,
          status: groupMessages.status,
          text: groupMessages.text,
          details: groupMessages.details,
        })
        .from(groupMessages)
        .where(like(groupMessages.id, `${key}:%`)),
    );
  const privateCount = async () =>
    (
      await asPlatform(() =>
        database
          .select({ messageId: groupMessagePrivate.messageId })
          .from(groupMessagePrivate)
          .where(eq(groupMessagePrivate.messageId, `${key}:${ada}`)),
      )
    ).length;
  const handoffQueueCount = async () =>
    (
      await asPlatform(() =>
        database
          .select({ key: workItems.key })
          .from(workItems)
          .where(
            and(
              eq(workItems.kind, "group.turn"),
              like(workItems.key, `${key}:${ada}>%`),
            ),
          ),
      )
    ).length;
  const cardStates = () =>
    asPlatform(() =>
      database
        .select({ status: tasks.status })
        .from(tasks)
        .where(eq(tasks.tenantId, w.id)),
    );
  const approvalStatus = async () =>
    (
      await asPlatform(() =>
        database
          .select({ status: approvalRequests.status })
          .from(approvalRequests)
          .where(eq(approvalRequests.id, approvalId)),
      )
    )[0]?.status;

  const assertNoPrivateLeak = async (opts?: { allowAnnounce?: boolean }) => {
    const colRows = await linesAsColleague();
    const allRows = await linesAsPlatform();
    expect(JSON.stringify(colRows)).not.toContain("PRIVATE_SECRET_RESULT");
    expect(JSON.stringify(colRows)).not.toContain(SECRET_FILE);
    expect(JSON.stringify(allRows)).not.toContain("PRIVATE_SECRET_RESULT");
    expect(JSON.stringify(allRows)).not.toContain(SECRET_FILE);
    expect(JSON.stringify(activity)).not.toContain("PRIVATE_SECRET_RESULT");
    expect(JSON.stringify(notified)).not.toContain("PRIVATE_SECRET_RESULT");
    expect(JSON.stringify(announced)).not.toContain("PRIVATE_SECRET_RESULT");
    expect(JSON.stringify(announced)).not.toContain(SECRET_FILE);
    expect(
      audit.filter((e) => e.eventType === "agent.handoff_offered"),
    ).toHaveLength(0);
    expect(await handoffQueueCount()).toBe(0);
    if (opts?.allowAnnounce === false) {
      expect(announced).toHaveLength(0);
    }
  };

  return {
    w,
    colleague,
    channel,
    ada,
    grace,
    key,
    groups,
    approvalId,
    activity,
    announced,
    notified,
    audit,
    shareInputs,
    tick: () => asPlatform(tick),
    directContinue: () =>
      runAsTenant(w.id, () =>
        groups.continueWaiting(approvalId, async () => {
          throw new Error("held privateShare must not re-run");
        }),
      ),
    setOnShareCheck: (
      fn: (input: PrivateShareInput) => Promise<void> | void,
      opts?: { allow?: boolean },
    ) => {
      onShareCheck = fn;
      allowAfterHook = opts?.allow === true;
    },
    resetShareInputs: () => {
      shareInputs.length = 0;
    },
    removeAda,
    ownerLeaves,
    softDeleteGroup,
    linesAsColleague,
    linesAsPlatform,
    privateCount,
    handoffQueueCount,
    cardStates,
    approvalStatus,
    assertNoPrivateLeak,
    counts: () => ({ executedCount, runnerCalls }),
  };
}

describe("group privateShare held text and files under removal/deletion", () => {
  beforeAll(() => {
    setUp();
  });

  afterAll(async () => {
    await asPlatform(async () => {
      await database.delete(workItems);
      for (const id of colleagues) {
        await database.delete(users).where(eq(users.id, id));
      }
    });
    await tearDown();
  });

  test("normal release via direct continueWaiting shows text and files, notifies activity, and relays to @Grace", async () => {
    const s = await setupHeldPrivateShare();
    const outcome = await s.directContinue();
    expect(outcome).toEqual({ replyText: SECRET_TEXT });
    const rows = await s.linesAsColleague();
    expect(rows).toMatchObject([{ status: "completed", text: SECRET_TEXT }]);
    expect(JSON.stringify(rows[0]?.details)).toContain(SECRET_FILE);
    expect(await s.privateCount()).toBe(0);
    expect(JSON.stringify(s.activity)).toContain(SECRET_TEXT);
    expect(
      s.audit.filter((e) => e.eventType === "agent.handoff_offered"),
    ).toHaveLength(1);
    expect(await s.handoffQueueCount()).toBe(1);
    expect(await s.cardStates()).toMatchObject([{ status: "awaiting_review" }]);
  }, 30_000);

  test("normal release via resume-sweep approval path shows text and files and relays to @Grace", async () => {
    const s = await setupHeldPrivateShare();
    await s.tick();
    const rows = await s.linesAsColleague();
    expect(rows).toMatchObject([{ status: "completed", text: SECRET_TEXT }]);
    expect(JSON.stringify(rows[0]?.details)).toContain(SECRET_FILE);
    expect(await s.privateCount()).toBe(0);
    expect(JSON.stringify(s.activity)).toContain(SECRET_TEXT);
    expect(
      s.audit.filter((e) => e.eventType === "agent.handoff_offered"),
    ).toHaveLength(1);
    expect(await s.handoffQueueCount()).toBe(1);
    expect(await s.approvalStatus()).toBe("completed");
    expect(s.counts().runnerCalls).toBe(0);
  }, 30_000);

  test("normal release of attachments-only held reply reveals files to colleague", async () => {
    const s = await setupHeldPrivateShare({ text: "", withFiles: true });
    const outcome = await s.directContinue();
    expect(outcome).toEqual({ replyText: "" });
    const rows = await s.linesAsColleague();
    expect(rows).toMatchObject([{ status: "completed", text: "" }]);
    expect(JSON.stringify(rows[0]?.details)).toContain(SECRET_FILE);
    expect(await s.privateCount()).toBe(0);
    expect(s.announced.length).toBeGreaterThanOrEqual(1);
    expect(await s.handoffQueueCount()).toBe(0);
  }, 30_000);

  test("direct continueWaiting after Bot removed refuses held text/files before shareGate", async () => {
    const s = await setupHeldPrivateShare();
    s.resetShareInputs();
    await s.removeAda();
    const outcome = await s.directContinue();
    expect(outcome).toEqual({ replyText: "", stopped: true });
    expect(s.shareInputs).toHaveLength(0);
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
  }, 30_000);

  test("direct continueWaiting after owner left refuses held text/files without calling shareGate", async () => {
    const s = await setupHeldPrivateShare();
    s.resetShareInputs();
    await s.ownerLeaves();
    const outcome = await s.directContinue();
    expect(outcome).toEqual({ replyText: "", stopped: true });
    expect(s.shareInputs).toHaveLength(0);
    await s.assertNoPrivateLeak({ allowAnnounce: false });
  }, 30_000);

  test("direct continueWaiting after group soft-deleted refuses held text/files before shareGate", async () => {
    const s = await setupHeldPrivateShare();
    s.resetShareInputs();
    await s.softDeleteGroup();
    const outcome = await s.directContinue();
    expect(outcome).toEqual({ replyText: "", stopped: true });
    expect(s.shareInputs).toHaveLength(0);
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
  }, 30_000);

  test("direct continueWaiting after Bot removed on attachments-only held reply reveals no files", async () => {
    const s = await setupHeldPrivateShare({ text: "", withFiles: true });
    s.resetShareInputs();
    await s.removeAda();
    const outcome = await s.directContinue();
    expect(outcome).toEqual({ replyText: "", stopped: true });
    expect(s.shareInputs).toHaveLength(0);
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
  }, 30_000);

  test("direct continueWaiting after group soft-deleted on heldFailure reveals neither message nor files", async () => {
    const s = await setupHeldPrivateShare({
      heldFailure: true,
      withFiles: true,
    });
    s.resetShareInputs();
    await s.softDeleteGroup();
    const outcome = await s.directContinue();
    expect(outcome).toEqual({ replyText: "", stopped: true });
    expect(s.shareInputs).toHaveLength(0);
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
  }, 30_000);

  test("resume-sweep before release blocks Bot removal without showing, relaying, or notifying", async () => {
    const s = await setupHeldPrivateShare();
    s.resetShareInputs();
    await s.removeAda();
    await s.tick();
    expect(s.counts()).toEqual({ executedCount: 0, runnerCalls: 0 });
    expect(s.shareInputs).toHaveLength(0);
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);

  test("resume-sweep before release blocks owner leaving without showing, relaying, or notifying", async () => {
    const s = await setupHeldPrivateShare();
    s.resetShareInputs();
    await s.ownerLeaves();
    await s.tick();
    expect(s.counts()).toEqual({ executedCount: 0, runnerCalls: 0 });
    expect(s.shareInputs).toHaveLength(0);
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);

  test("resume-sweep before release blocks group soft-deletion without showing, relaying, or notifying", async () => {
    const s = await setupHeldPrivateShare();
    s.resetShareInputs();
    await s.softDeleteGroup();
    await s.tick();
    expect(s.counts()).toEqual({ executedCount: 0, runnerCalls: 0 });
    expect(s.shareInputs).toHaveLength(0);
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);

  test("direct continueWaiting: Bot removed during async shareGate blocks display, files, activity, and relay", async () => {
    const s = await setupHeldPrivateShare();
    s.setOnShareCheck(async () => {
      await s.removeAda();
    });
    const outcome = await s.directContinue();
    expect(outcome).toEqual({ replyText: "", stopped: true });
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
  }, 30_000);

  test("direct continueWaiting: owner left during async shareGate blocks display, files, activity, and relay", async () => {
    const s = await setupHeldPrivateShare();
    s.setOnShareCheck(async () => {
      await s.ownerLeaves();
    });
    const outcome = await s.directContinue();
    expect(outcome).toEqual({ replyText: "", stopped: true });
    await s.assertNoPrivateLeak({ allowAnnounce: false });
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
  }, 30_000);

  test("direct continueWaiting: group soft-deleted during async shareGate blocks display, files, activity, and relay", async () => {
    const s = await setupHeldPrivateShare();
    s.setOnShareCheck(async () => {
      await s.softDeleteGroup();
    });
    const outcome = await s.directContinue();
    expect(outcome).toEqual({ replyText: "", stopped: true });
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
  }, 30_000);

  test("resume-sweep: Bot removed during async shareGate blocks display, files, activity, notify, and relay", async () => {
    const s = await setupHeldPrivateShare();
    s.setOnShareCheck(async () => {
      await s.removeAda();
    });
    await s.tick();
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);

  test("resume-sweep: owner left during async shareGate closes waiting row cleanly with no leak", async () => {
    const s = await setupHeldPrivateShare();
    s.setOnShareCheck(async () => {
      await s.ownerLeaves();
    });
    await s.tick();
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);

  test("resume-sweep: group soft-deleted during async shareGate blocks display, files, activity, notify, and relay", async () => {
    const s = await setupHeldPrivateShare();
    s.setOnShareCheck(async () => {
      await s.softDeleteGroup();
    });
    await s.tick();
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);

  test("resume-sweep post-run async shareGate: Bot removed while shareGate runs blocks display, activity, notify, and relay", async () => {
    const s = await setupHeldPrivateShare({ toolApprovalFirst: true });
    s.setOnShareCheck(
      async () => {
        await s.removeAda();
      },
      { allow: true },
    );
    await s.tick();
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);

  test("resume-sweep post-run async shareGate: owner left while shareGate runs closes waiting row cleanly with no leak", async () => {
    const s = await setupHeldPrivateShare({ toolApprovalFirst: true });
    s.setOnShareCheck(
      async () => {
        await s.ownerLeaves();
      },
      { allow: true },
    );
    await s.tick();
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);

  test("resume-sweep post-run async shareGate: group soft-deleted while shareGate runs blocks display, activity, notify, and relay", async () => {
    const s = await setupHeldPrivateShare({ toolApprovalFirst: true });
    s.setOnShareCheck(
      async () => {
        await s.softDeleteGroup();
      },
      { allow: true },
    );
    await s.tick();
    await s.assertNoPrivateLeak();
    expect(await s.linesAsPlatform()).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);
});
