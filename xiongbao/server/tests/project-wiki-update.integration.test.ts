import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { and, eq, inArray } from "drizzle-orm";
import { heartbeatFrame } from "../../runner/src/index";
import { createRootRegistry } from "../../runner/src/roots";
import { DEFAULT_EMPLOYEE_SECURITY } from "../src/approvals/types";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  knowledgeSources,
  registeredDevices,
  users,
} from "../src/db/schema";
import { createDeviceStore, reportedRoots } from "../src/devices/store";
import { createKnowledgeStore } from "../src/knowledge/store";
import {
  createProjectWikiJobStore,
  queueUpdateOnSync,
} from "../src/project-wiki/jobs";
import {
  createProjectWikiRunner,
  type ProjectWikiRunner,
} from "../src/project-wiki/runner";
import { createProjectWikiStore } from "../src/project-wiki/store";
import { projectWikiTurnNow } from "../src/project-wiki/turn-scope";
import { PLAN_TOOL, WRITE_TOOL } from "../src/project-wiki/write-tools";
import { createProjectStore, type Project } from "../src/projects/store";
import { runAsTenant } from "../src/tenant/context";
import { isMarkedUntrusted } from "../src/untrusted-content";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 项目说明书，Task 6：同步之后的增量更新。
 *
 * 项目、书、页、任务都是真表里的行，运行器是真的；只有一轮本身打桩：不连模型，按这一轮的指令直接调
 * 这一轮作用域里的说明书工具（规划轮调 `plan_project_wiki`，写页轮把指令里列的页逐个写掉），并记下
 * 每一轮——「没调模型」就是一轮都没跑。同步按 `index.ts` 的 `onSynced` 走：记下新提交，
 * `queueUpdateOnSync` 排一次更新，再 `kick`。生成、轮次、读取守门由 Task 5 的测试管。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const person = `pwu-${suite}`;
const bot = `pwu-${suite}-x`;
const projects = createProjectStore(database);
const devices = createDeviceStore(database);
const wiki = createProjectWikiStore(database);
const jobs = createProjectWikiJobStore(database);
const knowledge = createKnowledgeStore(database);
const scratch = mkdtempSync(join(tmpdir(), "project-wiki-update-"));
const asPerson = <T>(work: () => Promise<T>) => runAsTenant(person, work);
const COMMIT = "a".repeat(40);
const NEXT_COMMIT = "b".repeat(40);
const PLANNING = "这一轮只做规划";
const runnerId = `${person}-runner`;
let deviceRowId = "";
let codeRef = "";
let docsRef = "";

type PageSpec = { key: string; title: string; cites: string[] };

/** Three pages over three places: README.md, src/a.ts and server/a.ts (src/b.ts is nobody's). */
const THREE: PageSpec[] = [
  { key: "overview", title: "总览", cites: ["README.md"] },
  { key: "flows", title: "关键流程", cites: ["src/a.ts"] },
  { key: "module-server", title: "服务端", cites: ["server/a.ts"] },
];

/** Each round that ran: its instruction. A round is one model call. */
const rounds: string[] = [];

/** The keys of the pages a writing round's instruction gives, in order. */
const keysIn = (instruction: string) =>
  [...instruction.matchAll(/"key":"([^"]+)"/g)].map(
    (match) => match[1] as string,
  );

/**
 * A runner whose rounds call the wiki's tools directly: a planning round plans what `plan` answers
 * for its instruction; a writing round writes each page it is given. `beforeRound` runs as each
 * round starts, before the Bot does anything.
 */
function makeRunner(
  plan: (instruction: string) => PageSpec[] = () => THREE,
  beforeRound: () => Promise<void> = async () => undefined,
): ProjectWikiRunner {
  const runTurn: TurnRunner = async (input) => {
    await beforeRound();
    rounds.push(input.instruction);
    const tools = projectWikiTurnNow()?.tools ?? [];
    const call = async (name: string, args: Record<string, unknown>) => {
      const tool = tools.find((each) => each.definition.name === name);
      if (!tool) throw new Error(`no ${name} in the round`);
      return tool.execute(args, {
        toolCallId: randomUUID(),
        signal: input.signal ?? new AbortController().signal,
      });
    };
    if (input.instruction.includes(PLANNING)) {
      const pages = plan(input.instruction);
      await call(PLAN_TOOL, {
        pages: pages.map((page, index) => ({
          ...page,
          importance: Math.min(5, index + 1),
        })),
      });
      return { replyText: "规划好了。" };
    }
    for (const key of keysIn(input.instruction))
      await call(WRITE_TOOL, {
        key,
        summary: `${key} 的摘要`,
        body: `# ${key}\n\n第 ${rounds.length} 轮写的。`,
      });
    return { replyText: "写好了。" };
  };
  return createProjectWikiRunner({
    wiki,
    jobs,
    projects,
    devices,
    runTurn,
    readTools: async () => [],
    isReachable: () => true,
    securityOf: async () => structuredClone(DEFAULT_EMPLOYEE_SECURITY),
    tokensOfThread: async () => 0,
    isWriter: async (_owner, _project, agentId) => agentId === bot,
  });
}

let count = 0;
async function gitProject(): Promise<Project> {
  count += 1;
  const project = await projects.create(person, {
    deviceId: deviceRowId,
    scope: "public",
    agentId: null,
    name: `订单服务 ${count}`,
    description: "",
    source: {
      kind: "git",
      url: `https://git.example.test/${suite}/${count}.git`,
      branch: "main",
      writable: false,
    },
  });
  return projects.recordSync(person, project.id, {
    rootRef: codeRef,
    commit: COMMIT,
  });
}

/** A project with its wiki generated: the three pages, at `COMMIT`. */
async function generated(runner: ProjectWikiRunner, project?: Project) {
  const made = project ?? (await gitProject());
  await runner.start(person, made.id, bot);
  await runner.idle();
  const book = await wiki.notebookFor(person, made.id);
  if (!book) throw new Error("no book");
  expect(book.book.state).toBe("ready");
  return { project: made, book };
}

/** As index.ts's `onSynced`: record the new commit, queue the update, and run it to its end. */
async function sync(
  runner: ProjectWikiRunner,
  project: Project,
  changedPaths: string[] | null,
) {
  const moved = await projects.recordSync(person, project.id, {
    rootRef: codeRef,
    commit: NEXT_COMMIT,
  });
  const queued = await queueUpdateOnSync(wiki, jobs)(person, moved, {
    fromCommit: COMMIT,
    toCommit: NEXT_COMMIT,
    changedPaths,
  });
  if (!queued) throw new Error("nothing queued");
  runner.kick(person, queued.id);
  await runner.idle();
  const job = await jobs.get(person, queued.id);
  if (!job) throw new Error("no job");
  return job;
}

const pagesOf = async (notebookId: string) =>
  (await wiki.listPages(person, notebookId)).filter(
    (page) => page.provenance.role === "wiki",
  );

const byKey = <T extends { key: string | null }>(pages: T[], key: string) => {
  const found = pages.find((page) => page.key === key);
  if (!found) throw new Error(`no page ${key}`);
  return found;
};

const contentOf = async (sourceId: string) =>
  asPerson(async () => {
    const [row] = await database
      .select({ content: knowledgeSources.content })
      .from(knowledgeSources)
      .where(
        and(
          eq(knowledgeSources.id, sourceId),
          eq(knowledgeSources.tenantId, person),
        ),
      );
    return row?.content ?? null;
  });

beforeAll(async () => {
  await runAsTenant("platform", () =>
    database
      .insert(users)
      .values({ id: person, email: `${person}@pwu.test`, name: person }),
  );
  await asPerson(async () => {
    await database
      .insert(agents)
      .values({ id: bot, name: bot, type: "built_in", configuration: {} });
    await database.insert(agentProfiles).values({
      agentId: bot,
      tenantId: person,
      ownerUserId: person,
      title: bot,
      roleDescription: "测试员工",
      avatarSeed: bot,
      visibility: "private",
    });
  });
  const dataDir = join(scratch, "data");
  const code = join(scratch, "订单服务");
  const docs = join(scratch, "合同");
  for (const dir of [dataDir, join(code, "src"), join(code, "server"), docs])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(code, "README.md"), "# 订单服务\n");
  writeFileSync(join(code, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(code, "server", "a.ts"), "export const s = 1;\n");
  writeFileSync(join(docs, "README.md"), "# 合同\n");
  const registry = createRootRegistry({ dataDir, privatePaths: [dataDir] });
  codeRef = registry.add("订单服务", code).ref;
  docsRef = registry.add("合同", docs).ref;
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
});

afterAll(async () => {
  await asPerson(() =>
    database
      .delete(registeredDevices)
      .where(eq(registeredDevices.tenantId, person)),
  );
  await runAsTenant("platform", async () => {
    await database.delete(agents).where(inArray(agents.id, [bot]));
    await database.delete(users).where(eq(users.id, person));
  });
  rmSync(scratch, { recursive: true, force: true });
  await database.$client.end({ timeout: 5 });
});

describe("updating a project wiki after a sync", () => {
  test("sync rewrites only affected pages", async () => {
    const runner = makeRunner();
    const { project, book } = await generated(runner);
    const before = await pagesOf(book.id);
    const roundsBefore = rounds.length;
    const job = await sync(runner, project, ["src/a.ts"]);
    expect(job).toMatchObject({
      kind: "update",
      status: "done",
      changedPaths: ["src/a.ts"],
    });
    // One writing round, no planning: the pages to rewrite come from the cites.
    expect(rounds.slice(roundsBefore)).toHaveLength(1);
    expect(keysIn(rounds[roundsBefore] ?? "")).toEqual(["flows"]);
    expect(job.plan?.pages.map((page) => page.key)).toEqual(["flows"]);
    const after = await pagesOf(book.id);
    expect(after).toHaveLength(3);
    const flows = byKey(after, "flows");
    expect(flows.sourceId).toBe(byKey(before, "flows").sourceId);
    expect(flows.revision).toBe(byKey(before, "flows").revision + 1);
    expect(flows.provenance.commit).toBe(NEXT_COMMIT);
    for (const key of ["overview", "module-server"]) {
      expect(byKey(after, key).revision).toBe(byKey(before, key).revision);
      expect(byKey(after, key).provenance.commit).toBe(COMMIT);
    }
    expect((await wiki.notebookFor(person, project.id))?.book).toMatchObject({
      state: "ready",
      commit: NEXT_COMMIT,
    });
  });

  test("a person-edited page is marked stale, not rewritten", async () => {
    const runner = makeRunner();
    const { project, book } = await generated(runner);
    const flows = byKey(await pagesOf(book.id), "flows");
    await asPerson(() =>
      knowledge.updateSource(person, book.id, flows.sourceId, {
        revision: flows.revision,
        content: "人写的流程说明",
      }),
    );
    const roundsBefore = rounds.length;
    const job = await sync(runner, project, ["src/a.ts"]);
    expect(job.status).toBe("done");
    // Nothing to rewrite and nothing new: no round ran at all.
    expect(rounds.length).toBe(roundsBefore);
    const after = byKey(await pagesOf(book.id), "flows");
    expect(await contentOf(flows.sourceId)).toBe("人写的流程说明");
    expect(after.provenance).toMatchObject({
      editedByPerson: true,
      stale: true,
      staleFiles: ["src/a.ts"],
    });
    for (const key of ["overview", "module-server"])
      expect(byKey(await pagesOf(book.id), key).provenance.stale).toBe(false);
  });

  test("a page a person edits after the update planned it is kept and marked, not overwritten", async () => {
    let race: (() => Promise<void>) | undefined;
    const runner = makeRunner(undefined, async () => {
      const edit = race;
      race = undefined;
      await edit?.();
    });
    const { project, book } = await generated(runner);
    const flows = byKey(await pagesOf(book.id), "flows");
    // The person saves their version just as the update's writing round starts.
    race = () =>
      asPerson(async () => {
        await knowledge.updateSource(person, book.id, flows.sourceId, {
          revision: flows.revision,
          content: "人刚改的版本",
        });
      });
    const roundsBefore = rounds.length;
    const job = await sync(runner, project, ["src/a.ts"]);
    expect(job.status).toBe("done");
    // The round ran and wrote the page, against the revision the update planned with.
    expect(keysIn(rounds[roundsBefore] ?? "")).toEqual(["flows"]);
    expect(race).toBeUndefined();
    expect(await contentOf(flows.sourceId)).toBe("人刚改的版本");
    expect(byKey(await pagesOf(book.id), "flows").provenance).toMatchObject({
      editedByPerson: true,
      stale: true,
      staleFiles: ["src/a.ts"],
    });
  });

  test("a new top-level directory is planned for, and only it", async () => {
    const runner = makeRunner((instruction) =>
      instruction.includes('"plugins"')
        ? [{ key: "module-plugins", title: "插件", cites: ["plugins/"] }]
        : THREE,
    );
    const { project, book } = await generated(runner);
    const before = await pagesOf(book.id);
    const roundsBefore = rounds.length;
    const job = await sync(runner, project, ["plugins/x.ts", "src/a.ts"]);
    expect(job.status).toBe("done");
    const mine = rounds.slice(roundsBefore);
    // A planning round for the new directory, then one writing round.
    expect(mine).toHaveLength(2);
    const planning = mine[0] ?? "";
    expect(planning).toContain(PLANNING);
    // The new directories and the book's pages are reference only.
    const blocks = [
      ...planning.matchAll(/CRITICAL[\s\S]*?<\/untrusted_data>/g),
    ].map((match) => match[0]);
    const directories = blocks.find((block) => block.includes('"plugins"'));
    const listed = blocks.find((block) => block.includes('"key":"flows"'));
    expect(isMarkedUntrusted(directories ?? "", "project directories")).toBe(
      true,
    );
    expect(isMarkedUntrusted(listed ?? "", "project wiki pages")).toBe(true);
    // Only the new directory is asked for: src is no new directory, and it is not listed as one.
    expect(directories).not.toContain('"src"');
    // The rewrite comes first, then the new page.
    expect(keysIn(mine[1] ?? "")).toEqual(["flows", "module-plugins"]);
    const after = await pagesOf(book.id);
    expect(after.map((page) => page.key).sort()).toEqual([
      "flows",
      "module-plugins",
      "module-server",
      "overview",
    ]);
    expect(byKey(after, "flows").revision).toBe(
      byKey(before, "flows").revision + 1,
    );
    expect(byKey(after, "module-plugins").provenance).toMatchObject({
      cites: ["plugins/"],
      commit: NEXT_COMMIT,
    });
    for (const key of ["overview", "module-server"])
      expect(byKey(after, key).revision).toBe(byKey(before, key).revision);
  });

  test("nothing affected finishes without a model call", async () => {
    const runner = makeRunner();
    const { project, book } = await generated(runner);
    const before = await pagesOf(book.id);
    const roundsBefore = rounds.length;
    // src/ is covered by the flows page (src/a.ts), but no page cites src/b.ts.
    const job = await sync(runner, project, ["src/b.ts"]);
    expect(job).toMatchObject({ status: "done", round: 0 });
    expect(rounds.length).toBe(roundsBefore);
    expect((await wiki.notebookFor(person, project.id))?.book).toMatchObject({
      state: "ready",
      commit: NEXT_COMMIT,
    });
    const after = await pagesOf(book.id);
    for (const page of before) {
      expect(byKey(after, page.key ?? "").revision).toBe(page.revision);
      expect(byKey(after, page.key ?? "").provenance.stale).toBe(false);
    }
  });

  test("changing an uncited root file does not trigger planning", async () => {
    const runner = makeRunner();
    const { project } = await generated(runner);
    const roundsBefore = rounds.length;
    const job = await sync(runner, project, ["package.json"]);
    expect(job).toMatchObject({ status: "done", round: 0 });
    expect(rounds.length).toBe(roundsBefore);
    expect((await wiki.notebookFor(person, project.id))?.book.commit).toBe(
      NEXT_COMMIT,
    );
  });

  test("local folder update replans without stale marks", async () => {
    const runner = makeRunner();
    const local = await projects.create(person, {
      deviceId: deviceRowId,
      scope: "public",
      agentId: null,
      name: "合同",
      description: "",
      source: { kind: "local", rootRef: docsRef, writable: false },
    });
    const { book } = await generated(runner, local);
    const roundsBefore = rounds.length;
    await runner.start(person, local.id, bot);
    await runner.idle();
    const job = await jobs.latest(person, book.id);
    expect(job).toMatchObject({
      kind: "update",
      changedPaths: null,
      status: "done",
    });
    // A planning round over the whole book, its pages in front of the Bot.
    const planning = rounds[roundsBefore] ?? "";
    expect(planning).toContain(PLANNING);
    expect(planning).toContain('"key":"overview"');
    for (const page of await pagesOf(book.id))
      expect(page.provenance).toMatchObject({ stale: false, staleFiles: [] });
  });
});
