import { afterAll, beforeAll, expect, test } from "bun:test";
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
import type { AgentActor } from "../src/agents/profile-types";
import { CHANNEL_DISPATCH_KIND, dispatchRunId } from "../src/channels/dispatch";
import { createTakenCheck } from "../src/channels/taken";
import { createDatabase } from "../src/db/client";
import {
  agents,
  attachments,
  channelMemberships,
  channels,
  groupMessages,
  intelligenceChannelMappings,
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
const nothing = { running: false, unclear: false, taken: [], gone: [] };

test("正在做的：说正在跑；做完的、跑到一半出错的：说收到了；没到的：说没收到", async () => {
  const who = await person();
  const first = said("查一下订单");
  expect(await ask(who, [first.id])).toEqual(nothing);
  const turn = send(who, [first]);
  await turn.agent.began.promise;
  expect((await ask(who, [first.id]))?.running).toBe(true);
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
