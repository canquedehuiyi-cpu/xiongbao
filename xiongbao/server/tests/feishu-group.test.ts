import { describe, expect, test } from "bun:test";
import { type ApprovalRecord, approvalAction } from "../src/approvals/types";
import type { ChatConnection, ChatIdentity } from "../src/db/schema/chat-apps";
import { createCardActionSigner } from "../src/delivery/cards";
import {
  createFeishuInbound,
  type FeishuMention,
  feishuGroupBody,
  feishuLeadsWithPerson,
  feishuMentionsBot,
  parseFeishuMessageEvent,
  withoutFeishuAtTags,
} from "../src/delivery/feishu/inbound";
import type { ConverseResult } from "../src/delivery/router";
import { currentTenant } from "../src/tenant/context";

/**
 * 飞书群聊准入（借鉴 DeepSeek super-agent）：群里只接 @ 了机器人、发消息的人已绑定的消息，按那个人
 * 自己派活；在这个群话题自己的对话里跑、不带私人记忆；回复回到话题，审批私聊发给本人。
 */

const BOT = "ou_bot";

const connection: ChatConnection = {
  id: "chatconn_1",
  tenantId: "platform",
  platform: "feishu",
  appId: "cli_live",
  appName: "熊宝助理",
  credentialId: "00000000-0000-4000-8000-000000000001",
  receiveMode: "ws",
  status: "connected",
  lastError: null,
  lastConnectedAt: new Date(),
  createdAt: new Date(),
  updatedAt: new Date(),
};

function alice(lastAgentId: string | null = null): ChatIdentity {
  return {
    id: "chatid_alice",
    tenantId: "user-alice",
    connectionId: connection.id,
    userId: "user-alice",
    platform: "feishu",
    platformUserId: "ou_alice",
    displayName: "Alice",
    lastAgentId,
    recentMessageIds: [],
    boundAt: new Date(),
    updatedAt: new Date(),
  };
}

const botMention: FeishuMention & { id: { open_id: string } } = {
  key: "@_user_1",
  openId: BOT,
  id: { open_id: BOT },
  name: "熊宝助理",
};

function groupEvent(input: {
  messageId: string;
  from?: string;
  text?: string;
  rootId?: string;
  mentions?: { key: string; id?: { open_id?: string }; name: string }[];
  messageType?: string;
}) {
  return {
    header: { event_type: "im.message.receive_v1", event_id: input.messageId },
    event: {
      sender: { sender_id: { open_id: input.from ?? "ou_alice" } },
      message: {
        message_id: input.messageId,
        chat_id: "oc_team",
        chat_type: "group",
        message_type: input.messageType ?? "text",
        ...(input.rootId ? { root_id: input.rootId } : {}),
        content: JSON.stringify({ text: input.text ?? "" }),
        mentions: input.mentions ?? [
          { key: botMention.key, id: botMention.id, name: botMention.name },
        ],
      },
    },
  };
}

function harness(
  options: {
    identity?: ChatIdentity | null;
    converse?: (input: { text: string }) => ConverseResult;
    /** 员工手上还有一件。 */
    busy?: boolean;
    botOpenId?: string | null;
    /** The Bot this person last worked with in a thread, by its key. */
    threadAgents?: Record<string, string>;
    /** Whether a posted link code was a live one (`revokeLinkCode`). */
    liveCode?: boolean;
  } = {},
) {
  const identity = options.identity === undefined ? alice() : options.identity;
  const replies: { messageId: string; text: string; inThread: boolean }[] = [];
  const texts: { openId: string; text: string }[] = [];
  const cards: { openId: string }[] = [];
  const threads: { key: string; title: string; agentId: string }[] = [];
  const binds: Record<string, unknown>[] = [];
  const conversed: Record<string, unknown>[] = [];
  const tenants: string[] = [];
  const redeemed: string[] = [];
  const revoked: { connectionId: string; code: string }[] = [];
  const lastAgents: { id: string; agentId: string | null }[] = [];
  const claimed = new Set<string>();
  const approval: ApprovalRecord = {
    id: "appr-1",
    ownerUserId: "user-alice",
    action: approvalAction({
      actorId: "user-alice",
      botId: "bot-code",
      toolRef: "files/write",
      effect: "write",
      scope: "README.md",
      args: { path: "README.md" },
      continuation: {
        runId: "run-1",
        threadId: "th_group",
        toolCallId: "tc-1",
        toolName: "files/write",
        args: { path: "README.md" },
        messages: [],
        state: {},
        context: [],
        forwardedProps: {},
      },
    }),
    status: "pending",
    decision: null,
    decidedVia: null,
    result: null,
    createdAt: new Date(),
    decidedAt: null,
    consumedAt: null,
    completedAt: null,
  };
  const binding = {
    id: "bind_g",
    tenantId: "user-alice",
    ownerUserId: "user-alice",
    channelId: "ch_group",
    agentId: "bot-code",
    threadId: "th_group",
    transport: "feishu" as const,
    realm: connection.id,
    identity: "x",
    address: "ou_alice",
    mentionId: null,
    enabled: true,
    optedOutAt: null,
    createdAt: new Date(),
  };
  const bots = [
    {
      id: "bot-code",
      name: "代码熊",
      title: "工程师",
      ownerUserId: "user-alice",
    },
    { id: "bot-doc", name: "文档熊", title: "写作", ownerUserId: "user-alice" },
  ];
  const inbound = createFeishuInbound({
    store: {
      getConnection: async () => connection,
      identityByPlatformUser: async (_cid, openId) =>
        identity && openId === identity.platformUserId ? identity : null,
      redeemLinkCode: async (input) => {
        redeemed.push(input.code);
        return { ok: true } as never;
      },
      revokeLinkCode: async (input) => {
        revoked.push(input);
        return options.liveCode ?? true;
      },
      setLastAgent: async (id, agentId) => {
        lastAgents.push({ id, agentId });
      },
      claimMessage: async (id, messageId) => {
        const key = `${id}:${messageId}`;
        if (claimed.has(key)) return false;
        claimed.add(key);
        return true;
      },
      releaseMessage: async (id, messageId) => {
        claimed.delete(`${id}:${messageId}`);
      },
    },
    resolveSecret: async () => ({ appId: connection.appId, appSecret: "sec" }),
    client: {
      sendText: async (input) => {
        texts.push({ openId: input.openId, text: input.text });
        return { messageId: "om_t" };
      },
      sendCard: async (input) => {
        cards.push({ openId: input.openId });
        return { messageId: "om_c" };
      },
      updateCard: async () => {},
      getUserDisplayName: async () => "Alice",
      replyText: async (input) => {
        replies.push({
          messageId: input.messageId,
          text: input.text,
          inThread: input.inThread,
        });
        return { messageId: "om_r" };
      },
      botOpenId: async () =>
        options.botOpenId === undefined ? BOT : options.botOpenId,
    },
    signer: createCardActionSigner("feishu-group-test-key"),
    deliveries: {
      bind: async (input) => {
        binds.push(input as Record<string, unknown>);
        return binding;
      },
    },
    router: {
      converse: async (input) => {
        tenants.push(currentTenant());
        conversed.push(input as unknown as Record<string, unknown>);
        // 群里的「停下」不算叫停，不教他怎么说。
        expect(input.called).toBeUndefined();
        if (options.busy) await input.acknowledge?.("收到，做完手上这件就做。");
        return (
          options.converse?.(input) ?? {
            kind: "replied",
            binding,
            inboxId: "in_1",
            replyText: "查到了，是空指针。",
            extras: { approvals: [], questions: [] },
          }
        );
      },
    },
    channels: {
      direct: async () => {
        throw new Error("a group turn never uses the direct conversation");
      },
      list: async () => ({ channels: [], nextCursor: null }),
      forImThread: async (_actor, thread, agentId) => {
        threads.push({ ...thread, agentId });
        return { id: "ch_group", agentIds: [agentId] } as never;
      },
      imThreadAgent: async (_actor, key) => options.threadAgents?.[key] ?? null,
    },
    bots: {
      get: async (_actor, id) =>
        (bots.find((bot) => bot.id === id) as never) ?? null,
      list: async () => bots as never,
    },
    actorFor: async (userId) => ({
      id: userId,
      email: `${userId}@example.com`,
      role: "user",
    }),
    scopeFor: async (ownerUserId, channelId, agentId) => ({
      ownerUserId,
      channelId,
      agentId,
      threadId: "th_group",
    }),
    approvals: {
      store: { get: async () => approval },
      decide: async () => {},
    },
    appUrl: "https://xb.example",
  });
  return {
    inbound,
    replies,
    texts,
    cards,
    threads,
    binds,
    conversed,
    tenants,
    redeemed,
    revoked,
    lastAgents,
  };
}

describe("飞书群消息解析", () => {
  test("读出群 id、话题根和 @，正文按 @ 还原", () => {
    const parsed = parseFeishuMessageEvent(
      groupEvent({
        messageId: "om_1",
        rootId: "om_root",
        text: "@_user_1 @_user_2 帮忙看下 @_all",
        mentions: [
          { key: "@_user_1", id: { open_id: BOT }, name: "熊宝助理" },
          { key: "@_user_2", id: { open_id: "ou_zhang" }, name: "张三" },
        ],
      }),
    );
    expect(parsed?.chatId).toBe("oc_team");
    expect(parsed?.rootId).toBe("om_root");
    expect(parsed?.mentions).toEqual([
      { key: "@_user_1", openId: BOT, name: "熊宝助理" },
      { key: "@_user_2", openId: "ou_zhang", name: "张三" },
    ]);
    const body = feishuGroupBody(
      parsed?.rawText ?? "",
      parsed?.mentions ?? [],
      BOT,
    );
    expect(body).toBe("@张三 帮忙看下 @所有人");
    // 不知道机器人是谁时，和私聊一样去掉所有 @ 占位。
    expect(feishuGroupBody("@_user_1 你好", parsed?.mentions ?? [], null)).toBe(
      "你好",
    );
  });

  test("只认 @ 机器人：@ 别人或只 @所有人 都不算，取不到机器人是谁时一律不算", () => {
    const zhang = { key: "@_user_2", openId: "ou_zhang", name: "张三" };
    const all = { key: "@_all", openId: null, name: "所有人" };
    expect(feishuMentionsBot([botMention], BOT)).toBe(true);
    expect(feishuMentionsBot([zhang], BOT)).toBe(false);
    expect(feishuMentionsBot([all], BOT)).toBe(false);
    expect(feishuMentionsBot([], BOT)).toBe(false);
    // 开了「读取群里全部消息」时 @ 同事的消息也会推来：不知道机器人是谁就不接。
    expect(feishuMentionsBot([zhang], null)).toBe(false);
    expect(feishuMentionsBot([botMention], null)).toBe(false);
  });

  test("开头是不是 @ 了群里的人：只看去掉机器人之后开头那一处", () => {
    const zhang = { key: "@_user_2", openId: "ou_zhang", name: "张三" };
    const mentions = [botMention, zhang];
    expect(feishuLeadsWithPerson("@_user_1 @_user_2 周报", mentions, BOT)).toBe(
      true,
    );
    expect(feishuLeadsWithPerson("@_user_1 @_all 开会", mentions, BOT)).toBe(
      true,
    );
    // 员工名「张三助理」以群成员「张三」开头，但开头不是 @ 占位：是员工名。
    expect(
      feishuLeadsWithPerson(
        "@_user_1 @张三助理 帮我查一下 @_user_2 的出差单",
        mentions,
        BOT,
      ),
    ).toBe(false);
    expect(feishuLeadsWithPerson("@_user_1 查报错", mentions, BOT)).toBe(false);
  });
});

describe("飞书群聊准入", () => {
  test("没 @ 机器人的群消息一律不理", async () => {
    const h = harness();
    const result = await h.inbound.handleMessageEvent(
      groupEvent({
        messageId: "om_1",
        text: "@_user_2 你看下",
        mentions: [
          { key: "@_user_2", id: { open_id: "ou_zhang" }, name: "张三" },
        ],
      }),
    );
    expect(result).toEqual({ handled: true });
    expect(h.replies).toEqual([]);
    expect(h.texts).toEqual([]);
    expect(h.conversed).toEqual([]);
  });

  test("没绑定的人 @ 机器人：在话题里提醒去私聊绑定，每人每群每天一次", async () => {
    const h = harness({ identity: null });
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_1", text: "@_user_1 帮我查报错" }),
    );
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_2", text: "@_user_1 在吗" }),
    );
    expect(h.replies).toEqual([
      {
        messageId: "om_1",
        text: expect.stringContaining("请先私聊我完成绑定"),
        inThread: true,
      },
    ]);
    expect(h.texts).toEqual([]);
    expect(h.conversed).toEqual([]);
  });

  test("群里发绑定码：不兑换、立即作废（群里别人私聊发来也绑不上），提醒私聊并重新生成", async () => {
    const h = harness({ identity: null });
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_1", text: "@_user_1 绑定 ABCDEF123" }),
    );
    expect(h.redeemed).toEqual([]);
    expect(h.revoked).toEqual([
      { connectionId: expect.any(String), code: "ABCDEF123" },
    ]);
    expect(h.replies[0]?.text).toContain("不要发在群里");
    expect(h.replies[0]?.text).toContain("已经作废");
  });

  test("没 @ 机器人贴出的绑定码也作废，但不在群里插话（开了读全部群消息的应用会收到）", async () => {
    const h = harness({ identity: null });
    await h.inbound.handleMessageEvent(
      groupEvent({
        messageId: "om_1",
        text: "绑定 ABCDEF123",
        mentions: [],
      }),
    );
    expect(h.redeemed).toEqual([]);
    expect(h.revoked).toEqual([
      { connectionId: expect.any(String), code: "ABCDEF123" },
    ]);
    expect(h.replies).toEqual([]);
  });

  test("@ 机器人发的不是有效绑定码：只提醒私聊，不说作废；同一条消息重投只回一次", async () => {
    const h = harness({ identity: null, liveCode: false });
    const event = groupEvent({
      messageId: "om_1",
      text: "@_user_1 link github",
    });
    await h.inbound.handleMessageEvent(event);
    await h.inbound.handleMessageEvent(event);
    expect(h.replies).toHaveLength(1);
    expect(h.replies[0]?.text).toBe("绑定码请私聊发给我，不要发在群里。");
  });

  test("员工回复里的 <at> 标签发到群里不再是真的 @", async () => {
    const h = harness({
      converse: () => ({
        kind: "replied",
        binding: {} as never,
        inboxId: "in_1",
        replyText: '通知：<at user_id="all">所有人</at> 下午三点开会',
        extras: { approvals: [], questions: [] },
      }),
    });
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_1", text: "@_user_1 @代码熊 写个开会通知" }),
    );
    const text = h.replies[0]?.text ?? "";
    expect(text).toContain("下午三点开会");
    expect(text).not.toMatch(/<at\b/i);
    expect(
      withoutFeishuAtTags("<AT user_id='ou_x'></AT> < at id=all>"),
    ).not.toMatch(/<\s*at\b/i);
  });

  test("已绑定的人 @ 机器人派活：在话题自己的对话里、按群聊跑，回复回到话题", async () => {
    const h = harness();
    const result = await h.inbound.handleMessageEvent(
      groupEvent({
        messageId: "om_1",
        text: "@_user_1 @代码熊 查一下线上报错",
      }),
    );
    expect(result).toEqual({ handled: true });
    expect(h.tenants).toEqual(["user-alice"]);
    expect(h.threads).toEqual([
      {
        key: "feishu:chatconn_1:oc_team:om_1",
        title: "飞书群聊：查一下线上报错",
        agentId: "bot-code",
      },
    ]);
    // 绑定的地址是本人的飞书账号，不是群：后来才发的话只私聊。
    expect(h.binds[0]).toMatchObject({
      channelId: "ch_group",
      transport: "feishu",
      identity: "ou_alice#bot-code#feishu:chatconn_1:oc_team:om_1",
      address: "ou_alice",
    });
    expect(h.conversed[0]).toMatchObject({
      text: "查一下线上报错",
      audience: "im_group",
      externalId: "om_1",
    });
    // 记下最近派活的员工：群里下一条没点名的 @ 就找这位。
    expect(h.lastAgents).toEqual([
      { id: expect.any(String), agentId: "bot-code" },
    ]);
    expect(h.replies).toEqual([
      {
        messageId: "om_1",
        text: "【代码熊】查到了，是空指针。",
        inThread: true,
      },
    ]);
    expect(h.texts).toEqual([]);

    // 同一条消息重投：不再跑第二遍。
    const again = await h.inbound.handleMessageEvent(
      groupEvent({
        messageId: "om_1",
        text: "@_user_1 @代码熊 查一下线上报错",
      }),
    );
    expect(again).toEqual({ handled: true, duplicate: true });
    expect(h.conversed).toHaveLength(1);
  });

  test("员工手上还有一件：先在话题里回一句，不私聊", async () => {
    const h = harness({ busy: true });
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_1", text: "@_user_1 @代码熊 查下报错" }),
    );
    expect(h.replies).toEqual(
      ["收到，做完手上这件就做。", "查到了，是空指针。"].map((text) => ({
        messageId: "om_1",
        text: `【代码熊】${text}`,
        inThread: true,
      })),
    );
    expect(h.texts).toEqual([]);
  });

  test("话题里的追问回到同一段对话", async () => {
    const h = harness({ identity: alice("bot-code") });
    await h.inbound.handleMessageEvent(
      groupEvent({
        messageId: "om_2",
        rootId: "om_1",
        text: "@_user_1 再看看日志",
      }),
    );
    expect(h.threads[0]?.key).toBe("feishu:chatconn_1:oc_team:om_1");
    expect(h.conversed[0]).toMatchObject({ text: "再看看日志" });
  });

  test("员工名和群里某人名字开头相同：开头的「@员工名」仍按员工找", async () => {
    const h = harness({ identity: alice("bot-doc") });
    await h.inbound.handleMessageEvent(
      groupEvent({
        messageId: "om_1",
        text: "@_user_1 @代码熊 帮我查一下 @_user_2 的报错",
        mentions: [
          { key: "@_user_1", id: { open_id: BOT }, name: "熊宝助理" },
          { key: "@_user_2", id: { open_id: "ou_dai" }, name: "代码" },
        ],
      }),
    );
    expect(h.threads[0]?.agentId).toBe("bot-code");
    expect(h.conversed[0]).toMatchObject({ text: "帮我查一下 @代码 的报错" });
  });

  test("在话题里回答员工的提问：回到这个话题里派活的那位，不是私聊最近的那位", async () => {
    const h = harness({
      identity: alice("bot-doc"),
      threadAgents: { "feishu:chatconn_1:oc_team:om_1": "bot-code" },
    });
    await h.inbound.handleMessageEvent(
      groupEvent({
        messageId: "om_3",
        rootId: "om_1",
        text: "@_user_1 选方案A",
      }),
    );
    expect(h.threads[0]).toMatchObject({
      key: "feishu:chatconn_1:oc_team:om_1",
      agentId: "bot-code",
    });
    expect(h.conversed[0]).toMatchObject({ text: "选方案A" });
  });

  test("取不到机器人是谁：群消息一律不接；处理失败也只回 @ 了机器人的消息", async () => {
    const unknown = harness({ botOpenId: null });
    await unknown.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_1", text: "@_user_1 @代码熊 查报错" }),
    );
    expect(unknown.conversed).toEqual([]);
    expect(unknown.replies).toEqual([]);

    const h = harness();
    await h.inbound.notifyMessageFailure(
      groupEvent({
        messageId: "om_2",
        text: "@_user_2 你看下",
        mentions: [
          { key: "@_user_2", id: { open_id: "ou_zhang" }, name: "张三" },
        ],
      }),
    );
    expect(h.replies).toEqual([]);
    await h.inbound.notifyMessageFailure(
      groupEvent({ messageId: "om_3", text: "@_user_1 查报错" }),
    );
    expect(h.replies).toEqual([
      {
        messageId: "om_3",
        text: expect.stringContaining("再发一次"),
        inThread: true,
      },
    ]);
    expect(h.texts).toEqual([]);
  });

  test("开头 @ 的是群里的人，不当员工名：找这个人最近派活的员工", async () => {
    const h = harness({ identity: alice("bot-doc") });
    await h.inbound.handleMessageEvent(
      groupEvent({
        messageId: "om_1",
        text: "@_user_1 @_user_2 要的周报帮忙写一下",
        mentions: [
          { key: "@_user_1", id: { open_id: BOT }, name: "熊宝助理" },
          { key: "@_user_2", id: { open_id: "ou_zhang" }, name: "张三" },
        ],
      }),
    );
    expect(h.threads[0]?.agentId).toBe("bot-doc");
    expect(h.conversed[0]).toMatchObject({ text: "@张三 要的周报帮忙写一下" });
  });

  test("不知道找谁、找不到员工、只 @ 不说话、发图片：都只在话题里回一句", async () => {
    const h = harness();
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_1", text: "@_user_1 帮我查报错" }),
    );
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_2", text: "@_user_1 @不存在 帮我查报错" }),
    );
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_3", text: "@_user_1" }),
    );
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_4", messageType: "image" }),
    );
    expect(h.replies.map((reply) => reply.text)).toEqual([
      expect.stringContaining("@员工名 你的需求"),
      expect.stringContaining("没找到这位员工"),
      expect.stringContaining("要我做什么"),
      expect.stringContaining("目前只认文字"),
    ]);
    expect(h.conversed).toEqual([]);
  });

  test("没处理成：原因只私聊给本人，群里只说没处理成", async () => {
    const h = harness({
      converse: () => ({
        kind: "failed",
        binding: {} as never,
        inboxId: "in_1",
        message: "internal: model endpoint 10.0.0.5 refused",
      }),
    });
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_1", text: "@_user_1 @代码熊 查报错" }),
    );
    expect(h.texts).toEqual([
      {
        openId: "ou_alice",
        text: expect.stringContaining("10.0.0.5"),
      },
    ]);
    expect(h.replies).toHaveLength(1);
    expect(h.replies[0]?.text).toContain("原因已私聊发给你");
    expect(h.replies[0]?.text).not.toContain("10.0.0.5");
  });

  test("审批卡私聊发给本人，群里只说一句；提问回到话题；太长的回复截断并指向网页", async () => {
    const long = "很长".repeat(500);
    const h = harness({
      converse: () => ({
        kind: "waiting",
        binding: {} as never,
        inboxId: "in_1",
        replyText: long,
        extras: {
          approvals: ["appr-1"],
          questions: [{ id: "q1", text: "发到哪个分支？" }],
        },
      }),
    });
    await h.inbound.handleMessageEvent(
      groupEvent({ messageId: "om_1", text: "@_user_1 @代码熊 改 README" }),
    );
    expect(h.cards).toEqual([{ openId: "ou_alice" }]);
    const texts = h.replies.map((reply) => reply.text);
    expect(texts[0]?.startsWith("【代码熊】很长")).toBe(true);
    expect(texts[0]).toContain(
      "完整内容请到熊宝里看：https://xb.example/channel/ch_group",
    );
    expect(Array.from(texts[0] ?? "").length).toBeLessThan(900);
    expect(texts[1]).toBe(
      "【代码熊】发到哪个分支？\n（在这个话题里 @我 回答）",
    );
    expect(texts[2]).toContain("已私聊发给你");
    expect(h.texts).toEqual([]);
  });
});
