/**
 * 连着的应用（经 Composio、Arcade）收到了要做的事，答复却断了、超时、是网关的错，或者读不懂：那边可能已经做了。
 * 停用又恢复以后，看板卡不能只说「请重新交代」。应用自己说没做成的也一样：它说的可能是「发出去了，只是没标记上」，我们
 * 分不出来，请本人先看看。只有我们自己挡下、没有交给它的，才照旧请本人重新交代。
 *
 * 真的：两家的 SDK 和适配层、插件商店（授予、规则、审批、审计）、数据库、看板、停用和恢复。假的：那边的 HTTP 服务。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { eq, inArray } from "drizzle-orm";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { createAuditStore } from "../src/audit";
import {
  approvalRequests,
  composioConnections,
  mcpServers,
  mcpTools,
  tasks,
} from "../src/db/schema";
import { useArcadeClient } from "../src/plugins/arcade";
import {
  asComposioBroker,
  createArcadeClient,
} from "../src/plugins/arcade-adapter";
import { useComposioClient } from "../src/plugins/composio";
import { createComposioClient } from "../src/plugins/composio-adapter";
import { createPluginStore } from "../src/plugins/store";
import { grantedTools } from "../src/plugins/tools";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_ACTION_REASONS, VOIDED_REASON } from "../src/tenant/voided";
import { database, setUp, tearDown, world } from "./support/parked-world";
import { callOf, storeSteps } from "./support/stored-steps";

const { maybe } = VOIDED_ACTION_REASONS;
const suite = randomUUID().slice(0, 8);
const APPS = {
  composio: {
    id: `composio-calendar-${suite}`,
    url: "composio://googlecalendar",
    toolkit: "googlecalendar",
    name: "CREATE_EVENT",
    version: "20260101_00",
  },
  arcade: {
    id: `arcade-calendar-${suite}`,
    url: "arcade://GoogleCalendar",
    toolkit: "GoogleCalendar",
    name: "CreateEvent",
    vendorName: "GoogleCalendar.CreateEvent",
  },
} as const;
type Provider = keyof typeof APPS;

/**
 * 那边的服务。收到「执行」以后怎么答由每条测试定。`asked`：收到了几次。没等到答复也不自己再问一次，那会再做一遍。
 */
let answers: (out: ServerResponse) => unknown = () => undefined;
let asked = 0;
const json = (out: ServerResponse, status: number, body: unknown) => {
  out.writeHead(status, { "content-type": "application/json" });
  out.end(JSON.stringify(body));
};
const vendor = createServer((req, out) => {
  req.resume().on("end", () => {
    if (req.method === "POST" && req.url?.includes("/tools/execute")) {
      asked += 1;
      return answers(out);
    }
    // Composio 的 SDK 动手前先取一遍这个动作。
    const { name, version } = APPS.composio;
    json(out, 200, {
      slug: name,
      name,
      description: "建日程",
      tags: [],
      scopes: [],
      toolkit: { slug: "googlecalendar", name: "Google Calendar", logo: "" },
      version,
      available_versions: [version],
      input_parameters: { type: "object", properties: {} },
      output_parameters: { type: "object", properties: {} },
      is_deprecated: false,
      no_auth: false,
      deprecated: {
        available_versions: [],
        displayName: "",
        version: "",
        toolkit: { logo: "" },
        is_deprecated: false,
      },
    });
  });
});

const before = {
  composio: process.env.COMPOSIO_BASE_URL,
  arcade: process.env.ARCADE_BASE_URL,
};
let brokers: Record<
  Provider,
  ReturnType<typeof createComposioClient>["broker"]
>;
beforeAll(async () => {
  await setUp();
  await new Promise<void>((ready) => vendor.listen(0, "127.0.0.1", ready));
  const at = `http://127.0.0.1:${(vendor.address() as AddressInfo).port}`;
  process.env.COMPOSIO_BASE_URL = at;
  process.env.ARCADE_BASE_URL = at;
  const composio = createComposioClient("test-key");
  const arcade = createArcadeClient("test-key");
  useComposioClient(composio.actions);
  useArcadeClient(arcade.actions);
  brokers = {
    composio: composio.broker,
    arcade: asComposioBroker(arcade.broker),
  };
  await asPlatform(async () => {
    for (const [provenance, { id, url, toolkit: _, ...tool }] of Object.entries(
      APPS,
    )) {
      await database.insert(mcpServers).values({
        id,
        url,
        tenantId: "team",
        title: "日历",
        provenance,
        vendor: provenance,
      } as never);
      await database.insert(mcpTools).values({
        tenantId: "team",
        serverId: id,
        description: "建日程",
        inputSchema: { type: "object", properties: {} },
        effect: "write",
        ...tool,
      } as never);
    }
  });
});
afterAll(async () => {
  useComposioClient(null);
  useArcadeClient(null);
  for (const [key, was] of [
    ["COMPOSIO_BASE_URL", before.composio],
    ["ARCADE_BASE_URL", before.arcade],
  ] as const)
    if (was === undefined) delete process.env[key];
    else process.env[key] = was;
  vendor.closeAllConnections();
  vendor.close();
  await asPlatform(() =>
    database.delete(mcpServers).where(
      inArray(
        mcpServers.id,
        Object.values(APPS).map(({ id }) => id),
      ),
    ),
  );
  await tearDown();
});

/** 正在用这个动作的人。 */
let user: Awaited<ReturnType<typeof world>>;
const storeOf = (provider: Provider) =>
  createPluginStore({
    brokerProvider: provider,
    database,
    auditStore: createAuditStore(database),
    credentials: {} as never,
    encryptionKey: "x".repeat(44),
    policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
    broker: brokers[provider],
    approvalGate: createApprovalService(createApprovalStore(database)).gate,
  } as never);
/** 员工用了一次这个动作，账号随后停用又恢复：员工看到的答复，和卡上怎么说。 */
async function voidedAfter(provider: Provider, connected = true) {
  asked = 0;
  const w = await world();
  user = w;
  const { id, name, toolkit } = APPS[provider];
  const store = storeOf(provider);
  const answer = await runAsTenant(w.id, async () => {
    await store.grant("mcp", `${id}/${name}`, w.bot, w.id);
    if (connected)
      await database
        .insert(composioConnections)
        .values({ toolkit, userId: w.id, verified: true, provider } as never);
    const [tool] = await grantedTools({ botId: w.bot, actorId: w.id, store });
    if (!tool) throw new Error("the action was not handed to the employee");
    const told = String(await tool.execute({}, {} as never));
    const runId = randomUUID();
    const threadId = `thread-${w.id}`;
    await storeSteps(database, {
      person: w.id,
      bot: w.bot,
      threadId,
      runId,
      steps: callOf(tool.name, told),
    });
    await database.insert(tasks).values({
      title: "建一个客户会，再把名单整理出来",
      status: "running",
      source: "chat",
      runRef: runId,
      threadRef: threadId,
      executorAgentId: w.bot,
      quotaUnits: 1,
    } as never);
    return told;
  });
  const approvals = await runAsTenant(w.id, () =>
    database
      .select({ id: approvalRequests.id })
      .from(approvalRequests)
      .where(eq(approvalRequests.ownerUserId, w.id)),
  );
  await w.ban();
  await w.back();
  return { answer, approvals, cards: await w.cards() };
}

const cut = (out: ServerResponse) => void out.socket?.destroy();
const gateway = (status: number) => (out: ServerResponse) => {
  out.writeHead(status, { "content-type": "text/html" });
  out.end("<html>gateway</html>");
};
/** 员工那头听到的：那边收到了、不知道做没做成；做成了；那边自己说没做成。 */
const UNKNOWN = "may already have run";
for (const [provider, name, answer, unknown] of [
  ["composio", "连接断了", cut, true],
  ["composio", "网关答 502", gateway(502), true],
  ["composio", "答复读不懂", (out) => json(out, 200, { id: "evt-1" }), true],
  [
    "composio",
    "答复没说做没做成",
    (out) => json(out, 200, { data: {}, error: null, successful: "yes" }),
    true,
  ],
  [
    "composio",
    "做成了",
    (out) =>
      json(out, 200, { data: { id: "evt-1" }, error: null, successful: true }),
    false,
  ],
  [
    "composio",
    "它说没做成",
    (out) =>
      json(out, 200, {
        data: { id: "evt-1" },
        error: "Created, but the guests could not be told",
        successful: false,
      }),
    false,
  ],
  [
    "composio",
    "不收这样的请求（400）",
    (out) => json(out, 400, { error: { message: "Invalid time range" } }),
    false,
  ],
  ["arcade", "连接断了", cut, true],
  ["arcade", "网关答 504", gateway(504), true],
  [
    "arcade",
    "做成了",
    (out) =>
      json(out, 200, { success: true, output: { value: { id: "evt-1" } } }),
    false,
  ],
  [
    "arcade",
    "它说没做成",
    (out) =>
      json(out, 200, {
        success: false,
        output: {
          error: { message: "Created, but the guests could not be told" },
        },
      }),
    false,
  ],
  [
    "arcade",
    "不收这样的请求（400）",
    (out) => json(out, 400, { message: "Invalid time range" }),
    false,
  ],
] as [Provider, string, typeof answers, boolean][])
  test(`${provider}：${name}，停用又恢复：只发一次，请本人先看看`, async () => {
    answers = answer;
    const { answer: told, approvals, cards } = await voidedAfter(provider);
    expect(asked).toBe(1);
    expect(approvals).toEqual([]);
    // 员工自己也要知道：不能当成没做，接着再做一遍。
    expect(told.includes(UNKNOWN)).toBe(unknown);
    expect(cards).toEqual([{ status: "failed", why: maybe }]);
  }, 30_000);

for (const provider of ["composio", "arcade"] as const)
  test(`${provider}：还没连上，我们自己挡下了，没有交给它：照旧请本人重新交代`, async () => {
    const { answer, cards } = await voidedAfter(provider, false);
    expect(asked).toBe(0);
    expect(answer).toStartWith("Refused.");
    expect(cards).toEqual([{ status: "failed", why: VOIDED_REASON }]);
  }, 30_000);

test("arcade：那边忙，没有收下（429）：等一下再交给它，只做成一次", async () => {
  answers = (out) =>
    asked < 3
      ? json(out, 429, { message: "Too many requests" })
      : json(out, 200, { success: true, output: { value: { id: "evt-1" } } });
  const { answer, cards } = await voidedAfter("arcade");
  expect(asked).toBe(3);
  expect(answer).toContain("evt-1");
  expect(cards).toEqual([{ status: "failed", why: maybe }]);
}, 30_000);

for (const back of [false, true])
  test(`arcade：那边忙，没有收下，等着再交给它的时候账号停用${back ? "又恢复" : ""}：不再交给它`, async () => {
    answers = async (out) => {
      if (asked > 1)
        return json(out, 200, { success: true, output: { value: {} } });
      await user.ban();
      if (back) await user.back();
      json(out, 429, { message: "Too many requests" });
    };
    await voidedAfter("arcade");
    expect(asked).toBe(1);
  }, 30_000);

for (const [name, used] of [
  ["这个连接的主人停用了（是同事在用它）", "同事"],
  ["本人收回了员工用它的授权", "本人"],
] as const)
  test(`arcade：那边忙，没有收下，等着再交给它的时候${name}：不再交给它`, async () => {
    asked = 0;
    const owner = await world();
    const { id, name: tool, toolkit } = APPS.arcade;
    const ref = `${id}/${tool}`;
    const store = storeOf("arcade");
    await runAsTenant(owner.id, async () => {
      await database.insert(composioConnections).values({
        toolkit,
        userId: owner.id,
        verified: true,
        provider: "arcade",
      } as never);
      await store.grant("mcp", ref, owner.bot, owner.id);
    });
    answers = async (out) => {
      if (asked > 1)
        return json(out, 200, { success: true, output: { value: {} } });
      if (used === "同事") await owner.ban();
      else
        await runAsTenant(owner.id, () =>
          store.revoke("mcp", ref, owner.bot, owner.id),
        );
      json(out, 429, { message: "Too many requests" });
    };
    const call = { ref, args: {}, botId: owner.bot };
    const answer = await (used === "同事"
      ? asPlatform(async () =>
          store.callTool({
            ...call,
            actorId: (await world()).id,
            credentialActorId: owner.id,
          } as never),
        )
      : runAsTenant(owner.id, () =>
          store.callTool({ ...call, actorId: owner.id } as never),
        ));
    expect(answer).toMatchObject({ isError: true });
    expect(asked).toBe(1);
  }, 30_000);

test("只查一查的动作，那边正忙：再问到有答复为止，照旧请本人重新交代", async () => {
  await asPlatform(() =>
    database
      .update(mcpTools)
      .set({ effect: "read" })
      .where(eq(mcpTools.serverId, APPS.arcade.id)),
  );
  answers = (out) =>
    asked < 3
      ? gateway(503)(out)
      : json(out, 200, { success: true, output: { value: ["周一"] } });
  const { answer, cards } = await voidedAfter("arcade");
  expect(asked).toBe(3);
  expect(answer).toContain("周一");
  expect(cards).toEqual([{ status: "failed", why: VOIDED_REASON }]);
}, 30_000);
