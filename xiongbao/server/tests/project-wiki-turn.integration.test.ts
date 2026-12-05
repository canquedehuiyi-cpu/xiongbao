import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createRunnerExecutor } from "../../runner/src/execute";
import { heartbeatFrame } from "../../runner/src/index";
import { createRootRegistry } from "../../runner/src/roots";
import { createApprovalService, NOT_ASKED } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { personSeat } from "../src/computer/computer-key";
import {
  ActionRefusedError,
  createComputerGateway,
  PROJECT_UNAVAILABLE_RULE,
} from "../src/computer/gateway";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  approvalRequests,
  approvalRules,
  registeredDevices,
  users,
} from "../src/db/schema";
import { createDeviceChannel } from "../src/devices/channel";
import { createDeviceStore, reportedRoots } from "../src/devices/store";
import {
  inProjectWikiTurn,
  projectWikiInitiator,
  projectWikiTurnNow,
} from "../src/project-wiki/turn-scope";
import {
  createProjectContext,
  currentProjectForPrompt,
  projectGuidance,
} from "../src/projects/context";
import { pinnedProjectFor } from "../src/projects/pin";
import { createProjectStore } from "../src/projects/store";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 项目说明书的一轮（Task 4）：轮里员工固定在任务的那个项目上。
 *
 * 真网关、真 runner 传输和设备通道、真 runner 执行器和根目录登记，项目和绑定是真表里的行，审批是真的审批服务
 * 和真表。夹具照 `project-context.integration.test.ts`。固定的项目不看员工的绑定：轮里换绑不影响它，删了就拒，
 * 动作发到项目自己所在的那台设备；只对被固定的那位员工生效；轮里本来要问的动作直接拒，不开审批卡。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const person = `pwt-${suite}`;
const botX = `pwt-${suite}-x`;
const botY = `pwt-${suite}-y`;
const store = createProjectStore(database);
const projects = createProjectContext(database);
const devices = createDeviceStore(database);
const gate = createApprovalService(createApprovalStore(database));
const scratch = mkdtempSync(join(tmpdir(), "project-wiki-turn-"));
const actor = { id: person, userId: person };

/** One paired machine of the person's: a real registry, executor and socket, and its device row. */
async function machine(name: string) {
  const runnerId = `${person}-${name}`;
  const base = join(scratch, name);
  const dataDir = join(base, "data");
  const workspace = join(dataDir, "runner-workspace");
  const code = join(base, "后端代码");
  const docs = join(base, "合同");
  for (const dir of [workspace, code, docs])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(code, "README.md"), `${name}·后端代码\n`);
  writeFileSync(join(docs, "README.md"), `${name}·合同\n`);
  mkdirSync(join(code, "src"), { recursive: true });
  writeFileSync(join(code, "src", "a.ts"), "export const a = 1;\n");
  const registry = createRootRegistry({ dataDir, privatePaths: [dataDir] });
  const writable = registry.add("后端代码", code, "write");
  const readable = registry.add("合同", docs);
  const execute = createRunnerExecutor(workspace, undefined, registry);
  const [row] = await runAsTenant(person, () =>
    database
      .insert(registeredDevices)
      .values({
        tenantId: person,
        deviceId: runnerId,
        name,
        platform: "linux",
        tokenHash: randomUUID(),
        lastSeenAt: new Date(),
      })
      .returning({ id: registeredDevices.id }),
  );
  if (!row) throw new Error("no device row");
  await devices.heartbeat(
    person,
    runnerId,
    reportedRoots(JSON.parse(heartbeatFrame(registry)).roots),
  );
  return {
    id: row.id,
    target: { tenantId: person, deviceId: runnerId },
    name,
    writable,
    readable,
    execute,
  };
}

type Machine = Awaited<ReturnType<typeof machine>>;

/**
 * A gateway whose ordinary actions resolve to `on` (the "least busy" pick), with the channel attached
 * to every machine given. Each frame is recorded with the machine that received it.
 */
function gatewayFor(on: Machine, attached: Machine[]) {
  const channel = createDeviceChannel();
  const frames: Array<{
    machine: string;
    action: string;
    payload: Record<string, unknown>;
  }> = [];
  for (const each of attached)
    channel.attach(each.target, {
      send(raw) {
        const frame = JSON.parse(raw);
        if (frame.type !== "action") return;
        frames.push({
          machine: each.name,
          action: frame.action,
          payload: frame.payload,
        });
        void each
          .execute(frame)
          .then((outcome) =>
            channel.settle(each.target, { id: frame.id, ...outcome }),
          );
      },
    });
  const gateway = createComputerGateway({
    provider: {
      name: "unused",
      isolation: "per-person",
      locate: async () => {
        throw new Error(
          "A paired machine is never located through the provider.",
        );
      },
      status: async (seat) => ({ botId: seat.botId, state: "ready" }),
      list: async () => [],
      stop: async () => ({ wasRunning: false }),
      reset: async () => ({ cleared: false }),
    },
    transport: createRunnerTransport(channel),
    resolveDevice: async () => on.target,
    projects: {
      resolve: projects.resolve,
      // As index.ts wires it, with the Bot's owner as the tenant.
      resolvePinned: (projectId, botId) =>
        projects.resolvePinned(projectId, botId, person),
    },
    auditStore: { insert: async () => undefined },
    policy: () => ({ mode: "enforce", allow: ["true"], deny: [] }),
    approvalGate: gate.gate,
  });
  return { gateway, frames };
}

const asPerson = <T>(work: () => Promise<T>) => runAsTenant(person, work);

/** A wiki round of `bot` pinned to `projectId`, with no tools of its own (Task 5 builds those). */
const round = <T>(projectId: string, bot: string, work: () => Promise<T>) =>
  inProjectWikiTurn(
    {
      jobId: `job-${randomUUID()}`,
      projectId,
      ownerUserId: person,
      agentId: bot,
      tools: [],
    },
    work,
  );

const readme = (
  gateway: ReturnType<typeof gatewayFor>["gateway"],
  bot: string,
  path = "README.md",
) => gateway.readFile(personSeat(person, bot), actor, { path });

let study: Machine;
let office: Machine;
/** P: the backend folder on the study machine. Q: the contracts folder on the same machine. */
let projectP: string;
let projectQ: string;

beforeAll(async () => {
  await runAsTenant("platform", () =>
    database
      .insert(users)
      .values({ id: person, email: `${person}@pwt.test`, name: person }),
  );
  await runAsTenant(person, async () => {
    for (const id of [botX, botY]) {
      await database
        .insert(agents)
        .values({ id, name: id, type: "built_in", configuration: {} });
      await database.insert(agentProfiles).values({
        agentId: id,
        tenantId: person,
        ownerUserId: person,
        title: id,
        roleDescription: "测试员工",
        avatarSeed: id,
        visibility: "private",
      });
    }
  });
  study = await machine("书房电脑");
  office = await machine("办公室电脑");
});

afterAll(async () => {
  await runAsTenant(person, () =>
    database
      .delete(registeredDevices)
      .where(eq(registeredDevices.tenantId, person)),
  );
  await runAsTenant("platform", async () => {
    await database.delete(agents).where(inArray(agents.id, [botX, botY]));
    await database.delete(users).where(eq(users.id, person));
  });
  rmSync(scratch, { recursive: true, force: true });
  await database.$client.end({ timeout: 5 });
});

/** Fresh P and Q on `on`, both public, and neither Bot bound to anything. */
async function freshProjects(on: Machine) {
  for (const each of [study, office])
    for (const bot of [botX, botY])
      await store.choose(person, each.id, bot, null);
  const p = await store.create(person, {
    deviceId: on.id,
    scope: "public",
    agentId: null,
    name: "后端服务",
    description: "订单服务的后端代码。",
    source: { kind: "local", rootRef: on.writable.ref, writable: false },
  });
  const q = await store.create(person, {
    deviceId: on.id,
    scope: "public",
    agentId: null,
    name: "合同库",
    description: "签过的合同。",
    source: { kind: "local", rootRef: on.readable.ref, writable: false },
  });
  projectP = p.id;
  projectQ = q.id;
}

async function removeProjects() {
  for (const id of [projectP, projectQ]) await store.remove(person, id);
}

describe("a project wiki round", () => {
  test("the round's scope: its initiator, its turn and the pin are only there inside it", async () => {
    expect(projectWikiInitiator("j1")).toEqual({
      kind: "routine",
      id: "project-wiki:j1",
    });
    expect(projectWikiTurnNow()).toBeUndefined();
    await round("p-1", botX, async () => {
      expect(projectWikiTurnNow()).toMatchObject({
        projectId: "p-1",
        agentId: botX,
      });
      expect(pinnedProjectFor(botX)).toBe("p-1");
      expect(pinnedProjectFor(botY)).toBeUndefined();
    });
    expect(projectWikiTurnNow()).toBeUndefined();
    expect(pinnedProjectFor(botX)).toBeUndefined();
  });

  test("pinned project survives a re-bind mid-run", async () => {
    await freshProjects(study);
    await store.choose(person, study.id, botX, projectP);
    const { gateway, frames } = gatewayFor(study, [study, office]);
    await asPerson(() =>
      round(projectP, botX, async () => {
        expect((await readme(gateway, botX)).text).toBe("书房电脑·后端代码\n");
        // The person picks another project for the Bot while the round is running.
        await store.choose(person, study.id, botX, projectQ);
        expect((await readme(gateway, botX)).text).toBe("书房电脑·后端代码\n");
      }),
    );
    expect(frames).toHaveLength(2);
    for (const frame of frames) {
      expect(frame.payload.root).toBe(study.writable.ref);
      expect(frame.machine).toBe(study.name);
    }
    // Outside the round the Bot is where the person put it.
    expect((await asPerson(() => readme(gateway, botX))).text).toBe(
      "书房电脑·合同\n",
    );
    await removeProjects();
  });

  test("pinned project deleted mid-run refuses", async () => {
    await freshProjects(study);
    const { gateway, frames } = gatewayFor(study, [study]);
    await asPerson(() =>
      round(projectP, botX, async () => {
        expect((await readme(gateway, botX)).text).toBe("书房电脑·后端代码\n");
        await store.remove(person, projectP);
        const sent = frames.length;
        const refused = await readme(gateway, botX).catch((error) => error);
        expect(refused).toBeInstanceOf(ActionRefusedError);
        expect((refused as ActionRefusedError).rule).toBe(
          PROJECT_UNAVAILABLE_RULE,
        );
        expect(frames).toHaveLength(sent);
      }),
    );
    await store.remove(person, projectQ);
  });

  test("a pinned project that belongs to another Bot refuses", async () => {
    await freshProjects(study);
    const theirs = await store.create(person, {
      deviceId: study.id,
      scope: "agent",
      agentId: botY,
      name: "Y 的项目",
      description: "",
      source: { kind: "local", rootRef: study.writable.ref, writable: false },
    });
    const { gateway, frames } = gatewayFor(study, [study]);
    const refused = await asPerson(() =>
      round(theirs.id, botX, () => readme(gateway, botX)),
    ).catch((error) => error);
    expect(refused).toBeInstanceOf(ActionRefusedError);
    expect((refused as ActionRefusedError).rule).toBe(PROJECT_UNAVAILABLE_RULE);
    expect(frames).toHaveLength(0);
    await store.remove(person, theirs.id);
    await removeProjects();
  });

  test("a pinned round's reads go to the project's own machine, not the Bot's usual pick", async () => {
    // P lives on the study machine; the Bot's ordinary actions would go to the office one.
    await freshProjects(study);
    const { gateway, frames } = gatewayFor(office, [study, office]);
    await asPerson(() =>
      round(projectP, botX, async () => {
        expect((await readme(gateway, botX)).text).toBe("书房电脑·后端代码\n");
      }),
    );
    expect(frames).toEqual([
      expect.objectContaining({
        machine: study.name,
        action: "files.read",
        payload: expect.objectContaining({ root: study.writable.ref }),
      }),
    ]);
    // Outside the round, a Bot with no project reads its workspace on the usual pick.
    await asPerson(() => readme(gateway, botX)).catch(() => undefined);
    expect(frames.at(-1)?.machine).toBe(office.name);
    await removeProjects();
  });

  test("a pin is only for its own bot", async () => {
    await freshProjects(study);
    await store.choose(person, study.id, botY, projectQ);
    const { gateway, frames } = gatewayFor(study, [study]);
    await asPerson(() =>
      round(projectP, botX, async () => {
        expect((await readme(gateway, botX)).text).toBe("书房电脑·后端代码\n");
        expect((await readme(gateway, botY)).text).toBe("书房电脑·合同\n");
      }),
    );
    expect(frames.map((frame) => frame.payload.root)).toEqual([
      study.writable.ref,
      study.readable.ref,
    ]);
    await removeProjects();
  });

  test("a rule that would ask is refused without a card", async () => {
    await freshProjects(study);
    const { gateway, frames } = gatewayFor(study, [study]);
    const ruleId = randomUUID();
    await asPerson(() =>
      database.insert(approvalRules).values({
        id: ruleId,
        ownerUserId: person,
        botId: botX,
        toolRef: "computer_read_file",
        effect: "*",
        scope: "*",
        behaviour: "ask",
      }),
    );
    const cards = () =>
      asPerson(async () => {
        const [row] = await database
          .select({ count: sql<number>`count(*)::int` })
          .from(approvalRequests)
          .where(eq(approvalRequests.ownerUserId, person));
        return row?.count ?? 0;
      });
    const before = await cards();
    try {
      await asPerson(() =>
        round(projectP, botX, async () => {
          const refused = await readme(gateway, botX, "src/a.ts").catch(
            (error) => error,
          );
          expect(refused).toBeInstanceOf(Error);
          expect((refused as Error).message).toBe(NOT_ASKED);
        }),
      );
      expect(await cards()).toBe(before);
      expect(frames).toHaveLength(0);
    } finally {
      await asPerson(() =>
        database
          .delete(approvalRules)
          .where(
            and(
              eq(approvalRules.id, ruleId),
              eq(approvalRules.ownerUserId, person),
            ),
          ),
      );
      await removeProjects();
    }
  });
});

describe("a project wiki round's prompt", () => {
  /** As index.ts wires it: the Bot's usual machine, and its owner as the tenant. */
  const load = (on: Machine) =>
    currentProjectForPrompt(projects, {
      machineOf: async () => on.target,
      tenantOf: async () => person,
    });

  test("a pinned round's prompt names the pinned project even when the Bot is bound to another", async () => {
    await freshProjects(study);
    await store.choose(person, study.id, botX, projectQ);
    const told = await round(projectP, botX, () => load(study)(botX));
    expect(told).toMatchObject({ name: "后端服务", writable: false });
    expect(projectGuidance(told)).toContain("后端服务");
    expect(projectGuidance(told)).not.toContain("合同库");
    // Outside the round, the Bot's own binding.
    expect(await load(study)(botX)).toMatchObject({ name: "合同库" });
    await removeProjects();
  });

  test("a pinned round's prompt names the pinned project when the Bot has no project, from any machine", async () => {
    await freshProjects(study);
    const told = await round(projectP, botX, () => load(office)(botX));
    expect(told).toMatchObject({ name: "后端服务" });
    expect(await load(study)(botX)).toBeNull();
    await removeProjects();
  });

  test("a pinned prompt leaves nothing behind: the Bot's own runs are not told their project went away", async () => {
    await freshProjects(study);
    await round(projectP, botX, () => load(study)(botX));
    // No binding, and nothing remembered from the pinned prompt: the workspace, not a refusal.
    expect(await projects.resolve(botX, study.target)).toBeNull();
    await removeProjects();
  });

  test("a pinned project that is gone is not in the prompt", async () => {
    await freshProjects(study);
    await store.remove(person, projectP);
    expect(await round(projectP, botX, () => load(study)(botX))).toBeNull();
    await store.remove(person, projectQ);
  });
});
