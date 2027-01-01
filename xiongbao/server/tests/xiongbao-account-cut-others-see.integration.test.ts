/**
 * 一个人的账号停用了、断开了，别人看得到的地方（群里、同事的会话列表、公开频道）不说是谁的账号出了事；本人自己的
 * 对话里要说清楚为什么停。
 *
 * 真的：数据库、熊宝账号服务、断开时的收回、对话运行器、无人值守的一轮、群聊、会话列表、例行任务、Slack 那一路。
 * 假的：模型，说了半句就等着，停下它才收尾。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type AgentSubscriber,
  type BaseEvent,
  EventType,
  type RunAgentInput,
  type RunAgentParameters,
  type RunAgentResult,
} from "@ag-ui/client";
import { inArray, sql } from "drizzle-orm";
import { EMPTY } from "rxjs";
import { TURN_ARTIFACTS_EVENT } from "../../shared/turn-artifacts";
import {
  configureBotLifecycle,
  guardBotTurn,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { takeBackUndone } from "../src/approvals/reopen";
import { createApprovalStore } from "../src/approvals/store";
import { createChannelDispatch } from "../src/channels/dispatch";
import {
  type ChannelActivityEvent,
  createChannelEventHub,
  startChannelActivityListener,
} from "../src/channels/events";
import {
  createGroupConversations,
  createGroupStore,
} from "../src/channels/group";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import { revokedAccess, users, xiongbaoAccountLinks } from "../src/db/schema";
import { createOpenTagTransport } from "../src/delivery/opentag";
import { createDeliveryRouter } from "../src/delivery/router";
import { createDeliveryWebhookRoutes } from "../src/delivery/routes";
import { createDeliveryStore } from "../src/delivery/store";
import { createWaitResumer } from "../src/passwords/resume";
import { createPeopleStore } from "../src/people/store";
import { createPipelineStore } from "../src/pipeline/store";
import { createPipelineStepRunner } from "../src/pipeline/turn-channel";
import { createPrivateShareCheck } from "../src/proactive/private-share";
import { createTurnRunner } from "../src/routines/run-turn";
import { createRoutineRunner } from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import { CARD_CUT_REASON } from "../src/tasks/account-cut";
import { createDelivery } from "../src/tasks/delivery";
import { createTaskProjector } from "../src/tasks/projector";
import { roundOnCard } from "../src/tasks/turn-cards";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_WORDS } from "../src/tenant/voided";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { createWakerGroupLink } from "../src/waker-groups/channel-link";
import { createWorkQueue } from "../src/work/queue";
import type { AccountClient } from "../src/xiongbao-account/client";
import { accountEmail } from "../src/xiongbao-account/identity";
import { createAccountService } from "../src/xiongbao-account/service";
import {
  configureSignIn,
  createSignInOfWork,
  FLOW_CUT_REASON,
  pauseAccountWork,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(database);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const identity = createThreadIdentity("test-deployment");
const channelStore = createChannelStore(database, profiles, identity);
const people = createPeopleStore(database, []);
const runner = new PostgresAgentRunner(database);
/** 断开时中止正在跑的流程，由用到流程的那一条接上。 */
const hooks: {
  abortRun: (run: { tenantId: string; runId: string }) => Promise<unknown>;
} = { abortRun: async () => {} };
const disabled = new Map<string, boolean>();
const account = async (id: string) => ({
  id,
  userName: "熊宝用户",
  disabled: disabled.get(id) ?? false,
});
const service = createAccountService({
  database,
  client: {
    exchange: account,
    user: account,
    entitlement: async () => ({ plan: "free", expiresAt: null }),
  } as unknown as AccountClient,
  createUser: async () => {
    throw new Error("这里的人都是先建好的");
  },
  pauseWork: (userId: string) =>
    pauseAccountWork({ database, abortRun: hooks.abortRun }, userId),
  takeBackUndone: (transaction, userId) =>
    takeBackUndone(transaction, userId, board),
  onDisabled: async (userId: string) => {
    if (await isAccessRevoked(database, userId)) {
      await runner.stopTenant(userId);
      return;
    }
    await pauseAccountWork({ database, abortRun: hooks.abortRun }, userId);
    await runner.stopTenant(userId, { keepOwn: true });
  },
});

const made: string[] = [];
const emails: string[] = [];
/** 同事开着的页面连着的那条长连接：桌面通知就用它收到的话。 */
const hub = createChannelEventHub();
let listener: Awaited<ReturnType<typeof startChannelActivityListener>>;
beforeAll(async () => {
  listener = await startChannelActivityListener(testDatabaseUrl(), hub);
  configureSignIn({ database });
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId) => isAccessRevoked(database, userId),
  });
});
afterAll(async () => {
  await listener.stop();
  resetBotLifecycleForTests();
  configureSignIn({});
  await asPlatform(async () => {
    await database
      .delete(revokedAccess)
      .where(inArray(revokedAccess.email, emails));
    await database.delete(users).where(inArray(users.id, made));
  });
  await database.$client.end({ timeout: 5 });
});

type Stop = "只断开熊宝" | "只有熊宝账号的人账号停用" | "管理员停用";
const STOPS: Stop[] = ["只断开熊宝", "只有熊宝账号的人账号停用", "管理员停用"];

async function person(stop?: Stop) {
  const id = `others-${randomUUID()}`;
  const accountId = randomUUID();
  const email =
    stop === "只有熊宝账号的人账号停用"
      ? accountEmail(accountId)
      : `${id}@others.test`;
  made.push(id);
  emails.push(email);
  await asPlatform(() =>
    database.insert(users).values({ id, email, name: stop ? "小王" : "小李" }),
  );
  if (stop && stop !== "管理员停用")
    await runAsTenant(id, () =>
      database.insert(xiongbaoAccountLinks).values({
        tenantId: id,
        userId: id,
        accountId,
        userName: "熊宝用户",
      }),
    );
  const actor: AgentActor = { id, role: "user" };
  return {
    actor,
    id,
    email,
    stop: async () => {
      if (stop === "管理员停用") {
        await asPlatform(() => people.revoke(id, "boss"));
        return;
      }
      disabled.set(accountId, true);
      await service.check(accountId);
    },
  };
}

/** 说了半句就等着的员工。 */
class HalfSaid extends AbstractAgent {
  readonly said = Promise.withResolvers<void>();
  readonly #finish = Promise.withResolvers<void>();
  finish = () => this.#finish.resolve();
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    const { threadId, runId } = parameters as RunAgentInput;
    const messageId = `reply-${runId}`;
    const emit = (event: object) =>
      subscriber?.onEvent?.({ event: event as BaseEvent } as Parameters<
        NonNullable<AgentSubscriber["onEvent"]>
      >[0]);
    emit({ type: EventType.RUN_STARTED, threadId, runId });
    emit({ type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" });
    emit({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: "我先看看",
    });
    emit({ type: EventType.TEXT_MESSAGE_END, messageId });
    this.messages = [
      ...this.messages,
      { id: messageId, role: "assistant", content: "我先看看" },
    ] as typeof this.messages;
    this.said.resolve();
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

function turnOf() {
  const agent = new HalfSaid();
  const turn = createTurnRunner({
    admission: ({ ownerUserId, agentId, signal }) =>
      guardBotTurn({ ownerUserId, agentId, signal }),
    intelligence: {
      getOrCreateThread: async ({ threadId }: { threadId: string }) => ({
        thread: { id: threadId },
        created: false,
      }),
      getThreadMessages: async () => ({ messages: [] }),
      ɵacquireThreadLock: async (lock: {
        threadId: string;
        runId: string;
      }) => ({ ...lock, joinToken: "test" }),
      ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
      ɵcleanupThreadLock: async () => undefined,
    } as never,
    runner: runner as never,
    buildAgentFor: async ({ agentId }) => {
      agent.agentId = agentId;
      return agent;
    },
  });
  return { agent, turn };
}

const bot = async (owner: AgentActor, name: string) =>
  (
    await runAsTenant(owner.id, () =>
      profiles.create(owner, {
        name,
        title: "助理",
        roleDescription: "简短回答。",
        visibility: "public",
      }),
    )
  ).id;

const groupsOf = (
  runTurn: Parameters<typeof createGroupConversations>[0]["runTurn"],
  more: Partial<Parameters<typeof createGroupConversations>[0]> = {},
) =>
  createGroupConversations({
    store: createGroupStore(database, () => identity.mint()),
    queue: createWorkQueue(database),
    owner: `others-${randomUUID()}`,
    roster: async (ownerUserId, channelId) => {
      const actor: AgentActor = { id: ownerUserId, role: "user" };
      const channel = await channelStore.get(actor, channelId);
      if (!channel || channel.agentIds.length < 2) return null;
      const bots = [];
      for (const agentId of channel.agentIds) {
        const profile = await profiles.get(actor, agentId);
        if (profile) bots.push({ id: agentId, name: profile.name });
      }
      return bots;
    },
    runTurn,
    caps: { maxDepth: 1, maxPerRun: 2 },
    mayAddress: async () => true,
    auditStore: { insert: async () => {} },
    createChannel: (ownerUserId, agentIds, options) =>
      channelStore.create({ id: ownerUserId, role: "user" }, agentIds, options),
    activity: async (turn, agentId, text, sourceId) =>
      channelStore.recordActivity(
        { id: turn.ownerUserId, role: "user" },
        turn.channelId,
        { text, agentId, at: new Date() },
        { id: sourceId },
      ),
    board,
    progressEveryMs: 0,
    ...more,
  });

/** 小王发起的群，小李也在。 */
async function group(
  stop: Stop,
  runTurn: Parameters<typeof createGroupConversations>[0]["runTurn"],
  more: Partial<Parameters<typeof createGroupConversations>[0]> = {},
) {
  const wang = await person(stop);
  const li = await person();
  const ada = await bot(wang.actor, "小艾");
  const grace = await bot(wang.actor, "小格");
  const conversations = groupsOf(runTurn, more);
  const channel = await runAsTenant(wang.id, () =>
    conversations.create(wang.id, { agentIds: [ada, grace] }),
  );
  await runAsTenant(wang.id, () =>
    conversations.addMember(wang.id, channel.id, { email: li.email }),
  );
  const live: ChannelActivityEvent[] = [];
  hub.register(li.id, (text) => live.push(JSON.parse(text)));
  /** 小李看得到的一切：群里的话（整行，带细节）、会话列表的预览、开着的页面当场收到的。 */
  const liSees = async () => {
    const preview = (
      await runAsTenant(li.id, () => channelStore.list(li.actor))
    ).channels
      .filter(({ id }) => id === channel.id)
      .map(({ lastMessage }) => lastMessage);
    // 实时消息在写入以后才送到：等到和预览是同一句的那一条。
    if (preview[0])
      await until(() =>
        live.some(({ lastMessage }) => lastMessage === preview[0]),
      );
    return {
      messages: await runAsTenant(li.id, () =>
        conversations.list(li.id, channel.id),
      ),
      raw: await runAsTenant(li.id, () =>
        database.execute(
          sql`select * from group_messages where channel_id = ${channel.id}`,
        ),
      ),
      preview,
      live,
    };
  };
  return { wang, li, ada, grace, conversations, channel, liSees };
}

/** 说出了是账号出的事。 */
const TELLS =
  /熊宝账号|停用|注销|断开|访问权限|收回|revoked|disabled|suspend|deactivat|no longer has access/i;

const within = <T>(work: Promise<T>, ms = 15_000) =>
  Promise.race([
    work,
    Bun.sleep(ms).then(() => {
      throw new Error("等太久了");
    }),
  ]);

const until = async (ready: () => boolean | Promise<boolean>) => {
  for (let n = 0; n < 500 && !(await ready()); n += 1) await Bun.sleep(10);
  expect(await ready()).toBe(true);
};

type Person = Awaited<ReturnType<typeof person>>;
/** 一个绑好的 Slack 身份：`say()` 在公开频道里 @ 一次员工，答回贴在频道里的那句话。 */
async function slack(
  wang: Person,
  ada: string,
  channel: { id: string; threadId: string },
  runTurn: Parameters<typeof createDeliveryRouter>[0]["runTurn"],
) {
  const store = createDeliveryStore(database);
  const realm = `T${randomUUID().slice(0, 8)}`;
  const user = `U${randomUUID().slice(0, 8)}`;
  const scope = {
    ownerUserId: wang.id,
    agentId: ada,
    channelId: channel.id,
    threadId: channel.threadId,
  };
  await runAsTenant(wang.id, () =>
    store.bind({
      ...scope,
      transport: "slack",
      realm,
      identity: user,
      address: user,
    }),
  );
  const router = createDeliveryRouter({
    store,
    queue: createWorkQueue(database),
    owner: `others-${randomUUID()}`,
    authoriseScope: async () => !(await isAccessRevoked(database, wang.id)),
    scopeFor: async () => scope,
    runTurn,
    providers: {},
  } as Parameters<typeof createDeliveryRouter>[0]);
  const secret = "x".repeat(48);
  const routes = createDeliveryWebhookRoutes({
    router,
    store,
    scopeFor: async () => scope,
    slack: createOpenTagTransport({ secret }),
    ingestSlack: async () => ({ matched: 0, deliveries: [] }),
  } as unknown as Parameters<typeof createDeliveryWebhookRoutes>[0]);
  const say = async () => {
    const response = await routes.request("/opentag/agent", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        threadId: "slack-thread",
        runId: "run1",
        state: {},
        tools: [],
        forwardedProps: {},
        messages: [{ id: "m1", role: "user", content: "查一下订单" }],
        context: [
          {
            description: "xiongbao.sender",
            value: JSON.stringify({
              user: `slack:${realm}:${user}`,
              event: `Ev${randomUUID()}`,
              mentioned: true,
              // 公开频道，不是私信。
              conversation: { id: "C0123456789", kind: "channel" },
            }),
          },
        ],
      }),
    });
    return (await response.text())
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: "))
      .map((chunk) => JSON.parse(chunk.slice(6)))
      .map((event) => event.delta ?? event.message ?? "")
      .join("");
  };
  return { say };
}

test.each(STOPS)(
  "Slack 公开频道里 @ 员工，正说到一半：%s，员工贴回频道的那句话",
  async (stop) => {
    const wang = await person(stop);
    const ada = await bot(wang.actor, "小艾");
    const channel = await runAsTenant(wang.id, () =>
      channelStore.create(wang.actor, [ada]),
    );
    const { agent, turn } = turnOf();
    const { say } = await slack(wang, ada, channel, (input) =>
      turn({
        ownerUserId: input.ownerUserId,
        routineId: `delivery:${input.runId}`,
        runId: input.runId,
        agentId: input.agentId,
        threadId: input.threadId,
        instruction: input.text,
        initiator: { kind: "person" },
        signal: input.signal,
      } as never),
    );
    const posted = say();
    await within(agent.said.promise);
    await wang.stop();
    const said = await within(posted);
    agent.finish();
    expect(said).not.toMatch(TELLS);
  },
  30_000,
);

test.each(STOPS)(
  "例行任务发在多人群里，正做到一半：%s，同事在会话列表里看到的",
  async (stop) => {
    const { wang, ada, channel, liSees } = await group(stop, async () => ({
      replyText: "",
    }));
    const routineStore = createRoutineStore(database);
    // 谁都可以把例行任务放进自己在的群里。
    const routine = await runAsTenant(wang.id, () =>
      routineStore.create({
        ownerUserId: wang.id,
        agentId: ada,
        instruction: "每天早上查一下订单",
        cron: "0 9 * * *",
        timezone: "Asia/Shanghai",
        channelId: channel.id,
      } as Parameters<typeof routineStore.create>[0]),
    );
    const { agent, turn } = turnOf();
    const routines = createRoutineRunner({
      routineStore,
      channelStore,
      runTurn: turn,
      accessRevokedOf: (userId: string) => isAccessRevoked(database, userId),
      signInOf: createSignInOfWork({ database, abortRun: async () => {} }),
    } as unknown as Parameters<typeof createRoutineRunner>[0]);
    const { runId } = await runAsTenant(wang.id, () =>
      routineStore.insertRun(routine.id),
    );
    const ran = asPlatform(() => routines.run(runId));
    await within(agent.said.promise);
    await wang.stop();
    await within(ran);
    const { preview, live } = await liSees();
    expect(JSON.stringify([preview, live])).not.toMatch(TELLS);
  },
  30_000,
);

test.each(STOPS)(
  "群里问员工，正说到一半：%s，同事看到的",
  async (stop) => {
    const { agent, turn } = turnOf();
    const { wang, ada, conversations, channel, liSees } = await group(
      stop,
      turn,
    );
    await runAsTenant(wang.id, () =>
      conversations.send(wang.id, channel.id, {
        id: `m-${randomUUID()}`,
        text: "查一下订单",
        agentId: ada,
      }),
    );
    const swept = runAsTenant("platform", () => conversations.sweep());
    await within(agent.said.promise);
    await wang.stop();
    await within(swept);
    const seen = await liSees();
    expect(JSON.stringify(seen)).not.toMatch(TELLS);
  },
  30_000,
);

test.each(STOPS)(
  "群里排着队还没开始：%s，同事看到的",
  async (stop) => {
    const { turn } = turnOf();
    const { wang, ada, conversations, channel, liSees } = await group(
      stop,
      turn,
    );
    await runAsTenant(wang.id, () =>
      conversations.send(wang.id, channel.id, {
        id: `m-${randomUUID()}`,
        text: "查一下订单",
        agentId: ada,
      }),
    );
    await wang.stop();
    for (let n = 0; n < 6; n += 1)
      await runAsTenant("platform", () => conversations.sweep()).catch(
        () => false,
      );
    const seen = await liSees();
    expect(JSON.stringify(seen)).not.toMatch(TELLS);
  },
  30_000,
);

test.each(
  STOPS.flatMap((stop) => [
    { stop, check: "真的" },
    { stop, check: "正好出错" },
  ]),
)(
  "群里正说到一半、已经留下文件，分享检查 %o：同事看到的",
  async ({ stop, check }) => {
    const { agent, turn } = turnOf();
    const { wang, ada, conversations, channel, liSees } = await group(
      stop,
      (async (input: Record<string, unknown>) => {
        (
          input.onCustom as
            | ((event: { name: string; value: unknown }) => void)
            | undefined
        )?.({
          name: TURN_ARTIFACTS_EVENT,
          value: {
            botId: input.agentId,
            files: [
              { path: "订单.csv", bytes: 1, modifiedMs: 1, change: "new" },
            ],
            scanned: 1,
            scanTruncated: false,
            omitted: 0,
          },
        });
        return turn(input as never);
      }) as never,
      {
        privateShare:
          check === "真的"
            ? createPrivateShareCheck({
                approvals: createApprovalStore(database),
              })
            : async () => {
                throw new Error("分享检查没连上");
              },
      },
    );
    await runAsTenant(wang.id, () =>
      conversations.send(wang.id, channel.id, {
        id: `m-${randomUUID()}`,
        text: "查一下订单",
        agentId: ada,
      }),
    );
    const swept = runAsTenant("platform", () => conversations.sweep());
    await within(agent.said.promise);
    await wang.stop();
    await within(swept);
    const seen = await liSees();
    expect(JSON.stringify(seen)).not.toMatch(TELLS);
  },
  30_000,
);

test.each(STOPS)(
  "停了以后再在 Slack 公开频道里 @ 员工：%s，员工贴回频道的那句话",
  async (stop) => {
    const wang = await person(stop);
    const ada = await bot(wang.actor, "小艾");
    const channel = await runAsTenant(wang.id, () =>
      channelStore.create(wang.actor, [ada]),
    );
    const { say } = await slack(wang, ada, channel, async () => ({
      replyText: "查好了",
    }));
    await wang.stop();
    const said = await within(say());
    expect(said).not.toMatch(TELLS);
  },
  30_000,
);

test("恢复以后说「停用前的活作废了」：同事在会话列表里看不出是谁停用过，本人和员工的单聊里照原话说", async () => {
  const { wang, ada, channel, liSees } = await group(
    "管理员停用",
    async () => ({
      replyText: "",
    }),
  );
  const own = await runAsTenant(wang.id, () =>
    channelStore.create(wang.actor, [ada]),
  );
  const said = VOIDED_WORDS.filter((text) => text.startsWith("账号停用过"));
  expect(said.length).toBe(VOIDED_WORDS.length / 2);
  for (const [n, text] of said.entries()) {
    for (const { id } of [channel, own])
      await runAsTenant(wang.id, () =>
        channelStore.recordActivity(wang.actor, id, {
          text,
          agentId: ada,
          at: new Date(Date.now() + 1000 * (n + 1)),
        }),
      );
    const { preview } = await liSees();
    expect(preview).toEqual([expect.stringContaining("不会自己接着做")]);
    expect(JSON.stringify(preview)).not.toMatch(TELLS);
    const mine = await runAsTenant(wang.id, () =>
      channelStore.list(wang.actor),
    );
    expect(
      mine.channels.find(({ id }) => id === own.id)?.lastMessage,
    ).toStartWith("账号停用过");
  }
}, 30_000);

test.each(["正说到一半", "还排着队"])(
  "一对一派活，%s就断开了熊宝：本人在自己的卡片、对话或会话列表里看得到为什么停",
  async (when) => {
    const wang = await person("只断开熊宝");
    const ada = await bot(wang.actor, "小艾");
    const channel = await runAsTenant(wang.id, () =>
      channelStore.create(wang.actor, [ada]),
    );
    const { agent, turn } = turnOf();
    const dispatch = createChannelDispatch({
      queue: createWorkQueue(database),
      owner: `others-${randomUUID()}`,
      board,
      channel: (actor, id) => channelStore.get(actor, id),
      bot: async (actor, id) => {
        if (await isAccessRevoked(database, actor.id)) return null;
        const profile = await profiles.get(actor, id);
        return profile ? { id, name: profile.name } : null;
      },
      actorFor: async (id) => ({ id, role: "user" }),
      runTurn: turn,
      activity: async ({ actor, channelId, pinnedAgentId, text, sourceId }) =>
        channelStore.recordActivity(
          actor,
          channelId,
          { text, agentId: pinnedAgentId, at: new Date() },
          { id: sourceId },
        ),
    });
    const { taskId } = await runAsTenant(wang.id, () =>
      dispatch.submit(wang.actor, channel.id, {
        id: randomUUID(),
        agentId: ada,
        text: "查一下订单",
      }),
    );
    if (when === "还排着队") {
      await wang.stop();
      await within(asPlatform(() => dispatch.sweep()));
    } else {
      const swept = asPlatform(() => dispatch.sweep());
      await within(agent.said.promise);
      await wang.stop();
      await within(swept);
    }
    await Bun.sleep(300);
    const mine = await runAsTenant(wang.id, async () => ({
      card: await database.execute(
        sql`select status, last_error from tasks where id = ${taskId}`,
      ),
      cardLines: await database.execute(
        sql`select kind, detail from task_events where task_id = ${taskId} order by created_at`,
      ),
      preview: (await channelStore.list(wang.actor)).channels.map(
        ({ lastMessage }) => lastMessage,
      ),
      thread: await database.execute(
        sql`select e.seq, e.event #>> '{}' as event from thread_run_events e where e.thread_id = ${channel.threadId} order by 1`,
      ),
    }));
    expect(JSON.stringify(mine)).toMatch(/熊宝账号/);
  },
  30_000,
);

test.each(STOPS)(
  "多人群里的例行任务停在「请你到电脑上来一下」，本人弄完了，员工接着说到一半：%s，同事在会话列表里看到的",
  async (stop) => {
    const { wang, ada, channel, liSees } = await group(stop, async () => ({
      replyText: "",
    }));
    const routineStore = createRoutineStore(database);
    const routine = await runAsTenant(wang.id, () =>
      routineStore.create({
        ownerUserId: wang.id,
        agentId: ada,
        instruction: "每天早上查一下订单",
        cron: "0 9 * * *",
        timezone: "Asia/Shanghai",
        channelId: channel.id,
      } as Parameters<typeof routineStore.create>[0]),
    );
    const { runId } = await runAsTenant(wang.id, () =>
      routineStore.insertRun(routine.id),
    );
    const waitId = randomUUID();
    await runAsTenant(wang.id, () =>
      database.execute(
        sql`update routine_runs set status = 'waiting', waiting = ${JSON.stringify({ kind: "computer", waitId })}::text::jsonb where id = ${runId}`,
      ),
    );
    const { agent, turn } = turnOf();
    const resume = createWaitResumer({
      database,
      resumeResponsibility: async () => {
        throw new Error("这里没有长期目标");
      },
      continueTurn: (input) =>
        turn({
          ownerUserId: input.ownerUserId,
          routineId: "computer-wait",
          agentId: input.botId,
          threadId: input.snapshot.threadId,
          instruction: "接着做",
          initiator: { kind: "routine", id: routine.id },
        } as never),
      // 和 index.ts 的 `recordWaitReply` 一样。
      recordReply: async ({ ownerUserId, channelId, botId, text, messageId }) =>
        channelStore.recordActivity(
          { id: ownerUserId, role: "user" },
          channelId,
          { text, agentId: botId, at: new Date() },
          { id: messageId },
        ),
    });
    const resumed = runAsTenant(wang.id, () =>
      resume({
        key: "waitId",
        id: waitId,
        ownerUserId: wang.id,
        botId: ada,
        continuation: {
          runId: randomUUID(),
          threadId: `${channel.id}-thread`,
          toolCallId: "call-1",
          toolName: "computer_request_takeover",
          args: {},
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
          initiator: { kind: "routine", id: routine.id },
        },
        content: "弄好了",
        messageId: () => `computer-wait-result:${waitId}`,
      } as never),
    ).catch((error: unknown) => `抛出：${error}`);
    await within(agent.said.promise);
    await wang.stop();
    await within(resumed);
    const { preview, live } = await liSees();
    expect(JSON.stringify([preview, live])).not.toMatch(TELLS);
  },
  30_000,
);

test("同事招聘的外部员工正在开工，提问的人断开了熊宝：同事的跟进卡上不写是谁的账号", async () => {
  const { agent, turn } = turnOf();
  const hired = { by: "", bot: "" };
  const { wang, li, ada, conversations, channel } = await group(
    "只断开熊宝",
    turn,
    {
      delivery: createDelivery(database),
      roster: async (ownerUserId, channelId) => {
        const found = await channelStore.get(
          { id: ownerUserId, role: "user" },
          channelId,
        );
        return (found?.agentIds ?? []).map((id) => ({
          id,
          name: id === hired.bot ? "小艾" : "小格",
          ...(id === hired.bot ? { hiredBy: hired.by } : {}),
        }));
      },
    },
  );
  Object.assign(hired, { by: li.id, bot: ada });
  await runAsTenant(wang.id, () =>
    conversations.send(wang.id, channel.id, {
      id: `m-${randomUUID()}`,
      text: "查一下订单",
      agentId: ada,
    }),
  );
  const [bound] = (await asPlatform(() =>
    database.execute(
      sql`select thread_id from group_bot_threads where channel_id = ${channel.id} and agent_id = ${ada}`,
    ),
  )) as unknown as { thread_id: string }[];
  // 小李名下正跟着的一张卡：这位外部员工上一次的活，还没验收。
  const cardId = await runAsTenant(li.id, () =>
    board.opened({
      tenantId: li.id,
      title: "上一次的活",
      executorAgentId: ada,
      source: "chat",
      channelRef: channel.id,
      threadRef: bound?.thread_id,
      runRef: `prev-${randomUUID()}`,
    } as never),
  );
  await runAsTenant(li.id, () =>
    database.execute(
      sql`update tasks set tracked = true, accepted_at = now(), thread_ref = ${bound?.thread_id} where id = ${cardId}`,
    ),
  );
  const swept = runAsTenant("platform", () => conversations.sweep());
  await within(agent.said.promise);
  await wang.stop();
  await within(swept);
  const [card, ...lines] = await runAsTenant(li.id, async () => [
    ...((await database.execute(
      sql`select last_error from tasks where id = ${cardId}`,
    )) as unknown as { last_error: string | null }[]),
    ...((await database.execute(
      sql`select kind, detail from task_events where task_id = ${cardId}`,
    )) as unknown as object[]),
  ]);
  // 断开时卡已经停住了；没排上的这一轮不算有人接着做，卡上那句还在。
  expect(card).toEqual({
    last_error: expect.stringContaining("这件活先停在这里，不催员工接着做"),
  });
  expect(JSON.stringify([card, lines])).not.toMatch(TELLS);
}, 30_000);

/** 群里的一次流程，只有一步，小艾正做到一半；断开熊宝会停下它。`leave`：小王退群，群交给小李。 */
async function flowHalfway() {
  const { wang, li, ada, channel } = await group("只断开熊宝", async () => ({
    replyText: "",
  }));
  const link = createWakerGroupLink({
    database,
    groupStore: createGroupStore(database, () => identity.mint()),
  });
  await runAsTenant(wang.id, () => link.linkChannel(channel.id));
  const [row] = (await asPlatform(() =>
    database.execute(
      sql`select waker_group_id from channels where id = ${channel.id}`,
    ),
  )) as unknown as { waker_group_id: string }[];
  const { agent, turn } = turnOf();
  const pipeline = createPipelineStore({
    database,
    board,
    canUse: async () => true,
    executeStep: createPipelineStepRunner({ runTurn: turn }),
  });
  hooks.abortRun = (run) => pipeline.abort({ ...run, reason: FLOW_CUT_REASON });
  const runId = await runAsTenant(wang.id, async () => {
    const templateId = await pipeline.createTemplate({
      tenantId: wang.id,
      groupId: String(row?.waker_group_id),
      name: "周报",
      createdBy: wang.id,
      steps: [{ id: "one", agentId: ada, instruction: "写周报" }],
    } as Parameters<typeof pipeline.createTemplate>[0]);
    const started = await pipeline.start({
      tenantId: wang.id,
      templateId,
      task: "写周报",
      initiatedBy: wang.id,
    });
    return started.runId;
  });
  const driving = runAsTenant(wang.id, () =>
    pipeline.advance({ tenantId: wang.id, runId }),
  );
  await within(agent.said.promise);
  const stepsFor = async (tenantId: string) =>
    (await runAsTenant(tenantId, () => pipeline.inspect({ tenantId, runId })))
      ?.steps ?? [];
  const leave = () =>
    runAsTenant(wang.id, () => link.leave(wang.id, channel.id));
  return { wang, li, ada, agent, driving, stepsFor, leave };
}

test("群里的流程跑到一半断开了熊宝，后来群交给同事：同事打开这次运行，看不到是谁的账号", async () => {
  try {
    const { wang, li, driving, stepsFor, leave } = await flowHalfway();
    await wang.stop();
    await within(driving);
    const errorsFor = async (tenantId: string) =>
      (await stepsFor(tenantId)).map(({ error }) => error);
    expect(await errorsFor(wang.id)).toEqual([FLOW_CUT_REASON]);
    // 他还能用邮箱登录；过后自己退出这个群，群交给小李。
    await leave();
    const seen = await errorsFor(li.id);
    expect(seen).toEqual([expect.stringContaining("这次运行停在这一步")]);
    expect(JSON.stringify(seen)).not.toMatch(TELLS);
  } finally {
    hooks.abortRun = async () => {};
  }
}, 30_000);

test.each(["正做到一半", "说完了，还没交"])(
  "协作小组里的一步，员工接下了那张卡，%s时断开了熊宝：卡上、卡的经过里都不说是谁的账号；本人自己的卡照原话说",
  async (when) => {
    try {
      const { wang, li, ada, agent, driving, stepsFor, leave } =
        await flowHalfway();
      const delivery = createDelivery(database);
      /** 员工在 `runId` 这一轮里用 accept_task 接下一张卡，和 tasks/delivery-tools.ts 一样。 */
      const takeOn = async (cardId: string, runId: string) => {
        const taken = await delivery.accept(wang.id, cardId, {
          eventId: randomUUID(),
          runId,
          threadRef: `group-run-${runId}`,
          dueAt: null,
          actor: `agent:${ada}`,
        });
        expect(taken).not.toBeNull();
        roundOnCard(runId, wang.id, cardId);
        return cardId;
      };
      const [step] = await stepsFor(wang.id);
      const round = String(step?.runRef);
      const crews = await takeOn(String(step?.taskId), round);
      const chat = randomUUID();
      const own = await takeOn(
        String(
          await board.opened({
            tenantId: wang.id,
            title: "发报价",
            source: "chat",
            executorAgentId: ada,
            runRef: chat,
          }),
        ),
        chat,
      );
      const why = async (reader: string, cardId: string) =>
        (
          (await runAsTenant(reader, () =>
            database.execute(
              sql`select last_error from tasks where id = ${cardId}`,
            ),
          )) as unknown as { last_error: string | null }[]
        ).map((card) => card.last_error);
      /** 卡的经过，断开时停在这里也记在里面。 */
      const lines = async (cardId: string) =>
        (await runAsTenant(wang.id, () =>
          database.execute(
            sql`select kind, detail from task_events where task_id = ${cardId}`,
          ),
        )) as unknown as { kind: string; detail: { runId?: string } }[];
      /** 做这一步的那一轮收了尾，也记到卡上了。 */
      const over = async () => {
        await within(driving);
        await until(async () =>
          (await lines(crews)).some(
            ({ kind, detail }) =>
              ["run_ended", "run_failed"].includes(kind) &&
              detail.runId === round,
          ),
        );
      };
      if (when === "说完了，还没交") {
        agent.finish();
        await over();
      }
      await wang.stop();
      await over();
      expect(await why(wang.id, own)).toEqual([CARD_CUT_REASON]);
      expect(JSON.stringify(await lines(own))).toContain(CARD_CUT_REASON);
      // 停在这里、怎么接着做，照样说。
      const said = [expect.stringMatching(/^先不催员工接着做。.*再催/)];
      expect(await why(wang.id, crews)).toEqual(said);
      const told = JSON.stringify(await lines(crews));
      expect(told).toContain("先不催员工接着做");
      expect(told).not.toMatch(TELLS);
      await leave();
      const seen = await why(li.id, crews);
      expect(seen).toEqual(said);
      expect(JSON.stringify(seen)).not.toMatch(TELLS);
      // 接手的同事取消了它，「再催就接着做」不再作数。
      await delivery.cancelTask(li.id, crews, `user:${li.id}`);
      expect(await why(li.id, crews)).toEqual([null]);
    } finally {
      hooks.abortRun = async () => {};
    }
  },
  30_000,
);
