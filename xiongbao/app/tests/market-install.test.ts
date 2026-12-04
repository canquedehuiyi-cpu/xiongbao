import { afterEach, expect, test } from "bun:test";
import type { MarketItem } from "../../shared/plugin-market";
import {
  applyInstall,
  outcomeParts,
  requestInstall,
} from "../src/lib/market/install";
import { marketKeys } from "../src/lib/market/queries";

/** 「装给员工」按动作分派：每一条走哪个接口、怎么记失败。 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Sent = { url: string; method: string; body?: unknown };

/** `refuse` 里的员工得 403，其余 200。 */
function stub(refuse: Record<string, string> = {}) {
  const sent: Sent[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url, method, ...(body === undefined ? {} : { body }) });
    // 员工 id 只认路径里的一段（`/for/<id>/`）、DELETE 的 agentId 查询参数、或 body 的 agentId。
    const target =
      /\/for\/([^/]+)\//.exec(url)?.[1] ??
      new URL(url, "http://x").searchParams.get("agentId") ??
      (body as { agentId?: string } | undefined)?.agentId;
    const who = target !== undefined && target in refuse ? target : undefined;
    if (who) return Response.json({ error: refuse[who] }, { status: 403 });
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  return sent;
}

function item(via: "skill" | "listed" | "give" | "admin"): MarketItem {
  return {
    tab: via === "skill" ? "skills" : "plugins",
    category: "builtin",
    ref: via === "skill" ? "weekly" : "gmail",
    title: "T",
    summary: "",
    logo: null,
    source: "",
    status: "未安装",
    action: { kind: "install", via },
    readOnlyOnly: via === "give",
    bots: [],
    toolRefs: via === "skill" ? [] : ["gmail/read", "gmail/send"],
  };
}

test("market key", () => {
  expect(marketKeys.page()).toEqual(["plugins", "market"]);
});

test("skill install posts grants per bot", async () => {
  const sent = stub();
  const out = await applyInstall(item("skill"), {
    add: ["A", "B"],
    remove: [],
  });
  expect(out).toEqual({ added: ["A", "B"], removed: [], refused: [] });
  expect(sent).toEqual([
    {
      url: "/api/plugins/grants",
      method: "POST",
      body: { kind: "skill", ref: "weekly", agentId: "A" },
    },
    {
      url: "/api/plugins/grants",
      method: "POST",
      body: { kind: "skill", ref: "weekly", agentId: "B" },
    },
  ]);
});

test("give uses the give route", async () => {
  const sent = stub();
  await applyInstall(item("give"), { add: ["A"], remove: [] });
  expect(sent).toEqual([
    { url: "/api/plugins/for/A/apps/gmail/give", method: "POST" },
  ]);
});

test("listed uses the app grants route", async () => {
  const sent = stub();
  await applyInstall(item("listed"), { add: ["A"], remove: [] });
  expect(sent).toEqual([
    {
      url: "/api/plugins/for/A/apps/gmail/grants",
      method: "POST",
      body: { add: ["gmail/read", "gmail/send"], remove: [] },
    },
  ]);
});

test("remove deletes", async () => {
  const sent = stub();
  await applyInstall(item("skill"), { add: [], remove: ["A"] });
  await applyInstall(item("give"), { add: [], remove: ["A"] });
  await applyInstall(item("admin"), { add: [], remove: ["A"] });
  expect(sent).toEqual([
    {
      url: "/api/plugins/grants?kind=skill&ref=weekly&agentId=A",
      method: "DELETE",
    },
    { url: "/api/plugins/for/A/apps/gmail/give", method: "DELETE" },
    {
      url: "/api/plugins/for/A/apps/gmail/grants",
      method: "POST",
      body: { add: [], remove: ["gmail/read", "gmail/send"] },
    },
  ]);
});

test("removing a give app that revoked nothing is a refusal, not a removal", async () => {
  // `DELETE /give` 只收回主人自己的授予；管理员给的、批准给的那些它不动，答 200 `{revoked: []}`。
  const sent: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push(`${init?.method ?? "GET"} ${url}`);
    return Response.json({
      revoked: url.includes("/for/B/") ? ["gmail/read"] : [],
    });
  }) as unknown as typeof fetch;
  const out = await applyInstall(item("give"), { add: [], remove: ["A", "B"] });
  expect(sent).toEqual([
    "DELETE /api/plugins/for/A/apps/gmail/give",
    "DELETE /api/plugins/for/B/apps/gmail/give",
  ]);
  expect(out).toEqual({
    added: [],
    removed: ["B"],
    refused: [
      {
        agentId: "A",
        change: "remove",
        reason: "这个应用不是你装上的，到员工装配页里改。",
      },
    ],
  });
  expect(
    outcomeParts(
      out,
      new Map([
        ["A", "阿一"],
        ["B", "贝二"],
      ]),
    ),
  ).toEqual({
    done: "已从 贝二 拿掉。",
    failed: "没能从 阿一 拿掉：这个应用不是你装上的，到员工装配页里改。",
  });
});

test("partial refusal is summarised", async () => {
  stub({ B: "只能把应用给你自己的员工。" });
  const out = await applyInstall(item("skill"), {
    add: ["A", "B"],
    remove: [],
  });
  expect(out).toEqual({
    added: ["A"],
    removed: [],
    refused: [
      { agentId: "B", change: "add", reason: "只能把应用给你自己的员工。" },
    ],
  });
  const names = new Map([
    ["A", "A"],
    ["B", "B"],
  ]);
  expect(outcomeParts(out, names)).toEqual({
    done: "已装给 A。",
    failed: "B 没装上：只能把应用给你自己的员工。",
  });
  expect(
    outcomeParts({ added: ["A", "B"], removed: [], refused: [] }, names),
  ).toEqual({ done: "已装给 A、B。", failed: null });
});

test("added and removed are told apart, each side's refusal worded its own way", async () => {
  stub({ C: "这位员工不归你管。" });
  const out = await applyInstall(item("skill"), {
    add: ["A"],
    remove: ["B", "C"],
  });
  expect(out).toEqual({
    added: ["A"],
    removed: ["B"],
    refused: [{ agentId: "C", change: "remove", reason: "这位员工不归你管。" }],
  });
  const names = new Map([
    ["A", "阿一"],
    ["B", "贝二"],
    ["C", "丙三"],
  ]);
  expect(outcomeParts(out, names)).toEqual({
    done: "已装给 阿一；已从 贝二 拿掉。",
    failed: "没能从 丙三 拿掉：这位员工不归你管。",
  });
  expect(
    outcomeParts({ added: [], removed: ["B"], refused: [] }, names),
  ).toEqual({ done: "已从 贝二 拿掉。", failed: null });
  expect(
    outcomeParts(
      {
        added: [],
        removed: [],
        refused: [
          { agentId: "A", change: "add", reason: "原因一。" },
          { agentId: "B", change: "remove", reason: "原因二。" },
        ],
      },
      names,
    ),
  ).toEqual({
    done: null,
    failed: "阿一 没装上：原因一；没能从 贝二 拿掉：原因二。",
  });
});

test("request creates one request per bot", async () => {
  const sent = stub();
  const req = {
    ...item("listed"),
    action: { kind: "request", requestKind: "grant" },
  } as MarketItem;
  const out = await requestInstall(req, ["A", "B"]);
  expect(out.done).toEqual(["A", "B"]);
  expect(sent).toEqual([
    {
      url: "/api/plugins/access-requests",
      method: "POST",
      body: { agentId: "A", app: "gmail" },
    },
    {
      url: "/api/plugins/access-requests",
      method: "POST",
      body: { agentId: "B", app: "gmail" },
    },
  ]);
});

test("non-install actions are programming errors", async () => {
  const bad = {
    ...item("listed"),
    action: { kind: "add-first", appKey: "gmail" },
  } as MarketItem;
  await expect(applyInstall(bad, { add: ["A"], remove: [] })).rejects.toThrow();
  await expect(requestInstall(item("listed"), ["A"])).rejects.toThrow();
});

test("an app with no action refs is refused for every bot without posting", async () => {
  const sent = stub();
  const empty = { ...item("listed"), toolRefs: [] };
  const out = await applyInstall(empty, { add: ["A", "B"], remove: [] });
  expect(sent).toEqual([]);
  expect(out).toEqual({
    added: [],
    removed: [],
    refused: [
      { agentId: "A", change: "add", reason: "这个应用还没有可装的动作。" },
      { agentId: "B", change: "add", reason: "这个应用还没有可装的动作。" },
    ],
  });
});
