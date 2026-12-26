import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { computerAccessCheck } from "../src/agents/computer-access";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AppVariables } from "../src/auth/guards";
import type { XiongBaoRole } from "../src/auth/roles";
import { createComputerRoutes } from "../src/computer/routes";
import {
  type ComputerStreamSocketData,
  handleComputerStreamUpgrade,
} from "../src/computer/stream-upgrade";
import { createDatabase } from "../src/db/client";
import { agents, users } from "../src/db/schema/core";
import { agentProfiles } from "../src/db/schema/coworker";
import { runnerAddress } from "../src/devices/channel";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * The live screen's upgrade runs ahead of every middleware, so it opens its own frame: the signed-in
 * person's (G01-E P4). Every access needs a frame, so an unframed read anywhere on the path fails
 * the test instead of reading as `system` — which is what used to tell an owner that their own
 * private Bot did not exist.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const prefix = `stream-upgrade-${randomUUID()}`;
const owner = `${prefix}-owner`;
const stranger = `${prefix}-stranger`;
const bot = `${prefix}-bot`;
/** An external employee (`device_acp`) of the same owner: it has no computer of ours. */
const external = `${prefix}-external`;
const profiles = createAgentProfileStore(database, undefined);

const roles: Record<string, XiongBaoRole> = {
  [owner]: "user",
  [stranger]: "user",
};

function deps() {
  return {
    computerConfigured: true,
    // The session, as the request guard would resolve it: who is asking travels in a test header.
    resolveRequestActor: async (request: Request) => {
      const id = request.headers.get("x-test-user") ?? "";
      const role = roles[id];
      if (!role) throw new Error("not signed in");
      return { id, role };
    },
    accessCheck: computerAccessCheck(profiles),
    locate: async (botId: string) => `http://computer.example.test/${botId}`,
    toStreamUrl: (base: string, botId: string) =>
      `${base.replace(/^http/, "ws")}/stream?bot=${encodeURIComponent(botId)}&token=t`,
  };
}

function fakeServer() {
  const upgraded: ComputerStreamSocketData[] = [];
  return {
    upgraded,
    upgrade(_request: Request, options: { data: ComputerStreamSocketData }) {
      upgraded.push(options.data);
      return true;
    },
  };
}

function streamRequest(user: string, botId = bot): Request {
  return new Request(
    `http://xiongbao.example.test/api/computers/${encodeURIComponent(botId)}/stream`,
    { headers: { upgrade: "websocket", "x-test-user": user } },
  );
}

beforeAll(async () => {
  await runAsTenant(stranger, () =>
    database
      .insert(users)
      .values({ id: stranger, email: `${stranger}@example.test` }),
  );
  await runAsTenant(owner, async () => {
    await database
      .insert(users)
      .values({ id: owner, email: `${owner}@example.test` });
    await database.insert(agents).values({
      id: bot,
      name: "Stream Bot",
      type: "built_in",
      configuration: {},
    });
    await database.insert(agentProfiles).values({
      agentId: bot,
      ownerUserId: owner,
      title: "Stream Bot",
      roleDescription: "Assist",
      avatarSeed: bot,
      visibility: "private",
    });
    await database.insert(agents).values({
      id: external,
      name: "代码熊",
      type: "device_acp",
      configuration: {
        deviceId: "laptop-1",
        harness: "codex",
        workdirRef: "fld_shop",
        permissions: {},
      },
    });
    await database.insert(agentProfiles).values({
      agentId: external,
      ownerUserId: owner,
      title: "外部员工 · Codex",
      roleDescription: "在你的电脑上干活的 Codex。",
      avatarSeed: external,
      visibility: "private",
    });
  });
});

afterAll(async () => {
  await runAsTenant(owner, async () => {
    await database.delete(agents).where(inArray(agents.id, [bot, external]));
    await database.delete(users).where(inArray(users.id, [owner]));
  });
  await runAsTenant(stranger, () =>
    database.delete(users).where(inArray(users.id, [stranger])),
  );
  await database.$client.close();
});

test("the owner of a private Bot gets its live screen", async () => {
  const server = fakeServer();
  const answer = await handleComputerStreamUpgrade(
    deps(),
    streamRequest(owner),
    server,
  );
  // `undefined` is Bun's 101: the socket was handed over.
  expect(answer).toBeUndefined();
  expect(server.upgraded).toEqual([
    {
      upstream: `ws://computer.example.test/${bot}/stream?bot=${encodeURIComponent(bot)}&token=t`,
      viewer: { id: owner, signIn: expect.any(Headers) },
    },
  ]);
});

test("a stranger is told there is no such Bot", async () => {
  const server = fakeServer();
  const answer = await handleComputerStreamUpgrade(
    deps(),
    streamRequest(stranger),
    server,
  );
  expect(answer?.status).toBe(404);
  expect(server.upgraded).toEqual([]);
});

test("nobody signed in is asked to sign in", async () => {
  const server = fakeServer();
  const answer = await handleComputerStreamUpgrade(
    deps(),
    streamRequest(""),
    server,
  );
  expect(answer?.status).toBe(401);
  expect(server.upgraded).toEqual([]);
});

// M3: "the owner's active recording rides along on the socket" and "a step of the owner's recording
// that arrives on the socket is saved in the owner's frame" are gone with server/src/demonstrations
// (replaced by the Recorder): the socket now carries only where to connect inward.

/*
 * F2 stage 2: a coworker whose computer is a tenant's own machine. Its screen is relayed from the
 * runner's socket, so the upgrade dials nothing and carries only who is watching which device.
 */
function deviceDeps(deviceTenant: string) {
  return {
    ...deps(),
    locate: async () =>
      runnerAddress({ tenantId: deviceTenant, deviceId: "laptop-1" }),
  };
}

test("the owner of a device-backed Bot is admitted to that device's screen, and nothing is dialled", async () => {
  const server = fakeServer();
  const answer = await handleComputerStreamUpgrade(
    deviceDeps(owner),
    streamRequest(owner),
    server,
  );
  expect(answer).toBeUndefined();
  expect(server.upgraded as unknown[]).toEqual([
    {
      screen: {
        viewerTenant: owner,
        userId: owner,
        target: { tenantId: owner, deviceId: "laptop-1" },
        botId: bot,
      },
      viewer: { id: owner, signIn: expect.any(Headers) },
    },
  ]);
});

test("another tenant asking for the same device's screen is refused", async () => {
  const server = fakeServer();
  const answer = await handleComputerStreamUpgrade(
    deviceDeps(owner),
    streamRequest(stranger),
    server,
  );
  expect(answer?.status).toBe(404);
  expect(server.upgraded).toEqual([]);
});

test("a visible Bot located on another tenant's device is refused, not relayed", async () => {
  const server = fakeServer();
  const answer = await handleComputerStreamUpgrade(
    deviceDeps(stranger),
    streamRequest(owner),
    server,
  );
  expect(answer?.status).toBe(404);
  expect(await answer?.text()).toBe("There is no such Bot.");
  expect(server.upgraded).toEqual([]);
});

/*
 * 外部员工 Task 11: an external employee works in its own agent on its hirer's computer and has no
 * computer of ours. Every route under it would locate one by its id (and on a cloud deployment start
 * it), so the access check refuses it for everybody, its hirer included, on the socket and the HTTP
 * routes alike; any other Bot of the same owner is unaffected.
 */
test("an external employee's live screen is refused, even to its hirer, and nothing is located", async () => {
  const server = fakeServer();
  const located: string[] = [];
  const answer = await handleComputerStreamUpgrade(
    {
      ...deps(),
      locate: async (botId: string) => {
        located.push(botId);
        return `http://computer.example.test/${botId}`;
      },
    },
    streamRequest(owner, external),
    server,
  );
  expect(answer?.status).toBe(404);
  expect(server.upgraded).toEqual([]);
  expect(located).toEqual([]);
});

test("an external employee's control and exec are refused before the gateway; another Bot's are not", async () => {
  const reached: string[] = [];
  const gateway = {
    seatFor: async (botId: string, personId: string) => ({
      botId,
      personId,
      key: { kind: "person", personId },
    }),
    control: async (seat: { botId: string }) => {
      reached.push(`control:${seat.botId}`);
      return { holder: "bot", transitioning: false };
    },
    exec: async (seat: { botId: string }) => {
      reached.push(`exec:${seat.botId}`);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as never;
  const signedIn: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: owner,
      email: `${owner}@example.test`,
      role: "user",
    });
    await runAsTenant(owner, next);
  };
  const hono = new Hono().route(
    "/api/computers",
    createComputerRoutes(
      gateway,
      { get: () => ({ mode: "enforce", deny: [], allow: [] }) } as never,
      signedIn,
      computerAccessCheck(profiles),
    ),
  );
  const ask = (botId: string, path: string, init?: RequestInit) =>
    hono.request(
      `http://t/api/computers/${encodeURIComponent(botId)}/${path}`,
      init,
    );
  const exec = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ command: "ls" }),
  };

  expect((await ask(external, "control")).status).toBe(404);
  expect((await ask(external, "exec", exec)).status).toBe(404);
  expect(reached).toEqual([]);

  expect((await ask(bot, "control")).status).toBe(200);
  expect(reached).toEqual([`control:${bot}`]);
});
