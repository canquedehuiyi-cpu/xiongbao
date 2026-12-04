import { afterEach, expect, test } from "bun:test";
import type { MarketItem } from "../../shared/plugin-market";
import {
  applyInstall,
  outcomeSentence,
  requestInstall,
} from "../src/lib/market/install";
import { marketKeys } from "../src/lib/market/queries";

/** 「装给员工」按动作分派：每一条走哪个接口、怎么记失败。 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Sent = { url: string; method: string; body?: unknown };

/** `refuse` 里的员工（URL 或 body 里带它的 id）得 403，其余 200。 */
function stub(refuse: Record<string, string> = {}) {
  const sent: Sent[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url === "/api/plugins") {
      return Response.json({
        servers: [
          {
            id: "team:gmail",
            tools: [{ ref: "gmail/read" }, { ref: "gmail/send" }],
          },
          { id: "other", tools: [{ ref: "other/x" }] },
        ],
      });
    }
    sent.push({ url, method, ...(body === undefined ? {} : { body }) });
    const who = Object.keys(refuse).find(
      (id) => url.includes(id) || JSON.stringify(body ?? "").includes(id),
    );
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
  expect(out).toEqual({ done: ["A", "B"], refused: [] });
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

test("partial refusal is summarised", async () => {
  stub({ B: "只能把应用给你自己的员工。" });
  const out = await applyInstall(item("skill"), {
    add: ["A", "B"],
    remove: [],
  });
  expect(out).toEqual({
    done: ["A"],
    refused: [{ agentId: "B", reason: "只能把应用给你自己的员工。" }],
  });
  const names = new Map([
    ["A", "A"],
    ["B", "B"],
  ]);
  expect(outcomeSentence(out, names)).toBe(
    "已装给 A；B 没装上：只能把应用给你自己的员工。",
  );
  expect(outcomeSentence({ done: ["A", "B"], refused: [] }, names)).toBe(
    "已装给 A、B。",
  );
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
    done: [],
    refused: [
      { agentId: "A", reason: "这个应用还没有可装的动作。" },
      { agentId: "B", reason: "这个应用还没有可装的动作。" },
    ],
  });
});
