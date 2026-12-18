import { expect, test } from "bun:test";
import {
  type CoalescedPiece,
  createCoalescer,
  joinedText,
} from "../src/delivery/coalesce";
import { createDeliveryRouter } from "../src/delivery/router";
import type { DeliveryBinding } from "../src/delivery/types";

/**
 * 连发合并：飞书、钉钉、企业微信里同一会话几秒内连发的消息合成一轮，Slack、Teams 不合并。
 */

const piece = (id: string): CoalescedPiece => ({ id, text: `text-${id}` });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("messages in the quiet window join the first one's batch, in order", async () => {
  const coalescer = createCoalescer({
    quietMs: 30,
    maxWaitMs: 1_000,
    maxMessages: 10,
  });
  const first = coalescer.join("k", piece("1"));
  expect(first.leader).toBeTrue();
  await sleep(10);
  expect(coalescer.join("k", piece("2"))).toEqual({ leader: false });
  await sleep(10);
  expect(coalescer.join("k", piece("3"))).toEqual({ leader: false });
  if (!first.leader) throw new Error("unreachable");
  const pieces = await first.batch;
  expect(pieces.map((p) => p.id)).toEqual(["1", "2", "3"]);
  expect(joinedText(pieces)).toBe("text-1\ntext-2\ntext-3");
  expect(coalescer.open()).toBe(0);

  // The window closed: the next message starts its own batch rather than joining a running turn.
  const next = coalescer.join("k", piece("4"));
  expect(next.leader).toBeTrue();
  if (next.leader) expect((await next.batch).map((p) => p.id)).toEqual(["4"]);
});

test("another conversation is another batch", async () => {
  const coalescer = createCoalescer({
    quietMs: 20,
    maxWaitMs: 1_000,
    maxMessages: 10,
  });
  const a = coalescer.join("a", piece("a1"));
  const b = coalescer.join("b", piece("b1"));
  expect(a.leader && b.leader).toBeTrue();
  if (a.leader) expect((await a.batch).map((p) => p.id)).toEqual(["a1"]);
  if (b.leader) expect((await b.batch).map((p) => p.id)).toEqual(["b1"]);
});

test("a full batch runs at once, without waiting out the window", async () => {
  const coalescer = createCoalescer({
    quietMs: 10_000,
    maxWaitMs: 10_000,
    maxMessages: 3,
  });
  const first = coalescer.join("k", piece("1"));
  coalescer.join("k", piece("2"));
  coalescer.join("k", piece("3"));
  if (!first.leader) throw new Error("unreachable");
  const started = Date.now();
  expect((await first.batch).map((p) => p.id)).toEqual(["1", "2", "3"]);
  expect(Date.now() - started).toBeLessThan(1_000);
  // The fourth starts the next batch (closed here by its signal, so the test does not wait it out).
  const stop = new AbortController();
  const fourth = coalescer.join("k", piece("4"), stop.signal);
  expect(fourth.leader).toBeTrue();
  stop.abort();
  if (fourth.leader)
    expect((await fourth.batch).map((p) => p.id)).toEqual(["4"]);
});

test("someone who keeps typing is answered after the longest wait, not never", async () => {
  const coalescer = createCoalescer({
    quietMs: 40,
    maxWaitMs: 100,
    maxMessages: 100,
  });
  const first = coalescer.join("k", piece("0"));
  if (!first.leader) throw new Error("unreachable");
  let closedAt = 0;
  void first.batch.then(() => {
    closedAt = Date.now();
  });
  const started = Date.now();
  for (let i = 1; i <= 8; i += 1) {
    await sleep(25);
    coalescer.join("k", piece(String(i)));
  }
  await first.batch;
  // Every gap was shorter than the quiet window, so only the cap closed it.
  expect(closedAt - started).toBeGreaterThanOrEqual(90);
  expect(closedAt - started).toBeLessThan(180);
});

test("a shutdown closes the window at once, with what has arrived", async () => {
  const coalescer = createCoalescer({
    quietMs: 10_000,
    maxWaitMs: 10_000,
    maxMessages: 10,
  });
  const stop = new AbortController();
  const first = coalescer.join("k", piece("1"), stop.signal);
  coalescer.join("k", piece("2"));
  if (!first.leader) throw new Error("unreachable");
  stop.abort();
  expect((await first.batch).map((p) => p.id)).toEqual(["1", "2"]);
  expect(coalescer.open()).toBe(0);
});

test("the batch is in sending order, not in the order the messages happened to join", async () => {
  const coalescer = createCoalescer({
    quietMs: 20,
    maxWaitMs: 1_000,
    maxMessages: 10,
  });
  // The second message's lookups finished first, so it joined first and leads.
  const lead = coalescer.join("k", {
    id: "2",
    text: "不对，是前天那单",
    sentAt: 2_000,
  });
  coalescer.join("k", { id: "1", text: "帮我看下昨天那单", sentAt: 1_000 });
  // Same second (WeCom sends seconds): the order they joined in decides.
  coalescer.join("k", { id: "3", text: "急", sentAt: 3_000 });
  coalescer.join("k", { id: "4", text: "谢谢", sentAt: 3_000 });
  expect(lead.leader).toBeTrue();
  if (!lead.leader) return;
  expect((await lead.batch).map((entry) => entry.id)).toEqual([
    "1",
    "2",
    "3",
    "4",
  ]);
});

test("a zero window does not merge", async () => {
  const coalescer = createCoalescer({
    quietMs: 0,
    maxWaitMs: 0,
    maxMessages: 10,
  });
  const a = coalescer.join("k", piece("1"));
  const b = coalescer.join("k", piece("2"));
  expect(a.leader && b.leader).toBeTrue();
});

/* --- through the router --- */

function routerFixture(transport: DeliveryBinding["transport"]) {
  const binding = {
    ownerUserId: "owner",
    channelId: "channel",
    agentId: "bot",
    threadId: "thread",
    tenantId: "owner",
    id: "binding",
    transport,
    realm: "R",
    identity: "U#bot",
    address: "U",
    enabled: true,
  };
  const turns: string[] = [];
  const states = new Map<string, { state: string; error?: string | null }>();
  let fail = false;
  let wait = false;
  let failFollowerWrite: string | null = null;
  const store = {
    findBinding: async () => binding,
    recordInbox: async (input: { externalId: string }) => ({
      id: `row-${input.externalId}`,
    }),
    setInbox: async (id: string, state: string, error?: string | null) => {
      if (id === failFollowerWrite) throw new Error("db blip");
      states.set(id, { state, error });
    },
  };
  const router = createDeliveryRouter({
    store: store as unknown as Parameters<
      typeof createDeliveryRouter
    >[0]["store"],
    queue: {
      claim: async () => [],
      renew: async () => true,
      finish: async () => true,
      release: async () => true,
    },
    owner: "worker",
    authoriseScope: async () => true,
    scopeFor: async () => null,
    runTurn: async (input) => {
      turns.push(input.text);
      if (fail) throw new Error("model down");
      if (wait)
        throw Object.assign(new Error("stopped for a person"), {
          name: "HeadlessToolSuspension",
          waiting: { kind: "approval", approvalId: "approval-1" },
        });
      return { replyText: `答：${input.text}` };
    },
    providers: {},
    coalesce: { quietMs: 40, maxWaitMs: 1_000, maxMessages: 10 },
  });
  const send = (
    externalId: string,
    text: string,
    sentAt?: number,
    audience?: "im_group",
  ) =>
    router.converse({
      transport: transport as "feishu",
      realm: "R",
      identity: "U#bot",
      externalId,
      text,
      signal: new AbortController().signal,
      sentAt,
      ...(audience ? { audience } : {}),
    });
  return {
    send,
    turns,
    states,
    failNext: () => {
      fail = true;
    },
    waitNext: () => {
      wait = true;
    },
    failWriteOf: (id: string) => {
      failFollowerWrite = id;
    },
  };
}

test("three quick Feishu messages are one turn, answered once, and every row is settled by it", async () => {
  const f = routerFixture("feishu");
  const first = f.send("m1", "在吗");
  await sleep(5);
  const second = await f.send("m2", "帮我看下昨天那单");
  await sleep(5);
  const third = await f.send("m3", "急");
  expect(second).toMatchObject({ kind: "merged", inboxId: "row-m2" });
  expect(third).toMatchObject({ kind: "merged", inboxId: "row-m3" });
  expect(await first).toMatchObject({
    kind: "replied",
    inboxId: "row-m1",
    replyText: "答：在吗\n帮我看下昨天那单\n急",
  });
  expect(f.turns).toEqual(["在吗\n帮我看下昨天那单\n急"]);
  for (const id of ["row-m1", "row-m2", "row-m3"])
    expect(f.states.get(id)?.state).toBe("sent");
});

test("a merged turn that fails marks every message it carried as failed", async () => {
  const f = routerFixture("dingtalk");
  f.failNext();
  const first = f.send("m1", "一");
  await sleep(5);
  expect(await f.send("m2", "二")).toMatchObject({ kind: "merged" });
  expect(await first).toMatchObject({ kind: "failed", inboxId: "row-m1" });
  expect(f.turns).toEqual(["一\n二"]);
  expect(f.states.get("row-m1")?.state).toBe("failed");
  expect(f.states.get("row-m2")?.state).toBe("failed");
});

test("a message after the window has closed is its own turn", async () => {
  const f = routerFixture("wecom");
  expect(await f.send("m1", "第一件事")).toMatchObject({ kind: "replied" });
  expect(await f.send("m2", "第二件事")).toMatchObject({ kind: "replied" });
  expect(f.turns).toEqual(["第一件事", "第二件事"]);
});

test("Slack, Teams and WeChat are never merged", async () => {
  for (const transport of ["slack", "teams", "wechat"] as const) {
    const f = routerFixture(transport);
    const results = await Promise.all([f.send("m1", "一"), f.send("m2", "二")]);
    expect(results.map((r) => r.kind)).toEqual(["replied", "replied"]);
    expect(f.turns.sort()).toEqual(["一", "二"]);
  }
});

test("a later message that leads still hands the turn the messages in sending order", async () => {
  const f = routerFixture("feishu");
  // "不对，是前天那单" was sent second but got through its lookups first.
  const lead = f.send("m2", "不对，是前天那单", 2_000);
  await sleep(5);
  expect(await f.send("m1", "帮我看下昨天那单", 1_000)).toMatchObject({
    kind: "merged",
    inboxId: "row-m1",
  });
  expect(await lead).toMatchObject({ kind: "replied", inboxId: "row-m2" });
  expect(f.turns).toEqual(["帮我看下昨天那单\n不对，是前天那单"]);
  expect(f.states.get("row-m1")?.state).toBe("sent");
  expect(f.states.get("row-m2")?.state).toBe("sent");
});

test("a merged turn that stops for a decision leaves every row it carried waiting", async () => {
  const f = routerFixture("feishu");
  f.waitNext();
  const lead = f.send("m1", "帮我批一下");
  await sleep(5);
  await f.send("m2", "急");
  expect(await lead).toMatchObject({ kind: "waiting", inboxId: "row-m1" });
  // Whichever of them is newest is the one the reply routing looks at, so all of them wait.
  expect(f.states.get("row-m1")?.state).toBe("accepted");
  expect(f.states.get("row-m2")?.state).toBe("accepted");
});

test("a merged row that cannot be written does not turn an answered turn into a failure", async () => {
  const f = routerFixture("dingtalk");
  f.failWriteOf("row-m2");
  const lead = f.send("m1", "一");
  await sleep(5);
  await f.send("m2", "二");
  expect(await lead).toMatchObject({
    kind: "replied",
    replyText: "答：一\n二",
  });
  expect(f.states.get("row-m1")?.state).toBe("sent");
});

test("messages in a Feishu group are never merged: each @ there is its own ask", async () => {
  const f = routerFixture("feishu");
  const results = await Promise.all([
    f.send("g1", "@员工 查一下订单", undefined, "im_group"),
    f.send("g2", "@员工 订一间会议室", undefined, "im_group"),
  ]);
  expect(results.map((r) => r.kind)).toEqual(["replied", "replied"]);
  expect(f.turns.sort()).toEqual(["@员工 查一下订单", "@员工 订一间会议室"]);
});
