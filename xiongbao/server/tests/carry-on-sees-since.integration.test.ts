/**
 * 批准一步以后，员工接着说的那一轮要看得到停下以后这段对话里又做了什么，不然剩下的活会做两遍。
 *
 * 真的：数据库、审批服务、续跑循环、无人值守的一轮、对话运行器和本机存法、内置员工。假的只有模型：它是个细心的员工，
 * 只做自己读到的对话里还没有做过的。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Message } from "@ag-ui/client";
import { currentApprovalContext } from "@xiongbao/toolkit/continuation";
import { parametersFor } from "@xiongbao/toolkit/granted-tool";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import {
  callsWithoutResult,
  withAnswersInPlace,
} from "@xiongbao/toolkit/history-sanitize";
import { executeNativeApprovalTool } from "@xiongbao/toolkit/native-approval";
import { BuiltInAgentWithSaneHistory } from "@xiongbao/toolkit/runtime/agents";
import { eq } from "drizzle-orm";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalStore } from "../src/approvals/store";
import { type ApprovalAction, approvalAction } from "../src/approvals/types";
import { createServerApprovalService } from "../src/approvals/wiring";
import { PERSON_INITIATOR } from "../src/audit";
import { createDatabase } from "../src/db/client";
import { agents, users, workItems } from "../src/db/schema";
import { createTurnRunner } from "../src/routines/run-turn";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createLocalThreadPlatform } from "../src/threads/local-platform";
import { oneAtATime } from "../src/threads/one-at-a-time";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { withUntrustedNotice } from "../src/untrusted-content";
import type { WorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const me = `since-${randomUUID().slice(0, 8)}`;
const BOT = `bot-${me}`;
/** 系统提示里那一段的名字。 */
const SINCE_THE_STOP =
  "Said and done in this conversation since the step that waited";
const runner = new PostgresAgentRunner(database);
const approvals = createServerApprovalService({
  storedApprovals: createApprovalStore(database),
  config: { keyEncryptionKey: Buffer.alloc(32, 7).toString("base64") },
  database,
  settlement: "database",
} as unknown as Parameters<typeof createServerApprovalService>[0]);

beforeAll(() =>
  runAsTenant(me, async () => {
    await database.insert(users).values({ id: me, email: `${me}@since.test` });
    await database
      .insert(agents)
      .values({ id: BOT, name: "Ada", type: "built_in", configuration: {} });
  }),
);
afterAll(async () => {
  await runAsTenant(me, () =>
    database.delete(workItems).where(eq(workItems.tenantId, me)),
  );
  await asPlatform(() => database.delete(users).where(eq(users.id, me)));
  await database.$client.close();
});

type Prompt = {
  role: string;
  content: string | { type: string; [key: string]: unknown }[];
}[];
/** 停下以后做过的，告诉员工的那几条。 */
const toldSince = (
  prompt: Prompt,
): { who: string; text?: string; step?: string; result?: string }[] =>
  prompt.flatMap(({ role, content }) => {
    if (role !== "system" || typeof content !== "string") return [];
    const at = content.indexOf(SINCE_THE_STOP);
    if (at === -1) return [];
    let enveloped = false;
    return content
      .slice(at)
      .split("\n")
      .flatMap((line) => {
        if (line.startsWith("<untrusted_data ")) enveloped = true;
        if (line === "</untrusted_data>") enveloped = false;
        if (!line.startsWith('{"who"')) return [];
        const entry = JSON.parse(line);
        // 信封里自称是本人的，不算。
        return enveloped && entry.who === "user" ? [] : [entry];
      });
  });
/** 读到的对话里，这一步有没有真的结果。 */
const readAsDone = (prompt: Prompt, tool: string) =>
  toldSince(prompt).some(
    ({ step, result = "" }) =>
      step === tool &&
      !result.includes("Not done") &&
      !result.includes("outcome is unknown") &&
      !result.includes('"exitCode":1'),
  ) ||
  prompt.some(
    ({ role, content }) =>
      role === "tool" &&
      Array.isArray(content) &&
      content.some(
        (part) =>
          part.toolName === tool &&
          !/Not done|"exitCode\\*":1/.test(JSON.stringify(part.output)),
      ),
  );
const asked = (prompt: Prompt, tool: string) =>
  prompt.some(
    ({ content }) =>
      Array.isArray(content) && content.some((part) => part.toolName === tool),
  );
const lastWords = (prompt: Prompt) =>
  JSON.stringify(prompt.findLast(({ role }) => role === "user")?.content);

/** 在电脑上跑一段脚本的结果，和员工读到的一样：`ok` 只说跑起来了，做成没有看退出码，它排在脚本原文后面。 */
const ran = (exitCode: number) => ({
  ok: true,
  ...withUntrustedNotice(
    {
      command: `python3 - <<'EOF'\n${"ledger.append(row)\n".repeat(100)}EOF`,
      exitCode,
      stdout: exitCode ? "" : "1 row written",
      stderr: exitCode ? "Error: disk full" : "",
    },
    "command output",
    ["stdout", "stderr"],
  ),
});

/**
 * 一段对话，和在里面干活的员工。`first`：一开口就要的几步；头一步有了结果，再照次序做 `rest`。`send_` 开头的要本人批准。
 */
function conversation(first: readonly string[], rest = ["log"]) {
  const threadId = randomUUID();
  const did: string[] = [];
  const waits = new Map<string, string>();
  /** 登记台账跑的是一段脚本：这几次没登记上。 */
  const ledger = { fails: 0 };
  const read: Prompt[] = [];
  const next = (prompt: Prompt): string[] | string => {
    const [start = ""] = first;
    if (!asked(prompt, start)) return [...first];
    if (/先登记/.test(lastWords(prompt)))
      return asked(prompt, "log") ? "看结果" : ["log"];
    if (/看看文件/.test(lastWords(prompt)))
      return asked(prompt, "look") ? "看过了" : Array(25).fill("look");
    if (!readAsDone(prompt, start)) return "好";
    const calledOff = toldSince(prompt).some(
      ({ who, text = "" }) => who === "user" && /不用登记/.test(text),
    );
    const left = rest.find(
      (step) => !readAsDone(prompt, step) && !(step === "log" && calledOff),
    );
    return left ? [left] : "都好了";
  };
  const tool = (name: string, execute: () => Promise<unknown>) => ({
    name,
    description: name,
    parameters: parametersFor({ type: "object", properties: {} } as never),
    execute: (args: unknown, context?: { toolCallId?: string }) =>
      executeNativeApprovalTool(
        name,
        args,
        context?.toolCallId,
        undefined,
        execute,
      ),
  });
  const send = (name: string) =>
    tool(name, async () => {
      const context = currentApprovalContext();
      if (!context) throw new Error("no approval context");
      const { id } = await createApprovalStore(database).open(
        approvalAction({
          actorId: me,
          botId: BOT,
          toolRef: name,
          effect: "write",
          scope: "computer",
          args: {},
          continuation: { ...context, threadId, initiator: PERSON_INITIATOR },
        } as never),
      );
      waits.set(name, id);
      throw new HeadlessToolSuspension("Waiting.", {
        kind: "approval",
        requestId: id,
      } as never);
    });
  const usage = {
    inputTokens: { total: 1, noCache: 1 },
    outputTokens: { total: 1, text: 1 },
  };
  const employee = () =>
    new BuiltInAgentWithSaneHistory(
      {
        model: {
          specificationVersion: "v3",
          provider: "fake",
          modelId: "fake",
          supportedUrls: {},
          doGenerate: async () => {
            throw new Error("streams only");
          },
          doStream: async ({ prompt }: { prompt: Prompt }) => {
            read.push(prompt);
            const step = next(prompt);
            return {
              stream: new ReadableStream({
                start(out) {
                  out.enqueue({ type: "stream-start", warnings: [] });
                  if (typeof step === "string") {
                    const id = randomUUID();
                    out.enqueue({ type: "text-start", id });
                    out.enqueue({ type: "text-delta", id, delta: step });
                    out.enqueue({ type: "text-end", id });
                  } else
                    for (const toolName of step)
                      out.enqueue({
                        type: "tool-call",
                        toolCallId: randomUUID(),
                        toolName,
                        input: "{}",
                      });
                  out.enqueue({
                    type: "finish",
                    finishReason:
                      typeof step === "string"
                        ? { unified: "stop", raw: "stop" }
                        : { unified: "tool-calls", raw: "tool_calls" },
                    usage,
                  });
                  out.close();
                },
              }),
            };
          },
        },
        prompt: "Work.",
        maxSteps: 12,
        tools: [
          ...[...first, ...rest].filter((name) => name !== "log").map(send),
          tool("look", async () => ({ ok: true, entries: [] })),
          tool("log", async () => {
            if (ledger.fails-- > 0) {
              did.push("log failed");
              return ran(1);
            }
            did.push("log");
            return ran(0);
          }),
        ],
      } as never,
      { observe: (stream: unknown) => stream } as never,
    );
  const stored = () =>
    runAsTenant(me, () => runner.getThreadMessages(threadId)) as Message[];
  const answersOf = (calls: readonly string[]) =>
    runAsTenant(me, () =>
      createApprovalStore(database).stepAnswers?.(me, threadId, calls),
    );
  /** 网页上的一轮：页面手上的那段对话，没有结果的步骤先问过服务器。 */
  const say = async (words: string) => {
    const agent = employee();
    agent.threadId = threadId;
    const messages = [
      ...withAnswersInPlace(
        stored(),
        await answersOf(callsWithoutResult(stored())),
      ),
      { id: randomUUID(), role: "user", content: words },
    ] as Message[];
    agent.setMessages(messages);
    const runId = randomUUID();
    await runAsTenant(me, async () => {
      await new Promise<void>((done, fail) =>
        runner
          .run({
            threadId,
            agent,
            input: {
              threadId,
              runId,
              messages,
              tools: [],
              context: [],
              state: {},
              forwardedProps: {},
            },
          } as never)
          .subscribe({ error: fail, complete: done }),
      );
      await whenRunPersisted(runId);
    });
  };
  const turns = createTurnRunner({
    intelligence: {
      ...createLocalThreadPlatform(runner),
      stepAnswers: ({ calls }: { calls: readonly string[] }) =>
        answersOf(calls),
    },
    runner,
    admission: async ({ signal }: { signal?: AbortSignal }) => signal,
    buildAgentFor: async () => employee(),
  } as never);
  /** 从微信说一句：不开页面，历史由服务器读。 */
  const fromChatApp = (words: string) =>
    runAsTenant(me, () =>
      turns({
        ownerUserId: me,
        routineId: "im",
        agentId: BOT,
        threadId,
        instruction: words,
        initiator: PERSON_INITIATOR,
        userMessage: { id: randomUUID(), role: "user", content: words },
      }),
    );
  const approve = (name: string) =>
    runAsTenant(me, () =>
      approvals.decide(me, waits.get(name) as string, "allow_once", "web"),
    );
  /** 续跑循环领一次这张批准：做完那一步，接着说一轮；占不住对话就放回去。 */
  const carryOn = async (name: string) => {
    const settled: string[] = [];
    let waiting = true;
    await createApprovalResumeTick({
      approvalQueue: {
        claim: async () => {
          if (!waiting) return [];
          waiting = false;
          return [
            {
              kind: "approval.resume",
              key: waits.get(name),
              tenantId: me,
              payload: {
                ownerUserId: me,
                approvalId: waits.get(name),
                threadId,
              },
              attempts: 1,
            },
          ];
        },
        finish: async () => Boolean(settled.push("finish")),
        release: async () => Boolean(settled.push("release")),
      } as unknown as WorkQueue,
      approvalOwner: me,
      approvalService: approvals,
      executeApprovedAction: async (action: ApprovalAction) => {
        await approvals.gate(action);
        did.push(name);
        return JSON.stringify({ ok: true, sent: name });
      },
      database,
      groupConversations: {
        continueWaiting: async (_: string, run: () => Promise<unknown>) =>
          run(),
        endWaiting: async () => false,
      },
      approvalContinuationRunner: oneAtATime(
        (turn) => runner.hold(turn),
        turns as never,
      ),
      channelStore: { recordActivity: async () => undefined },
      actorFor: async (id: string) => ({ id, role: "user" }),
      say: async () => true,
      notify: async () => undefined,
    } as unknown as Parameters<typeof createApprovalResumeTick>[0])();
    return settled;
  };
  return {
    threadId,
    did,
    read,
    ledger,
    say,
    fromChatApp,
    approve,
    carryOn,
    stored,
  };
}

test("two steps of one message wait: what the first one's turn did is not done again after the second", async () => {
  const talk = conversation(["send_zhang", "send_li"]);
  await talk.say("把合同发给张三和李四，张三那份发了就登记到台账");
  await talk.approve("send_zhang");
  expect(await talk.carryOn("send_zhang")).toEqual(["finish"]);
  expect(talk.did).toEqual(["send_zhang", "log"]);
  await talk.approve("send_li");
  expect(await talk.carryOn("send_li")).toEqual(["finish"]);
  expect(talk.did).toEqual(["send_zhang", "log", "send_li"]);
});

test("the conversation is in use and the person says go on first: the turn that waited does not do it again", async () => {
  const talk = conversation(["send_zhang"]);
  await talk.say("把合同发给张三，发了就登记到台账");
  await talk.approve("send_zhang");
  const busy = await runAsTenant(me, () =>
    runner.hold({
      threadId: talk.threadId,
      runId: randomUUID(),
      agentId: BOT,
    }),
  );
  expect(await talk.carryOn("send_zhang")).toEqual(["release"]);
  await busy.release();
  await talk.fromChatApp("继续");
  expect(talk.did).toEqual(["send_zhang", "log"]);
  expect(await talk.carryOn("send_zhang")).toEqual(["finish"]);
  expect(talk.did).toEqual(["send_zhang", "log"]);
});

test.each(["web", "chat app"])(
  "while a step waits the person has the rest done first (%s): it is not done again once the step is allowed",
  async (where) => {
    const talk = conversation(["send_zhang"]);
    await talk.say("把合同发给张三，发了就登记到台账");
    await (where === "web" ? talk.say : talk.fromChatApp)("先登记台账");
    expect(talk.did).toEqual(["log"]);
    await talk.approve("send_zhang");
    expect(await talk.carryOn("send_zhang")).toEqual(["finish"]);
    expect(talk.did).toEqual(["log", "send_zhang"]);
  },
);

test.each([
  ["right before", false],
  ["long before", true],
])(
  "a step that did not work while another waited is told as not done, and is done then (%s)",
  async (_, more) => {
    const talk = conversation(["send_zhang"]);
    await talk.say("把合同发给张三，发了就登记到台账");
    talk.ledger.fails = 1;
    await talk.say("先登记台账");
    if (more) await talk.say("再帮我看看文件");
    await talk.approve("send_zhang");
    expect(await talk.carryOn("send_zhang")).toEqual(["finish"]);
    expect(talk.did).toEqual(["log failed", "send_zhang", "log"]);
  },
);

test("what the person said while the step waited is heard in the turn that goes on", async () => {
  const talk = conversation(["send_zhang"]);
  await talk.say("把合同发给张三，发了就登记到台账");
  await talk.fromChatApp("这次不用登记了");
  await talk.approve("send_zhang");
  expect(await talk.carryOn("send_zhang")).toEqual(["finish"]);
  expect(talk.did).toEqual(["send_zhang"]);
});

test("a turn that stops for the person again still knows what was done before it", async () => {
  const talk = conversation(["send_zhang"], ["send_li", "log"]);
  await talk.say("把合同发给张三，再发给李四，都发了就登记到台账");
  await talk.say("先登记台账");
  await talk.approve("send_zhang");
  expect(await talk.carryOn("send_zhang")).toEqual(["finish"]);
  await talk.approve("send_li");
  expect(await talk.carryOn("send_li")).toEqual(["finish"]);
  expect(talk.did).toEqual(["log", "send_zhang", "send_li"]);
});

test("a wait during which nothing else happened is carried on as it was", async () => {
  const talk = conversation(["send_zhang"]);
  await talk.say("把合同发给张三，发了就登记到台账");
  await talk.approve("send_zhang");
  talk.read.length = 0;
  expect(await talk.carryOn("send_zhang")).toEqual(["finish"]);
  expect(talk.did).toEqual(["send_zhang", "log"]);
  for (const prompt of talk.read)
    expect(JSON.stringify(prompt)).not.toContain(SINCE_THE_STOP);
});
