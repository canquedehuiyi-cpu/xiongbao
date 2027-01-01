import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type AgentSubscriber,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
  type RunAgentParameters,
  type RunAgentResult,
} from "@ag-ui/client";
import { eq, inArray } from "drizzle-orm";
import { EMPTY, lastValueFrom } from "rxjs";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import { createAgentFetch } from "../src/agents/endpoint";
import type { AgentActor } from "../src/agents/profile-types";
import { CHANNEL_DISPATCH_KIND, dispatchRunId } from "../src/channels/dispatch";
import { createTakenCheck } from "../src/channels/taken";
import { loadConfig } from "../src/config";
import { mountCopilotRuntime, registeredAgentFromRow } from "../src/copilot";
import { createDatabase } from "../src/db/client";
import {
  agents,
  attachments,
  channelMemberships,
  channels,
  groupMessages,
  intelligenceChannelMappings,
  threadRunLiveness,
  threadRuns,
  threads,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { asPersonChat } from "../src/threads/unattended-card";
import {
  configureSignIn,
  NOT_STARTED_CUT_REASON,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { testEnvironment } from "./support/environment";

/*
 * 网页上发出去、没等到回音的一句话，服务器收到没有。页面凭这个决定要不要让本人重新发一次，答错了就会做两遍，
 * 或者说没收到其实早做完了。真的：数据库、对话运行器。假的：模型。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const people: string[] = [];
const rooms: string[] = [];
beforeAll(() => configureSignIn({ database }));
afterAll(async () => {
  configureSignIn({});
  await asPlatform(async () => {
    await database.delete(channels).where(inArray(channels.id, rooms));
    await database.delete(users).where(inArray(users.id, people));
  });
  await database.$client.end({ timeout: 5 });
});

/** 一个人、一位员工、一段对话，对话里能传附件。 */
async function person() {
  const id = randomUUID();
  const agentId = `bot-${id}`;
  const channelId = `room-${id}`;
  const threadId = `thread-${id}`;
  people.push(id);
  rooms.push(channelId);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@taken.test` }),
  );
  await runAsTenant(id, async () => {
    await database.insert(agents).values({
      id: agentId,
      name: "小助理",
      type: "built_in",
      configuration: {},
    });
    await database.insert(xiongbaoAccountLinks).values({
      userId: id,
      accountId: randomUUID(),
      userName: "熊宝用户",
    });
    await database
      .insert(channels)
      .values({ id: channelId, name: "对话", description: "" });
    await database.insert(channelMemberships).values({ channelId, userId: id });
    await database
      .insert(intelligenceChannelMappings)
      .values({ userId: id, channelId, threadId });
  });
  const actor: AgentActor = { id, role: "user" };
  return { id, agentId, channelId, threadId, actor };
}
type Person = Awaited<ReturnType<typeof person>>;

async function file({ id, channelId }: Person) {
  const [row] = await runAsTenant(id, () =>
    database
      .insert(attachments)
      .values({
        channelId,
        uploadedBy: id,
        name: "报价.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        bytes: Buffer.from("a"),
      })
      .returning({ id: attachments.id }),
  );
  return row.id;
}
const said = (content: Message["content"]): Message =>
  ({ id: randomUUID(), role: "user", content }) as Message;
const withFile = (id: string) =>
  said([
    { type: "text", text: "看看这份报价" },
    {
      type: "document",
      source: { type: "url", value: `/api/attachments/${id}` },
      metadata: { attachmentId: id },
    },
  ] as never);

/** 等放行才答的员工。 */
class Waits extends AbstractAgent {
  ran = false;
  readonly began = Promise.withResolvers<void>();
  readonly #finish = Promise.withResolvers<void>();
  finish = () => this.#finish.resolve();
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    this.ran = true;
    const { threadId, runId } = parameters as RunAgentInput;
    const emit = (event: object) =>
      subscriber?.onEvent?.({ event: event as BaseEvent } as Parameters<
        NonNullable<AgentSubscriber["onEvent"]>
      >[0]);
    emit({ type: EventType.RUN_STARTED, threadId, runId });
    this.began.resolve();
    await this.#finish.promise;
    emit({ type: EventType.RUN_FINISHED, threadId, runId });
    return { result: undefined, newMessages: [] };
  }
  override abortRun(): void {
    this.finish();
  }
  run() {
    return EMPTY;
  }
}

/** 本人从网页发一句。`admitting`：收下以后、开始以前发生的事。 */
function send(
  who: Person,
  messages: Message[],
  admitting: () => Promise<Error | null> = async () => null,
) {
  const agent = new Waits({ agentId: who.agentId });
  agent.setMessages(messages);
  const runId = randomUUID();
  const runner = new PostgresAgentRunner(
    database,
    undefined,
    undefined,
    undefined,
    undefined,
    admitting,
  );
  const input = {
    threadId: who.threadId,
    runId,
    messages,
    state: {},
    tools: [],
    context: [],
    forwardedProps: {},
  };
  const ended = runAsTenant(who.id, () =>
    withSignInFrame(
      async () => ({ userId: who.id, via: "xiongbao" as const }),
      () =>
        asPersonChat(() =>
          lastValueFrom(runner.run({ threadId: who.threadId, agent, input })),
        ),
    ),
  ).then(
    () => null,
    (error: Error) => error.message,
  );
  return { agent, runId, ended };
}

/** 等到成立为止，不成立就由测试自己的时限报。 */
async function until(check: () => Promise<boolean>) {
  while (!(await check())) await Bun.sleep(10);
}

const runner = new PostgresAgentRunner(database);
const check = createTakenCheck({
  database,
  channel: async (actor, channelId) => {
    const [row] = await database
      .select({
        id: intelligenceChannelMappings.channelId,
        threadId: intelligenceChannelMappings.threadId,
      })
      .from(intelligenceChannelMappings)
      .innerJoin(
        channelMemberships,
        eq(channelMemberships.channelId, intelligenceChannelMappings.channelId),
      )
      .where(eq(channelMemberships.userId, actor.id));
    return row?.id === channelId ? row : null;
  },
  took: (threadId, ids, since) => runner.tookMessages(threadId, ids, since),
});
const ask = (who: Person, ids: string[], files: string[] = []) =>
  runAsTenant(who.id, () =>
    check(who.actor, who.channelId, { ids, since: Date.now() - 1000, files }),
  );
const nothing = {
  running: false,
  unclear: false,
  taken: [],
  arriving: [],
  gone: [],
};
/** 已经到了、还没落库：在跑，别再发。 */
const onItsWay = (...ids: string[]) => ({
  ...nothing,
  running: true,
  arriving: ids,
});

test("正在做的：说正在跑；做完的、跑到一半出错的：说收到了；没到的：说没收到", async () => {
  const who = await person();
  const first = said("查一下订单");
  expect(await ask(who, [first.id])).toEqual(nothing);
  const turn = send(who, [first]);
  await turn.agent.began.promise;
  expect(await ask(who, [first.id, "never-sent"])).toEqual(onItsWay(first.id));
  turn.agent.finish();
  expect(await turn.ended).toBeNull();
  expect(await ask(who, [first.id, "never-sent"])).toEqual({
    ...nothing,
    taken: [first.id],
  });

  const second = said("再查一遍");
  const failing = send(who, [first, second]);
  await failing.agent.began.promise;
  failing.agent.abortRun();
  await failing.ended;
  await whenRunPersisted(failing.runId);
  expect((await ask(who, [first.id, second.id]))?.taken).toEqual([
    first.id,
    second.id,
  ]);
});

test("收下了、还在准备员工：说它在路上，不说没收到；挡下来以后才说没收到", async () => {
  const who = await person();
  const words = said("把报价发给客户");
  const ready = Promise.withResolvers<Error | null>();
  const turn = send(who, [words], () => ready.promise);
  expect(await ask(who, [words.id, "never-sent"])).toEqual(onItsWay(words.id));
  // 别人问同一个对话，什么都看不到。
  const other = await person();
  expect(
    await runAsTenant(other.id, () =>
      runner.tookMessages(who.threadId, [words.id], Date.now() - 1000),
    ),
  ).toMatchObject({ arriving: [] });
  ready.resolve(new Error("没有模型"));
  expect(await turn.ended).toBe("没有模型");
  expect(await ask(who, [words.id])).toEqual(nothing);

  const again = said("把报价发给客户");
  const through = Promise.withResolvers<Error | null>();
  const sent = send(who, [again], () => through.promise);
  expect(await ask(who, [again.id])).toEqual(onItsWay(again.id));
  through.resolve(null);
  await sent.agent.began.promise;
  expect(await ask(who, [again.id])).toEqual(onItsWay(again.id));
  sent.agent.finish();
  // 从收尾到落库，一刻也不会答成没收到。
  for (let asked = 0; asked < 20; asked++) {
    const now = await ask(who, [again.id]);
    expect([...(now?.taken ?? []), ...(now?.arriving ?? [])]).toEqual([
      again.id,
    ]);
  }
  await sent.ended;
  expect(await ask(who, [again.id])).toEqual({ ...nothing, taken: [again.id] });
});

test("还没开始就被挡下（没有模型可用、账号整个停用）：没收到，可以重新发", async () => {
  const who = await person();
  const words = said("查一下订单");
  const turn = send(who, [words], async () => new Error("没有模型"));
  expect(await turn.ended).toBe("没有模型");
  expect(turn.agent.ran).toBe(false);
  expect(await ask(who, [words.id])).toEqual(nothing);
});

test("还没开始就断开熊宝、话留在对话里：说收到了；随它发的附件也留住，不会一天后被清掉", async () => {
  const who = await person();
  const id = await file(who);
  const words = withFile(id);
  const turn = send(who, [words], async () => {
    await asPlatform(() =>
      database
        .update(xiongbaoAccountLinks)
        .set({ disabled: true })
        .where(eq(xiongbaoAccountLinks.userId, who.id)),
    );
    return null;
  });
  expect(await turn.ended).toBeNull();
  expect(turn.agent.ran).toBe(false);
  await whenRunPersisted(turn.runId);
  expect(await ask(who, [words.id], [id])).toEqual({
    ...nothing,
    taken: [words.id],
  });
  const [thread] = await runAsTenant(who.id, () =>
    database.select().from(threads).where(eq(threads.id, who.threadId)),
  );
  expect(JSON.stringify(thread?.messagesSnapshot)).toContain(
    NOT_STARTED_CUT_REASON,
  );
  const [row] = await runAsTenant(who.id, () =>
    database
      .select({ attachedAt: attachments.attachedAt })
      .from(attachments)
      .where(eq(attachments.id, id)),
  );
  expect(row?.attachedAt).not.toBeNull();
});

test("服务器刚开跑就断电，没记下这一轮收到了什么：说不准，不说没收到", async () => {
  const who = await person();
  await runAsTenant(who.id, async () => {
    await database
      .insert(threads)
      .values({ id: who.threadId, agentId: who.agentId });
    await database.insert(threadRuns).values({
      id: randomUUID(),
      threadId: who.threadId,
      agentId: who.agentId,
    });
  });
  expect(await ask(who, ["m"])).toEqual({ ...nothing, unclear: true });
});

test("别的服务器上刚开跑、还没记下收到了什么：说它在路上；那边没了声音才说不准", async () => {
  const who = await person();
  const runId = randomUUID();
  await runAsTenant(who.id, async () => {
    await database
      .insert(threads)
      .values({ id: who.threadId, agentId: who.agentId });
    await database
      .insert(threadRuns)
      .values({ id: runId, threadId: who.threadId, agentId: who.agentId });
    await database.insert(threadRunLiveness).values({ runId });
  });
  expect(await ask(who, ["m"])).toEqual(onItsWay("m"));
  await runAsTenant(who.id, () =>
    database
      .update(threadRunLiveness)
      .set({ heartbeatAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(threadRunLiveness.runId, runId)),
  );
  expect(await ask(who, ["m"])).toEqual({ ...nothing, unclear: true });
});

test("这边正跑着一轮，别的服务器又刚收下一句：那一句说在路上，不说没收到", async () => {
  const who = await person();
  const first = said("查一下订单");
  const turn = send(who, [first]);
  await turn.agent.began.promise;
  // 只有这边的一轮：没到的就是没到。
  expect(await ask(who, ["m"])).toMatchObject({ running: true, arriving: [] });
  const runId = randomUUID();
  await runAsTenant(who.id, async () => {
    await until(async () => {
      const rows = await database
        .select({ id: threads.id })
        .from(threads)
        .where(eq(threads.id, who.threadId));
      return rows.length > 0;
    });
    await database
      .insert(threadRuns)
      .values({ id: runId, threadId: who.threadId, agentId: who.agentId });
    await database.insert(threadRunLiveness).values({ runId });
  });
  expect(await ask(who, ["m"])).toMatchObject({
    running: true,
    unclear: false,
    arriving: ["m"],
  });
  turn.agent.finish();
  await turn.ended;
  expect(await ask(who, ["m"])).toEqual(onItsWay("m"));
});

/** 真的走 `/api/runtime/agent/:id/run`，员工是一个真的地址，记下它被叫到的话。 */
function page(who: Person) {
  const called: string[] = [];
  const bot = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { threadId, runId, messages } =
        (await request.json()) as RunAgentInput;
      called.push(String(messages.at(-1)?.id));
      const events = [
        { type: EventType.RUN_STARTED, threadId, runId },
        { type: EventType.RUN_FINISHED, threadId, runId },
      ];
      return new Response(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const row = registeredAgentFromRow({
    id: who.agentId,
    name: "小助理",
    type: "remote_ag_ui",
    configuration: { endpoint: `http://127.0.0.1:${bot.port}/` },
    title: "",
    roleDescription: "Answer.",
  });
  if (!row) throw new Error("no bot");
  const loading = { until: Promise.resolve() };
  const { handler } = mountCopilotRuntime(
    loadConfig(testEnvironment({})),
    createActorAgentResolver({
      model: { provider: "openai", defaultModel: "unused" },
      loadAgents: async () => {
        await loading.until;
        return [row];
      },
      resolveModelApiKey: async () => null,
      agentFetch: createAgentFetch({ allowPrivateHosts: true }),
    }),
    async () => ({ id: who.id, name: "本人" }),
    async () => who.actor,
    { localRunner: runner },
  );
  const runIds: string[] = [];
  const open = (messages: Message[], signal?: AbortSignal) => {
    const runId = randomUUID();
    runIds.push(runId);
    return Promise.resolve(
      handler.fetch(
        new Request(`http://127.0.0.1/api/runtime/agent/${who.agentId}/run`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            threadId: who.threadId,
            runId,
            state: {},
            messages,
            tools: [],
            context: [],
            forwardedProps: {},
          }),
          ...(signal ? { signal } : {}),
        }),
      ),
    );
  };
  const post = (messages: Message[], signal?: AbortSignal) =>
    open(messages, signal)
      .then((response) => response.text())
      .catch(String);
  /** 断了线的页面按「停止」：说得出是哪段对话，说不出是哪一轮。 */
  const stop = () =>
    Promise.resolve(
      handler.fetch(
        new Request(
          `http://127.0.0.1/api/runtime/agent/${who.agentId}/stop/${who.threadId}`,
          { method: "POST" },
        ),
      ),
    ).then((response) => response.json());
  return {
    called,
    loading,
    runIds,
    open,
    post,
    stop,
    close: () => bot.stop(true),
  };
}

for (const heard of [false, true])
  test(`请求刚到、还在读员工名单时浏览器断了，${heard ? "服务器听到了：不会开始，说没收到" : "服务器还不知道：会做，说它在路上"}`, async () => {
    const who = await person();
    const { called, loading, post, close } = page(who);
    try {
      const open = Promise.withResolvers<void>();
      loading.until = open.promise;
      const words = said("把报价发给客户");
      const gone = new AbortController();
      const sent = post([words], gone.signal);
      const asked = async () => ask(who, [words.id]);
      await until(async () => (await asked())?.running === true);
      expect(await asked()).toEqual(onItsWay(words.id));
      if (heard) {
        gone.abort();
        expect(await asked()).toEqual(nothing);
      }
      open.resolve();
      if (heard) await Bun.sleep(300);
      else {
        await sent;
        await until(async () => (await asked())?.taken.length === 1);
      }
      expect(called).toEqual(heard ? [] : [words.id]);
      expect(await asked()).toEqual(
        heard ? nothing : { ...nothing, taken: [words.id] },
      );
    } finally {
      close();
    }
  }, 15_000);

test("话在路上、还在读员工名单：不带编号地问也说在跑，排着的下一句不会自己先发；做完了就不再说在跑", async () => {
  const who = await person();
  const { called, loading, post, close } = page(who);
  try {
    const open = Promise.withResolvers<void>();
    loading.until = open.promise;
    const words = said("把报价发给客户");
    const sent = post([words]);
    await until(async () => (await ask(who, []))?.running === true);
    // 别人问，什么都看不到。
    const other = await person();
    expect(
      await runAsTenant(other.id, () =>
        runner.tookMessages(who.threadId, [], Date.now() - 1000),
      ),
    ).toMatchObject({ running: false });
    open.resolve();
    await sent;
    expect(called).toEqual([words.id]);
    await until(async () => (await ask(who, []))?.running === false);
  } finally {
    close();
  }
}, 15_000);

test("回话没有人读了，那一轮早做完了：不会一直说还在跑", async () => {
  const who = await person();
  const { called, open, close } = page(who);
  try {
    const words = said("把报价发给客户");
    const unread = await open([words]);
    await until(async () => (await ask(who, [words.id]))?.taken.length === 1);
    await until(async () => (await ask(who, []))?.running === false);
    expect(called).toEqual([words.id]);
    await unread.body?.cancel();
  } finally {
    close();
  }
}, 15_000);

test.each([
  ["马上", 0],
  ["过了一分多钟", 70_000],
])(
  "话在路上就按了停止，员工%s才准备好：不会开始，说没收到，可以重新发",
  async (_when, later) => {
    const who = await person();
    const { called, loading, post, stop, close } = page(who);
    try {
      const open = Promise.withResolvers<void>();
      loading.until = open.promise;
      const words = said("把报价发给客户");
      const sent = post([words]);
      await until(async () => (await ask(who, [words.id]))?.running === true);
      // 读名单的只有前一句卡着，停止这个请求不卡。
      loading.until = Promise.resolve();
      expect(await stop()).toMatchObject({ stopped: true });
      setSystemTime(Date.now() + later);
      open.resolve();
      await sent;
      await until(async () => (await ask(who, [words.id]))?.running === false);
      expect(called).toEqual([]);
      // 停的是那一句，不是这段对话：重新发的照样做。
      const again = said("把报价发给客户");
      await post([again]);
      expect(called).toEqual([again.id]);
    } finally {
      setSystemTime();
      close();
    }
  },
  15_000,
);

test("网页上平常按的停止，写明了停哪一轮：员工过了一分多钟才准备好，也不会开始", async () => {
  const who = await person();
  const { called, loading, runIds, post, close } = page(who);
  try {
    const open = Promise.withResolvers<void>();
    loading.until = open.promise;
    const words = said("把报价发给客户");
    const sent = post([words]);
    await until(async () => (await ask(who, [words.id]))?.running === true);
    const runId = runIds.at(-1);
    expect(
      await runAsTenant(who.id, () =>
        runner.stop({ threadId: who.threadId, runId }),
      ),
    ).toBe(true);
    setSystemTime(Date.now() + 70_000);
    open.resolve();
    await sent;
    await until(async () => (await ask(who, [words.id]))?.running === false);
    expect(called).toEqual([]);
  } finally {
    setSystemTime();
    close();
  }
}, 15_000);

test("那一轮已经做完，只是回话还没读完：按停止，答的是没有在跑的，不说停下了", async () => {
  const who = await person();
  const { called, open, stop, close } = page(who);
  try {
    const words = said("把报价发给客户");
    const unread = await open([words]);
    await until(async () => (await ask(who, [words.id]))?.taken.length === 1);
    await until(async () => (await ask(who, []))?.running === false);
    expect(called).toEqual([words.id]);
    // 在电脑上做的外部员工，这时可能还在做。答了停下，本人就不会再按了。
    expect(await stop()).toMatchObject({ stopped: false });
    await unread.body?.cancel();
  } finally {
    close();
  }
}, 15_000);

test("派给别的员工的、发在群组里的：按本人发出时的编号认得出", async () => {
  const who = await person();
  await runAsTenant(who.id, async () => {
    await database.insert(workItems).values({
      kind: CHANNEL_DISPATCH_KIND,
      key: dispatchRunId(who.id, who.channelId, "派的"),
      payload: {},
    });
    await database.insert(groupMessages).values({
      id: "群里的-".concat(who.id),
      ownerUserId: who.id,
      channelId: who.channelId,
      text: "都看看",
      details: {},
    } as never);
  });
  expect(await ask(who, ["派的", `群里的-${who.id}`, "没到的"])).toEqual({
    ...nothing,
    taken: ["派的", `群里的-${who.id}`],
  });
  await asPlatform(() =>
    database.delete(workItems).where(eq(workItems.tenantId, who.id)),
  );
});

test("答员工的提问、还在排队等接着做的：认得出；别人的、别的对话的不算", async () => {
  const who = await person();
  const other = await person();
  const answer = (key: string, from: Person, threadId: string, id?: string) =>
    runAsTenant(who.id, () =>
      database.insert(workItems).values({
        kind: "person.response",
        key,
        payload: {
          ownerUserId: from.id,
          threadId,
          question: id ? { answerId: id } : {},
          response: "按第二版来",
        },
      }),
    );
  const key = `${who.id}:ask`;
  const again = `person-response:${key}2:${randomUUID()}`;
  await answer(key, who, who.threadId);
  await answer(`${key}2`, who, who.threadId, again);
  await answer(`${key}3`, other, who.threadId);
  await answer(`${key}4`, who, other.threadId);
  const ids = ["", "2", "3", "4"].map((n) => `person-response:${key}${n}`);
  // 退回来再答的那一次有自己的编号，头一次的编号不能拿它冒充。
  expect(await ask(who, [...ids, again])).toEqual({
    ...nothing,
    taken: [ids[0], again],
  });
  await asPlatform(() =>
    database.delete(workItems).where(eq(workItems.tenantId, who.id)),
  );
});

test("附件被清掉了：说得出是哪一个；别人的对话、别人的附件、本人别的对话的附件一样都不说", async () => {
  const who = await person();
  const id = await file(who);
  const secondChannelId = `ch-${randomUUID()}`;
  rooms.push(secondChannelId);
  await runAsTenant(who.id, async () => {
    await database
      .insert(channels)
      .values({ id: secondChannelId, name: "另一段对话", description: "" });
    await database
      .insert(channelMemberships)
      .values({ channelId: secondChannelId, userId: who.id });
  });
  const otherChannelFile = await file({ ...who, channelId: secondChannelId });
  const other = await person();
  const lost = randomUUID();
  expect((await ask(who, [], [id, lost, otherChannelFile]))?.gone).toEqual([
    lost,
    otherChannelFile,
  ]);
  expect((await ask(other, [], [id]))?.gone).toEqual([id]);
  expect(
    await runAsTenant(other.id, () =>
      check(other.actor, who.channelId, { ids: ["m"], since: Date.now() }),
    ),
  ).toBeNull();
});
