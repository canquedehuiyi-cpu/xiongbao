import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import type { HeadlessTool } from "@xiongbao/toolkit/headless-tools";
import { createTurnRunner, type TurnRunner } from "@xiongbao/toolkit/run-turn";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { Observable } from "rxjs";
import { createRunnerExecutor } from "../../runner/src/execute";
import { heartbeatFrame } from "../../runner/src/index";
import { createRootRegistry } from "../../runner/src/roots";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { DEFAULT_EMPLOYEE_SECURITY } from "../src/approvals/types";
import type { AppVariables } from "../src/auth/guards";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import { createHeadlessComputerTools } from "../src/computer/headless-tools";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  approvalRequests,
  approvalRules,
  knowledgeSources,
  projectWikiJobs,
  registeredDevices,
  users,
} from "../src/db/schema";
import { createDeviceChannel } from "../src/devices/channel";
import { createDeviceQueue } from "../src/devices/queue";
import { createDeviceStore, reportedRoots } from "../src/devices/store";
import {
  createProjectWikiJobStore,
  type ProjectWikiJob,
} from "../src/project-wiki/jobs";
import type { ProjectWikiLimits } from "../src/project-wiki/limits";
import { READ_LIMIT_REACHED } from "../src/project-wiki/read-guard";
import { createProjectWikiRoutes } from "../src/project-wiki/routes";
import {
  CHAIN_FAILED_NOTE,
  createProjectWikiRunner,
  DEVICE_PAUSED_NOTE,
  type ProjectWikiRunner,
  type ProjectWikiRunnerDeps,
} from "../src/project-wiki/runner";
import { createProjectWikiStore } from "../src/project-wiki/store";
import {
  PROJECT_WIKI_ALLOWED_TOOLS,
  PROJECT_WIKI_READ_TOOLS,
  projectWikiTurnNow,
} from "../src/project-wiki/turn-scope";
import { writersFor } from "../src/project-wiki/writers";
import { createProjectContext } from "../src/projects/context";
import { createProjectStore, type Project } from "../src/projects/store";
import { runAsTenant } from "../src/tenant/context";
import { runnerCardLaneNow } from "../src/threads/postgres-runner";
import { isMarkedUntrusted } from "../src/untrusted-content";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 项目说明书，Task 5：生成任务。
 *
 * 真网关、真 runner 传输和设备通道（带设备队列，重连时 `afterFlush` 触发续跑）、真 runner 执行器和根目录登记，
 * 真审批服务，项目、书、任务都是真表里的行。轮次运行器是真的 toolkit `createTurnRunner`，只把平台
 * （`intelligence`、`runner`）打桩成直接跑员工；员工是一个按脚本发工具调用的假员工（照
 * `routine-run-turn.test.ts` 的 `FakeAgent`），不连模型。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const person = `pwg-${suite}`;
const other = `pwg-${suite}-o`;
const botX = `pwg-${suite}-x`;
const botY = `pwg-${suite}-y`;
/** One of the person's, but an external framework's Bot. */
const botRemote = `pwg-${suite}-r`;
/** The other person's own Bot. */
const botOther = `pwg-${suite}-o`;
const projects = createProjectStore(database);
const projectContext = createProjectContext(database);
const devices = createDeviceStore(database);
const wiki = createProjectWikiStore(database);
const jobs = createProjectWikiJobStore(database);
const approvalStore = createApprovalStore(database);
const gate = createApprovalService(approvalStore);
const scratch = mkdtempSync(join(tmpdir(), "project-wiki-generate-"));
const asPerson = <T>(work: () => Promise<T>) => runAsTenant(person, work);
const COMMIT = "a".repeat(40);
const NEXT_COMMIT = "b".repeat(40);
const PLANNING = "这一轮只做规划";

// --- the person's machine -----------------------------------------------------------------------

const runnerId = `${person}-runner`;
const target = { tenantId: person, deviceId: runnerId };
let deviceRowId = "";
let codeRef = "";
/** The project folder on the machine. */
let codeDir = "";
let docsRef = "";
let execute: ReturnType<typeof createRunnerExecutor>;
/** Every action frame the machine received. */
const frames: Array<{ action: string; payload: Record<string, unknown> }> = [];

/** The runner that a reconnect resumes; each test builds its own. */
let current: ProjectWikiRunner | undefined;
const deviceQueue = createDeviceQueue(database);
const channel = createDeviceChannel({
  queue: deviceQueue,
  afterFlush: async (at) => current?.resume(at),
});
let connection = "";

function connect() {
  connection = channel.attach(target, {
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame.type !== "action") return;
      frames.push({ action: frame.action, payload: frame.payload });
      void execute(frame).then((outcome) =>
        channel.settle(target, { id: frame.id, ...outcome }),
      );
    },
  });
}

const reads = () =>
  frames
    .filter((frame) => frame.action === "files.read")
    .map((frame) => frame.payload);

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
  resolveDevice: async () => target,
  projects: {
    resolve: projectContext.resolve,
    resolvePinned: (projectId, botId) =>
      projectContext.resolvePinned(projectId, botId, person),
  },
  auditStore: { insert: async () => undefined },
  policy: () => ({ mode: "enforce", allow: ["true"], deny: [] }),
  approvalGate: gate.gate,
});

// --- a scripted Bot -----------------------------------------------------------------------------

type Call = { name: string; args: Record<string, unknown> };
/** One model step: tool calls, or a reply that ends the turn. A function runs when the step comes. */
type Step =
  | Call[]
  | string
  | (() => Promise<Call[] | string> | Call[] | string);
type Turn = {
  instruction: string;
  initiator: unknown;
  /** The tool names each model step was offered. */
  offered: string[][];
  /** Each tool result the Bot got back, by tool name. */
  results: Array<{ name: string; content: string }>;
};
const turns: Turn[] = [];

class ScriptedBot extends AbstractAgent {
  private next = 0;
  constructor(
    private readonly steps: Step[],
    private readonly turn: Turn,
  ) {
    super({ agentId: "scripted" });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    this.turn.offered.push(input.tools.map((tool) => tool.name).sort());
    const names = new Map<string, string>();
    for (const message of input.messages)
      if (message.role === "assistant")
        for (const call of message.toolCalls ?? [])
          names.set(call.id, call.function.name);
    this.turn.results = input.messages.flatMap((message) =>
      message.role === "tool"
        ? [
            {
              name: names.get(message.toolCallId) ?? "",
              content: String(message.content),
            },
          ]
        : [],
    );
    const step = this.steps[this.next] ?? "好了。";
    this.next += 1;
    return new Observable<BaseEvent>((subscriber) => {
      void (async () => {
        const said = typeof step === "function" ? await step() : step;
        const { threadId, runId } = input;
        subscriber.next({ type: EventType.RUN_STARTED, threadId, runId });
        if (typeof said === "string") {
          const messageId = randomUUID();
          subscriber.next({
            type: EventType.TEXT_MESSAGE_START,
            messageId,
            role: "assistant",
          } as BaseEvent);
          subscriber.next({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta: said,
          } as BaseEvent);
          subscriber.next({
            type: EventType.TEXT_MESSAGE_END,
            messageId,
          } as BaseEvent);
        } else {
          const parentMessageId = randomUUID();
          for (const call of said) {
            const toolCallId = randomUUID();
            subscriber.next({
              type: EventType.TOOL_CALL_START,
              toolCallId,
              toolCallName: call.name,
              parentMessageId,
            } as BaseEvent);
            subscriber.next({
              type: EventType.TOOL_CALL_ARGS,
              toolCallId,
              delta: JSON.stringify(call.args),
            } as BaseEvent);
            subscriber.next({
              type: EventType.TOOL_CALL_END,
              toolCallId,
            } as BaseEvent);
          }
        }
        subscriber.next({ type: EventType.RUN_FINISHED, threadId, runId });
        subscriber.complete();
      })().catch((error) => subscriber.error(error));
    });
  }
}

type PageSpec = {
  key: string;
  title: string;
  cites: string[];
  importance: number;
  /** The files the Bot reads before writing it; the cites when not said. */
  reads?: string[];
  body?: string;
};

/** The keys of the pages a writing round's instruction gives, in order. */
const keysIn = (instruction: string) =>
  [...instruction.matchAll(/"key":"([^"]+)"/g)].map(
    (match) => match[1] as string,
  );

/**
 * The usual Bot: in a planning round it looks around and plans `pages`; in a writing round it reads
 * and writes each page it is given. `extra` adds steps after the round's own, keyed by the round's
 * index among this Bot's turns.
 */
function wikiBot(
  pages: PageSpec[],
  around: (turnIndex: number, instruction: string) => Step[] | undefined = () =>
    undefined,
) {
  let index = 0;
  return (instruction: string): Step[] => {
    const mine = around(index, instruction);
    index += 1;
    if (mine) return mine;
    if (instruction.includes(PLANNING))
      return [
        [{ name: "computer_list_files", args: {} }],
        [
          {
            name: "plan_project_wiki",
            args: {
              pages: pages.map(({ key, title, cites, importance }) => ({
                key,
                title,
                cites,
                importance,
              })),
            },
          },
        ],
        "规划好了。",
      ];
    return keysIn(instruction).flatMap((key) => writePage(pages, key));
  };
}

/** Read a page's files, then write it. */
function writePage(pages: PageSpec[], key: string): Step[] {
  const page = pages.find((each) => each.key === key);
  if (!page) return [];
  const files = page.reads ?? page.cites.filter((cite) => !cite.endsWith("/"));
  return [
    ...(files.length
      ? [files.map((path) => ({ name: "computer_read_file", args: { path } }))]
      : []),
    [
      {
        name: "write_project_wiki_page",
        args: {
          key,
          summary: `${page.title}的摘要`,
          body:
            page.body ??
            `# ${page.title}\n\n这一页讲 ${page.cites.join("、")}。`,
        },
      },
    ],
  ];
}

const FIVE: PageSpec[] = [
  { key: "overview", title: "总览", cites: ["README.md"], importance: 1 },
  { key: "architecture", title: "架构", cites: ["src/"], importance: 2 },
  {
    key: "run-and-test",
    title: "怎么跑和测",
    cites: ["README.md"],
    importance: 3,
  },
  { key: "flows", title: "关键流程", cites: ["src/a.ts"], importance: 4 },
  {
    key: "module-server",
    title: "服务端",
    cites: ["server/a.ts"],
    importance: 5,
  },
];
const THREE = FIVE.slice(0, 3);

// --- the runner, with a real turn runner ---------------------------------------------------------

/** Each turn's lane (the board card it files) and thread, as the turn started. */
const started: Array<{ lane: unknown; threadId: string }> = [];
/** The script of the turn being started, for the Bot that turn builds. */
let nextTurn: { steps: Step[]; instruction: string } | undefined;

function makeRunner(
  bot: (instruction: string) => Step[],
  limits: Partial<ProjectWikiLimits> = {},
  overrides: Partial<ProjectWikiRunnerDeps> = {},
) {
  const real = createTurnRunner({
    admission: async ({ signal }) => signal ?? new AbortController().signal,
    intelligence: {
      getOrCreateThread: async () => undefined,
      getThreadMessages: async () => ({ messages: [] }),
      ɵacquireThreadLock: async () => undefined,
      ɵrenewThreadLock: async () => undefined,
      ɵcleanupThreadLock: async () => undefined,
    },
    runner: {
      run: ({ agent, input }) =>
        new Observable((subscriber) => {
          agent
            .runAgent(input, {
              onEvent: ({ event }) => subscriber.next(event),
            })
            .then(
              () => subscriber.complete(),
              (error) => subscriber.error(error),
            );
        }),
      stop: async () => true,
    },
    buildAgentFor: async ({ initiator }) => {
      const script = nextTurn;
      nextTurn = undefined;
      const turn: Turn = {
        instruction: script?.instruction ?? "",
        initiator,
        offered: [],
        results: [],
      };
      turns.push(turn);
      return new ScriptedBot(script?.steps ?? [], turn);
    },
    // As index.ts wires a wiki round: the tools the round put in its scope.
    toolsForTurn: async () => [...(projectWikiTurnNow()?.tools ?? [])],
    maxToolSegments: 80,
    abortGraceMs: 50,
  });
  // The script is picked from the turn's instruction, and the lane read as the turn starts.
  const runTurn: TurnRunner = async (input) => {
    started.push({ lane: runnerCardLaneNow(), threadId: input.threadId });
    nextTurn = {
      steps: bot(input.instruction),
      instruction: input.instruction,
    };
    return real(input);
  };
  const runner = createProjectWikiRunner({
    wiki,
    jobs,
    projects,
    devices,
    runTurn,
    readTools: async (owner, agentId, initiator) => {
      const names: ReadonlySet<string> = new Set(PROJECT_WIKI_READ_TOOLS);
      return createHeadlessComputerTools({
        gateway,
        seat: personSeat(owner, agentId),
        actor: { id: owner, userId: owner, initiator },
        machine: "device",
      }).filter((tool: HeadlessTool) => names.has(tool.definition.name));
    },
    isReachable: (at) => channel.isReachable(at),
    devicePaused: async (at) => (await deviceQueue.uncertain(at)) > 0,
    securityOf: async (owner, agentId) =>
      (
        await runAsTenant(owner, async () =>
          approvalStore.policy.employee?.(agentId),
        )
      )?.security ?? structuredClone(DEFAULT_EMPLOYEE_SECURITY),
    tokensOfThread: async () => 100,
    isWriter: async (owner, project, agentId) =>
      (await writersFor(database, owner, project)).agents.some(
        (agent) => agent.id === agentId,
      ),
    limits,
    ...overrides,
  });
  current = runner;
  return runner;
}

// --- fixtures ------------------------------------------------------------------------------------

let gitCount = 0;
/** A fresh Git project of the person's, synced at `COMMIT`, on the code folder. */
async function gitProject(synced = true): Promise<Project> {
  gitCount += 1;
  const project = await projects.create(person, {
    deviceId: deviceRowId,
    scope: "public",
    agentId: null,
    name: `后端服务 ${gitCount}`,
    description: "订单服务的后端代码。",
    source: {
      kind: "git",
      url: `https://git.example.test/${suite}/${gitCount}.git`,
      branch: "main",
      writable: false,
    },
  });
  if (!synced) return project;
  return projects.recordSync(person, project.id, {
    rootRef: codeRef,
    commit: COMMIT,
  });
}

/** A queued generate job for a fresh book of `project`. */
async function queuedJob(project: Project, agentId = botX) {
  const book = await wiki.ensureNotebook(person, project);
  return jobs.enqueue(person, {
    notebookId: book.id,
    projectId: project.id,
    agentId,
    kind: "generate",
    fromCommit: null,
    toCommit: project.source.kind === "git" ? project.source.commit : null,
    changedPaths: null,
  });
}

const job = async (id: string) => {
  const found = await jobs.get(person, id);
  if (!found) throw new Error("no job");
  return found;
};

const bookOf = async (project: Project) => {
  const book = await wiki.notebookFor(person, project.id);
  if (!book) throw new Error("no book");
  return book;
};

const pagesOf = async (project: Project) =>
  (await wiki.listPages(person, (await bookOf(project)).id)).filter(
    (page) => page.provenance.role === "wiki",
  );

/** The stored rows of a book's pages, whoever they belong to. */
const rowsOf = async (notebookId: string) =>
  asPerson(() =>
    database
      .select()
      .from(knowledgeSources)
      .where(eq(knowledgeSources.notebookId, notebookId)),
  );

async function eventually(check: () => Promise<boolean>, ms = 20_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("It never happened.");
}

const approvalCount = () =>
  asPerson(async () => {
    const [row] = await database
      .select({ count: sql<number>`count(*)::int` })
      .from(approvalRequests)
      .where(eq(approvalRequests.ownerUserId, person));
    return row?.count ?? 0;
  });

/** Run rounds of a job directly, until it is no longer `continue`. */
async function runToEnd(runner: ProjectWikiRunner, jobId: string) {
  const outcomes: string[] = [];
  for (;;) {
    const outcome = await runner.runRound(person, jobId);
    outcomes.push(outcome);
    if (outcome !== "continue") return outcomes;
  }
}

beforeAll(async () => {
  await runAsTenant("platform", () =>
    database.insert(users).values([
      { id: person, email: `${person}@pwg.test`, name: person },
      { id: other, email: `${other}@pwg.test`, name: other },
    ]),
  );
  await asPerson(async () => {
    for (const [id, type] of [
      [botX, "built_in"],
      [botY, "built_in"],
      [botRemote, "remote_ag_ui"],
    ] as const) {
      await database.insert(agents).values({
        id,
        name: id,
        type,
        configuration:
          type === "built_in" ? {} : { url: "https://agent.example/ag-ui" },
      });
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
  await runAsTenant(other, async () => {
    await database.insert(agents).values({
      id: botOther,
      name: botOther,
      type: "built_in",
      configuration: {},
    });
    await database.insert(agentProfiles).values({
      agentId: botOther,
      tenantId: other,
      ownerUserId: other,
      title: botOther,
      roleDescription: "别人的员工",
      avatarSeed: botOther,
      visibility: "private",
    });
  });

  const base = join(scratch, "machine");
  const dataDir = join(base, "data");
  const workspace = join(dataDir, "runner-workspace");
  const code = join(base, "后端代码");
  codeDir = code;
  const docs = join(base, "合同");
  for (const dir of [
    workspace,
    join(code, "src"),
    join(code, "server"),
    join(code, "other"),
    docs,
  ])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(code, "README.md"), "# 订单服务\n\nbun test 跑测试。\n");
  writeFileSync(join(code, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(code, "src", "b.ts"), "export const b = 2;\n");
  writeFileSync(join(code, "server", "a.ts"), "export const server = 1;\n");
  writeFileSync(join(code, "other", "a.ts"), "export const other = 1;\n");
  writeFileSync(join(code, ".env"), "API_KEY=sk-live-do-not-read\n");
  mkdirSync(join(docs, "src"), { recursive: true });
  writeFileSync(join(docs, "src", "a.ts"), "export const contract = 1;\n");
  const registry = createRootRegistry({ dataDir, privatePaths: [dataDir] });
  codeRef = registry.add("后端代码", code, "write").ref;
  docsRef = registry.add("合同", docs).ref;
  execute = createRunnerExecutor(workspace, undefined, registry);
  const [row] = await asPerson(() =>
    database
      .insert(registeredDevices)
      .values({
        tenantId: person,
        deviceId: runnerId,
        name: "书房电脑",
        platform: "linux",
        tokenHash: randomUUID(),
        lastSeenAt: new Date(),
      })
      .returning({ id: registeredDevices.id }),
  );
  if (!row) throw new Error("no device row");
  deviceRowId = row.id;
  await devices.heartbeat(
    person,
    runnerId,
    reportedRoots(JSON.parse(heartbeatFrame(registry)).roots),
  );
  connect();
});

afterAll(async () => {
  await current?.idle();
  await asPerson(() =>
    database
      .delete(registeredDevices)
      .where(eq(registeredDevices.tenantId, person)),
  );
  await runAsTenant("platform", async () => {
    await database
      .delete(agents)
      .where(inArray(agents.id, [botX, botY, botRemote, botOther]));
    await database.delete(users).where(inArray(users.id, [person, other]));
  });
  rmSync(scratch, { recursive: true, force: true });
  await database.$client.end({ timeout: 5 });
});

describe("generating a project wiki", () => {
  test("generation writes only into the project owner's tenant", async () => {
    const project = await gitProject();
    const runner = makeRunner(wikiBot(THREE), { pagesPerRound: 2 });
    const before = started.length;
    const status = await runner.start(person, project.id, botX);
    expect(["queued", "running"]).toContain(status.state);
    await runner.idle();
    // One planning round, then two rounds of writing.
    expect(started.length - before).toBe(3);
    const book = await bookOf(project);
    expect(book.book).toMatchObject({ state: "ready", commit: COMMIT });
    const rows = await rowsOf(book.id);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.tenantId).toBe(person);
      expect(row.ownerUserId).toBe(person);
      expect(row.provenance).toMatchObject({ role: "wiki", commit: COMMIT });
    }
    const pages = await pagesOf(project);
    for (const spec of THREE) {
      const page = pages.find((each) => each.key === spec.key);
      expect(page?.title).toBe(spec.title);
      expect(page?.provenance.cites).toEqual(spec.cites);
    }
    expect(await runner.status(person, project.id)).toMatchObject({
      state: "ready",
      pages: 3,
      written: 3,
      planned: 3,
      agentId: botX,
      note: null,
    });
    // Nobody else's rows: another person sees none of the book's pages.
    const seenByOther = await runAsTenant(other, () =>
      database
        .select({ tenantId: knowledgeSources.tenantId })
        .from(knowledgeSources)
        .where(eq(knowledgeSources.notebookId, book.id)),
    );
    expect(seenByOther).toEqual([]);
  });

  test("rounds chain until done and the board shows them", async () => {
    const project = await gitProject();
    const runner = makeRunner(wikiBot(FIVE), { pagesPerRound: 2 });
    const before = started.length;
    const turnsBefore = turns.length;
    await runner.start(person, project.id, botX);
    await runner.idle();
    const mine = started.slice(before);
    // 1 planning round + 3 writing rounds (2 + 2 + 1 pages).
    expect(mine).toHaveLength(4);
    for (const each of mine)
      expect(each.lane).toEqual({
        source: "routine",
        triggerSource: "project_wiki",
      });
    const latest = await jobs.latest(person, (await bookOf(project)).id);
    expect(mine.map((each) => each.threadId)).toEqual(
      [1, 2, 3, 4].map((round) => `project-wiki-${latest?.id}-${round}`),
    );
    expect(latest).toMatchObject({ status: "done", round: 4 });
    // Each round is a light, unattended turn of the job.
    for (const turn of turns.slice(turnsBefore))
      expect(turn.initiator).toEqual({
        kind: "routine",
        id: `project-wiki:${latest?.id}`,
      });
    expect((await pagesOf(project)).map((page) => page.key).sort()).toEqual(
      FIVE.map((page) => page.key).sort(),
    );
  });

  test("a stopped book is incomplete and the next update continues", async () => {
    const project = await gitProject();
    const stopped = makeRunner(wikiBot(FIVE), {
      pagesPerRound: 2,
      maxRounds: 2,
    });
    await stopped.start(person, project.id, botX);
    await stopped.idle();
    const book = await bookOf(project);
    expect(book.book.state).toBe("incomplete");
    const first = await jobs.latest(person, book.id);
    expect(first).toMatchObject({ status: "incomplete", round: 2 });
    expect((await pagesOf(project)).map((page) => page.key).sort()).toEqual([
      "architecture",
      "overview",
    ]);
    expect(await stopped.status(person, project.id)).toMatchObject({
      state: "incomplete",
      written: 2,
      planned: 5,
    });

    const turnsBefore = turns.length;
    const again = makeRunner(wikiBot(FIVE), { pagesPerRound: 2 });
    await again.start(person, project.id, botX);
    await again.idle();
    const second = await jobs.latest(person, book.id);
    expect(second?.id).not.toBe(first?.id);
    expect(second).toMatchObject({ status: "done", kind: "generate" });
    // The plan was carried on: no planning round, only the three pages that were left.
    const instructions = turns
      .slice(turnsBefore)
      .map((turn) => turn.instruction);
    expect(instructions.some((text) => text.includes(PLANNING))).toBe(false);
    expect(instructions.flatMap(keysIn)).toEqual([
      "run-and-test",
      "flows",
      "module-server",
    ]);
    expect(await pagesOf(project)).toHaveLength(5);
    expect((await bookOf(project)).book.state).toBe("ready");
  });

  test("sensitive files are skipped and noted on the page", async () => {
    const project = await gitProject();
    const pages: PageSpec[] = [
      {
        key: "run-and-test",
        title: "怎么跑和测",
        cites: [".env", "README.md"],
        importance: 3,
      },
    ];
    const runner = makeRunner(wikiBot(pages));
    const sent = reads().length;
    const cards = await approvalCount();
    await runner.start(person, project.id, botX);
    await runner.idle();
    const asked = reads()
      .slice(sent)
      .map((payload) => payload.path);
    expect(asked).toContain("README.md");
    expect(asked).not.toContain(".env");
    const [page] = await pagesOf(project);
    const [row] = (await rowsOf((await bookOf(project)).id)).filter(
      (each) => each.id === page?.sourceId,
    );
    expect(row?.content.trimEnd()).toEndWith("## 这部分没读\n\n- .env");
    expect(row?.content).not.toContain("sk-live");
    expect(page?.provenance.unread).toEqual([".env"]);
    expect(await approvalCount()).toBe(cards);
  });

  test("files in the project's .gitignore are skipped, and a project without one does not pause the device", async () => {
    const project = await gitProject();
    const page: PageSpec = {
      key: "module-generated",
      title: "生成的代码",
      cites: ["generated/x.ts", "src/b.ts"],
      importance: 5,
    };
    // Without a .gitignore, nothing the round asks the machine about is left unknown.
    const before = makeRunner(wikiBot([{ ...page, cites: ["src/b.ts"] }]));
    await before.start(person, project.id, botX);
    await before.idle();
    expect(await deviceQueue.uncertain(target)).toBe(0);
    mkdirSync(join(codeDir, "generated"), { recursive: true });
    writeFileSync(join(codeDir, "generated", "x.ts"), "export const x = 1;\n");
    writeFileSync(join(codeDir, ".gitignore"), "generated/\n");
    try {
      const sent = reads().length;
      const runner = makeRunner(wikiBot([page]));
      await runner.start(person, project.id, botX);
      await runner.idle();
      const asked = reads()
        .slice(sent)
        .map((payload) => payload.path);
      expect(asked).toContain(".gitignore");
      expect(asked).toContain("src/b.ts");
      expect(asked).not.toContain("generated/x.ts");
      const [written] = await pagesOf(project);
      expect(written?.provenance.unread).toEqual(["generated/x.ts"]);
      expect(await deviceQueue.uncertain(target)).toBe(0);
    } finally {
      rmSync(join(codeDir, "generated"), { recursive: true, force: true });
      rmSync(join(codeDir, ".gitignore"), { force: true });
    }
  });

  test("a file under an ask rule is listed under the part that was not read", async () => {
    const project = await gitProject();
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
    try {
      const pages: PageSpec[] = [
        { key: "flows", title: "关键流程", cites: ["src/a.ts"], importance: 4 },
      ];
      const runner = makeRunner(wikiBot(pages));
      const cards = await approvalCount();
      await runner.start(person, project.id, botX);
      await runner.idle();
      const [page] = await pagesOf(project);
      expect(page?.provenance.unread).toEqual(["src/a.ts"]);
      const [row] = await rowsOf((await bookOf(project)).id);
      expect(row?.content.trimEnd()).toEndWith("## 这部分没读\n\n- src/a.ts");
      expect(await approvalCount()).toBe(cards);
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
    }
  });

  test("secrets in a page are removed before saving", async () => {
    const project = await gitProject();
    const pages: PageSpec[] = [
      {
        key: "overview",
        title: "总览",
        cites: ["README.md"],
        importance: 1,
        body: "# 总览\n\n订单服务。\n\n部署用的键是 AKIAIOSFODNN7EXAMPLE，别外传。\n\n就这些。",
      },
    ];
    const runner = makeRunner(wikiBot(pages));
    await runner.start(person, project.id, botX);
    await runner.idle();
    const [row] = await rowsOf((await bookOf(project)).id);
    expect(row?.content).toContain("> 此处省略疑似密钥");
    expect(row?.content).not.toContain("AKIA");
    expect(row?.content).toContain("订单服务。");
  });

  test("device going offline mid-round parks the job and resumes on reconnect", async () => {
    const project = await gitProject();
    let dropped = false;
    // The second round writes the first page, then the machine goes away before the next read.
    const bot = wikiBot(THREE, (index) =>
      index === 1
        ? [
            ...writePage(THREE, "overview"),
            () => {
              channel.detach(connection);
              dropped = true;
              return [
                { name: "computer_read_file", args: { path: "src/a.ts" } },
              ];
            },
            ...writePage(THREE, "architecture"),
          ]
        : undefined,
    );
    const runner = makeRunner(bot, { pagesPerRound: 3 });
    const queued = await queuedJob(project);
    let turnsBefore = turns.length;
    try {
      expect(await runner.runRound(person, queued.id)).toBe("continue");
      expect(await runner.runRound(person, queued.id)).toBe("parked");
      expect(dropped).toBe(true);
      expect(await job(queued.id)).toMatchObject({
        status: "queued",
        waitingForDevice: true,
        round: 2,
      });
      expect((await pagesOf(project)).map((page) => page.key)).toEqual([
        "overview",
      ]);
      expect(await runner.status(person, project.id)).toMatchObject({
        state: "queued",
        waitingForDevice: true,
        written: 1,
        planned: 3,
      });
    } finally {
      // Counted before the reconnect: its flush may start the next round at once.
      turnsBefore = turns.length;
      if (!channel.isReachable(target)) connect();
    }
    // The reconnect's flush resumes the job.
    await eventually(async () => (await job(queued.id)).status === "done");
    await runner.idle();
    const instructions = turns
      .slice(turnsBefore)
      .map((turn) => turn.instruction);
    expect(instructions.some((text) => text.includes(PLANNING))).toBe(false);
    expect(instructions.flatMap(keysIn)).toEqual([
      "architecture",
      "run-and-test",
    ]);
    expect((await bookOf(project)).book.state).toBe("ready");
    expect(await pagesOf(project)).toHaveLength(3);
    expect(await job(queued.id)).toMatchObject({ waitingForDevice: false });
  });

  test("reads beyond the book's read budget are refused with the limit sentence", async () => {
    const project = await gitProject();
    const pages: PageSpec[] = [
      {
        key: "architecture",
        title: "架构",
        cites: ["src/"],
        importance: 2,
        reads: ["src/a.ts", "src/b.ts", "README.md"],
      },
    ];
    const runner = makeRunner(wikiBot(pages), { filesPerBook: 2 });
    const queued = await queuedJob(project);
    const turnsBefore = turns.length;
    const outcomes = await runToEnd(runner, queued.id);
    const writing = turns.slice(turnsBefore)[1];
    const answers = (writing?.results ?? [])
      .filter((result) => result.name === "computer_read_file")
      .map((result) => result.content);
    expect(answers).toHaveLength(3);
    expect(answers[0]).toContain("export const a = 1;");
    expect(answers[1]).toContain("export const b = 2;");
    expect(JSON.parse(answers[2] as string)).toEqual({
      ok: false,
      error: READ_LIMIT_REACHED,
    });
    // The page is written from what was read; the job used its whole budget.
    expect(outcomes.at(-1)).toBe("done");
    expect(await job(queued.id)).toMatchObject({ filesRead: 2 });
  });

  test("a book over its token budget stops incomplete", async () => {
    const project = await gitProject();
    // 100 tokens a round: the planning round and one writing round reach 200.
    const runner = makeRunner(wikiBot(FIVE), {
      pagesPerRound: 1,
      tokensPerBook: 200,
    });
    const queued = await queuedJob(project);
    expect(await runToEnd(runner, queued.id)).toEqual([
      "continue",
      "incomplete",
    ]);
    expect(await job(queued.id)).toMatchObject({
      status: "incomplete",
      tokens: 200,
    });
    expect((await bookOf(project)).book.state).toBe("incomplete");
  });

  test("a lapsed running job is reclaimed", async () => {
    const project = await gitProject();
    const runner = makeRunner(wikiBot(THREE));
    const queued = await queuedJob(project);
    expect(await jobs.claim(person, queued.id, 60_000)).toMatchObject({
      status: "running",
    });
    // Its chain went away with an earlier server: the lease runs out.
    await asPerson(() =>
      database
        .update(projectWikiJobs)
        .set({ updatedAt: new Date(Date.now() - 31 * 60_000) })
        .where(eq(projectWikiJobs.id, queued.id)),
    );
    await runner.resume(target);
    await runner.idle();
    expect(await job(queued.id)).toMatchObject({ status: "done" });
    expect(await pagesOf(project)).toHaveLength(3);
  });

  test("a running job whose lease ran out is not reported as running", async () => {
    const lapse = (jobId: string) =>
      asPerson(() =>
        database
          .update(projectWikiJobs)
          .set({ updatedAt: new Date(Date.now() - 31 * 60_000) })
          .where(eq(projectWikiJobs.id, jobId)),
      );

    // A fresh book whose first run went away: nothing written, so it can be generated again.
    const fresh = await gitProject();
    const runner = makeRunner(wikiBot(THREE));
    const first = await queuedJob(fresh);
    await jobs.claim(person, first.id, 60_000);
    expect(await runner.status(person, fresh.id)).toMatchObject({
      state: "running",
    });
    await lapse(first.id);
    expect(await runner.status(person, fresh.id)).toMatchObject({
      state: "none",
      waitingForDevice: false,
    });

    // A book with pages whose update went away: it is unfinished, and can be updated.
    const written = await gitProject();
    const stopped = makeRunner(wikiBot(FIVE), {
      pagesPerRound: 2,
      maxRounds: 2,
    });
    await stopped.start(person, written.id, botX);
    await stopped.idle();
    const second = await queuedJob(written);
    await jobs.claim(person, second.id, 60_000);
    await lapse(second.id);
    expect(await stopped.status(person, written.id)).toMatchObject({
      state: "incomplete",
      pages: 2,
    });
  });

  test("a chain that fails unexpectedly ends its job failed and the next one runs", async () => {
    const project = await gitProject();
    let broken = true;
    const runner = makeRunner(
      wikiBot(THREE),
      {},
      {
        readTools: async () => {
          if (broken) throw new Error("the computer tools could not be built");
          return [];
        },
      },
    );
    const first = await queuedJob(project);
    runner.kick(person, first.id);
    await runner.idle();
    expect(await job(first.id)).toMatchObject({
      status: "failed",
      note: CHAIN_FAILED_NOTE,
    });
    expect(await runner.status(person, project.id)).not.toMatchObject({
      state: "running",
    });
    // And the person can start it again at once.
    broken = false;
    const again = makeRunner(wikiBot(THREE));
    await again.start(person, project.id, botX);
    await again.idle();
    expect(await again.status(person, project.id)).toMatchObject({
      state: "ready",
    });
  });

  test("a wiki round never asks the machine for a folder or a file that is not there", async () => {
    const project = await gitProject();
    const page: PageSpec = {
      key: "architecture",
      title: "架构",
      cites: ["src/", "README.md"],
      importance: 2,
      // A folder read as a file, a guess that is not there, and two that are.
      reads: [
        "src/",
        "src",
        "package.json",
        "lib/main.py",
        "README.md",
        "src/a.ts",
      ],
    };
    const sent = reads().length;
    const runner = makeRunner(wikiBot([page]));
    await runner.start(person, project.id, botX);
    await runner.idle();
    const asked = reads()
      .slice(sent)
      .map((payload) => payload.path);
    for (const path of ["src/", "src", "package.json", "lib/main.py"])
      expect(asked).not.toContain(path);
    expect(asked).toContain("README.md");
    expect(asked).toContain("src/a.ts");
    expect(await deviceQueue.uncertain(target)).toBe(0);
    const [written] = await pagesOf(project);
    // Not there is not "not read".
    expect(written?.provenance.unread).toEqual([]);
    expect((await bookOf(project)).book.state).toBe("ready");
  });

  test("a paused device stops the round, and the book says why", async () => {
    const project = await gitProject();
    // An action whose outcome is unknown pauses the machine until its owner has checked it.
    await deviceQueue
      .executeOnce(
        target,
        { key: `paused-${randomUUID()}`, action: "files.write", payload: {} },
        async () => {
          throw new Error("lost on the way");
        },
      )
      .catch(() => undefined);
    expect(await deviceQueue.uncertain(target)).toBe(1);
    try {
      // Checked before a round starts.
      const sent = reads().length;
      const before = started.length;
      const runner = makeRunner(wikiBot(THREE));
      await runner.start(person, project.id, botX);
      await runner.idle();
      expect(started.length).toBe(before);
      expect(reads().length).toBe(sent);
      const book = await bookOf(project);
      expect(book.book.state).toBe("incomplete");
      expect(await jobs.latest(person, book.id)).toMatchObject({
        status: "incomplete",
        note: DEVICE_PAUSED_NOTE,
      });
      // The person is told why on the project page, not just「未完成」.
      expect(await runner.status(person, project.id)).toMatchObject({
        state: "incomplete",
        note: DEVICE_PAUSED_NOTE,
      });
      // And met by the round's reads, when it pauses during one.
      const blind = makeRunner(
        wikiBot(THREE),
        {},
        {
          devicePaused: async () => false,
        },
      );
      await blind.start(person, project.id, botX);
      await blind.idle();
      expect(started.length).toBe(before + 1);
      expect(reads().length).toBe(sent);
      expect(await jobs.latest(person, book.id)).toMatchObject({
        status: "incomplete",
        note: DEVICE_PAUSED_NOTE,
      });
    } finally {
      for (const review of await deviceQueue.reviews(target))
        await deviceQueue.review(target, review.key, {
          resolution: "checked_not_executed",
          note: "测试",
        });
    }
    expect(await deviceQueue.uncertain(target)).toBe(0);
  });

  test("a note that sends the person back to the button names it 「更新说明书」", () => {
    expect(DEVICE_PAUSED_NOTE).toContain("再点「更新说明书」接着写");
    expect(CHAIN_FAILED_NOTE).toContain("再点「更新说明书」试一次");
    // The button is 「更新说明书」 on the projects page and in the knowledge list: no text calls it 「更新」.
    const root = join(import.meta.dir, "..", "..");
    const files = [
      ...readdirSync(join(root, "server/src/project-wiki")).map(
        (name) => `server/src/project-wiki/${name}`,
      ),
      ...readdirSync(join(root, "app/src/components/project-wiki")).map(
        (name) => `app/src/components/project-wiki/${name}`,
      ),
      "app/src/components/knowledge/knowledge-screen.tsx",
      "shared/project-wiki.ts",
    ];
    const naming = files.filter((file) =>
      readFileSync(join(root, file), "utf8").includes("「更新」"),
    );
    expect(naming).toEqual([]);
  });

  test("a stale chain stops when its job was folded away", async () => {
    const project = await gitProject();
    let replacement: ProjectWikiJob | undefined;
    // In the writing round, before the page is written, another server folds this job into a new one.
    const bot = wikiBot(THREE, (index) =>
      index === 1
        ? [
            async () => {
              await asPerson(() =>
                database
                  .update(projectWikiJobs)
                  .set({ updatedAt: new Date(Date.now() - 31 * 60_000) })
                  .where(eq(projectWikiJobs.projectId, project.id)),
              );
              const book = await bookOf(project);
              const next = await jobs.enqueue(person, {
                notebookId: book.id,
                projectId: project.id,
                agentId: botX,
                kind: "update",
                fromCommit: COMMIT,
                toCommit: NEXT_COMMIT,
                changedPaths: ["src/a.ts"],
              });
              replacement =
                (await jobs.claim(person, next.id, 30 * 60_000)) ?? undefined;
              return writePage(THREE, "overview").at(-1) as Call[];
            },
          ]
        : undefined,
    );
    const runner = makeRunner(bot);
    const queued = await queuedJob(project);
    expect(await runner.runRound(person, queued.id)).toBe("continue");
    expect(await runner.runRound(person, queued.id)).toBe("incomplete");
    expect(replacement).toMatchObject({ status: "running" });
    // The folded job stays as the fold left it; its plan went on in the new one.
    expect(await job(queued.id)).toMatchObject({
      status: "incomplete",
      note: "已并入下一次更新。",
    });
    const next = await job(replacement?.id ?? "");
    expect(next.status).toBe("running");
    expect(next.plan?.pages.map((page) => page.key)).toEqual(
      THREE.map((page) => page.key),
    );
    expect(next.plan?.pages.every((page) => !page.written)).toBe(true);
    await jobs.update(person, next.id, { status: "failed" });
  });

  test("a finished book is updated from its commit and keeps its pages", async () => {
    const project = await gitProject();
    const runner = makeRunner(wikiBot(THREE));
    await runner.start(person, project.id, botX);
    await runner.idle();
    const pagesBefore = await pagesOf(project);
    expect(pagesBefore).toHaveLength(3);
    const moved = await projects.recordSync(person, project.id, {
      rootRef: codeRef,
      commit: NEXT_COMMIT,
    });
    const turnsBefore = turns.length;
    const book = await bookOf(project);
    const status = await runner.start(person, moved.id, botY);
    expect(status.agentId).toBe(botY);
    await runner.idle();
    const update = await jobs.latest(person, book.id);
    expect(update).toMatchObject({
      kind: "update",
      fromCommit: COMMIT,
      toCommit: NEXT_COMMIT,
      changedPaths: null,
      status: "done",
    });
    // Replanned with the book's pages in front of the Bot, as reference only.
    const planning = turns[turnsBefore]?.instruction ?? "";
    expect(planning).toContain(PLANNING);
    const listed = planning.slice(planning.indexOf("CRITICAL"));
    expect(
      isMarkedUntrusted(
        listed.slice(
          0,
          listed.indexOf("</untrusted_data>") + "</untrusted_data>".length,
        ),
        "project wiki pages",
      ),
    ).toBe(true);
    expect(listed).toContain('"key":"overview"');
    // Same pages, rewritten in place at the new commit.
    const pagesAfter = await pagesOf(project);
    expect(pagesAfter).toHaveLength(3);
    for (const page of pagesAfter) {
      const was = pagesBefore.find((each) => each.key === page.key);
      expect(page.sourceId).toBe(was?.sourceId as string);
      expect(page.revision).toBe((was?.revision ?? 0) + 1);
      expect(page.provenance.commit).toBe(NEXT_COMMIT);
    }
    expect((await bookOf(project)).book).toMatchObject({
      state: "ready",
      commit: NEXT_COMMIT,
    });
  });
});

describe("a project wiki round", () => {
  test("a re-bind mid-round still reads the pinned project", async () => {
    const project = await gitProject();
    const elsewhere = await projects.create(person, {
      deviceId: deviceRowId,
      scope: "public",
      agentId: null,
      name: "合同库",
      description: "",
      source: { kind: "local", rootRef: docsRef, writable: false },
    });
    await projects.choose(person, deviceRowId, botX, project.id);
    const pages: PageSpec[] = [
      { key: "flows", title: "关键流程", cites: ["src/a.ts"], importance: 4 },
    ];
    const bot = wikiBot(pages, (index) =>
      index === 1
        ? [
            [{ name: "computer_read_file", args: { path: "src/a.ts" } }],
            async () => {
              // The person picks another project for the Bot while the round runs.
              await projects.choose(person, deviceRowId, botX, elsewhere.id);
              return [
                { name: "computer_read_file", args: { path: "src/a.ts" } },
              ];
            },
            ...writePage(pages, "flows").slice(1),
          ]
        : undefined,
    );
    const runner = makeRunner(bot);
    const queued = await queuedJob(project);
    const sent = reads().length;
    const turnsBefore = turns.length;
    await runToEnd(runner, queued.id);
    const roots = reads()
      .slice(sent)
      .filter((payload) => payload.path === "src/a.ts")
      .map((payload) => payload.root);
    expect(roots).toEqual([codeRef, codeRef]);
    const answers = (turns[turnsBefore + 1]?.results ?? []).filter(
      (result) => result.name === "computer_read_file",
    );
    expect(answers).toHaveLength(2);
    expect(answers[0]?.content).toContain("export const a = 1;");
    // Nothing on the machine lists a round's files afterwards: a paired machine is not snapshotted.
    expect(
      await gateway.turnChanges(personSeat(person, botX), "mark"),
    ).toBeNull();
    await projects.choose(person, deviceRowId, botX, null);
    await projects.remove(person, elsewhere.id);
  });

  test("a wiki round offers the model only the wiki's tools", async () => {
    const project = await gitProject();
    const runner = makeRunner(wikiBot(THREE));
    const turnsBefore = turns.length;
    const queued = await queuedJob(project);
    await runToEnd(runner, queued.id);
    const offered = turns.slice(turnsBefore).flatMap((turn) => turn.offered);
    expect(offered.length).toBeGreaterThan(0);
    for (const names of offered)
      expect(names).toEqual([...PROJECT_WIKI_ALLOWED_TOOLS].sort());
    // As index.ts builds it: the allow-list on the Bot, the round's own tools, and no gallery.
    const index = readFileSync(
      join(import.meta.dir, "..", "src", "index.ts"),
      "utf8",
    );
    const start = index.indexOf(
      "const projectWikiTurnRunner = createTurnRunner({",
    );
    expect(start).toBeGreaterThan(-1);
    const options = index.slice(start, index.indexOf("\n  });", start));
    expect(options).toContain("toolAllowList: PROJECT_WIKI_ALLOWED_TOOLS");
    expect(options).toContain("projectWikiTurnNow()?.tools");
    expect(options).not.toContain("components");
  });
});

describe("who may write a project's wiki", () => {
  const actor: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: person,
      email: `${person}@pwg.test`,
      role: "user",
    });
    await runAsTenant(person, () => next());
  };

  const routesFor = (runner: ProjectWikiRunner) =>
    createProjectWikiRoutes({
      runner,
      projects,
      writers: (personId, project) => writersFor(database, personId, project),
      requireUser: actor,
    });

  const post = (
    routes: ReturnType<typeof routesFor>,
    projectId: string,
    agentId: string,
  ) =>
    routes.request(
      new Request(`http://xiongbao.test/projects/${projectId}/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentId }),
      }),
    );

  test("a running job whose process went away can be started again", async () => {
    const project = await gitProject();
    const runner = makeRunner(wikiBot(THREE));
    const routes = routesFor(runner);
    const stuck = await queuedJob(project);
    await jobs.claim(person, stuck.id, 60_000);
    // Still within its lease: another process may be running it.
    expect((await post(routes, project.id, botX)).status).toBe(409);
    // The process went away with a deploy, and the lease ran out before anyone reconnected.
    await asPerson(() =>
      database
        .update(projectWikiJobs)
        .set({ updatedAt: new Date(Date.now() - 31 * 60_000) })
        .where(eq(projectWikiJobs.id, stuck.id)),
    );
    const accepted = await post(routes, project.id, botX);
    expect(accepted.status).toBe(202);
    await runner.idle();
    // The stuck job was folded into the new one, which finished the book.
    expect(await job(stuck.id)).toMatchObject({ status: "incomplete" });
    expect(await runner.status(person, project.id)).toMatchObject({
      state: "ready",
      pages: 3,
    });
  });

  test("only the person's own employees may write", async () => {
    const project = await gitProject();
    await projects.choose(person, deviceRowId, botY, project.id);
    const runner = makeRunner(wikiBot(THREE));
    const routes = routesFor(runner);
    const listed = await routes.request(
      new Request(`http://xiongbao.test/projects/${project.id}/writers`),
    );
    expect(await listed.json()).toEqual({
      agents: [
        { id: botX, name: botX },
        { id: botY, name: botY },
      ],
      defaultAgentId: botY,
    });
    for (const agentId of [botOther, botRemote, "nobody"]) {
      const refused = await post(routes, project.id, agentId);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({
        error: "只能选你自己的员工来写说明书。",
      });
    }
    // A job running already.
    const running = await queuedJob(project);
    await jobs.claim(person, running.id, 30 * 60_000);
    const busy = await post(routes, project.id, botX);
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({
      error: "说明书正在生成，等这次结束再更新。",
    });
    await jobs.update(person, running.id, { status: "failed" });
    // A Git project that was never synced.
    const fresh = await gitProject(false);
    const unsynced = await post(routes, fresh.id, botX);
    expect(unsynced.status).toBe(409);
    expect(await unsynced.json()).toEqual({
      error: "请先同步这个项目，再生成说明书。",
    });
    // Somebody else's project, or none.
    const missing = await routes.request(
      new Request(`http://xiongbao.test/projects/${randomUUID()}`),
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "找不到这个项目。" });
    // The person's own Bot is accepted, and the status comes back.
    const accepted = await post(routes, project.id, botX);
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({
      status: { projectId: project.id, agentId: botX },
    });
    await runner.idle();
    const shown = await routes.request(
      new Request(`http://xiongbao.test/projects/${project.id}`),
    );
    expect(await shown.json()).toMatchObject({
      status: { state: "ready", pages: 3 },
    });
    await projects.choose(person, deviceRowId, botY, null);
  });

  test("a round whose Bot is no longer the owner's own fails without running", async () => {
    const project = await gitProject();
    const runner = makeRunner(wikiBot(THREE));
    const queued = await queuedJob(project, botRemote);
    const before = started.length;
    expect(await runner.runRound(person, queued.id)).toBe("failed");
    expect(started.length).toBe(before);
    expect(await job(queued.id)).toMatchObject({ status: "failed" });
  });
});
