import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Message } from "@ag-ui/client";
import { and, eq } from "drizzle-orm";
import { createBotLifecycleStore } from "../src/agents/lifecycle";
import {
  type ApprovalContinuation,
  withApprovalContext,
} from "../src/approvals/types";
import { computerActionIdentity } from "../src/computer/action-identity";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDatabase } from "../src/db/client";
import {
  agents,
  channels,
  groupBotThreads,
  tasks,
  threadRuns,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import {
  createDeviceChannel,
  type DispatchTarget,
} from "../src/devices/channel";
import {
  createDeviceQueue,
  dropWaitingActions,
  giveUpWaiting,
  notDone,
  runnerQueueKind,
} from "../src/devices/queue";
import {
  createQueuedResultNotices,
  createThreadResultPoster,
  queuedResultRunId,
  queuedResultText,
} from "../src/devices/queued-results";
import { createDeviceStore } from "../src/devices/store";
import { configureConsentGate } from "../src/legal/gate";
import { createDelivery } from "../src/tasks/delivery";
import { runAsTenant } from "../src/tenant/context";
import { withWorkSignIn } from "../src/tenant/sign-in-frame";
import { toldIn } from "../src/threads/called-off";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * A command a Bot queued for the person's away machine runs when the machine reconnects, and its
 * outcome is then told — once — in the conversation that asked for it, by that Bot.
 *
 * The real gateway, runner transport, device channel and queue carry the action; the real thread
 * runner (the one a person's chat turn runs through) writes the message, and PostgreSQL is where it
 * is read back from, in the owner's tenant frame and in another tenant's.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createDeviceQueue(database);
const runner = new PostgresAgentRunner(database);
const suite = randomUUID().slice(0, 8);
const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function poll(check: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await settle(20);
  }
  throw new Error("The condition was not met in time.");
}

afterAll(async () => {
  await database.$client.end({ timeout: 5 });
});

/** One person, their Bot, and one conversation with that Bot holding a question and an answer. */
async function conversation(name: string) {
  const tenant = `qres-${name}-${suite}`;
  const botId = `qres-${name}-bot-${suite}`;
  const threadId = `qres-${name}-thread-${suite}`;
  await runAsTenant(tenant, async () => {
    await database.insert(threads).values({
      id: threadId,
      tenantId: tenant,
      agentId: botId,
      messagesSnapshot: [
        { id: `${threadId}-u1`, role: "user", content: "帮我跑一下测试" },
        {
          id: `${threadId}-a1`,
          role: "assistant",
          content: "你的电脑现在不在线，命令已排队。",
        },
      ],
    });
    await database.insert(threadRuns).values({
      id: `${threadId}-run-1`,
      tenantId: tenant,
      threadId,
      agentId: botId,
      eventCount: 0,
    });
  });
  return { tenant, botId, threadId };
}

/** The conversation as its owner's next turn would read it: the runner's store, in their frame. */
function messagesOf(tenant: string, threadId: string): Promise<Message[]> {
  return runAsTenant(tenant, async () => {
    await runner.hydrate();
    return runner.getThreadMessages(threadId);
  });
}

const notices = (messages: Message[]) =>
  messages.filter(
    (message) =>
      message.role === "assistant" &&
      typeof message.content === "string" &&
      message.content.startsWith("之前排队的"),
  );

/** A machine whose runner answers every action with `answer`, the way the real socket settles it. */
function machine(
  channel: ReturnType<typeof createDeviceChannel>,
  target: DispatchTarget,
  answer: Record<string, unknown>,
) {
  const frames: Record<string, unknown>[] = [];
  return {
    frames,
    attach: () =>
      channel.attach(target, {
        send(raw) {
          const frame = JSON.parse(raw) as Record<string, unknown>;
          frames.push(frame);
          if (frame.type !== "action") return;
          queueMicrotask(() =>
            channel.settle(target, { id: frame.id, ...answer }),
          );
        },
      }),
  };
}

/** A device-mode gateway whose coworker's machine is `target`, governed with no approval gate. */
function gatewayFor(
  channel: ReturnType<typeof createDeviceChannel>,
  target: DispatchTarget,
) {
  return createComputerGateway({
    provider: {
      name: "unused",
      isolation: "per-person",
      locate: async () => {
        throw new Error(
          "A paired machine is never located through the provider.",
        );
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
}

/** The Bot's `computer_run_command`, from inside its run in `threadId`, as the tool middleware calls it. */
function runCommand(
  gateway: ReturnType<typeof gatewayFor>,
  input: { tenant: string; botId: string; threadId: string },
  command: string,
) {
  const toolCallId = `${input.botId}-call-${randomUUID()}`;
  const context: ApprovalContinuation = {
    runId: `${input.threadId}-run-2`,
    threadId: input.threadId,
    toolCallId,
    toolName: "computer_run_command",
    args: { command },
    messages: [],
    state: {},
    context: [],
    forwardedProps: {},
  };
  return runAsTenant(input.tenant, () =>
    withApprovalContext(context, () =>
      computerActionIdentity.run(toolCallId, () =>
        gateway.runCommand(
          personSeat(input.tenant, input.botId),
          { id: input.tenant, userId: input.tenant },
          { command },
        ),
      ),
    ),
  );
}

function noticeOf(target: DispatchTarget) {
  return runAsTenant(target.tenantId, async () =>
    (
      await database
        .select({ key: workItems.key, payload: workItems.payload })
        .from(workItems)
        .where(
          and(
            eq(workItems.tenantId, target.tenantId),
            eq(workItems.kind, runnerQueueKind(target)),
          ),
        )
    ).map((row) => ({
      key: row.key.slice(`${runnerQueueKind(target)}:`.length),
      notice: (row.payload as Record<string, unknown>).notice as
        | { state?: string }
        | undefined,
      origin: (row.payload as Record<string, unknown>).origin,
    })),
  );
}

function deployment() {
  const results = createQueuedResultNotices({
    queue,
    post: createThreadResultPoster({ database, runner }),
  });
  const channel = createDeviceChannel({
    queue,
    afterFlush: (target) => results.announce(target),
  });
  return { channel, results };
}

test("a command queued for an away machine reports its result into the conversation that asked, once", async () => {
  const asked = await conversation("done");
  const target = { tenantId: asked.tenant, deviceId: "laptop" };
  const { channel, results } = deployment();
  const gateway = gatewayFor(channel, target);

  const queued = await runCommand(gateway, asked, "npm test");
  expect(queued).toMatchObject({ queued: true });
  expect(notices(await messagesOf(asked.tenant, asked.threadId))).toEqual([]);

  const laptop = machine(channel, target, {
    ok: true,
    output: {
      command: "npm test",
      exitCode: 3,
      stdout: "12 passed\nAPI_TOKEN=abc123verysecretvalue",
      stderr: "1 failed: login.test.ts",
      truncated: false,
      timedOut: false,
      elapsedMs: 900,
    },
  });
  laptop.attach();

  await poll(
    async () =>
      notices(await messagesOf(asked.tenant, asked.threadId)).length > 0,
  );
  const said = notices(await messagesOf(asked.tenant, asked.threadId));
  expect(said).toHaveLength(1);
  const text = String(said[0]?.content);
  expect(text).toContain("npm test");
  expect(text).toContain("退出码 3");
  expect(text).toContain("12 passed");
  expect(text).toContain("1 failed: login.test.ts");
  expect(text).toContain("[REDACTED]");
  expect(text).not.toContain("abc123verysecretvalue");
  // The action ran once, on reconnect, and nothing was sent again to say so.
  expect(laptop.frames.filter((frame) => frame.type === "action")).toHaveLength(
    1,
  );

  await poll(
    async () => (await noticeOf(target))[0]?.notice?.state === "posted",
  );
  const [row] = await noticeOf(target);
  expect(row?.origin).toMatchObject({
    botId: asked.botId,
    actorId: asked.tenant,
    threadId: asked.threadId,
  });
  expect(row?.notice?.state).toBe("posted");
  // On record in PostgreSQL as a run of that Bot in that thread, not only in this process's memory.
  const runId = queuedResultRunId(target, row?.key ?? "");
  await poll(async () =>
    runAsTenant(asked.tenant, async () => {
      const [run] = await database
        .select({ threadId: threadRuns.threadId, agentId: threadRuns.agentId })
        .from(threadRuns)
        .where(eq(threadRuns.id, runId));
      return run?.threadId === asked.threadId && run.agentId === asked.botId;
    }),
  );
  await poll(async () =>
    runAsTenant(asked.tenant, async () => {
      const [stored] = await database
        .select({ messages: threads.messagesSnapshot })
        .from(threads)
        .where(eq(threads.id, asked.threadId));
      return notices((stored?.messages ?? []) as Message[]).length === 1;
    }),
  );

  // A second flush, a fresh reconnect and two replicas racing all find nothing left to tell.
  await channel.flush(target);
  const second = machine(createDeviceChannel({ queue }), target, { ok: true });
  second.attach();
  const replicas = await Promise.all([
    results.announce(target),
    deployment().results.announce(target),
  ]);
  expect(replicas).toEqual([0, 0]);
  await settle(100);
  expect(notices(await messagesOf(asked.tenant, asked.threadId))).toHaveLength(
    1,
  );
  expect(second.frames.filter((frame) => frame.type === "action")).toEqual([]);
});

test("a command queued before new terms stays queued until its person agrees, then runs once", async () => {
  const asked = await conversation("terms");
  const target = { tenantId: asked.tenant, deviceId: "laptop" };
  const { channel } = deployment();
  const queued = await runCommand(
    gatewayFor(channel, target),
    asked,
    "npm test",
  );
  expect(queued).toMatchObject({ queued: true });
  let agreed = false;
  configureConsentGate({
    version: `queued-${suite}`,
    contentDigest: "",
    due: async () => !agreed,
  });
  try {
    const laptop = machine(channel, target, {
      ok: true,
      output: { command: "npm test", exitCode: 0, stdout: "", stderr: "" },
    });
    const ran = () =>
      laptop.frames.filter((frame) => frame.type === "action").length;
    laptop.attach();
    await settle(100);
    expect(await channel.flush(target)).toBe(0);
    expect(ran()).toBe(0);
    agreed = true;
    // What its next heartbeat does.
    expect(await channel.flush(target)).toBe(1);
    expect(ran()).toBe(1);
  } finally {
    configureConsentGate(undefined);
  }
});

test("what was asked for in a group and is given up is said there in one line, which names nothing; what was carried out is not", async () => {
  const asked = await conversation("group");
  const target = { tenantId: asked.tenant, deviceId: "laptop" };
  const group = `qres-group-${suite}`;
  await runAsTenant(asked.tenant, async () => {
    await database
      .insert(users)
      .values({ id: asked.tenant, email: `${asked.tenant}@example.test` });
    await database
      .insert(channels)
      .values({ id: group, name: "大家的群", description: "" });
    await database.insert(groupBotThreads).values({
      ownerUserId: asked.tenant,
      channelId: group,
      agentId: asked.botId,
      threadId: asked.threadId,
    });
  });
  const lines: Parameters<
    NonNullable<Parameters<typeof createQueuedResultNotices>[0]["sayInGroup"]>
  >[0][] = [];
  const results = createQueuedResultNotices({
    queue,
    post: createThreadResultPoster({ database, runner }),
    toldIn: (tenantId, threadId) =>
      runAsTenant(tenantId, () => toldIn(database, tenantId, threadId)),
    sayInGroup: async (line) => lines.push(line),
  });
  const channel = createDeviceChannel({
    queue,
    afterFlush: (computer) => results.announce(computer),
  });
  const gateway = gatewayFor(channel, target);
  const inGroup = () => new Map(lines.map((line) => [line.id, line]));
  const stop = () =>
    runAsTenant(asked.tenant, () =>
      database.transaction((transaction) =>
        giveUpWaiting(transaction, asked.tenant, { threadId: asked.threadId }),
      ),
    );
  // Each step asked for in a turn of its own, so that stopping one leaves the next alone.
  await runCommand(gateway, asked, "cat /home/feng/secret.txt");
  await runCommand(gateway, asked, "echo second");
  expect(await stop()).toEqual([target]);
  await results.announce(target);
  expect([...inGroup().values()]).toEqual([
    {
      tenantId: asked.tenant,
      threadId: asked.threadId,
      agentId: asked.botId,
      id: expect.any(String),
      text: "刚才说要等电脑连上再做的事已经作废，没有执行。还需要的话，请在这里再说一次。",
    },
  ]);
  await settle(5);
  await runCommand(gateway, asked, "echo third");
  expect(await stop()).toEqual([target]);
  await results.announce(target);
  // Another press is another line.
  expect(inGroup().size).toBe(2);
  await settle(5);
  await runCommand(gateway, asked, "echo done");
  machine(channel, target, {
    ok: true,
    output: { exitCode: 0, stdout: "only for its owner", stderr: "" },
  }).attach();
  await poll(
    async () =>
      notices(await messagesOf(asked.tenant, asked.threadId)).length === 4,
  );
  expect(inGroup().size).toBe(2);
});

test("two replicas told at once post the result once", async () => {
  const asked = await conversation("race");
  const target = { tenantId: asked.tenant, deviceId: "laptop" };
  // The machine drains on a channel that tells nobody, so the race below is the only telling.
  const quiet = createDeviceChannel({ queue });
  await runCommand(gatewayFor(quiet, target), asked, "ls");
  machine(quiet, target, {
    ok: true,
    output: { exitCode: 0, stdout: "a.txt", stderr: "" },
  }).attach();
  await poll(async () => (await queue.pending(target)) === 0);
  await poll(async () =>
    runAsTenant(asked.tenant, async () => {
      const [receipt] = await noticeOf(target);
      return (
        (await queue.receipt(target, receipt?.key ?? ""))?.state === "completed"
      );
    }),
  );

  const posted = await Promise.all([
    deployment().results.announce(target),
    deployment().results.announce(target),
    deployment().results.announce(target),
  ]);
  expect(posted.reduce((sum, value) => sum + value, 0)).toBe(1);
  const said = notices(await messagesOf(asked.tenant, asked.threadId));
  expect(said).toHaveLength(1);
  expect(String(said[0]?.content)).toContain("退出码 0");
  expect(String(said[0]?.content)).toContain("a.txt");
});

test("an outcome the machine never confirmed is reported as unknown, and the device as paused", async () => {
  const asked = await conversation("unknown");
  const target = { tenantId: asked.tenant, deviceId: "laptop" };
  const { channel } = deployment();
  await runCommand(gatewayFor(channel, target), asked, "rm -f build.log");
  machine(channel, target, {
    ok: false,
    error: "the folder is on an unmounted drive",
  }).attach();

  await poll(
    async () =>
      notices(await messagesOf(asked.tenant, asked.threadId)).length > 0,
  );
  const said = notices(await messagesOf(asked.tenant, asked.threadId));
  expect(said).toHaveLength(1);
  expect(String(said[0]?.content)).toContain("没有收到确认结果");
  expect(String(said[0]?.content)).toContain("暂停");
  expect(
    (await queue.receipt(target, (await noticeOf(target))[0]?.key ?? ""))
      ?.state,
  ).toBe("unknown");
});

test("a refused action and a non-command action read as what they are", () => {
  const origin = { botId: "b", actorId: "p", threadId: "t" };
  expect(
    queuedResultText({
      key: "k",
      action: "exec",
      payload: { command: "deploy --token=hunter2hunter2" },
      origin,
      receipt: { state: "failed" },
    }),
  ).toBe(
    "之前排队的命令 `deploy --token=[REDACTED]`被设备拒绝，没有执行。需要的话可以让我重新发起。",
  );
  expect(
    queuedResultText({
      key: "k",
      action: "files.write",
      payload: { path: "notes.md", contents: "secret body" },
      origin,
      receipt: { state: "completed", output: { bytes: 11 } },
    }),
  ).toBe(
    "之前排队的操作（files.write，`notes.md`）已在设备重新连上后执行完成。",
  );
  const long = queuedResultText({
    key: "k",
    action: "exec",
    payload: { command: "cat big.log" },
    origin,
    receipt: {
      state: "completed",
      output: {
        exitCode: 0,
        stdout: `${"x".repeat(5000)}\`\`\`end`,
        stderr: "",
      },
    },
  });
  expect(long).toContain("（已截断）");
  expect(long.length).toBeLessThan(2000);
  expect(long.split("```")).toHaveLength(3);
});

test("a removed computer never carries out what waited for it, and the conversation is told so at once", async () => {
  const asked = await conversation("removed");
  const target = { tenantId: asked.tenant, deviceId: "laptop" };
  await runAsTenant(asked.tenant, () =>
    database.insert(users).values({
      id: asked.tenant,
      email: `${asked.tenant}@example.test`,
      name: "Owner",
    }),
  );
  const { channel, results } = deployment();
  const announced: Promise<number>[] = [];
  const store = createDeviceStore(database, {
    onRevoked: (revoked) => {
      channel.revoke(revoked);
      announced.push(results.announce(revoked));
    },
    onRemoved: async (removed) => {
      channel.revoke(removed);
      announced.push(results.announce(removed));
    },
  });
  const pair = async () => {
    const { code } = await store.mintPairCode(asked.tenant, asked.tenant);
    const paired = await store.redeemPairCode({
      code,
      deviceId: target.deviceId,
      name: "旧电脑",
      platform: "win32",
    });
    if (!paired) throw new Error("The computer was not paired.");
    return paired.device.id;
  };
  const gateway = gatewayFor(channel, target);

  // Paired again without being removed: it is the same computer, and what waits for it still counts.
  await pair();
  await runCommand(gateway, asked, "echo kept");
  const id = await pair();
  expect(await queue.pending(target)).toBe(1);

  // Somebody else's press removes nothing and gives up nothing.
  expect(await store.remove("somebody-else", id)).toBe(false);
  expect(await queue.pending(target)).toBe(1);

  expect(await store.remove(asked.tenant, id)).toBe(true);
  expect(await queue.pending(target)).toBe(0);
  await Promise.all(announced);
  const said = notices(await messagesOf(asked.tenant, asked.threadId));
  expect(said).toHaveLength(1);
  expect(String(said[0]?.content)).toContain("echo kept");
  expect(String(said[0]?.content)).toContain(
    "电脑就被移除、换了账号或换了服务器地址",
  );
  expect(String(said[0]?.content)).toContain("没有执行");

  // Asked for in the same moment, and so written down after the removal: nothing on this server did
  // that before, but an older one left such rows behind.
  await runCommand(gateway, asked, "echo late");
  expect(await queue.pending(target)).toBe(1);
  await pair();
  const back = machine(channel, target, { ok: true, output: {} });
  back.attach();
  await channel.flush(target);
  await settle(100);
  expect(back.frames.filter((frame) => frame.type === "action")).toEqual([]);
  expect(await queue.pending(target)).toBe(0);
  // Nothing about it is uncertain, so the computer takes new work.
  expect(await queue.uncertain(target)).toBe(0);
});

test("a computer that became somebody else's never carries out what the one before asked of it", async () => {
  const asked = await conversation("handed-on");
  const target = { tenantId: asked.tenant, deviceId: "shared-laptop" };
  await runAsTenant(asked.tenant, () =>
    database.insert(users).values({
      id: asked.tenant,
      email: `${asked.tenant}@example.test`,
      name: "Owner",
    }),
  );
  const { channel, results } = deployment();
  const announced: Promise<number>[] = [];
  const store = createDeviceStore(database, {
    onRevoked: (revoked) => {
      channel.revoke(revoked);
      announced.push(results.announce(revoked));
    },
    onRemoved: async (removed) => {
      channel.revoke(removed);
      announced.push(results.announce(removed));
    },
  });
  const pairedBy = async (person: string) => {
    const { code } = await store.mintPairCode(asked.tenant, person);
    const paired = await store.redeemPairCode({
      code,
      deviceId: target.deviceId,
      name: "共用电脑",
      platform: "win32",
    });
    if (!paired) throw new Error("The computer was not paired.");
  };

  await pairedBy("person-a");
  await runCommand(gatewayFor(channel, target), asked, "echo for-a");
  expect(await queue.pending(target)).toBe(1);

  await pairedBy("person-b");
  expect(await queue.pending(target)).toBe(0);
  await Promise.all(announced);
  const said = notices(await messagesOf(asked.tenant, asked.threadId));
  expect(said).toHaveLength(1);
  expect(String(said[0]?.content)).toContain("没有执行");

  const now = machine(channel, target, { ok: true, output: {} });
  now.attach();
  await channel.flush(target);
  await settle(100);
  expect(now.frames.filter((frame) => frame.type === "action")).toEqual([]);

  // Nor when the first one is back: it was given up, and said so.
  await pairedBy("person-a");
  await channel.flush(target);
  await settle(100);
  expect(now.frames.filter((frame) => frame.type === "action")).toEqual([]);
  expect(await queue.uncertain(target)).toBe(0);
});

test("a computer that was another tenant's for a while does not carry out, when it is back, what waited meanwhile", async () => {
  const asked = await conversation("back-again");
  const other = await conversation("in-between");
  const target = { tenantId: asked.tenant, deviceId: "lent-laptop" };
  await runAsTenant("platform", () =>
    database.insert(users).values(
      [asked.tenant, other.tenant].map((id) => ({
        id,
        email: `${id}@example.test`,
        name: "Owner",
      })),
    ),
  );
  const { channel, results } = deployment();
  const announced: Promise<number>[] = [];
  const store = createDeviceStore(database, {
    onRevoked: (revoked) => {
      channel.revoke(revoked);
      announced.push(results.announce(revoked));
    },
    onRemoved: async (removed) => {
      channel.revoke(removed);
      announced.push(results.announce(removed));
    },
  });
  const pairedBy = async (person: string, openAccount?: string | null) => {
    const { code } = await store.mintPairCode(person, person);
    const paired = await store.redeemPairCode({
      code,
      deviceId: target.deviceId,
      name: "借出去的电脑",
      platform: "win32",
      openAccount,
    });
    if (!paired) throw new Error("The computer was not paired.");
    return paired.account;
  };

  const account = await pairedBy(asked.tenant);
  await runCommand(gatewayFor(channel, target), asked, "echo before");
  // The same person pairs it again, with nobody in between: what waits goes on waiting.
  await pairedBy(asked.tenant);
  await pairedBy(asked.tenant, account);
  expect(await queue.pending(target)).toBe(1);

  await pairedBy(other.tenant);
  await pairedBy(asked.tenant);
  expect(await queue.pending(target)).toBe(0);
  await Promise.all(announced);
  const said = notices(await messagesOf(asked.tenant, asked.threadId));
  expect(said).toHaveLength(1);
  expect(String(said[0]?.content)).toContain("换了账号");

  // Lent to somebody on another server, which only the computer itself can say.
  await runCommand(gatewayFor(channel, target), asked, "echo again");
  expect(await queue.pending(target)).toBe(1);
  await pairedBy(asked.tenant, null);
  expect(await queue.pending(target)).toBe(0);

  const now = machine(channel, target, { ok: true, output: {} });
  now.attach();
  await channel.flush(target);
  await settle(100);
  expect(now.frames.filter((frame) => frame.type === "action")).toEqual([]);
});

test("another tenant never sees the result, and a conversation that is not the asker's is never written", async () => {
  const asked = await conversation("owner");
  const other = await conversation("other");
  const target = { tenantId: asked.tenant, deviceId: "laptop" };
  const { channel } = deployment();
  await runCommand(gatewayFor(channel, target), asked, "whoami");
  /*
   * And one whose origin names the OTHER tenant's conversation, as a forged or confused thread id
   * would: it must not land there, or anywhere.
   */
  await runCommand(
    gatewayFor(channel, target),
    { ...asked, threadId: other.threadId },
    "hostname",
  );
  machine(channel, target, {
    ok: true,
    output: { exitCode: 0, stdout: "owner-only-output", stderr: "" },
  }).attach();
  await poll(async () => {
    const rows = await noticeOf(target);
    return (
      rows.length === 2 &&
      rows.every((row) =>
        ["posted", "skipped"].includes(String(row.notice?.state)),
      )
    );
  });
  const rows = await noticeOf(target);
  expect(rows.map((row) => row.notice?.state).sort()).toEqual([
    "posted",
    "skipped",
  ]);
  expect(notices(await messagesOf(asked.tenant, asked.threadId))).toHaveLength(
    1,
  );

  // The other tenant: its own conversation is untouched, and the owner's reads as nothing at all.
  expect(notices(await messagesOf(other.tenant, other.threadId))).toEqual([]);
  expect(await messagesOf(other.tenant, asked.threadId)).toEqual([]);
  const visible = await runAsTenant(other.tenant, () =>
    database
      .select({ id: threadRuns.id })
      .from(threadRuns)
      .where(eq(threadRuns.threadId, asked.threadId)),
  );
  expect(visible).toEqual([]);
  // Its own device of the same name has nothing owed to it.
  expect(
    await queue.claimNotices(
      { tenantId: other.tenant, deviceId: "laptop" },
      randomUUID(),
    ),
  ).toEqual([]);
});

test("a conversation that is mid-run is not interrupted: the result waits and is posted after", async () => {
  const asked = await conversation("busy");
  const target = { tenantId: asked.tenant, deviceId: "laptop" };
  const quiet = createDeviceChannel({ queue });
  await runCommand(gatewayFor(quiet, target), asked, "date");
  machine(quiet, target, {
    ok: true,
    output: { exitCode: 0, stdout: "Fri", stderr: "" },
  }).attach();
  await poll(async () => (await queue.pending(target)) === 0);

  const real = createThreadResultPoster({ database, runner });
  let busy = true;
  const results = createQueuedResultNotices({
    queue,
    retryMs: 30,
    post: async (input) => (busy ? "busy" : real(input)),
  });
  expect(await results.announce(target)).toBe(0);
  // Handed back, not spent: the next telling can take it.
  expect((await noticeOf(target))[0]?.notice).toBeUndefined();
  busy = false;
  await poll(
    async () =>
      notices(await messagesOf(asked.tenant, asked.threadId)).length === 1,
  );
  await settle(100);
  expect(notices(await messagesOf(asked.tenant, asked.threadId))).toHaveLength(
    1,
  );
  expect((await noticeOf(target))[0]?.notice?.state).toBe("posted");
});

test("a turn that starts just as a result is told is not stopped for it: the result is told after it", async () => {
  const asked = await conversation("slips-in");
  const post = createThreadResultPoster({ database, runner });
  // Held as anything else the server starts holds it: taken after the poster looked, or before.
  const held = await runAsTenant(asked.tenant, () =>
    runner.hold({
      threadId: asked.threadId,
      runId: `${asked.threadId}-other`,
      agentId: asked.botId,
    }),
  );
  const input = {
    tenantId: asked.tenant,
    origin: { botId: asked.botId, threadId: asked.threadId },
    text: "之前排队的命令已经执行。",
    runId: `${asked.threadId}-told`,
  } as unknown as Parameters<typeof post>[0];
  expect(await post(input)).toBe("busy");
  expect(notices(await messagesOf(asked.tenant, asked.threadId))).toEqual([]);
  await runAsTenant(asked.tenant, () => held.release());
  expect(await post(input)).toBe("posted");
  await whenRunPersisted(input.runId);
  expect(notices(await messagesOf(asked.tenant, asked.threadId))).toHaveLength(
    1,
  );
});

test("熊宝账号断开时还等着电脑上线的命令作废：一连上也不执行，对话里说明；凭原来的登录要做的照做", async () => {
  const { tenant, botId, threadId } = await conversation("cut");
  const other = await conversation("cut-other");
  const target = { tenantId: tenant, deviceId: `qres-cut-${suite}` };
  const theirs = { tenantId: other.tenant, deviceId: `qres-cut-o-${suite}` };
  const { channel } = deployment();
  const gateway = gatewayFor(channel, target);
  const here = { tenant, botId, threadId };
  await withWorkSignIn(tenant, "xiongbao", () =>
    runCommand(gateway, here, "echo by-account"),
  );
  await runCommand(gateway, here, "echo nobody-knows");
  await withWorkSignIn(tenant, "own", () =>
    runCommand(gateway, here, "echo by-email"),
  );
  await runCommand(gatewayFor(channel, theirs), other, "echo someone-else");

  await runAsTenant(tenant, () =>
    database.transaction((transaction) =>
      dropWaitingActions(transaction, tenant, { keepOwn: true }),
    ),
  );
  const answer = { ok: true, result: { exitCode: 0, stdout: "做了" } };
  const mine = machine(channel, target, answer);
  const others = machine(channel, theirs, answer);
  mine.attach();
  others.attach();
  await poll(
    async () => notices(await messagesOf(tenant, threadId)).length === 3,
  );
  await poll(
    async () =>
      notices(await messagesOf(other.tenant, other.threadId)).length === 1,
  );
  const sent = (frames: Record<string, unknown>[]) =>
    frames
      .filter(({ type }) => type === "action")
      .map(({ payload }) => (payload as { command?: string }).command);
  expect(sent(mine.frames)).toEqual(["echo by-email"]);
  expect(sent(others.frames)).toEqual(["echo someone-else"]);
  const said = notices(await messagesOf(tenant, threadId)).map(({ content }) =>
    String(content),
  );
  for (const command of ["echo by-account", "echo nobody-knows"])
    expect(said).toContain(
      `之前排队的命令 \`${command}\`还没发给电脑，熊宝账号就停用或注销了，已经作废，没有执行。需要的话可以让我重新发起。`,
    );
  // 再连一次也不会补上。
  mine.attach();
  await settle(200);
  expect(sent(mine.frames)).toEqual(["echo by-email"]);
});

test("断开和电脑刚连上撞在一起：要么作废，要么照常执行一次，不会作废了还执行", async () => {
  for (let round = 0; round < 6; round += 1) {
    const { tenant, botId, threadId } = await conversation(`race-${round}`);
    const target = {
      tenantId: tenant,
      deviceId: `qres-race-${round}-${suite}`,
    };
    const { channel } = deployment();
    await runCommand(
      gatewayFor(channel, target),
      { tenant, botId, threadId },
      "echo once",
    );
    const mine = machine(channel, target, {
      ok: true,
      result: { exitCode: 0 },
    });
    const cut = () =>
      runAsTenant(tenant, () =>
        database.transaction((transaction) =>
          dropWaitingActions(transaction, tenant, { keepOwn: true }),
        ),
      );
    if (round % 2) {
      mine.attach();
      await cut();
    } else {
      const cutting = cut();
      mine.attach();
      await cutting;
    }
    await poll(
      async () => notices(await messagesOf(tenant, threadId)).length === 1,
    );
    const [said] = notices(await messagesOf(tenant, threadId));
    expect(mine.frames.filter(({ type }) => type === "action")).toHaveLength(
      String(said?.content).includes("已经作废") ? 0 : 1,
    );
  }
});

/** The account and the employee behind a conversation, for what refers to them. */
async function onRecord({ tenant, botId }: { tenant: string; botId: string }) {
  await runAsTenant(tenant, async () => {
    await database.insert(users).values({
      id: tenant,
      email: `${tenant}@example.test`,
      name: "Owner",
    });
    await database
      .insert(agents)
      .values({ id: botId, name: "员工", type: "built_in", configuration: {} });
  });
}

/** The commands this computer was sent, in order. */
const commandsSent = (frames: Record<string, unknown>[]) =>
  frames
    .filter(({ type }) => type === "action")
    .map(({ payload }) => (payload as { command?: string }).command);
const DONE = { ok: true, output: { exitCode: 0, stdout: "做了" } };
const saidIn = async (tenant: string, threadId: string) =>
  notices(await messagesOf(tenant, threadId)).map(({ content }) =>
    String(content),
  );
const voided = (command: string, why: string) =>
  `之前排队的命令 \`${command}\`还没发给电脑，${why}，已经作废，没有执行。需要的话可以让我重新发起。`;

test("暂停员工：等电脑的命令当场作废并说明，恢复以后电脑上线也不执行；别的员工、别人的照做", async () => {
  const asked = await conversation("paused");
  await onRecord(asked);
  const colleague = {
    tenant: asked.tenant,
    botId: `${asked.botId}-2`,
    threadId: `${asked.threadId}-2`,
  };
  await runAsTenant(asked.tenant, () =>
    database.insert(threads).values({
      id: colleague.threadId,
      tenantId: asked.tenant,
      agentId: colleague.botId,
      messagesSnapshot: [],
    }),
  );
  const stranger = await conversation("paused-other");
  const target = { tenantId: asked.tenant, deviceId: "laptop" };
  const theirs = { tenantId: stranger.tenant, deviceId: "laptop" };
  const { channel, results } = deployment();
  const gateway = gatewayFor(channel, target);
  const told: Promise<number>[] = [];
  const lifecycle = createBotLifecycleStore(database, (computers) => {
    for (const computer of computers) told.push(results.announce(computer));
  });
  await runCommand(gateway, asked, "echo mine");
  await runCommand(gateway, colleague, "echo colleague");
  await runCommand(gatewayFor(channel, theirs), stranger, "echo stranger");

  const as = <T>(run: () => Promise<T>) => runAsTenant(asked.tenant, run);
  await as(() => lifecycle.pause(asked.tenant, asked.botId));
  await Promise.all(told);
  expect(await saidIn(asked.tenant, asked.threadId)).toEqual([
    voided("echo mine", "这位员工就被暂停了"),
  ]);
  // What it asks for while it is paused is not left waiting, and it says why.
  await expect(runCommand(gateway, asked, "echo while-paused")).rejects.toThrow(
    notDone("paused"),
  );
  expect(await queue.pending(target)).toBe(1);

  await as(() => lifecycle.resume(asked.tenant, asked.botId));
  await runCommand(gateway, asked, "echo after-resume");
  const laptop = machine(channel, target, DONE);
  const other = machine(channel, theirs, DONE);
  laptop.attach();
  other.attach();
  await poll(async () => (await queue.pending(target)) === 0);
  await poll(async () => (await queue.pending(theirs)) === 0);
  expect(commandsSent(laptop.frames)).toEqual([
    "echo colleague",
    "echo after-resume",
  ]);
  expect(commandsSent(other.frames)).toEqual(["echo stranger"]);
  expect(await queue.uncertain(target)).toBe(0);
});

test("取消任务、换人接手：电脑上线时不执行之前排队的，对话里说明；后来重新交代的照做", async () => {
  const delivery = createDelivery(database);
  for (const how of ["cancelled", "reassigned"] as const) {
    const asked = await conversation(how);
    const target = { tenantId: asked.tenant, deviceId: "laptop" };
    const { channel } = deployment();
    const gateway = gatewayFor(channel, target);
    await onRecord(asked);
    const card = () =>
      runAsTenant(asked.tenant, async () => {
        const [row] = await database
          .insert(tasks)
          .values({
            tenantId: asked.tenant,
            title: "跑一下测试",
            source: "chat",
            executorAgentId: asked.botId,
            tracked: true,
            threadRef: asked.threadId,
            channelRef: asked.threadId,
          })
          .returning({ id: tasks.id });
        if (!row) throw new Error("no card");
        return row.id;
      });
    const actor = `user:${asked.tenant}` as const;
    // Taken back before anything was asked for: the person went on in the same conversation since.
    await delivery.cancelTask(asked.tenant, await card(), actor);
    // A moment later, as it always is: within the same millisecond, the taking back counts as the later.
    await settle(5);
    await runCommand(gateway, asked, "echo asked-before");
    const task = await card();
    if (how === "cancelled")
      expect(
        await delivery.cancelTask(asked.tenant, task, actor),
      ).not.toBeNull();
    else
      expect(
        await delivery.reassign(asked.tenant, task, {
          agentId: `${asked.botId}-new`,
          threadRef: `${asked.threadId}-new`,
          actor,
        }),
      ).toMatchObject({ ok: true });
    await settle(5);
    await runCommand(gateway, asked, "echo asked-after");

    const laptop = machine(channel, target, DONE);
    laptop.attach();
    await poll(
      async () => (await saidIn(asked.tenant, asked.threadId)).length === 2,
    );
    expect(commandsSent(laptop.frames)).toEqual(["echo asked-after"]);
    expect(await saidIn(asked.tenant, asked.threadId)).toContain(
      voided("echo asked-before", "这件活就取消或换人接手了"),
    );
    // Connecting again does not make up for it.
    laptop.attach();
    await channel.flush(target);
    expect(commandsSent(laptop.frames)).toEqual(["echo asked-after"]);
  }
});

test("按了停止：这段对话里等电脑的作废，别的对话的照做", async () => {
  const asked = await conversation("stopped");
  const elsewhere = { ...asked, threadId: `${asked.threadId}-2` };
  await runAsTenant(asked.tenant, () =>
    database.insert(threads).values({
      id: elsewhere.threadId,
      tenantId: asked.tenant,
      agentId: asked.botId,
      messagesSnapshot: [],
    }),
  );
  const target = { tenantId: asked.tenant, deviceId: "laptop" };
  const { channel, results } = deployment();
  const gateway = gatewayFor(channel, target);
  await runCommand(gateway, asked, "echo here");
  await runCommand(gateway, elsewhere, "echo elsewhere");
  const stop = (tenantId: string) =>
    runAsTenant(tenantId, () =>
      database.transaction((transaction) =>
        giveUpWaiting(transaction, tenantId, { threadId: asked.threadId }),
      ),
    );
  // Somebody else's stop is about their own conversations only.
  expect(await stop((await conversation("stopped-other")).tenant)).toEqual([]);
  expect(await stop(asked.tenant)).toEqual([target]);
  await results.announce(target);
  expect(await saidIn(asked.tenant, asked.threadId)).toEqual([
    voided("echo here", "你就按了停止"),
  ]);
  expect(await stop(asked.tenant)).toEqual([]);
  const laptop = machine(channel, target, DONE);
  laptop.attach();
  await poll(async () => (await queue.pending(target)) === 0);
  expect(commandsSent(laptop.frames)).toEqual(["echo elsewhere"]);
});

test("暂停和电脑刚连上撞在一起：要么作废，要么照常执行一次，不会作废了还执行", async () => {
  for (let round = 0; round < 6; round += 1) {
    const asked = await conversation(`pause-race-${round}`);
    await onRecord(asked);
    const target = { tenantId: asked.tenant, deviceId: "laptop" };
    const { channel, results } = deployment();
    await runCommand(gatewayFor(channel, target), asked, "echo once");
    const laptop = machine(channel, target, DONE);
    const pause = () =>
      runAsTenant(asked.tenant, () =>
        createBotLifecycleStore(database, (computers) => {
          for (const computer of computers) void results.announce(computer);
        }).pause(asked.tenant, asked.botId),
      );
    if (round % 2) {
      laptop.attach();
      await pause();
    } else {
      const pausing = pause();
      laptop.attach();
      await pausing;
    }
    await poll(
      async () => (await saidIn(asked.tenant, asked.threadId)).length === 1,
    );
    const [said] = await saidIn(asked.tenant, asked.threadId);
    expect(commandsSent(laptop.frames)).toHaveLength(
      said?.includes("已经作废") ? 0 : 1,
    );
  }
});
