import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Message } from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import {
  type ApprovalContinuation,
  withApprovalContext,
} from "../src/approvals/types";
import { createAuditStore, recordAuditEvent } from "../src/audit";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { computerActionIdentity } from "../src/computer/action-identity";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDatabase } from "../src/db/client";
import { intelligenceChannelMappings, threads, users } from "../src/db/schema";
import {
  createDeviceChannel,
  type DispatchTarget,
} from "../src/devices/channel";
import { createDeviceQueue } from "../src/devices/queue";
import {
  createQueuedResultNotices,
  createThreadResultPoster,
  queuedResultText,
} from "../src/devices/queued-results";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { runAsTenant } from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * A colleague uses somebody's public employee, and what it asked of that person's computer waits for it to
 * come back. Behind that employee there is one person, so a reason that names an account names theirs.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createDeviceQueue(database);
const runner = new PostgresAgentRunner(database);
const results = createQueuedResultNotices({
  queue,
  post: createThreadResultPoster({ database, runner }),
});
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const conversations = createChannelStore(
  database,
  profiles,
  createThreadIdentity("test-deployment"),
);
const suite = randomUUID().slice(0, 8);
afterAll(async () => {
  await database.$client.end({ timeout: 5 });
});

test("the owner's whole account is disabled and restored: the colleague is not told that an account was disabled", async () => {
  const owner = `notice-owner-${suite}`;
  const mate = `notice-mate-${suite}`;
  for (const id of [owner, mate])
    await runAsTenant(id, () =>
      database
        .insert(users)
        .values({ id, email: `${id}@example.test`, name: id }),
    );
  const bot = await runAsTenant(owner, () =>
    profiles.create({ id: owner, role: "admin" } as never, {
      name: "小白",
      title: "助手",
      roleDescription: "做事",
      visibility: "public",
    }),
  );
  // The colleague's own direct conversation with that employee.
  const threadId = await runAsTenant(mate, async () => {
    const channel = await conversations.direct(
      { id: mate, role: "user" as const },
      bot.id,
    );
    const [mapped] = await database
      .select({ threadId: intelligenceChannelMappings.threadId })
      .from(intelligenceChannelMappings)
      .where(eq(intelligenceChannelMappings.channelId, channel.id));
    if (!mapped) throw new Error("no thread");
    await database
      .insert(threads)
      .values({ id: mapped.threadId, agentId: bot.id, messagesSnapshot: [] })
      .onConflictDoNothing();
    return mapped.threadId;
  });
  const target: DispatchTarget = { tenantId: owner, deviceId: "laptop" };
  const channel = createDeviceChannel({ queue });
  const gateway = createComputerGateway({
    provider: {
      name: "unused",
      isolation: "per-person",
      locate: async () => {
        throw new Error("never located");
      },
      status: async (seat) => ({ botId: seat.botId, state: "ready" }),
      list: async () => [],
      stop: async () => ({ wasRunning: false }),
      reset: async () => ({ cleared: false }),
    },
    transport: createRunnerTransport(channel),
    resolveDevice: async () => target,
    auditStore: { insert: async () => undefined },
    policy: () => ({ mode: "enforce", allow: ["true"], deny: [] }),
  });
  const toolCallId = randomUUID();
  const context: ApprovalContinuation = {
    runId: randomUUID(),
    threadId,
    toolCallId,
    toolName: "computer_run_command",
    args: { command: "echo asked" },
    messages: [],
    state: {},
    context: [],
    forwardedProps: {},
  };
  await runAsTenant(mate, () =>
    withApprovalContext(context, () =>
      computerActionIdentity.run(toolCallId, () =>
        gateway.runCommand(
          personSeat(mate, bot.id),
          { id: mate, userId: mate },
          { command: "echo asked" },
        ),
      ),
    ),
  );
  expect(await queue.pending(target)).toBe(1);

  await suspendTenant(database, owner, { id: "boss" });
  // What the administrator's route writes beside it (`wasRemoval`, tenant/bans.ts).
  await runAsTenant("platform", () =>
    recordAuditEvent(createAuditStore(database), {
      eventType: "platform.tenant_suspended",
      targetType: "person",
      targetId: owner,
      initiator: { kind: "person" },
      payload: {},
    } as never),
  );
  await restoreTenant(database, owner);
  // As index.ts does once the owner's computer is back (`afterFlush`).
  await results.announce(target);

  const told = await runAsTenant(mate, async () => {
    await runner.hydrate();
    return runner
      .getThreadMessages(threadId)
      .filter((message: Message) => message.role === "assistant")
      .map((message) => String(message.content));
  });
  expect(told).toEqual([
    "之前排队的命令 `echo asked`还没发给电脑，这位员工就停下来了，已经作废，没有执行。需要的话可以让我重新发起。",
  ]);
}, 60_000);

test.each([{ voided: true as const }, { accountCut: true }])(
  "why it was given up, %j: the computer's person reads it, a colleague reads only that it was not done",
  (why) => {
    const notice = {
      key: "asked",
      action: "exec",
      payload: { command: "echo asked" },
      origin: { actorId: "mate", botId: "bot", threadId: "thread" },
      receipt: { state: "failed" },
      ...why,
    } as never;
    expect(queuedResultText(notice)).toContain("账号");
    const told = queuedResultText(notice, true);
    expect(told).toContain("没有执行");
    expect(told).not.toContain("账号");
  },
);
