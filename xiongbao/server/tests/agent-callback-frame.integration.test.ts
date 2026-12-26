import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  mintCallbackToken,
  mintRunAssertion,
  type RunAssertion,
} from "../src/agents/callback-token";
import { HANDOFF_KIND } from "../src/agents/handoff";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createApp } from "../src/app";
import { createAuditStore } from "../src/audit";
import { loadConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  auditEvents,
  mcpServers,
  mcpTools,
  users,
  verifications,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { TEAM_TENANT } from "../src/db/schema/tenant";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createPluginStore } from "../src/plugins/store";
import { REFUSAL_MARKER } from "../src/plugins/tools";
import {
  createTeamBots,
  TEAM_BOT_CONSENT_MARKER,
} from "../src/team-bots/team-bots";
import { accessHeldSince } from "../src/tenant/access";
import { asPlatform, currentTenant, runAsTenant } from "../src/tenant/context";
import { createAccountService } from "../src/xiongbao-account/service";
import {
  configureSignIn,
  endRunsAtCut,
  noteRunEndsWithAccount,
  stopQueuedTurns,
} from "../src/xiongbao-account/sign-in";
import { seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { testEnvironment } from "./support/environment";

/**
 * THE CALLBACK ROUTE FINDS ITS BOT UNDER ROW SECURITY, AND RUNS THE CALL IN THE RIGHT FRAME (G01-E PCB).
 *
 * `/api/agent-tools/call` has a credential instead of a session, so nothing frames it when it asks
 * which Bot holds the presented token. Asked outside every frame, that question used to get the
 * legacy `system` answer, and `system` sees neither a person's private Bot nor a `team` Bot: every
 * external agent's tool call was refused as an unknown token, for every Bot that is not in the
 * catalogue. Now every access needs a frame, and asked outside one the question throws.
 *
 * The route, the token lookup, the profile store, the plugin store (grants, policy, audit) and the
 * audit store are the real ones, against PostgreSQL; only the vendor is a stub.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const auditStore = createAuditStore(database);
/** Which frame each vendor call went out from. */
const vendorFrames: string[] = [];
/** Whose account each vendor call went out on: the store's credential actor for the call. */
const vendorAccounts: string[] = [];
const plugins = createPluginStore({
  database,
  auditStore,
  credentials: { readSecret: async () => null } as never,
  encryptionKey: "x".repeat(44),
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
  callVendor: async (target) => {
    vendorFrames.push(currentTenant());
    vendorAccounts.push(target.actorId ?? "");
    return { text: "ledger line 42", isError: false };
  },
});

const suite = `pcb-${randomUUID().slice(0, 8)}`;
/** 发布员工的人：只有管理员能发布（规格 §5.2a）。 */
const owner: AgentActor = { id: `${suite}-owner`, role: "admin" };
const teammate: AgentActor = { id: `${suite}-teammate`, role: "user" };
const stranger: AgentActor = { id: `${suite}-stranger`, role: "user" };
const people = [owner, teammate, stranger];
const server = `${suite}-server`;
const toolRef = `${server}/lookup`;
const toolName = `mcp__${server}__lookup`;
const createdAgentIds: string[] = [];

/** Which servers each person has their own account on, for the Team Bot consent rule. */
const connected = new Map<string, Set<string>>();
/** The real Team Bots service: publication, consent, and whose account a Team Bot's call uses. */
const teamBots = createTeamBots({
  database,
  connectedServers: async (userId) => connected.get(userId) ?? new Set(),
});

const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const LEGACY_TOKEN = `legacy-${randomUUID()}`;

/** The real route, with the real stores in the positions `createApp` takes them. */
function appWith(
  environment: Record<string, string>,
  held = (personId: string, at: number) =>
    accessHeldSince(database, personId, at),
) {
  return createApp(
    loadConfig(testEnvironment({ KEY_ENCRYPTION_KEY: KEY, ...environment })),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    profiles,
    undefined,
    undefined,
    auditStore,
    undefined,
    plugins,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { teamBots, accessHeldSince: held },
  );
}
const app = appWith({});
/** The same route on a deployment that also accepts the deployment-wide token. */
const legacyApp = appWith({ AGENT_TOOL_TOKEN: LEGACY_TOKEN });

const as = <T>(actor: AgentActor, fn: () => T): T => runAsTenant(actor.id, fn);

/** A Bot made by the owner in their own frame; `public` is `team` from its first commit (P8b). */
async function createBot(visibility: "public" | "private") {
  const profile = await as(owner, () =>
    profiles.create(owner, {
      name: "Ledger Desk",
      title: "Finance",
      roleDescription: "Answers ledger questions.",
      visibility,
    }),
  );
  createdAgentIds.push(profile.id);
  await as(owner, () => plugins.grant("mcp", toolRef, profile.id, owner.id));
  const token = await as(owner, () =>
    profiles.issueCallbackToken(owner, profile.id),
  );
  return { botId: profile.id, token };
}

/** A private Bot its owner then publishes to the whole team, as the Team Bots page does. */
async function createTeamBot() {
  const bot = await createBot("private");
  await as(owner, () =>
    teamBots.publish(owner, bot.botId, {
      audience: "team",
      emails: [],
      groups: [],
    }),
  );
  return bot;
}

/** Whose account the in-process door's call to this suite's tool goes out on, for `actor`. */
function inProcessAccount(actor: AgentActor, botId: string) {
  return as(actor, () => teamBots.credentialActorFor(actor.id, botId)(toolRef));
}

/** One callback, exactly as an external agent sends it: token header, signed run, no session. */
function callBack(
  token: string,
  botId: string,
  actorId: string,
  via = app,
  runId = `${suite}-${randomUUID()}`,
  signed: Partial<RunAssertion> = {},
) {
  return present(
    token,
    mintRunAssertion({ botId, actorId, runId, ...signed }, KEY),
    via,
  );
}

type Route = {
  request: (url: string, init: RequestInit) => Response | Promise<Response>;
};

/** The same route in a server process of its own, which knows only what the database holds. */
async function ownProcess(): Promise<Route & { stop: () => void }> {
  const child = Bun.spawn(
    [
      "bun",
      new URL("./support/agent-call-process.ts", import.meta.url).pathname,
    ],
    {
      env: { ...process.env, AGENT_CALL_KEY: KEY },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  // Left open once the port is read: what the process logs after that has somewhere to go.
  const out = child.stdout.getReader();
  const text = new TextDecoder();
  let said = "";
  for (;;) {
    const { done, value } = await out.read();
    if (done) throw new Error(`the server process ended: ${said}`);
    said += text.decode(value, { stream: true });
    const port = /^port (\d+)$/m.exec(said)?.[1];
    if (port)
      return {
        request: (url, init) =>
          fetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init),
        stop: () => child.kill(),
      };
  }
}

/** The same call with a run signed earlier. */
async function present(token: string, run: string, via: Route = app) {
  const response = await via.request(
    "http://xiongbao.local/api/agent-tools/call",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-xiongbao-agent-token": token,
      },
      body: JSON.stringify({
        name: toolName,
        args: {},
        run,
      }),
    },
  );
  const body = (await response.json()) as {
    text?: string;
    isError?: boolean;
    error?: string;
  };
  return { status: response.status, body };
}

/**
 * The tool-call rows (`mcp.call_*`) this suite's tool left for one Bot, with each row's stamp. The
 * fixture's own grant row (`configuration.changed`, in the owner's frame) is not a call.
 */
function callRows(botId: string) {
  return asPlatform(() =>
    database
      .select({
        eventType: auditEvents.eventType,
        tenantId: auditEvents.tenantId,
      })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.targetId, toolRef),
          sql`${auditEvents.eventType} like 'mcp.call_%'`,
          sql`${auditEvents.payload}->>'bot' = ${botId}`,
        ),
      ),
  );
}

/** The refusal rows the route writes for a caller that proved no Bot, for this suite's tool. */
function refusalRows() {
  return asPlatform(() =>
    database
      .select({
        tenantId: auditEvents.tenantId,
        refusal: sql<string>`${auditEvents.payload}->>'refusal'`,
        status: sql<number>`(${auditEvents.payload}->>'status')::int`,
      })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.eventType, "mcp.callback_refused"),
          eq(auditEvents.targetId, toolName),
        ),
      ),
  );
}

let releaseAdmins: (() => Promise<void>) | undefined;

beforeAll(async () => {
  releaseAdmins = await seedAdministrator(database, owner.id);
  await asPlatform(async () => {
    await database.insert(users).values(
      people
        .filter((person) => person !== owner)
        .map((person) => ({
          id: person.id,
          email: `${person.id}@example.test`,
        })),
    );
    // A server every person reads (`team`, as P10 stamps them), with one tool and no credential.
    await database.insert(mcpServers).values({
      id: server,
      tenantId: TEAM_TENANT,
      title: "Ledger server",
      vendor: "Test",
      url: "https://mcp.example.invalid/ledger",
      provenance: "custom",
    });
    await database.insert(mcpTools).values({
      serverId: server,
      tenantId: TEAM_TENANT,
      name: "lookup",
      description: "Looks up a ledger line.",
      effect: "read",
    });
  });
});

afterAll(async () => {
  await asPlatform(async () => {
    if (createdAgentIds.length > 0) {
      await database
        .delete(agentProfiles)
        .where(inArray(agentProfiles.agentId, createdAgentIds));
      await database.delete(agents).where(inArray(agents.id, createdAgentIds));
    }
    await database.delete(mcpServers).where(eq(mcpServers.id, server));
    await database.delete(users).where(
      inArray(
        users.id,
        people.map((person) => person.id),
      ),
    );
  });
  await releaseAdmins?.();
  await database.$client.close();
});

describe("a callback with a Bot's own token", () => {
  test("for a person's private Bot, succeeds and is recorded in that person's tenant", async () => {
    const { botId, token } = await createBot("private");
    vendorFrames.length = 0;

    const { status, body } = await callBack(token, botId, owner.id);

    expect(status).toBe(200);
    expect(body.isError).toBe(false);
    expect(body.text).toContain("ledger line 42");
    expect(vendorFrames).toEqual([owner.id]);
    expect(await callRows(botId)).toEqual([
      { eventType: "mcp.call_succeeded", tenantId: owner.id },
    ]);
  });

  test("for the turn the cut of its person's 熊宝 account ended, is refused from then on; their other turns go on", async () => {
    const { botId, token } = await createBot("private");
    // Run here, run elsewhere (by another process, or before this one started), and one that goes on.
    const [here, asked, silent] = ["here", "asked", "silent"].map(
      (name) => `${suite}-${name}`,
    ) as [string, string, string];
    const use = async (runId?: string) =>
      (
        await callBack(
          token,
          botId,
          owner.id,
          app,
          runId,
          runId ? { endsWithAccount: runId } : {},
        )
      ).status;
    const link = (disabled: boolean) =>
      as(owner, () =>
        database
          .insert(xiongbaoAccountLinks)
          .values({
            userId: owner.id,
            accountId: suite,
            userName: "熊宝",
            disabled,
          })
          .onConflictDoUpdate({
            target: xiongbaoAccountLinks.userId,
            set: { disabled },
          }),
      );
    configureSignIn({ database });
    try {
      await link(false);
      noteRunEndsWithAccount(here, owner.id);
      expect([await use(here), await use(asked), await use()]).toEqual([
        200, 200, 200,
      ]);

      // Another process heard of the cut: nobody here was told yet.
      await link(true);
      vendorFrames.length = 0;
      expect([await use(asked), await use(silent), await use()]).toEqual([
        401, 401, 200,
      ]);
      expect(vendorFrames).toEqual([owner.id]);
      endRunsAtCut(owner.id);

      // Let back in within the credential's ten minutes: the turn is over all the same.
      await link(false);
      expect([await use(here), await use(silent), await use()]).toEqual([
        401, 401, 200,
      ]);
    } finally {
      configureSignIn({});
    }
  });

  test.each([
    ["once the account was back", "known"],
    ["during the cut", "known"],
    ["during the cut", "unknown"],
  ])(
    "for a run accepted before the cut of its person's 熊宝 account, is still refused when the server restarted %s (moment of the cut: %s); one signed since the account is back is not",
    async (restarted, moment) => {
      const { botId, token } = await createBot("private");
      const accountId = randomUUID();
      let disabled = false;
      const nobody = async () => {
        throw new Error("nothing here signs in, pays or makes somebody");
      };
      const service = createAccountService({
        database,
        client: {
          user: async () => ({ id: accountId, userName: "熊宝", disabled }),
          exchange: nobody,
          entitlement: nobody,
        },
        createUser: nobody,
      });
      const sign = (endsWithAccount?: string, acceptedAt?: number) =>
        mintRunAssertion(
          {
            botId,
            actorId: owner.id,
            runId: `${suite}-${randomUUID()}`,
            ...(endsWithAccount ? { endsWithAccount } : {}),
            ...(acceptedAt ? { acceptedAt } : {}),
          },
          KEY,
        );
      await as(owner, () =>
        database
          .insert(xiongbaoAccountLinks)
          .values({ userId: owner.id, accountId, userName: "熊宝" })
          .onConflictDoUpdate({
            target: xiongbaoAccountLinks.userId,
            set: { accountId, disabled: false },
          }),
      );
      const accepted = Date.now();
      const [ends, asOwn] = [sign(`${suite}-${randomUUID()}`), sign()];
      let running = await ownProcess();
      const use = async (run: string) =>
        (await present(token, run, running)).status;
      try {
        expect([await use(ends), await use(asOwn)]).toEqual([200, 200]);
        disabled = true;
        expect(await service.check(accountId)).toBe("closed");
        if (restarted === "during the cut") {
          running.stop();
          running = await ownProcess();
        } else expect(await use(ends)).toBe(401);
        // Its Bot was still getting ready at the cut: signed after it, for a run accepted before it.
        const late = sign(`${suite}-${randomUUID()}`, accepted);
        // The cut was made by a version that kept no moment of it.
        if (moment === "unknown")
          await asPlatform(() =>
            database
              .delete(verifications)
              .where(eq(verifications.id, `xiongbao-account-cut:${owner.id}`)),
          );
        disabled = false;
        expect(await service.check(accountId)).toBe("active");
        if (restarted !== "during the cut") {
          running.stop();
          running = await ownProcess();
        }
        const since = sign(`${suite}-${randomUUID()}`, Date.now());
        expect([
          await use(ends),
          await use(late),
          await use(asOwn),
          await use(since),
        ]).toEqual([401, 401, 200, 200]);
      } finally {
        running.stop();
      }
    },
    60_000,
  );

  test("for a hop, is refused once the hop or the run answering it was cut; a turn the person let go on since is not", async () => {
    const { botId, token } = await createBot("private");
    const [stopped, goesOn] = [`${suite}-stopped`, `${suite}-goes-on`];
    // The credential's own run id is the hop's, which nobody noted: it says which run answers it.
    const run = `${suite}-answers`;
    const use = async (key: string, endsWithAccount?: string) =>
      (
        await callBack(token, botId, owner.id, app, undefined, {
          handoff: { key, owner: "handoff-worker" },
          ...(endsWithAccount ? { endsWithAccount } : {}),
        })
      ).status;
    configureSignIn({ database });
    try {
      await as(owner, () =>
        database.insert(workItems).values(
          [stopped, goesOn].map((key) => ({
            kind: HANDOFF_KIND,
            key,
            tenantId: owner.id,
            payload: {},
          })),
        ),
      );
      expect([await use(stopped, run), await use(goesOn, run)]).toEqual([
        200, 200,
      ]);
      await as(owner, () =>
        database
          .update(workItems)
          .set({ finishedAt: new Date() })
          .where(eq(workItems.key, goesOn)),
      );
      await as(owner, () => stopQueuedTurns(database, owner.id));
      // Known by its own mark in the queue, wherever it ran. The other was answered before the cut.
      expect([await use(stopped, run), await use(goesOn, run)]).toEqual([
        401, 200,
      ]);
      // Its run is told too, and that is all there is for a hop the queue holds no mark of.
      endRunsAtCut(owner.id);
      expect(await use(goesOn, run)).toBe(401);
      // Approved by the person since: the turn still holds the hop, and does not end with the account.
      expect(await use(stopped)).toBe(200);
    } finally {
      configureSignIn({});
      await as(owner, () =>
        database
          .delete(workItems)
          .where(inArray(workItems.key, [stopped, goesOn])),
      );
    }
  });

  test("for a `team` Bot, a teammate's run succeeds and is recorded in the teammate's tenant", async () => {
    const { botId, token } = await createBot("public");
    // The Bot and its grant are `team`: neither is anybody's frame.
    const [stamp] = await asPlatform(() =>
      database
        .select({ tenantId: agentProfiles.tenantId })
        .from(agentProfiles)
        .where(eq(agentProfiles.agentId, botId)),
    );
    expect(stamp?.tenantId).toBe(TEAM_TENANT);
    vendorFrames.length = 0;

    const { status, body } = await callBack(token, botId, teammate.id);

    expect(status).toBe(200);
    expect(body.isError).toBe(false);
    expect(body.text).toContain("ledger line 42");
    // The asker's frame, which is where an in-process turn for this teammate runs its tools too.
    expect(vendorFrames).toEqual([teammate.id]);
    expect(await callRows(botId)).toEqual([
      { eventType: "mcp.call_succeeded", tenantId: teammate.id },
    ]);
  });

  test("for a person's private Bot, a run naming somebody else is refused before any grant is read", async () => {
    const { botId, token } = await createBot("private");
    vendorFrames.length = 0;

    const { status, body } = await callBack(token, botId, stranger.id);

    expect(status).toBe(403);
    expect(body.error).toBe("Not authorised.");
    expect(vendorFrames).toEqual([]);
    expect(await callRows(botId)).toEqual([]);
  });

  test("with no unframed fallback, a private and a team Bot's calls each succeed in their caller's frame", async () => {
    const privateBot = await createBot("private");
    const teamBot = await createBot("public");
    vendorFrames.length = 0;

    const answers = [
      await callBack(privateBot.token, privateBot.botId, owner.id),
      await callBack(teamBot.token, teamBot.botId, teammate.id),
    ];

    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(answers.map((answer) => answer.body.isError)).toEqual([
      false,
      false,
    ]);
    expect(vendorFrames).toEqual([owner.id, teammate.id]);
    expect(await callRows(privateBot.botId)).toEqual([
      { eventType: "mcp.call_succeeded", tenantId: owner.id },
    ]);
    expect(await callRows(teamBot.botId)).toEqual([
      { eventType: "mcp.call_succeeded", tenantId: teammate.id },
    ]);
  });
});

describe("a callback whose token proves no Bot", () => {
  test("a wrong token and a revoked one are refused, each with the route's refusal record", async () => {
    const { botId, token } = await createBot("private");
    await as(owner, () => profiles.revokeCallbackToken(owner, botId));
    vendorFrames.length = 0;

    const answers = [
      await callBack(mintCallbackToken(), botId, owner.id),
      await callBack(token, botId, owner.id),
    ];

    expect(answers).toEqual([
      { status: 401, body: { error: "Not authorised." } },
      { status: 401, body: { error: "Not authorised." } },
    ]);
    expect(vendorFrames).toEqual([]);
    expect(await callRows(botId)).toEqual([]);
    // Nobody's: the caller proved no person, so the row is the platform's. This tool's name is
    // this suite's own, and these are the only two callers here that prove no Bot.
    expect(await refusalRows()).toEqual([
      { tenantId: "platform", refusal: "Not authorised.", status: 401 },
      { tenantId: "platform", refusal: "Not authorised.", status: 401 },
    ]);
  });
});

describe("a `team` Bot's callback reaches the account its in-process turn would (G01-E PCB2)", () => {
  test("a teammate's call never goes out on the owner's account, even where the owner connected it", async () => {
    const { botId, token } = await createTeamBot();
    // 规格 §5.2a：发布出去的员工不借发布者的账号。队友自己没连，就是队友，不用问。
    connected.set(owner.id, new Set([server]));
    connected.set(teammate.id, new Set());
    // What the in-process door decides for this Bot, this person and this tool.
    expect(await inProcessAccount(teammate, botId)).toBe(teammate.id);
    vendorFrames.length = 0;
    vendorAccounts.length = 0;

    const { status, body } = await callBack(token, botId, teammate.id);

    expect(status).toBe(200);
    expect(body.isError).toBe(false);
    expect(body.text).toContain("ledger line 42");
    // The teammate's own, in the teammate's frame, with the teammate's name on the row.
    expect(vendorAccounts).toEqual([teammate.id]);
    expect(vendorFrames).toEqual([teammate.id]);
    expect(await callRows(botId)).toEqual([
      { eventType: "mcp.call_succeeded", tenantId: teammate.id },
    ]);
  });

  test("a teammate's call is refused for consent where only their own account is connected, and spends a one-time consent once", async () => {
    const { botId, token } = await createTeamBot();
    connected.set(owner.id, new Set());
    connected.set(teammate.id, new Set([server]));
    vendorAccounts.length = 0;

    const refused = await callBack(token, botId, teammate.id);

    expect(refused.status).toBe(200);
    expect(refused.body.isError).toBe(true);
    expect(refused.body.text).toStartWith(
      `${REFUSAL_MARKER} ${TEAM_BOT_CONSENT_MARKER}`,
    );
    // Nothing was sent, and nothing was called: the refusal comes before the store's call.
    expect(vendorAccounts).toEqual([]);
    expect(await callRows(botId)).toEqual([]);

    await as(teammate, () =>
      teamBots.consent(teammate, botId, server, "allow_once"),
    );
    const allowed = await callBack(token, botId, teammate.id);
    const again = await callBack(token, botId, teammate.id);

    expect(allowed.body.isError).toBe(false);
    expect(vendorAccounts).toEqual([teammate.id]);
    expect(again.body.isError).toBe(true);
    expect(again.body.text).toStartWith(
      `${REFUSAL_MARKER} ${TEAM_BOT_CONSENT_MARKER}`,
    );
    expect(vendorAccounts).toEqual([teammate.id]);
  });

  test("a server nobody has their own account on, and the owner's own call, go out as the asker", async () => {
    const { botId, token } = await createTeamBot();
    connected.set(owner.id, new Set());
    connected.set(teammate.id, new Set());
    vendorAccounts.length = 0;

    const shared = await callBack(token, botId, teammate.id);
    connected.set(owner.id, new Set([server]));
    const own = await callBack(token, botId, owner.id);

    expect([shared.body.isError, own.body.isError]).toEqual([false, false]);
    expect(vendorAccounts).toEqual([teammate.id, owner.id]);
  });

  test("a tool the Bot was never given is still refused and recorded by the store, spending no consent", async () => {
    const { botId, token } = await createTeamBot();
    connected.set(owner.id, new Set());
    connected.set(teammate.id, new Set([server]));
    await as(teammate, () =>
      teamBots.consent(teammate, botId, server, "allow_once"),
    );
    vendorAccounts.length = 0;

    const response = await app.request(
      "http://xiongbao.local/api/agent-tools/call",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-xiongbao-agent-token": token,
        },
        body: JSON.stringify({
          name: `mcp__${server}__erase`,
          args: {},
          run: mintRunAssertion(
            { botId, actorId: teammate.id, runId: `${suite}-${randomUUID()}` },
            KEY,
          ),
        }),
      },
    );
    const body = (await response.json()) as { text?: string };

    expect(body.text).toBe(
      `${REFUSAL_MARKER} This Bot has not been given the tool ${server}/erase.`,
    );
    const [rejected] = await asPlatform(() =>
      database
        .select({ tenantId: auditEvents.tenantId })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.eventType, "mcp.call_rejected"),
            eq(auditEvents.targetId, `${server}/erase`),
            sql`${auditEvents.payload}->>'bot' = ${botId}`,
          ),
        ),
    );
    expect(rejected?.tenantId).toBe(teammate.id);
    // The one-time consent is still there for the granted tool's call.
    const granted = await callBack(token, botId, teammate.id);
    expect(granted.body.isError).toBe(false);
    expect(vendorAccounts).toEqual([teammate.id]);
  });

  test("a private Bot and the deployment-wide token are unchanged: the asker's account", async () => {
    const privateBot = await createBot("private");
    const teamBot = await createTeamBot();
    connected.set(owner.id, new Set([server]));
    connected.set(teammate.id, new Set([server]));
    vendorAccounts.length = 0;

    const answers = [
      await callBack(privateBot.token, privateBot.botId, owner.id),
      // The deployment-wide token proves no Bot of its own, so it never borrows an owner's account.
      await callBack(LEGACY_TOKEN, teamBot.botId, teammate.id, legacyApp),
    ];

    expect(answers.map((answer) => answer.body.isError)).toEqual([
      false,
      false,
    ]);
    expect(vendorAccounts).toEqual([owner.id, teammate.id]);
  });
});

describe("a callback for somebody whose account was suspended", () => {
  /** One run's assertion, sent as often as asked: the agent's server keeps it for the whole run. */
  async function startRun(botId: string, actorId: string) {
    const run = mintRunAssertion(
      { botId, actorId, runId: `${suite}-${randomUUID()}` },
      KEY,
    );
    return async (token: string, via = app) => {
      const response = await via.request(
        "http://xiongbao.local/api/agent-tools/call",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-xiongbao-agent-token": token,
          },
          body: JSON.stringify({ name: toolName, args: {}, run }),
        },
      );
      return response.status;
    };
  }

  test("is refused during the suspension and after it, and the next run's is not", async () => {
    const { botId, token } = await createBot("private");
    const call = await startRun(botId, owner.id);
    expect(await call(token)).toBe(200);
    vendorFrames.length = 0;

    await suspendTenant(database, owner.id, { id: "operator" });
    try {
      expect(await call(token)).toBe(401);
      expect(await call(LEGACY_TOKEN, legacyApp)).toBe(401);
    } finally {
      await restoreTenant(database, owner.id);
    }
    expect(await call(token)).toBe(401);
    expect(await call(LEGACY_TOKEN, legacyApp)).toBe(401);
    expect(vendorFrames).toEqual([]);

    await Bun.sleep(2);
    expect(await (await startRun(botId, owner.id))(token)).toBe(200);
  });

  test("is refused by a server that never saw the run: another process, or this one after a restart", async () => {
    const { botId, token } = await createBot("private");
    const call = await startRun(botId, owner.id);
    // Nothing in memory and a connection of its own: all it has is the database and the signing key.
    const elsewhere = createDatabase(testDatabaseUrl(), TEST_POOL);
    const fresh = () =>
      appWith({ AGENT_TOOL_TOKEN: LEGACY_TOKEN }, (personId, at) =>
        accessHeldSince(elsewhere, personId, at),
      );
    try {
      expect(await call(token, fresh())).toBe(200);
      vendorFrames.length = 0;
      await suspendTenant(database, owner.id, { id: "operator" });
      try {
        for (const credential of [token, LEGACY_TOKEN])
          expect(await call(credential, fresh())).toBe(401);
      } finally {
        await restoreTenant(database, owner.id);
      }
      for (const credential of [token, LEGACY_TOKEN])
        expect(await call(credential, fresh())).toBe(401);
      expect(vendorFrames).toEqual([]);
    } finally {
      await elsewhere.$client.close();
    }
  });

  test("is refused when the deny-list cannot be read", async () => {
    const { botId, token } = await createBot("private");
    const logged = spyOn(console, "error").mockImplementation(() => {});
    vendorFrames.length = 0;
    try {
      const unread = appWith({}, () => Promise.reject(new Error("secret dsn")));
      expect(await (await startRun(botId, owner.id))(token, unread)).toBe(401);
      expect(logged.mock.calls.flat().join("\n")).not.toContain("secret dsn");
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
    expect(vendorFrames).toEqual([]);
  });

  test("is refused for a teammate on a team Bot too", async () => {
    const { botId, token } = await createTeamBot();
    const call = await startRun(botId, teammate.id);
    expect(await call(token)).toBe(200);
    await suspendTenant(database, teammate.id, { id: "operator" });
    const during = await call(token);
    await restoreTenant(database, teammate.id);
    expect(during).toBe(401);
  });
});
