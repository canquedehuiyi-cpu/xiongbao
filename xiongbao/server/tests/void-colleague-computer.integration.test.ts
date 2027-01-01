/**
 * 同事用别人公开的员工，一步排在员工主人的电脑上，电脑没开。这时派活的同事整个账号停用：那台电脑不归他，照样连得上，
 * 原来一上线就把这一步做了，恢复以后也一样。现在两种都不做，话留在同事自己的对话里；是谁的账号停用过，谁也不告诉。
 *
 * 真的：网关、派发、设备通道和队列、对话运行器、数据库、停用和恢复。假的：那台电脑（只数收到几件）。
 */
import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import {
  type ApprovalContinuation,
  withApprovalContext,
} from "../src/approvals/types";
import { computerActionIdentity } from "../src/computer/action-identity";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDatabase } from "../src/db/client";
import { threadRuns, threads, users, workItems } from "../src/db/schema";
import { createDeviceChannel } from "../src/devices/channel";
import {
  createDeviceQueue,
  dropWaitingActions,
  runnerQueueKind,
} from "../src/devices/queue";
import {
  createQueuedResultNotices,
  createThreadResultPoster,
} from "../src/devices/queued-results";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const runner = new PostgresAgentRunner(database);
const suite = `colleague-${randomUUID().slice(0, 8)}`;

afterAll(async () => {
  await asPlatform(async () => {
    await database
      .delete(workItems)
      .where(like(workItems.tenantId, `${suite}%`));
    await database.delete(threads).where(like(threads.tenantId, `${suite}%`));
    await database.delete(users).where(like(users.id, `${suite}%`));
  });
  await database.$client.end({ timeout: 5 });
});

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("等不到");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 一个人，和他跟这位员工的一段对话。 */
async function person(name: string, botId: string) {
  const id = `${suite}-${name}-${randomUUID().slice(0, 6)}`;
  const threadId = `thread-${id}`;
  await runAsTenant(id, async () => {
    await database
      .insert(users)
      .values({ id, email: `${id}@example.test`, name });
    await database.insert(threads).values({
      id: threadId,
      tenantId: id,
      agentId: botId,
      messagesSnapshot: [
        { id: `${threadId}-1`, role: "user", content: "帮我跑一下测试" },
      ],
    });
    await database.insert(threadRuns).values({
      id: `${threadId}-run`,
      tenantId: id,
      threadId,
      agentId: botId,
      eventCount: 0,
    });
  });
  return { id, threadId };
}
type Person = Awaited<ReturnType<typeof person>>;

/** 主人的电脑，和上面的队列；`ran` 是它收到的命令。 */
async function computer() {
  const botId = `bot-${randomUUID()}`;
  const owner = await person("owner", botId);
  const target = { tenantId: owner.id, deviceId: "laptop" };
  const queue = createDeviceQueue(database);
  const results = createQueuedResultNotices({
    queue,
    post: createThreadResultPoster({ database, runner }),
    retryMs: 50,
  });
  const channel = createDeviceChannel({
    queue,
    afterFlush: () => results.announce(target),
  });
  const gateway = createComputerGateway({
    provider: {
      name: "unused",
      isolation: "per-person",
      locate: async () => {
        throw new Error("用不到");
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
  const ran: string[] = [];
  const rows = () =>
    runAsTenant(owner.id, () =>
      database
        .select()
        .from(workItems)
        .where(
          and(
            eq(workItems.tenantId, owner.id),
            eq(workItems.kind, runnerQueueKind(target)),
          ),
        )
        .orderBy(workItems.createdAt),
    );
  return {
    botId,
    owner,
    ran,
    rows,
    /** 员工替这个人在电脑上跑一条命令；电脑没连着，排队。 */
    async ask(asker: Person, command: string) {
      const toolCallId = randomUUID();
      const context: ApprovalContinuation = {
        runId: `${asker.threadId}-run-2`,
        threadId: asker.threadId,
        toolCallId,
        toolName: "computer_run_command",
        args: { command },
        messages: [],
        state: {},
        context: [],
        forwardedProps: {},
      };
      const answer = await runAsTenant(asker.id, () =>
        withApprovalContext(context, () =>
          computerActionIdentity.run(toolCallId, () =>
            gateway.runCommand(
              personSeat(asker.id, botId),
              { id: asker.id, userId: asker.id },
              { command },
            ),
          ),
        ),
      );
      expect(answer).toMatchObject({ queued: true });
    },
    /** 电脑连上，把排着的做完；答排着的都有了着落。 */
    async comesBack() {
      channel.attach(target, {
        send(raw) {
          const { type, id, payload } = JSON.parse(raw) as {
            type: string;
            id: string;
            payload?: { command?: string };
          };
          if (type !== "action") return;
          ran.push(payload?.command ?? "");
          queueMicrotask(() =>
            channel.settle(target, {
              id,
              ok: true,
              output: { command: "", exitCode: 0, stdout: "", stderr: "" },
            }),
          );
        },
      });
      await until(async () =>
        (await rows()).every(({ finishedAt }) => finishedAt !== null),
      );
    },
  };
}

/** 这个人的对话里，员工后来说的话。 */
const told = ({ id, threadId }: Person) =>
  runAsTenant(id, async () => {
    await runner.hydrate();
    return runner
      .getThreadMessages(threadId)
      .filter(({ role }) => role === "assistant")
      .map(({ content }) => content);
  });
const out = ({ id }: Person) => suspendTenant(database, id, { id: "operator" });
const back = ({ id }: Person) => restoreTenant(database, id);
/** 说没有执行，不说是谁的账号停用过。 */
const noted = (command: string) =>
  expect.stringMatching(
    new RegExp(`^之前排队的命令 \`${command}\`(?!.*账号).*没有(?:执行|照它做)`),
  );

test("停用着的时候电脑上线：不做，别人交代的照做；恢复以后在他自己的对话里说明", async () => {
  const { botId, ask, comesBack, ran, owner } = await computer();
  const asker = await person("asker", botId);
  const other = await person("other", botId);
  await ask(asker, "npm test");
  await ask(other, "ls");
  await out(asker);
  await comesBack();
  expect(ran).toEqual(["ls"]);
  await back(asker);
  await until(async () => (await told(asker)).length > 0);
  expect(await told(asker)).toEqual([noted("npm test")]);
  expect(await told(owner)).toEqual([]);
  expect(await told(other)).not.toContainEqual(noted("ls"));
}, 30_000);

test("停用又恢复以后电脑才上线：不做，说明一次", async () => {
  const { botId, ask, comesBack, ran, rows } = await computer();
  const asker = await person("asker", botId);
  const other = await person("other", botId);
  await ask(asker, "npm test");
  await ask(other, "ls");
  await out(asker);
  await back(asker);
  // 恢复的那一刻就作废了：电脑可能很久以后才上线，那时已经查不出他停用过。
  expect((await rows()).map(({ finishedAt }) => finishedAt !== null)).toEqual([
    true,
    false,
  ]);
  // 恢复以后新交代的照做。
  await ask(asker, "npm run build");
  await comesBack();
  expect(ran).toEqual(["ls", "npm run build"]);
  // 新交代的那一件也会说结果，先后不一定。
  const ofTheOld = async () =>
    (await told(asker)).filter((said) => said?.includes("npm test"));
  await until(async () => (await ofTheOld()).length > 0);
  expect(await ofTheOld()).toEqual([noted("npm test")]);
}, 30_000);

test("电脑主人停用又恢复：同事排在上面的也作废，不告诉他是主人的账号停用过", async () => {
  const { botId, ask, comesBack, ran, owner } = await computer();
  const asker = await person("asker", botId);
  await ask(asker, "npm test");
  await out(owner);
  await back(owner);
  await comesBack();
  expect(ran).toEqual([]);
  await until(async () => (await told(asker)).length > 0);
  expect(await told(asker)).toEqual([noted("npm test")]);
}, 30_000);

test("已经发给电脑的不动：停用时正在做的，按它自己的结果记", async () => {
  const { botId, ask, comesBack, ran, rows } = await computer();
  const asker = await person("asker", botId);
  await ask(asker, "npm test");
  await comesBack();
  await out(asker);
  await back(asker);
  expect(ran).toEqual(["npm test"]);
  const [row] = await rows();
  expect(row?.lastError).toBeNull();
  expect(row?.payload).not.toMatchObject({ voided: true });
}, 30_000);

test("停用的同事留下很多件作废的，说明暂时送不到：主人自己那一件的结果照旧告诉主人", async () => {
  const botId = `bot-${randomUUID()}`;
  const owner = await person("owner", botId);
  const asker = await person("asker", botId);
  const target = { tenantId: owner.id, deviceId: "laptop" };
  const queue = createDeviceQueue(database);
  const results = createQueuedResultNotices({
    queue,
    post: createThreadResultPoster({ database, runner }),
    retryMs: 3_600_000,
  });
  const ask = (who: Person, command: string) =>
    queue.enqueue(target, {
      key: randomUUID(),
      action: "exec",
      payload: { command },
      origin: { botId, actorId: who.id, threadId: who.threadId },
    });
  // 一次只认领 25 件：都是送不到的，主人那一件就轮不上。
  for (let at = 0; at < 25; at += 1) await ask(asker, `npm run step-${at}`);
  await ask(owner, "ls");
  await out(asker);
  for (let beat = 0; beat < 3; beat += 1) {
    await queue.drain(target, randomUUID(), async () => ({
      command: "",
      exitCode: 0,
      stdout: "",
      stderr: "",
    }));
    await results.announce(target);
  }
  expect((await told(owner)).length).toBe(1);
}, 30_000);

test("只停用主人的熊宝账号：同事排在上面的也作废，同事听得到，不说是谁的账号", async () => {
  const { botId, ask, comesBack, ran, owner } = await computer();
  const asker = await person("asker", botId);
  await ask(asker, "npm test");
  await runAsTenant(owner.id, () =>
    database.transaction((tx) =>
      dropWaitingActions(tx, owner.id, { keepOwn: false }),
    ),
  );
  await comesBack();
  expect(ran).toEqual([]);
  await until(async () => (await told(asker)).length > 0);
  expect(await told(asker)).toEqual([noted("npm test")]);
}, 30_000);
