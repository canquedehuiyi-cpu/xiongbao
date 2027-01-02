import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { ApprovalRefusedError } from "../src/approvals/types";
import { createOpenTagTransport } from "../src/delivery/opentag";
import type { PairedApprovals } from "../src/delivery/opentag-agent";
import type { ConverseResult } from "../src/delivery/router";
import { createDeliveryWebhookRoutes } from "../src/delivery/routes";
import { createTwilioTransport } from "../src/delivery/twilio";
import type { DeliveryBinding } from "../src/delivery/types";
import { currentTenant } from "../src/tenant/context";

const SECRET = "x".repeat(48);
const APPROVAL = "0f8fad5b-d9cb-469f-a165-70867728950e";
/*
 * Rows carry the tenant the database stamped on them; tenants are 1:1 with people, so a person's
 * binding and link challenge are stamped with the owner's id (G01).
 */
/** As the store reads a binding row back: the stamp, and the columns a row always has. */
const bound: DeliveryBinding & {
  tenantId: string;
  mentionId: string | null;
  optedOutAt: Date | null;
  createdAt: Date;
} = {
  tenantId: "owner",
  id: "b1",
  ownerUserId: "owner",
  channelId: "ch",
  agentId: "bot",
  threadId: "canonical",
  transport: "slack",
  realm: "T1",
  identity: "U1",
  address: "U1",
  enabled: true,
  mentionId: null,
  optedOutAt: null,
  createdAt: new Date(0),
};
type IdentityAdapter = {
  redeem(
    code: string,
    sender: { teamId: string; userId: string },
  ): Promise<"linked" | "conflict" | "invalid">;
  discard(code: string): Promise<boolean>;
};
function fixture(
  options: {
    converse?: ConverseResult;
    /** 员工手上还有一件。 */
    busy?: boolean;
    bound?: boolean;
    /** The tenant stamped on the binding and on the link challenge. */
    stamp?: string;
    identity?: IdentityAdapter;
    /** Makes every Reachability lookup throw, as a store that is down would. */
    challengeError?: Error;
    /** The transport the Reachability code was issued for. */
    challengeTransport?: "slack" | "teams";
    /** The platform the bound person's card answers come from (Task 11). Slack by default. */
    cardTransport?: "slack" | "teams";
    /**
     * Why the gate asked, as the stored request carries it; "task" for a check-in task's,
     * 删除类底线 `destructive_tool`、对外发送底线 `outbound_send` 等。
     */
    policySource?: string;
    /** What the stored request asks to do, in place of opening example.com. */
    action?: {
      toolRef: string;
      scope: string;
      args: Record<string, unknown>;
      /** Why it is gated, when it is not a write: a private share is why the card says 可能含私人信息. */
      effect?: string;
      target?: unknown;
    };
    /** What waits for the person's answer in the web inbox. */
    questions?: Awaited<ReturnType<PairedApprovals["inbox"]>>["questions"];
    /** What deciding throws. */
    decideError?: Error;
  } = {},
) {
  const calls: unknown[] = [];
  const decisions: unknown[] = [];
  /** Which tenant each store, router and approvals call ran as. */
  const frames: string[] = [];
  const frame = (name: string) => frames.push(`${name}:${currentTenant()}`);
  const stamped = { ...bound, tenantId: options.stamp ?? bound.tenantId };
  const consumed: unknown[] = [];
  const twilio = createTwilioTransport({
    accountSid: "AC1",
    authToken: "token",
    verifyServiceSid: "VA1",
    from: "+15550000000",
    webhookUrl: "https://o.test/api/delivery/webhooks/sms",
    statusUrl: "https://o.test/api/delivery/webhooks/sms/status",
  });
  const routes = createDeliveryWebhookRoutes({
    router: {
      receive: async (input) => {
        calls.push(input);
        return { queued: true };
      },
      notify: async (scope, input) => {
        frame("notify");
        calls.push({ notify: [scope, input] });
      },
      smsOptOut: async (...input) => {
        calls.push({ optOut: input });
        return 1;
      },
      converse: async (input) => {
        frame("converse");
        calls.push({ converse: input });
        if (options.busy) await input.acknowledge?.("收到，做完手上这件就做。");
        return (
          options.converse ?? {
            kind: "replied",
            binding: bound,
            inboxId: "in1",
            replyText: "Hello from your Bot.",
            extras: { approvals: [], questions: [] },
          }
        );
      },
    },
    store: {
      readChallenge: async (id: string) => {
        frame("readChallenge");
        if (options.challengeError) throw options.challengeError;
        return id === "11111111-2222-4333-8444-555555555555"
          ? {
              tenantId: stamped.tenantId,
              id,
              ownerUserId: "owner",
              channelId: "ch",
              agentId: "bot",
              threadId: "canonical",
              transport: options.challengeTransport ?? "slack",
              address: null,
            }
          : null;
      },
      consumeChallenge: async (...input) => {
        frame("consumeChallenge");
        consumed.push(input);
        return true;
      },
      bind: async (input) => {
        frame("bind");
        calls.push({ bind: input });
        return { ...bound, ...input };
      },
      updateSmsStatus: async (...input) => {
        calls.push(input);
      },
      // The store answers null for no binding, though its type (`rows[0] ?? null`, read without
      // `noUncheckedIndexedAccess`) says it always finds one: hence the cast on the miss.
      findBinding: async (transport, realm, identity) =>
        frame("findBinding") &&
        options.bound !== false &&
        transport === (options.cardTransport ?? "slack") &&
        realm === "T1" &&
        identity === "U1"
          ? stamped
          : (null as unknown as typeof stamped),
      botIdentity: async (agentId) => ({ agentId, name: "Research Bot" }),
    },
    scopeFor: async (ownerUserId, channelId, agentId) =>
      ownerUserId === "owner"
        ? { ownerUserId, channelId, agentId, threadId: "canonical" }
        : null,
    slack: createOpenTagTransport({ secret: SECRET }),
    ingestSlack: async (event) => {
      calls.push({ trigger: event });
      return { matched: 0, deliveries: [] };
    },
    twilio,
    ...(options.identity ? { identity: options.identity } : {}),
    approvals: {
      store: {
        get: async (owner, id) => {
          if (owner !== "owner" || id !== APPROVAL)
            throw new Error("not found");
          return {
            status: "pending",
            action: {
              botId: "bot",
              toolRef: "computer_navigate",
              scope: "example.com",
              effect: "write",
              threadId: "canonical",
              args: { url: "https://example.com" },
              ...options.action,
              ...(options.policySource
                ? {
                    policy: {
                      behaviour: "ask" as const,
                      source: options.policySource as "task",
                      reason:
                        options.policySource === "task"
                          ? "Tasks started from a check-in ask before every change."
                          : "这个操作会删除或覆盖内容，总是先征得你同意。",
                    },
                  }
                : {}),
            },
          };
        },
      },
      decide: async (...input) => {
        frame("decide");
        if (options.decideError) throw options.decideError;
        decisions.push(input);
        return {};
      },
      answerQuestion: async (...input) => {
        frame("answerQuestion");
        decisions.push({ answer: input });
        return {};
      },
      inbox: async () => ({ questions: options.questions ?? [] }),
    },
  });
  return { routes, calls, decisions, frames, consumed };
}
const sender = (
  user = "slack:T1:U1",
  conversation: unknown = { id: "D0123456789", kind: "im" },
) => ({
  description: "xiongbao.sender",
  value: JSON.stringify({ user, event: "Ev9", conversation }),
});
async function run(
  f: ReturnType<typeof fixture>,
  body: Record<string, unknown>,
  authorization = `Bearer ${SECRET}`,
) {
  const response = await f.routes.request("/opentag/agent", {
    method: "POST",
    headers: { "content-type": "application/json", authorization },
    body: JSON.stringify({
      threadId: "opentag-thread",
      runId: "run1",
      state: {},
      tools: [],
      messages: [],
      context: [],
      forwardedProps: {},
      ...body,
    }),
  });
  if (response.status !== 200) return { status: response.status, events: [] };
  const text = await response.text();
  const events = text
    .split("\n\n")
    .filter((chunk) => chunk.startsWith("data: "))
    .map((chunk) => JSON.parse(chunk.slice(6)));
  return { status: response.status, events };
}
const said = (events: { type: string; delta?: string }[]) =>
  events
    .filter((e) => e.type === "TEXT_MESSAGE_CONTENT")
    .map((e) => e.delta)
    .join("");

test("OpenTag agent refuses a wrong shared secret before reading the run", async () => {
  const f = fixture();
  expect((await run(f, {}, "Bearer wrong")).status).toBe(401);
  expect((await run(f, {}, SECRET)).status).toBe(401);
  expect(f.calls).toHaveLength(0);
});
test("unbound and unattributed senders get instructions, never a run", async () => {
  const f = fixture({ bound: false });
  const unbound = await run(f, {
    context: [sender()],
    messages: [{ id: "m1", role: "user", content: "<@UBOT> hi" }],
  });
  expect(unbound.events[0]).toMatchObject({ type: "RUN_STARTED" });
  expect(said(unbound.events)).toContain("link <关联码>");
  expect(unbound.events.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
  const anonymous = await run(f, {
    messages: [{ id: "m1", role: "user", content: "hi" }],
  });
  expect(said(anonymous.events)).toContain("没有告诉熊宝这条消息是谁发的");
  const twice = await run(f, {
    context: [sender(), sender("slack:T1:U2")],
    messages: [{ id: "m1", role: "user", content: "hi" }],
  });
  expect(said(twice.events)).toContain("没有告诉熊宝这条消息是谁发的");
  expect(
    f.calls.filter((c) => (c as { converse?: unknown }).converse),
  ).toHaveLength(0);
});
test("a link code binds the verified sender to the challenge's own scope", async () => {
  const f = fixture({ bound: false });
  const result = await run(f, {
    context: [sender()],
    messages: [
      {
        id: "m1",
        role: "user",
        content: "<@UBOT> link 11111111-2222-4333-8444-555555555555",
      },
    ],
  });
  expect(said(result.events)).toContain("关联好了。");
  expect(f.calls).toEqual([
    {
      bind: {
        ownerUserId: "owner",
        channelId: "ch",
        agentId: "bot",
        threadId: "canonical",
        transport: "slack",
        realm: "T1",
        identity: "U1",
        address: "U1",
      },
    },
  ]);
});
const IDENTITY_CODE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const EXPIRED =
  "这个关联码已经过期、用过了，或者是别的应用的。请在熊宝里重新生成一个。";
function identityFixture(
  outcome?: "linked" | "conflict" | "invalid",
  live = true,
) {
  const redeemed: unknown[] = [];
  const discarded: string[] = [];
  const f = fixture({
    bound: false,
    ...(outcome
      ? {
          identity: {
            redeem: async (code, who) => {
              redeemed.push([code, who]);
              return outcome;
            },
            discard: async (code) => {
              discarded.push(code);
              return live;
            },
          },
        }
      : {}),
  });
  return { f, redeemed, discarded };
}
const linkMessage = (code: string) => ({
  messages: [
    { id: "m1", role: "user", content: `<@UBOT> link ${code.toUpperCase()}` },
  ],
});
test("a Reachability code is checked before the identity adapter", async () => {
  const { f, redeemed } = identityFixture("linked");
  const result = await run(f, {
    context: [sender()],
    ...linkMessage("11111111-2222-4333-8444-555555555555"),
  });
  expect(said(result.events)).toContain("关联好了。");
  expect(f.calls).toHaveLength(1);
  expect(redeemed).toEqual([]);
});
test("an identity code from a Slack sender is redeemed through the adapter", async () => {
  const { f, redeemed } = identityFixture("linked");
  const result = await run(f, {
    context: [sender()],
    ...linkMessage(IDENTITY_CODE),
  });
  expect(said(result.events)).toBe(
    "你的 Slack 账号已经关联到熊宝，可以在「设置 › 连接与技能 › 连接」里看到。",
  );
  expect(redeemed).toEqual([[IDENTITY_CODE, { teamId: "T1", userId: "U1" }]]);
});
const CANCELLED =
  "这个关联码发在了别人也看得到的地方，我已经把它作废了。请在熊宝里重新生成一个，用私信发给我。";
test("an identity code sent where others can read it is cancelled, never redeemed", async () => {
  for (const conversation of [{ id: "C0123456789", kind: "channel" }, null]) {
    const { f, redeemed, discarded } = identityFixture("linked");
    const result = await run(f, {
      context: [sender("slack:T1:U1", conversation)],
      ...linkMessage(IDENTITY_CODE),
    });
    expect(said(result.events)).toBe(CANCELLED);
    expect(said(result.events)).not.toContain("still works");
    expect(discarded).toEqual([IDENTITY_CODE]);
    expect(redeemed).toEqual([]);
    expect(f.calls).toEqual([]);
  }
});
test("an unknown or expired code in a shared conversation gets the expired reply", async () => {
  const { f, redeemed, discarded } = identityFixture("linked", false);
  const result = await run(f, {
    context: [sender("slack:T1:U1", { id: "C0123456789", kind: "channel" })],
    ...linkMessage(IDENTITY_CODE),
  });
  expect(said(result.events)).toBe(EXPIRED);
  expect(discarded).toEqual([IDENTITY_CODE]);
  expect(redeemed).toEqual([]);
});
test("an identity code in a direct message is never discarded", async () => {
  const { f, discarded } = identityFixture("linked");
  await run(f, { context: [sender()], ...linkMessage(IDENTITY_CODE) });
  expect(discarded).toEqual([]);
});
const REACHABILITY_CODE = "11111111-2222-4333-8444-555555555555";
test("a Reachability code sent where others can read it is cancelled, never bound", async () => {
  // Whoever sends a Reachability code is bound to its issuer's Bot and decides its approvals as
  // the issuer, so a code others have seen is spent, exactly like an account code.
  for (const conversation of [{ id: "C0123456789", kind: "channel" }, null]) {
    const { f, redeemed, discarded } = identityFixture("linked");
    const result = await run(f, {
      context: [sender("slack:T1:U1", conversation)],
      ...linkMessage(REACHABILITY_CODE),
    });
    expect(said(result.events)).toBe(CANCELLED);
    expect(f.consumed).toEqual([[REACHABILITY_CODE, "owner"]]);
    expect(f.calls).toEqual([]);
    expect(redeemed).toEqual([]);
    expect(discarded).toEqual([]);
  }
});
test("a Reachability code is cancelled from a shared conversation without an account adapter", async () => {
  const f = fixture({ bound: false });
  const result = await run(f, {
    context: [sender("slack:T1:U1", { id: "C0123456789", kind: "channel" })],
    ...linkMessage(REACHABILITY_CODE),
  });
  expect(said(result.events)).toBe(CANCELLED);
  expect(f.consumed).toEqual([[REACHABILITY_CODE, "owner"]]);
  expect(f.calls).toEqual([]);
});
test("a Reachability code in a direct message still links", async () => {
  const { f } = identityFixture("linked");
  const result = await run(f, {
    context: [sender()],
    ...linkMessage(REACHABILITY_CODE),
  });
  expect(said(result.events)).toContain("关联好了。");
  expect(f.calls).toHaveLength(1);
});
test("a Reachability code in a Teams personal chat still links", async () => {
  // A Teams conversation id is never a Slack `D…` id, so the only thing that makes this chat
  // private is its kind. Were `personal` not read as private, every Teams code would be spent.
  const f = fixture({ bound: false, challengeTransport: "teams" });
  const result = await run(f, {
    context: [
      sender("teams:tenant1:user1", {
        id: "a:1aBcDeFgHiJkLmNoPqRsTuVwXyZ",
        kind: "personal",
      }),
    ],
    ...linkMessage(REACHABILITY_CODE),
  });
  expect(said(result.events)).toContain("关联好了。");
  expect(f.calls).toEqual([
    {
      bind: expect.objectContaining({ transport: "teams", identity: "user1" }),
    },
  ]);
});
test("a Reachability code in a shared Teams chat still links until Teams' private chats are confirmed", async () => {
  // The direct-message rule is Slack's only for now: a Teams chat is private only by its kind, and
  // nothing yet confirms OpenTag sends `personal` for one, so applying the rule could spend every
  // code sent from Teams.
  const f = fixture({ bound: false, challengeTransport: "teams" });
  const result = await run(f, {
    context: [
      sender("teams:tenant1:user1", {
        id: "19:meeting_abc@thread.v2",
        kind: "groupChat",
      }),
    ],
    ...linkMessage(REACHABILITY_CODE),
  });
  expect(said(result.events)).toContain("关联好了。");
  expect(f.calls).toEqual([
    {
      bind: expect.objectContaining({ transport: "teams", identity: "user1" }),
    },
  ]);
});
const observedMessage = (content: string) => ({
  context: [
    {
      description: "xiongbao.sender",
      value: JSON.stringify({
        user: "slack:T1:U1",
        event: "Ev50",
        conversation: { id: "C0123456789", kind: "channel" },
        observe: "message",
      }),
    },
  ],
  messages: [{ id: "m1", role: "user", content }],
});
const triggersOf = (f: ReturnType<typeof fixture>) =>
  f.calls
    .map((c) => (c as { trigger?: Record<string, unknown> }).trigger)
    .filter(Boolean);
test("an identity code pasted in a channel without a mention is cancelled quietly and kept out of triggers", async () => {
  for (const content of [
    `link ${IDENTITY_CODE.toUpperCase()}`,
    `here: link ${IDENTITY_CODE.toUpperCase()} thanks`,
  ]) {
    const { f, redeemed, discarded } = identityFixture("linked");
    const result = await run(f, observedMessage(content));
    expect(said(result.events)).toBe("");
    expect(discarded).toEqual([IDENTITY_CODE]);
    expect(redeemed).toEqual([]);
    const triggers = triggersOf(f);
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({ type: "message", eventId: "Ev50" });
    expect(JSON.stringify(triggers[0]).toLowerCase()).not.toContain(
      IDENTITY_CODE,
    );
  }
});
test("a Reachability code pasted in a channel without a mention is cancelled quietly and kept out of triggers", async () => {
  const { f, redeemed, discarded } = identityFixture("linked");
  const result = await run(
    f,
    observedMessage(`here: link ${REACHABILITY_CODE.toUpperCase()}`),
  );
  expect(said(result.events)).toBe("");
  expect(f.consumed).toEqual([[REACHABILITY_CODE, "owner"]]);
  expect(redeemed).toEqual([]);
  expect(discarded).toEqual([REACHABILITY_CODE]);
  const triggers = triggersOf(f);
  expect(triggers).toHaveLength(1);
  expect(JSON.stringify(triggers[0]).toLowerCase()).not.toContain(
    REACHABILITY_CODE,
  );
});
test("a Reachability store that fails still lets the account code with that value be cancelled", async () => {
  const discarded: string[] = [];
  const f = fixture({
    bound: false,
    challengeError: new Error("store is down"),
    identity: {
      redeem: async () => "linked",
      discard: async (code) => {
        discarded.push(code);
        return true;
      },
    },
  });
  const result = await run(
    f,
    observedMessage(`here: link ${IDENTITY_CODE.toUpperCase()}`),
  );
  expect(said(result.events)).toBe("");
  expect(discarded).toEqual([IDENTITY_CODE]);
  const triggers = triggersOf(f);
  expect(triggers).toHaveLength(1);
  expect(JSON.stringify(triggers[0]).toLowerCase()).not.toContain(
    IDENTITY_CODE,
  );
});
test("an ordinary observed channel message reaches triggers unchanged and discards nothing", async () => {
  const { f, discarded } = identityFixture("linked");
  const result = await run(f, observedMessage("deploy is broken"));
  expect(said(result.events)).toBe("");
  expect(discarded).toEqual([]);
  expect(triggersOf(f)).toEqual([
    expect.objectContaining({ type: "message", text: "deploy is broken" }),
  ]);
});
test("a failed discard of an observed channel code still feeds triggers quietly", async () => {
  const f = fixture({
    bound: false,
    identity: {
      redeem: async () => "invalid",
      discard: async () => {
        throw new Error("db down");
      },
    },
  });
  const error = console.error;
  console.error = () => {};
  try {
    const result = await run(f, observedMessage(`link ${IDENTITY_CODE}`));
    expect(said(result.events)).toBe("");
  } finally {
    console.error = error;
  }
  const triggers = triggersOf(f);
  expect(triggers).toHaveLength(1);
  expect(JSON.stringify(triggers[0])).not.toContain(IDENTITY_CODE);
});
test("an identity code conflict gets the already-linked reply", async () => {
  const { f } = identityFixture("conflict");
  const result = await run(f, {
    context: [sender()],
    ...linkMessage(IDENTITY_CODE),
  });
  expect(said(result.events)).toBe(
    "这个 Slack 账号已经关联到熊宝的另一位用户。",
  );
});
test("an invalid identity code gets the expired reply", async () => {
  const { f } = identityFixture("invalid");
  const result = await run(f, {
    context: [sender()],
    ...linkMessage(IDENTITY_CODE),
  });
  expect(said(result.events)).toBe(EXPIRED);
});
test("a Teams sender never reaches the identity adapter", async () => {
  const { f, redeemed } = identityFixture("linked");
  const result = await run(f, {
    context: [sender("teams:tenant1:user1")],
    ...linkMessage(IDENTITY_CODE),
  });
  expect(said(result.events)).toBe(EXPIRED);
  expect(redeemed).toEqual([]);
});
test("without an identity adapter an unknown code gets the expired reply", async () => {
  const { f } = identityFixture();
  const result = await run(f, {
    context: [sender()],
    ...linkMessage(IDENTITY_CODE),
  });
  expect(said(result.events)).toBe(EXPIRED);
});
test("bound sender runs the canonical turn and an approval becomes an OpenTag card", async () => {
  const f = fixture({
    converse: {
      kind: "waiting",
      binding: bound,
      inboxId: "in1",
      replyText: "",
      extras: { approvals: [APPROVAL], questions: [] },
    },
  });
  const result = await run(f, {
    context: [sender()],
    messages: [{ id: "m9", role: "user", content: "<@UBOT> open example.com" }],
  });
  expect(
    f.calls.find((c) => (c as { converse?: unknown }).converse),
  ).toMatchObject({
    converse: {
      transport: "slack",
      realm: "T1",
      identity: "U1",
      externalId: "event:Ev9",
      text: "open example.com",
    },
  });
  const card = result.events.find(
    (e) => e.type === "CUSTOM" && e.name === "on_interrupt",
  );
  expect(card.value).toEqual({
    __opentag_interrupt_id__: "0f8fad5bd9cb469fa16570867728950e",
    __copilotkit_interrupt_value__: {
      action: "confirm_write",
      args: {
        action: "Research Bot 想要在 example.com 上打开页面",
        fields: [{ label: "URL", value: "https://example.com" }],
        approver: "slack:U1",
        effect: "write",
        allow_always: true,
      },
    },
  });
  expect(result.events.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
});
test("a check-in task's approval becomes a card without Always allow, and an older card's Always is once", async () => {
  const f = fixture({
    policySource: "task",
    converse: {
      kind: "waiting",
      binding: bound,
      inboxId: "in1",
      replyText: "",
      extras: { approvals: [APPROVAL], questions: [] },
    },
  });
  const result = await run(f, {
    context: [sender()],
    messages: [{ id: "m9", role: "user", content: "<@UBOT> open example.com" }],
  });
  const card = result.events.find(
    (e) => e.type === "CUSTOM" && e.name === "on_interrupt",
  );
  expect(card.value.__copilotkit_interrupt_value__.args).toMatchObject({
    action: "Research Bot 想要在 example.com 上打开页面",
    allow_always: false,
  });
  const resumed = await run(f, {
    forwardedProps: {
      command: {
        resume: {
          "0f8fad5bd9cb469fa16570867728950e": {
            confirmed: true,
            always: true,
            by: "slack:T1:U1",
          },
        },
      },
    },
  });
  expect(said(resumed.events)).toContain("已允许这一次");
  expect(f.decisions).toEqual([["owner", APPROVAL, "allow_once", "slack"]]);
});
test("in a conversation others may read, the answer goes to the owner privately", async () => {
  const f = fixture({
    converse: {
      kind: "waiting",
      binding: bound,
      inboxId: "in1",
      replyText: "Your salary review is attached.",
      extras: {
        approvals: [APPROVAL],
        questions: [{ id: "q1", text: "Research Bot asks: which quarter?" }],
      },
    },
  });
  for (const conversation of [{ id: "C0123456789", kind: "channel" }, null]) {
    f.calls.length = 0;
    const result = await run(f, {
      context: [sender("slack:T1:U1", conversation)],
      messages: [{ id: "m1", role: "user", content: "<@UBOT> status?" }],
    });
    expect(said(result.events)).toBe(
      "这个对话可能有别人能看到，所以我把回答私信发给你了。",
    );
    expect(
      result.events.some(
        (e) => e.type === "CUSTOM" && e.name === "on_interrupt",
      ),
    ).toBe(false);
    const sent = f.calls
      .map(
        (c) =>
          (
            c as {
              notify?: [
                unknown,
                { kind: string; text: string; answers?: string },
              ];
            }
          ).notify?.[1],
      )
      .filter(Boolean);
    expect(sent.map((n) => n?.kind)).toEqual(["reply", "question", "approval"]);
    // Back to the account it was asked from, also where that one has since moved on to another conversation.
    expect(sent.map((n) => n?.answers)).toEqual([bound.id, bound.id, bound.id]);
    expect(sent[0]?.text).toBe("Your salary review is attached.");
  }
});
test("verified Slack events feed the owners' triggers once, and observe-only runs stay quiet", async () => {
  const f = fixture();
  await run(f, {
    context: [sender()],
    messages: [{ id: "m1", role: "user", content: "<@UBOT> hi" }],
  });
  const mention = JSON.parse(sender().value);
  mention.mentioned = true;
  mention.event = "Ev10";
  await run(f, {
    context: [
      { description: "xiongbao.sender", value: JSON.stringify(mention) },
    ],
    messages: [{ id: "m2", role: "user", content: "<@UBOT> hi" }],
  });
  const observed = await run(f, {
    context: [
      {
        description: "xiongbao.sender",
        value: JSON.stringify({
          user: "slack:T1:U1",
          event: "Ev11",
          conversation: { id: "C0123456789", kind: "channel" },
          observe: "reaction_added",
          reaction: ":eyes:",
        }),
      },
    ],
  });
  expect(said(observed.events)).toBe("");
  expect(observed.events.map((e) => e.type)).toEqual([
    "RUN_STARTED",
    "RUN_FINISHED",
  ]);
  const triggers = f.calls
    .map((c) => (c as { trigger?: Record<string, unknown> }).trigger)
    .filter(Boolean);
  expect(triggers.map((t) => t?.type)).toEqual([
    "message",
    "app_mention",
    "reaction_added",
  ]);
  expect(triggers[0]).toMatchObject({
    teamId: "T1",
    eventId: "Ev9",
    channelId: "D0123456789",
    userId: "U1",
    text: "hi",
  });
  expect(triggers[2]).toMatchObject({
    reaction: "eyes",
    channelId: "C0123456789",
  });
  // Only one conversational turn per real message; the reaction ran none.
  expect(
    f.calls.filter((c) => (c as { converse?: unknown }).converse),
  ).toHaveLength(2);
});
test("card resume decides through the approvals service as the binding owner only", async () => {
  const f = fixture();
  const resume = (value: unknown) =>
    run(f, {
      forwardedProps: {
        command: { resume: { "0f8fad5bd9cb469fa16570867728950e": value } },
      },
    });
  expect(
    said(
      (await resume({ confirmed: true, always: true, by: "slack:T1:U1" }))
        .events,
    ),
  ).toContain("已设为总是允许");
  expect(f.decisions).toEqual([["owner", APPROVAL, "allow_always", "slack"]]);
  expect(
    said((await resume({ confirmed: true, by: "slack:T1:U2" })).events),
  ).toContain("没有关联到这个审批的主人");
  expect(said((await resume({ confirmed: true })).events)).toContain(
    "没有说明是谁回答的",
  );
  expect(f.decisions).toHaveLength(1);
  await resume({ confirmed: false, by: "slack:T1:U1" });
  expect(f.decisions[1]).toEqual(["owner", APPROVAL, "deny", "slack"]);
});
test("a card for a request given back to its person says so in the refusal's own words", async () => {
  const refusal = "熊宝账号断开以后退回来的，请用原来的登录在网页上批准。";
  const f = fixture({ decideError: new ApprovalRefusedError(refusal) });
  const { events } = await run(f, {
    forwardedProps: {
      command: {
        resume: {
          "0f8fad5bd9cb469fa16570867728950e": {
            confirmed: true,
            by: "slack:T1:U1",
          },
        },
      },
    },
  });
  expect(said(events)).toBe(refusal);
  expect(f.decisions).toEqual([]);
});
test("a message answers the open question, not one given back to its person", async () => {
  const asked = (id: string, reopened?: true) => ({
    id,
    threadId: "canonical",
    question: "Which account?",
    ...(reopened ? { reopened } : {}),
  });
  const say = (f: ReturnType<typeof fixture>) =>
    run(f, {
      context: [sender()],
      messages: [{ id: "m9", role: "user", content: "the second one" }],
    });
  // Only one given back: what they say is a message of its own.
  const givenBack = fixture({ questions: [asked("q-old", true)] });
  await say(givenBack);
  expect(givenBack.decisions).toEqual([]);
  expect(givenBack.calls).toContainEqual(
    expect.objectContaining({
      converse: expect.objectContaining({ text: "the second one" }),
    }),
  );
  // Another still open is the one they answer.
  const both = fixture({ questions: [asked("q-old", true), asked("q-new")] });
  await say(both);
  expect(both.decisions).toEqual([
    { answer: ["owner", "q-new", "the second one"] },
  ]);
});
test("a Teams card's decision is recorded as made in Teams (Task 11)", async () => {
  const f = fixture({ cardTransport: "teams" });
  const answered = await run(f, {
    forwardedProps: {
      command: {
        resume: {
          "0f8fad5bd9cb469fa16570867728950e": {
            confirmed: true,
            by: "teams:T1:U1",
          },
        },
      },
    },
  });
  expect(said(answered.events)).toContain("已允许这一次");
  expect(f.decisions).toEqual([["owner", APPROVAL, "allow_once", "teams"]]);
});
/*
 * FOUND IN THE 1.0 RC1 MAC PASS: a click waiting in Slack read "Research Bot: computer_click" over
 * "ref" and "snapshotId" fields, and denying it said "will not run computer_click". Both are said in
 * the words the approval card in XiongBao uses, and the click's page handles are left out.
 */
test("a click waiting in Slack is named in words, with no tool id or page handles", async () => {
  const f = fixture({
    action: {
      toolRef: "computer_click",
      scope: "en.wikipedia.org",
      args: { ref: "f3e43", snapshotId: 4 },
      target: {
        pageUrl: "https://en.wikipedia.org/wiki/Main_Page",
        element: { ref: "f3e43", role: "link", name: "Python", type: "" },
        snapshotId: 4,
      },
    },
    converse: {
      kind: "waiting",
      binding: bound,
      inboxId: "in1",
      replyText: "",
      extras: { approvals: [APPROVAL], questions: [] },
    },
  });
  const asked = await run(f, {
    context: [sender()],
    messages: [
      { id: "m9", role: "user", content: "<@UBOT> read about Python" },
    ],
  });
  const card = asked.events.find(
    (e) => e.type === "CUSTOM" && e.name === "on_interrupt",
  );
  expect(card.value.__copilotkit_interrupt_value__.args).toMatchObject({
    action: "Research Bot 想要在 en.wikipedia.org 上点击链接「Python」",
    fields: [],
  });
  const denied = await run(f, {
    forwardedProps: {
      command: {
        resume: {
          "0f8fad5bd9cb469fa16570867728950e": {
            confirmed: false,
            by: "slack:T1:U1",
          },
        },
      },
    },
  });
  expect(said(denied.events)).toBe(
    "已拒绝。Research Bot 不会在 en.wikipedia.org 上点击链接「Python」。",
  );
  expect(JSON.stringify([asked.events, denied.events])).not.toMatch(
    /computer_click|snapshotId|f3e43/,
  );
});
test("an app's own ref is a row on its card: the branch it writes to is what the person allows", async () => {
  const f = fixture({
    action: {
      toolRef: "github/merge_branch",
      scope: "github",
      args: { ref: "release/3.2", title: "Ship it" },
    },
    converse: {
      kind: "waiting",
      binding: bound,
      inboxId: "in1",
      replyText: "",
      extras: { approvals: [APPROVAL], questions: [] },
    },
  });
  const result = await run(f, {
    context: [sender()],
    messages: [{ id: "m9", role: "user", content: "<@UBOT> merge it" }],
  });
  const card = result.events.find(
    (e) => e.type === "CUSTOM" && e.name === "on_interrupt",
  );
  expect(card.value.__copilotkit_interrupt_value__.args.fields).toEqual([
    { label: "Ref", value: "release/3.2" },
    { label: "Title", value: "Ship it" },
  ]);
});
test("a deleting action's card offers no Always allow, and an always answer from an old card is taken as once", async () => {
  const f = fixture({
    policySource: "destructive_tool",
    converse: {
      kind: "waiting",
      binding: bound,
      inboxId: "in1",
      replyText: "",
      extras: { approvals: [APPROVAL], questions: [] },
    },
  });
  const result = await run(f, {
    context: [sender()],
    messages: [{ id: "m9", role: "user", content: "<@UBOT> archive it" }],
  });
  const card = result.events.find(
    (e) => e.type === "CUSTOM" && e.name === "on_interrupt",
  );
  expect(card.value.__copilotkit_interrupt_value__.args.allow_always).toBe(
    false,
  );
  const answered = await run(f, {
    forwardedProps: {
      command: {
        resume: {
          "0f8fad5bd9cb469fa16570867728950e": {
            confirmed: true,
            always: true,
            by: "slack:T1:U1",
          },
        },
      },
    },
  });
  expect(said(answered.events)).toContain("已允许这一次");
  expect(f.decisions).toEqual([["owner", APPROVAL, "allow_once", "slack"]]);
});
for (const offerConversation of [true, false])
  test(`an external employee's card answers 这次对话里都允许 as the web does${offerConversation ? "" : ", and a floor offers no second yes"}`, async () => {
    // 外部员工的审批（Task 12）：三个选项和网页一样；底线和管理员拒绝的不给「这次对话里都允许」。
    const f = fixture({
      policySource: "acp_rule",
      action: {
        toolRef: "acp/execute",
        scope: "push+runCommand:git push origin main",
        args: { command: "git push origin main" },
        target: {
          acp: {
            employee: "小码",
            computer: "何总的 MacBook Pro",
            action: "小码想要运行命令：git push origin main",
            hit: "提交并推送代码",
            reason: "「提交并推送代码」设成了先问你。",
            summary: "",
            files: [],
            offerConversation,
            deviceId: "laptop",
            requestId: "req-1",
            turnId: "turn-1",
            options: [],
          },
        },
      },
      converse: {
        kind: "waiting",
        binding: bound,
        inboxId: "in1",
        replyText: "",
        extras: { approvals: [APPROVAL], questions: [] },
      },
    });
    const result = await run(f, {
      context: [sender()],
      messages: [{ id: "m9", role: "user", content: "<@UBOT> push it" }],
    });
    const card = result.events.find(
      (e) => e.type === "CUSTOM" && e.name === "on_interrupt",
    );
    expect(card.value.__copilotkit_interrupt_value__.args.allow_always).toBe(
      offerConversation,
    );
    const answered = await run(f, {
      forwardedProps: {
        command: {
          resume: {
            "0f8fad5bd9cb469fa16570867728950e": {
              confirmed: true,
              always: true,
              by: "slack:T1:U1",
            },
          },
        },
      },
    });
    // Never "always allow here": the server refuses it for an external employee.
    expect(f.decisions).toEqual([
      [
        "owner",
        APPROVAL,
        offerConversation ? "allow_conversation" : "allow_once",
        "slack",
      ],
    ]);
    expect(said(answered.events)).toContain(
      offerConversation ? "已在这次对话里都允许" : "已允许这一次",
    );
  });
for (const [name, action, phrase] of [
  [
    "an external employee's command",
    {
      toolRef: "acp/execute",
      scope: "push+runCommand:git push origin main",
      args: { command: "git push origin main" },
    },
    "运行命令",
  ],
  [
    "an external employee's unknown kind",
    { toolRef: "acp/other", scope: "other", args: {} },
    "执行一个操作",
  ],
  [
    "the share check",
    {
      toolRef: ["xiongbao", "share_private_information"].join("/"),
      effect: "share_private",
      scope: "group:g-1:members:abc",
      args: { preview: "修好了" },
      target: { kind: "group", id: "g-1" },
    },
    "把回答发到群里（可能含私人信息）",
  ],
] as const)
  test(`${name} is named in plain words when denied in a chat app, never by its internal name`, async () => {
    const f = fixture({
      action,
      converse: {
        kind: "waiting",
        binding: bound,
        inboxId: "in1",
        replyText: "",
        extras: { approvals: [APPROVAL], questions: [] },
      },
    });
    const asked = await run(f, {
      context: [sender()],
      messages: [{ id: "m9", role: "user", content: "<@UBOT> do it" }],
    });
    const denied = await run(f, {
      forwardedProps: {
        command: {
          resume: {
            "0f8fad5bd9cb469fa16570867728950e": {
              confirmed: false,
              by: "slack:T1:U1",
            },
          },
        },
      },
    });
    expect(said(denied.events)).toBe(`已拒绝。Research Bot 不会${phrase}。`);
    expect(JSON.stringify([asked.events, denied.events])).not.toMatch(
      /xiongbao\/|acp\/|share_private|group:g-1/i,
    );
  });
test("SMS STOP and START record opt-out without a turn or a second reply", async () => {
  const f = fixture();
  const signedRequest = (params: URLSearchParams) => {
    const signed =
      "https://o.test/api/delivery/webhooks/sms" +
      [...params.keys()]
        .sort()
        .map((k) => k + params.get(k))
        .join("");
    return f.routes.request("/sms", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": createHmac("sha1", "token")
          .update(signed)
          .digest("base64"),
      },
      body: params.toString(),
    });
  };
  const base = { AccountSid: "AC1", From: "+15551234567", To: "+15550000000" };
  const stop = await signedRequest(
    new URLSearchParams({
      ...base,
      MessageSid: "SM1",
      Body: "STOP",
      OptOutType: "STOP",
    }),
  );
  expect(await stop.text()).toBe("<Response/>");
  await signedRequest(
    new URLSearchParams({ ...base, MessageSid: "SM2", Body: "start" }),
  );
  await signedRequest(
    new URLSearchParams({ ...base, MessageSid: "SM3", Body: "HELP" }),
  );
  expect(f.calls).toEqual([
    { optOut: ["AC1", "+15551234567", true] },
    { optOut: ["AC1", "+15551234567", false] },
  ]);
});
test("Twilio canonical signature validates account and recipient then returns empty TwiML", async () => {
  const f = fixture();
  const params = new URLSearchParams({
    AccountSid: "AC1",
    MessageSid: "SM1",
    From: "+15551234567",
    To: "+15550000000",
    Body: "hello",
  });
  const signed =
    "https://o.test/api/delivery/webhooks/sms" +
    [...params.keys()]
      .sort()
      .map((k) => k + params.get(k))
      .join("");
  const signature = createHmac("sha1", "token").update(signed).digest("base64");
  const response = await f.routes.request("https://untrusted-host.test/sms", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": signature,
    },
    body: params.toString(),
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("<Response/>");
  expect(f.calls[0]).toMatchObject({
    source: "sms",
    realm: "AC1",
    identity: "+15551234567",
    externalId: "SM1",
    text: "hello",
  });
  const bad = await f.routes.request("/sms", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": "bad",
    },
    body: params.toString(),
  });
  expect(bad.status).toBe(401);
});

test("a chart the Bot drew is drawn natively by the Channel, and its follow-up run stays quiet", async () => {
  const f = fixture({
    converse: {
      kind: "replied",
      binding: bound,
      inboxId: "in1",
      replyText: "github.com led the front page.",
      components: [
        {
          name: "showBarChart",
          args: {
            title: "Top domains",
            points: [
              { label: "github.com", value: 3 },
              { label: "a-very-long-domain-name.example.com", value: 2 },
            ],
          },
        },
        { name: "showRecord", args: { title: "Not a chart", fields: [] } },
      ],
      extras: { approvals: [], questions: [] },
    },
  });
  const offered = [{ name: "render_chart", description: "", parameters: {} }];
  const result = await run(f, {
    tools: offered,
    context: [sender()],
    messages: [{ id: "m1", role: "user", content: "chart it" }],
  });
  expect(said(result.events)).toBe("github.com led the front page.");
  const start = result.events.find((e) => e.type === "TOOL_CALL_START");
  expect(start).toMatchObject({ toolCallName: "render_chart" });
  expect(start.toolCallId).toStartWith("xiongbao-component-");
  const args = JSON.parse(
    result.events.find((e) => e.type === "TOOL_CALL_ARGS").delta,
  );
  expect(args).toEqual({
    title: "Top domains",
    chart: {
      type: "bar",
      series: [
        {
          name: "Top domains",
          data: [
            { label: "github.com", value: 3 },
            { label: "a-very-long-domain-…", value: 2 },
          ],
        },
      ],
      axis_config: { categories: ["github.com", "a-very-long-domain-…"] },
    },
  });
  expect(
    result.events.filter((e) => e.type === "TOOL_CALL_START"),
  ).toHaveLength(1);
  expect(result.events.at(-1)).toMatchObject({ type: "RUN_FINISHED" });

  // A Channel that offers no chart component gets the text only.
  const plain = await run(f, {
    context: [sender()],
    messages: [{ id: "m2", role: "user", content: "chart it" }],
  });
  expect(plain.events.some((e) => e.type === "TOOL_CALL_START")).toBe(false);

  // The Channel runs us again with the component's result: nothing new runs or is said.
  const turns = f.calls.filter(
    (c) => (c as { converse?: unknown }).converse,
  ).length;
  const followUp = await run(f, {
    tools: offered,
    context: [sender()],
    messages: [
      { id: "m1", role: "user", content: "chart it" },
      {
        // As the Channel sends it: an assistant tool-call message has no content key at all.
        id: "a1",
        role: "assistant",
        toolCalls: [
          {
            id: start.toolCallId,
            type: "function",
            function: { name: "render_chart", arguments: "{}" },
          },
        ],
      },
      {
        id: "t1",
        role: "tool",
        toolCallId: start.toolCallId,
        content: 'Rendered component "render_chart".',
      },
    ],
  });
  expect(said(followUp.events)).toBe("");
  expect(followUp.events.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
  expect(
    f.calls.filter((c) => (c as { converse?: unknown }).converse),
  ).toHaveLength(turns);
});
test("a chart drawn natively in Slack or Teams says where its figures came from", async () => {
  const points = [{ label: "France", value: 3.1 }];
  const f = fixture({
    converse: {
      kind: "replied",
      binding: bound,
      inboxId: "in1",
      replyText: "Here is GDP.",
      components: [
        {
          name: "showBarChart",
          args: {
            title: "GDP",
            points,
            basis: "read",
            sources: [
              { title: "World Bank", url: "https://data.worldbank.org" },
              { title: "World Bank", url: "https://data.worldbank.org" },
              { title: "Notes", url: "javascript:alert(1)" },
              null,
            ],
            asOf: "2025",
          },
        },
        {
          name: "showPieChart",
          args: { title: "Unchecked", points, basis: "own-knowledge" },
        },
        { name: "showBarChart", args: { title: "Old", points } },
      ],
      extras: { approvals: [], questions: [] },
    },
  });
  const result = await run(f, {
    tools: [{ name: "render_chart", description: "", parameters: {} }],
    context: [sender()],
    messages: [{ id: "m1", role: "user", content: "chart GDP" }],
  });
  expect(
    result.events.filter((e) => e.type === "TOOL_CALL_START"),
  ).toHaveLength(3);
  expect(
    result.events
      .filter((e) => e.type === "TEXT_MESSAGE_CONTENT")
      .map((e) => e.delta),
  ).toEqual([
    "Here is GDP.",
    "Sources: [World Bank](https://data.worldbank.org), Notes · As of 2025",
    "From the Bot's own knowledge. Not checked against a source.",
  ]);
  // Each line follows its own chart.
  const kinds = result.events
    .filter(
      (e) => e.type === "TOOL_CALL_START" || e.type === "TEXT_MESSAGE_CONTENT",
    )
    .map((e) => e.type);
  expect(kinds).toEqual([
    "TEXT_MESSAGE_CONTENT",
    "TOOL_CALL_START",
    "TEXT_MESSAGE_CONTENT",
    "TOOL_CALL_START",
    "TEXT_MESSAGE_CONTENT",
    "TOOL_CALL_START",
  ]);
});
test("a channel message from a colleague who never linked still reaches the owners' Slack triggers", async () => {
  // Whose triggers fire is decided by each owner's channel membership in the ingest, never by the
  // author's own link: the author here has no XiongBao binding at all.
  const f = fixture({ bound: false });
  const observed = await run(f, {
    context: [
      {
        description: "xiongbao.sender",
        value: JSON.stringify({
          user: "slack:T1:U9COLLEAGUE",
          event: "Ev42",
          conversation: { id: "C0123456789", kind: "channel" },
          observe: "message",
        }),
      },
    ],
    messages: [{ id: "m1", role: "user", content: "deploy is broken" }],
  });
  expect(said(observed.events)).toBe("");
  const triggers = f.calls
    .map((c) => (c as { trigger?: Record<string, unknown> }).trigger)
    .filter(Boolean);
  expect(triggers).toEqual([
    expect.objectContaining({
      teamId: "T1",
      eventId: "Ev42",
      channelId: "C0123456789",
      userId: "U9COLLEAGUE",
      text: "deploy is broken",
    }),
  ]);
});

/*
 * The OpenTag route is nobody's: its secret names no person. So which person a sender, a card or a
 * link code belongs to is looked up as the platform, and the link, the turn, the private answer,
 * the question's answer and the card's decision all run as the tenant stamped on that row (G01).
 * Without that frame every binding, notification and approval resume made here would be filed as
 * `system`, which the delivery sweep and the approval loop refuse to run.
 */
test("OpenTag links, converses, answers privately and decides as the row's own tenant", async () => {
  const linked = fixture({ bound: false });
  const link = await run(linked, {
    context: [sender()],
    messages: [
      {
        id: "m1",
        role: "user",
        content: "<@UBOT> link 11111111-2222-4333-8444-555555555555",
      },
    ],
  });
  expect(said(link.events)).toContain("关联好了。");
  expect(linked.frames).toEqual([
    "readChallenge:platform",
    "consumeChallenge:owner",
    "bind:owner",
  ]);

  const f = fixture({
    converse: {
      kind: "waiting",
      binding: bound,
      inboxId: "in1",
      replyText: "Private reply.",
      extras: { approvals: [APPROVAL], questions: [] },
    },
  });
  await run(f, {
    context: [sender("slack:T1:U1", { id: "C0123456789", kind: "channel" })],
    messages: [{ id: "m1", role: "user", content: "<@UBOT> status?" }],
  });
  expect(f.frames).toEqual([
    "findBinding:platform",
    "converse:owner",
    "notify:owner",
    "notify:owner",
  ]);

  f.frames.length = 0;
  await run(f, {
    forwardedProps: {
      command: {
        resume: {
          "0f8fad5bd9cb469fa16570867728950e": {
            confirmed: true,
            by: "slack:T1:U1",
          },
        },
      },
    },
  });
  expect(f.frames).toEqual(["findBinding:platform", "decide:owner"]);
});

test("the line said while the Bot is still busy is a message of its own, ahead of the answer", async () => {
  const f = fixture({ busy: true });
  const { events } = await run(f, {
    context: [sender()],
    messages: [{ id: "m1", role: "user", content: "send it to Wang too" }],
  });
  expect(
    events
      .filter(({ type }) => type.startsWith("TEXT_MESSAGE"))
      .map(({ type, delta }) => delta ?? type),
  ).toEqual([
    "TEXT_MESSAGE_START",
    "收到，做完手上这件就做。",
    "TEXT_MESSAGE_END",
    "TEXT_MESSAGE_START",
    "Hello from your Bot.",
    "TEXT_MESSAGE_END",
  ]);
});

test("a binding or link code stamped as nobody's runs, binds and decides nothing", async () => {
  for (const stamp of ["system", "platform", "other"]) {
    const linking = fixture({ bound: false, stamp });
    const link = await run(linking, {
      context: [sender()],
      messages: [
        {
          id: "m1",
          role: "user",
          content: "<@UBOT> link 11111111-2222-4333-8444-555555555555",
        },
      ],
    });
    expect(said(link.events)).toContain("已经过期");
    expect(linking.calls).toHaveLength(0);

    const f = fixture({ stamp });
    const chat = await run(f, {
      context: [sender()],
      messages: [{ id: "m1", role: "user", content: "<@UBOT> hi" }],
    });
    expect(said(chat.events)).toContain("link <关联码>");
    const card = await run(f, {
      forwardedProps: {
        command: {
          resume: {
            "0f8fad5bd9cb469fa16570867728950e": {
              confirmed: true,
              by: "slack:T1:U1",
            },
          },
        },
      },
    });
    expect(said(card.events)).toContain("没有关联到这个审批的主人");
    expect(
      f.calls.filter((c) => !(c as { trigger?: unknown }).trigger),
    ).toEqual([]);
    expect(f.decisions).toHaveLength(0);
  }
});
