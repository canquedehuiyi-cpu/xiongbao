/**
 * 今日待办里开始的活，本人在一轮里点了停止：不会过一会儿自己又从头做一遍，问过的不再问第二遍，交过的不再交第二遍。
 *
 * `stopped-turns.integration.test.ts` 用的是假员工。这里的员工是真的：内置的员工用自带的运行时，它把工具的结果再包一层
 * JSON 才发出来；接在别处的员工走 HTTP，停下时是客户端掐断连接。真的还有：队列、待办运行器、没人看着的一轮、对话运行器。
 * 假的：模型，和别处那台服务器。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AbstractAgent } from "@ag-ui/client";
import { PUT_TO } from "@xiongbao/shared/handoff-markers";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { buildAgents } from "../src/copilot";
import { createDatabase } from "../src/db/client";
import { agents, tasks, users, workItems } from "../src/db/schema";
import { createTurnRunner } from "../src/routines/run-turn";
import { acceptedDelivery } from "../src/tasks/delivery-end";
import { DELIVER_TASK } from "../src/tasks/delivery-tools";
import { createTaskProjector } from "../src/tasks/projector";
import { createTaskRunner } from "../src/tasks/runner";
import { createTaskTurn } from "../src/tasks/turn";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(database);
const queue = createWorkQueue(database);
const made: string[] = [];

/** 一个用例里，对面各做了几次。 */
type Seen = {
  /** 工具执行了几次，已经回来几次；说出来几个字；开了几次工。 */
  ran: number;
  returned: number;
  spoke: number;
  started: number;
  tool: string;
  answer: string;
  computer: boolean;
  /** 员工在库里的样子（`buildAgents` 要的）。 */
  definition: Record<string, unknown> & { id: string };
};
const cases = new Map<string, Seen>();
const seenIn = (text: string): Seen => {
  const seen = [...cases].find(([id]) => text.includes(id))?.[1];
  if (!seen) throw new Error("不认得是哪个用例的");
  return seen;
};
const WORDS = ["订单", "都查", "过了", "，一", "共三", "笔。"];

const sse = (
  write: (send: (event: object | string) => void) => Promise<void>,
): Response =>
  new Response(
    new ReadableStream({
      async start(out) {
        const encoder = new TextEncoder();
        try {
          await write((event) =>
            out.enqueue(
              encoder.encode(
                `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`,
              ),
            ),
          );
          out.close();
        } catch {
          // 对面不听了。
        }
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

/** 模型：先用一次工具，工具回来以后想一会儿再开口。 */
const model = (text: string) => {
  const seen = seenIn(text);
  const { messages } = JSON.parse(text) as { messages: { role: string }[] };
  return sse(async (send) => {
    const say = (delta: object, finish: string | null = null) =>
      send({
        id: "x",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt-5.5",
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
    if (!messages.some(({ role }) => role === "tool")) {
      say({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call_${randomUUID()}`,
            type: "function",
            function: { name: seen.tool, arguments: "{}" },
          },
        ],
      });
      say({}, "tool_calls");
    } else {
      await Bun.sleep(400);
      for (const content of WORDS) {
        say({ role: "assistant", content });
        seen.spoke += 1;
        await Bun.sleep(60);
      }
      say({}, "stop");
    }
    send("[DONE]");
  });
};

/** 别处运行的员工。 */
const elsewhere = (text: string) => {
  const seen = seenIn(text);
  const { threadId, runId } = JSON.parse(text) as {
    threadId: string;
    runId: string;
  };
  return sse(async (send) => {
    const messageId = randomUUID();
    send({ type: "RUN_STARTED", threadId, runId });
    if (seen.tool === "ask_person") {
      // 问过本人，自己接着干。
      const toolCallId = randomUUID();
      for (const event of [
        { type: "TOOL_CALL_START", toolCallId, toolCallName: seen.tool },
        { type: "TOOL_CALL_ARGS", toolCallId, delta: "{}" },
        { type: "TOOL_CALL_END", toolCallId },
        {
          type: "TOOL_CALL_RESULT",
          messageId: randomUUID(),
          toolCallId,
          content: seen.answer,
        },
      ])
        send(event);
    }
    send({ type: "TEXT_MESSAGE_START", messageId, role: "assistant" });
    for (const delta of WORDS) {
      send({ type: "TEXT_MESSAGE_CONTENT", messageId, delta });
      seen.spoke += 1;
      await Bun.sleep(80);
    }
    send({ type: "TEXT_MESSAGE_END", messageId });
    send({ type: "RUN_FINISHED", threadId, runId });
  });
};

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const text = await request.text();
    return new URL(request.url).pathname === "/employee"
      ? elsewhere(text)
      : model(text);
  },
});
const before = process.env.OPENAI_BASE_URL;
beforeAll(() => {
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
});
afterAll(async () => {
  if (before === undefined) delete process.env.OPENAI_BASE_URL;
  else process.env.OPENAI_BASE_URL = before;
  await server.stop(true);
  await asPlatform(async () => {
    await database.delete(workItems).where(inArray(workItems.tenantId, made));
    await database.delete(users).where(inArray(users.id, made));
  });
  await database.$client.end({ timeout: 5 });
});

const until = async (ready: () => boolean | Promise<boolean>) => {
  for (let n = 0; n < 800 && !(await ready()); n += 1) await Bun.sleep(10);
  expect(await ready()).toBe(true);
};

const actorFor = async (id: string) => ({ id, role: "user" as const });
const channels = {
  create: async () => ({ id: "channel" }),
  recordActivity: async () => {},
  signalBusy: async () => {},
} as never;
const threadOf = (id: string) => `thread-${id}`;
const runner = new PostgresAgentRunner(database, board);
const taskOf = async (id: string) => ({
  id,
  channelId: "channel",
  agentId: `bot-${id}`,
  title: "整理本周进展",
  why: null,
  sourceLink: null,
});
/** 用例一个一个跑：测试连库用的身份看得到所有人排着的活，同时跑会领到别的用例的。 */
const running = createTaskRunner({
  database,
  channels,
  actorFor,
  owner: `real-${randomUUID()}`,
  retryMs: 50,
  queue,
  store: { byItem: taskOf, locate: taskOf } as never,
  scopeFor: async (id) =>
    ({
      ownerUserId: id,
      channelId: "channel",
      agentId: `bot-${id}`,
      threadId: threadOf(id),
    }) as never,
  runTask: createTaskTurn({
    channels,
    actorFor,
    runTurn: createTurnRunner({
      // 和 `src/index.ts` 里的 `boardTaskTurnRunner` 一样。
      handedIn: acceptedDelivery,
      admission: async ({ signal }) => signal ?? new AbortController().signal,
      intelligence: {
        getOrCreateThread: async ({ threadId }: { threadId: string }) => ({
          thread: { id: threadId },
          created: false,
        }),
        getThreadMessages: async () => ({ messages: [] }),
        ɵacquireThreadLock: async (held: object) => ({
          ...held,
          joinToken: "t",
        }),
        ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
        ɵcleanupThreadLock: async () => undefined,
      } as never,
      runner: runner as never,
      buildAgentFor: async ({ ownerUserId }) => {
        const seen = seenIn(ownerUserId);
        seen.started += 1;
        const built = await buildAgents(
          [seen.definition as never],
          { provider: "openai", defaultModel: "gpt-5.5" } as never,
          "synthetic",
          undefined,
          async () =>
            [
              {
                name: seen.tool,
                description: "工具",
                parameters: z.object({}),
                execute: async () => {
                  seen.ran += 1;
                  await Bun.sleep(200);
                  seen.returned += 1;
                  return seen.answer;
                },
              },
            ] as never,
        );
        return built[seen.definition.id]?.clone() as AbstractAgent;
      },
      toolsForTurn: async ({ ownerUserId }) =>
        seenIn(ownerUserId).computer
          ? [
              {
                definition: {
                  name: "computer_x",
                  description: "电脑",
                  parameters: { type: "object", properties: {} },
                },
                execute: async () => "",
              },
            ]
          : [],
    }),
  }),
});

/** 开始一件今日待办，`when` 说停在哪一刻，不给就不停。答它开了几次工、工具执行了几次、卡成了什么样。 */
async function work({
  employee,
  tool = "look_up",
  answer = "",
  computer,
  when,
}: {
  employee: "内置" | "别处";
  tool?: string;
  answer?: string;
  computer: boolean;
  when?: (seen: Seen) => boolean;
}) {
  const id = randomUUID();
  const agentId = `bot-${id}`;
  made.push(id);
  const systemPrompt = `查订单。${id}`;
  const endpoint = `http://127.0.0.1:${server.port}/employee`;
  const seen: Seen = {
    ran: 0,
    returned: 0,
    spoke: 0,
    started: 0,
    tool,
    answer,
    computer,
    definition: {
      id: agentId,
      name: "小助理",
      systemPrompt,
      ...(employee === "内置"
        ? { type: "built_in" }
        : {
            type: "remote_ag_ui",
            standingMessage: {
              id: "standing-role:x",
              role: "system",
              content: systemPrompt,
            },
            endpoint,
            url: endpoint,
            description: "",
            title: "",
            roleDescription: "",
          }),
    },
  };
  cases.set(id, seen);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@real.test` }),
  );
  await runAsTenant(id, () =>
    database.insert(agents).values({
      id: agentId,
      name: "小助理",
      type: "built_in",
      configuration: {},
    }),
  );
  await runAsTenant(id, () =>
    running.startFromItem({
      ownerUserId: id,
      item: {
        id: `item-${id}`,
        agentId,
        title: "整理本周进展",
        detail: "",
      } as never,
    }),
  );
  if (when) {
    await until(() => when(seen));
    await runAsTenant(id, () => runner.stop({ threadId: threadOf(id) }));
  }
  const statuses = () =>
    runAsTenant(id, () =>
      database.select({ status: tasks.status }).from(tasks),
    );
  // 先等这一轮真的收了尾，再留够它自己重来一遍的时间。
  await until(async () =>
    (await statuses()).some(({ status }) => status !== "running"),
  );
  await Bun.sleep(1_000);
  const cards = await statuses();
  return {
    开工: seen.started,
    工具: seen.ran,
    卡: cards.map(({ status }) => status),
  };
}

const MOMENTS: Record<string, ((seen: Seen) => boolean) | undefined> = {
  工具正在跑时停: ({ ran }) => ran > 0,
  工具刚回来还没开口时停: ({ returned }) => returned > 0,
  正在开口时停: ({ spoke }) => spoke > 1,
  不停: undefined,
};
const ONCE = "awaiting_review";
const CUT_SHORT = "failed";
test.each([
  // 问题已经送到本人那里：这一轮要做的做了，等他答。
  ["问本人", "工具刚回来还没开口时停", ONCE],
  ["问本人", "正在开口时停", ONCE],
  ["问本人", "不停", ONCE],
  // 交付被接受就是做完了，后面停的不算。
  ["交付", "工具刚回来还没开口时停", ONCE],
  ["交付", "不停", ONCE],
  // 别的工具：没说完就停，记没做完，也不自己重来。
  ["普通工具", "工具正在跑时停", CUT_SHORT],
  ["普通工具", "工具刚回来还没开口时停", CUT_SHORT],
  ["普通工具", "正在开口时停", CUT_SHORT],
  ["普通工具", "不停", ONCE],
] as const)(
  "内置的员工，%s，%s：只做一次",
  async (kind, moment, status) => {
    const [tool, answer] = {
      问本人: ["ask_person", `${PUT_TO}本人。`],
      交付: [DELIVER_TASK, JSON.stringify({ delivered: true })],
      普通工具: ["look_up", "三笔订单"],
    }[kind] as [string, string];
    for (const computer of [false, true])
      expect({
        computer,
        ...(await work({
          employee: "内置",
          tool,
          answer,
          computer,
          when: MOMENTS[moment],
        })),
      }).toEqual({ computer, 开工: 1, 工具: 1, 卡: [status] });
  },
  60_000,
);

test.each([
  ["没问过", "说到一半时停", CUT_SHORT],
  ["没问过", "不停", ONCE],
  // 它问完没停下来等，接着干活：说到一半就是没做完。
  ["问过本人", "说到一半时停", CUT_SHORT],
  ["问过本人", "不停", ONCE],
] as const)(
  "接在别处的员工，%s，%s：只做一次",
  async (asked, moment, status) => {
    for (const computer of [false, true])
      expect({
        computer,
        ...(await work({
          employee: "别处",
          ...(asked === "问过本人"
            ? { tool: "ask_person", answer: `${PUT_TO}本人。` }
            : {}),
          computer,
          when: moment === "不停" ? undefined : ({ spoke }) => spoke > 2,
        })),
      }).toEqual({ computer, 开工: 1, 工具: 0, 卡: [status] });
  },
  60_000,
);
