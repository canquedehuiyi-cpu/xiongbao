import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HeadlessTool } from "@xiongbao/toolkit/headless-tools";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { and, eq, inArray } from "drizzle-orm";
import { heartbeatFrame } from "../../runner/src/index";
import { createRootRegistry } from "../../runner/src/roots";
import { PROJECT_WIKI_MAX_PAGES } from "../../shared/project-wiki";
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
import { configureConsentGate } from "../src/legal/gate";
import {
  createProjectWikiJobStore,
  queueUpdateOnSync,
} from "../src/project-wiki/jobs";
import type { ProjectWikiLimits } from "../src/project-wiki/limits";
import {
  createProjectWikiRunner,
  type ProjectWikiRunner,
  ROUND_OVER,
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

const PLUGINS: PageSpec = {
  key: "module-plugins",
  title: "插件",
  cites: ["plugins/"],
};
const PLUGINS_API: PageSpec = {
  key: "module-plugins-api",
  title: "插件接口",
  cites: ["plugins/api/"],
};

/** The plan tool's arguments for these pages. */
const planArgs = (pages: PageSpec[]) => ({
  pages: pages.map((page, index) => ({
    ...page,
    importance: Math.min(5, index + 1),
  })),
});

/** Each round that ran: its instruction. A round is one model call. */
const rounds: string[] = [];

/** The keys of the pages a writing round's instruction gives, in order. */
const keysIn = (instruction: string) =>
  [...instruction.matchAll(/"key":"([^"]+)"/g)].map(
    (match) => match[1] as string,
  );

type ToolCall = (
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

/**
 * A runner whose rounds call the wiki's tools directly: a planning round plans what `plan` answers
 * for its instruction (no pages: it does not call the plan tool at all); a writing round writes each
 * page it is given. `beforeRound` runs as each round starts, in the round, before the Bot does
 * anything. `planning`, when given, is the whole of a planning round instead.
 */
function makeRunner({
  plan = () => THREE,
  beforeRound = async () => undefined,
  planning,
  limits = {},
}: {
  plan?: (instruction: string) => PageSpec[];
  beforeRound?: () => Promise<void>;
  planning?: (call: ToolCall, instruction: string) => Promise<void>;
  limits?: Partial<ProjectWikiLimits>;
} = {}): ProjectWikiRunner {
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
    if (input.instruction.includes(PLANNING) && planning) {
      await planning(call, input.instruction);
      return { replyText: "规划好了。" };
    }
    if (input.instruction.includes(PLANNING)) {
      const pages = plan(input.instruction);
      if (pages.length === 0) return { replyText: "这些目录不用单独写页。" };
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
    limits,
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

  test("a reconnect before the owner agreed to the terms leaves the update queued, and the first one after runs it", async () => {
    const runner = makeRunner();
    const { project } = await generated(runner);
    const moved = await projects.recordSync(person, project.id, {
      rootRef: codeRef,
      commit: NEXT_COMMIT,
    });
    const queued = await queueUpdateOnSync(wiki, jobs)(person, moved, {
      fromCommit: COMMIT,
      toCommit: NEXT_COMMIT,
      changedPaths: ["src/a.ts"],
    });
    if (!queued) throw new Error("nothing queued");
    const roundsBefore = rounds.length;
    const reconnect = async () => {
      await runner.resume({ tenantId: person, deviceId: runnerId });
      await runner.idle();
      return await jobs.get(person, queued.id);
    };

    let agreed = false;
    configureConsentGate({
      version: `wiki-${suite}`,
      contentDigest: "",
      due: async (id) => id === person && !agreed,
    });
    try {
      expect(await reconnect()).toMatchObject({ status: "queued", round: 0 });
      expect(rounds.length).toBe(roundsBefore);

      agreed = true;
      expect(await reconnect()).toMatchObject({ status: "done" });
      expect(rounds.length).toBe(roundsBefore + 1);
    } finally {
      configureConsentGate(undefined);
    }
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
    const runner = makeRunner({
      beforeRound: async () => {
        const edit = race;
        race = undefined;
        await edit?.();
      },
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
    const runner = makeRunner({
      plan: (instruction) =>
        instruction.includes('"plugins"')
          ? [{ key: "module-plugins", title: "插件", cites: ["plugins/"] }]
          : THREE,
    });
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

  test("a new-directory round that plans nothing still rewrites the pages it carried", async () => {
    const runner = makeRunner({
      plan: (instruction) => (instruction.includes('"plugins"') ? [] : THREE),
    });
    const { project, book } = await generated(runner);
    const before = await pagesOf(book.id);
    const roundsBefore = rounds.length;
    const job = await sync(runner, project, ["plugins/x.ts", "src/a.ts"]);
    expect(job.status).toBe("done");
    const mine = rounds.slice(roundsBefore);
    expect(mine).toHaveLength(2);
    expect(mine[0]).toContain(PLANNING);
    expect(keysIn(mine[1] ?? "")).toEqual(["flows"]);
    const after = await pagesOf(book.id);
    expect(after.map((page) => page.key).sort()).toEqual([
      "flows",
      "module-server",
      "overview",
    ]);
    expect(byKey(after, "flows").revision).toBe(
      byKey(before, "flows").revision + 1,
    );
    expect((await wiki.notebookFor(person, project.id))?.book).toMatchObject({
      state: "ready",
      commit: NEXT_COMMIT,
    });
  });

  test("a new directory that gets no page, with nothing to rewrite, finishes the update", async () => {
    const runner = makeRunner({
      plan: (instruction) => (instruction.includes('"plugins"') ? [] : THREE),
    });
    const { project, book } = await generated(runner);
    const before = await pagesOf(book.id);
    const roundsBefore = rounds.length;
    const job = await sync(runner, project, ["plugins/x.ts"]);
    expect(job).toMatchObject({ status: "done", round: 1 });
    expect(rounds.length - roundsBefore).toBe(1);
    expect((await pagesOf(book.id)).map((page) => page.revision)).toEqual(
      before.map((page) => page.revision),
    );
    expect((await wiki.notebookFor(person, project.id))?.book).toMatchObject({
      state: "ready",
      commit: NEXT_COMMIT,
    });
  });

  test("a new-directory round that plans twice keeps the pages the update carried", async () => {
    const answers: unknown[] = [];
    const runner = makeRunner({
      planning: async (call, instruction) => {
        expect(instruction).toContain('"plugins"');
        answers.push(await call(PLAN_TOOL, planArgs([PLUGINS])));
        // The Bot thinks again before it writes anything: the update's own rewrite stays planned.
        answers.push(await call(PLAN_TOOL, planArgs([PLUGINS, PLUGINS_API])));
      },
    });
    const { project, book } = await generated(makeRunner());
    const before = await pagesOf(book.id);
    const roundsBefore = rounds.length;
    const job = await sync(runner, project, ["plugins/x.ts", "src/a.ts"]);
    expect(job.status).toBe("done");
    expect(job.plan?.pages.map((page) => page.key)).toEqual([
      "flows",
      "module-plugins",
      "module-plugins-api",
    ]);
    // Each answer counts the plan as it was saved, the carried page too.
    expect(answers).toEqual([
      {
        ok: true,
        message: "已记下 2 页的规划（含这次更新本来就要写的 1 页）",
      },
      {
        ok: true,
        message: "已记下 3 页的规划（含这次更新本来就要写的 1 页）",
      },
    ]);
    expect(keysIn(rounds.slice(roundsBefore)[1] ?? "")).toEqual([
      "flows",
      "module-plugins",
      "module-plugins-api",
    ]);
    expect(byKey(await pagesOf(book.id), "flows").revision).toBe(
      byKey(before, "flows").revision + 1,
    );
  });

  test("a carried page the full book refused is not planned again by a second plan", async () => {
    // The first generation gets to overview only: flows and module-server are left for the update.
    const project = await gitProject();
    const stopped = makeRunner({ limits: { pagesPerRound: 1, maxRounds: 2 } });
    await stopped.start(person, project.id, bot);
    await stopped.idle();
    const book = await wiki.notebookFor(person, project.id);
    if (!book) throw new Error("no book");
    expect((await pagesOf(book.id)).map((page) => page.key)).toEqual([
      "overview",
    ]);
    const extras: string[] = [];
    const answers: unknown[] = [];
    const runner = makeRunner({
      planning: async (call) => {
        answers.push(await call(PLAN_TOOL, planArgs([PLUGINS])));
        // The book fills up, so the carried module-server is refused as it is written and leaves.
        const room = PROJECT_WIKI_MAX_PAGES - (await pagesOf(book.id)).length;
        for (let index = 0; index < room; index += 1) {
          const written = await wiki.writePage(person, {
            notebookId: book.id,
            role: "wiki",
            key: `extra-${index}`,
            title: `另一页 ${index}`,
            body: "正文",
            summary: "摘要",
            cites: [`extra/${index}.md`],
            commit: COMMIT,
            importance: 5,
            agentId: bot,
          });
          if (written.kind === "written") extras.push(written.sourceId);
        }
        answers.push(
          await call(WRITE_TOOL, {
            key: "module-server",
            summary: "摘要",
            body: "正文",
          }),
        );
        // A person makes room for two again; the Bot plans once more, before any page is written.
        for (const sourceId of extras.slice(0, 2))
          await knowledge.removeSource(person, book.id, sourceId);
        answers.push(await call(PLAN_TOOL, planArgs([PLUGINS])));
      },
    });
    const job = await sync(runner, project, ["plugins/x.ts"]);
    expect(answers[1]).toMatchObject({ ok: false });
    expect(answers[2]).toEqual({
      ok: true,
      message: "已记下 2 页的规划（含这次更新本来就要写的 1 页）",
    });
    expect(job.status).toBe("done");
    expect(job.plan?.pages.map((page) => page.key)).toEqual([
      "flows",
      "module-plugins",
    ]);
    const keys = (await pagesOf(book.id)).map((page) => page.key);
    expect(keys).toContain("module-plugins");
    expect(keys).not.toContain("module-server");
    expect(keys).toHaveLength(PROJECT_WIKI_MAX_PAGES);
  });

  test("directories no round could read ask for no plan", async () => {
    const runner = makeRunner();
    const { project } = await generated(runner);
    const roundsBefore = rounds.length;
    const job = await sync(runner, project, [
      "node_modules/x/index.js",
      "dist/app.js",
      "vendor/lib.js",
      "assets/logo.png",
    ]);
    expect(job).toMatchObject({ status: "done", round: 0 });
    expect(rounds.length).toBe(roundsBefore);
  });

  test("a full book plans no new directory", async () => {
    const runner = makeRunner();
    const { project, book } = await generated(runner);
    for (
      let index = 0;
      index < PROJECT_WIKI_MAX_PAGES - THREE.length;
      index += 1
    )
      await wiki.writePage(person, {
        notebookId: book.id,
        role: "wiki",
        key: `extra-${index}`,
        title: `另一页 ${index}`,
        body: "正文",
        summary: "摘要",
        cites: [`extra/${index}.md`],
        commit: COMMIT,
        importance: 5,
        agentId: bot,
      });
    expect(await pagesOf(book.id)).toHaveLength(PROJECT_WIKI_MAX_PAGES);
    const roundsBefore = rounds.length;
    const job = await sync(runner, project, ["plugins/x.ts"]);
    expect(job).toMatchObject({ status: "done", round: 0 });
    expect(rounds.length).toBe(roundsBefore);
  });

  test("a sync update also writes the pages an unfinished book never got to", async () => {
    const stopped = makeRunner({ limits: { pagesPerRound: 1, maxRounds: 2 } });
    const project = await gitProject();
    await stopped.start(person, project.id, bot);
    await stopped.idle();
    const book = await wiki.notebookFor(person, project.id);
    if (!book) throw new Error("no book");
    expect(book.book.state).toBe("incomplete");
    expect((await pagesOf(book.id)).map((page) => page.key)).toEqual([
      "overview",
    ]);
    const roundsBefore = rounds.length;
    const overview = byKey(await pagesOf(book.id), "overview");
    // Only README.md changed: the update rewrites its page, then writes the two that were left.
    const job = await sync(makeRunner(), project, ["README.md"]);
    expect(job.status).toBe("done");
    expect(job.plan?.pages.map((page) => page.key)).toEqual([
      "overview",
      "flows",
      "module-server",
    ]);
    // No planning round: straight to writing.
    expect(
      rounds.slice(roundsBefore).some((text) => text.includes(PLANNING)),
    ).toBe(false);
    expect(rounds.slice(roundsBefore).flatMap(keysIn)).toEqual([
      "overview",
      "flows",
      "module-server",
    ]);
    expect(byKey(await pagesOf(book.id), "overview").revision).toBe(
      overview.revision + 1,
    );
    expect((await pagesOf(book.id)).map((page) => page.key).sort()).toEqual([
      "flows",
      "module-server",
      "overview",
    ]);
    expect((await wiki.notebookFor(person, project.id))?.book).toMatchObject({
      state: "ready",
      commit: NEXT_COMMIT,
    });
  });

  test("a page both changed and left by the last update is written once", async () => {
    const { project, book } = await generated(makeRunner());
    // The first update gets to one of its two pages, then stops.
    const first = await sync(
      makeRunner({ limits: { pagesPerRound: 1, maxRounds: 1 } }),
      project,
      ["src/a.ts", "server/a.ts"],
    );
    expect(first.status).toBe("incomplete");
    const left = first.plan?.pages.filter((page) => !page.written) ?? [];
    expect(left).toHaveLength(1);
    const key = left[0]?.key ?? "";
    const cited = THREE.find((page) => page.key === key)?.cites ?? [];
    const before = byKey(await pagesOf(book.id), key);
    const roundsBefore = rounds.length;
    const second = await sync(makeRunner(), project, cited);
    expect(second.status).toBe("done");
    expect(second.plan?.pages.map((page) => page.key)).toEqual([key]);
    expect(rounds.slice(roundsBefore).flatMap(keysIn)).toEqual([key]);
    expect(byKey(await pagesOf(book.id), key).revision).toBe(
      before.revision + 1,
    );
  });

  test("a person's save clears the page's stale mark", async () => {
    const runner = makeRunner();
    const { project, book } = await generated(runner);
    const flows = byKey(await pagesOf(book.id), "flows");
    await asPerson(() =>
      knowledge.updateSource(person, book.id, flows.sourceId, {
        revision: flows.revision,
        content: "人写的流程说明",
      }),
    );
    await sync(runner, project, ["src/a.ts"]);
    const marked = byKey(await pagesOf(book.id), "flows");
    expect(marked.provenance.stale).toBe(true);
    // The person checks the page against the code and saves it: their decision, the mark goes.
    await asPerson(() =>
      knowledge.updateSource(person, book.id, flows.sourceId, {
        revision: marked.revision,
        content: "人核对过的流程说明",
      }),
    );
    expect(byKey(await pagesOf(book.id), "flows").provenance).toMatchObject({
      editedByPerson: true,
      stale: false,
      staleFiles: [],
    });
  });

  test("planning a Git book again marks no page a person edited", async () => {
    const runner = makeRunner();
    const { project, book } = await generated(runner);
    const flows = byKey(await pagesOf(book.id), "flows");
    await asPerson(() =>
      knowledge.updateSource(person, book.id, flows.sourceId, {
        revision: flows.revision,
        content: "人写的流程说明",
      }),
    );
    // 「更新说明书」on a finished book plans it whole again, with no diff: the plan lists the person's page.
    await runner.start(person, project.id, bot);
    await runner.idle();
    const job = await jobs.latest(person, book.id);
    expect(job).toMatchObject({ kind: "update", status: "done" });
    expect(await contentOf(flows.sourceId)).toBe("人写的流程说明");
    expect(byKey(await pagesOf(book.id), "flows").provenance).toMatchObject({
      editedByPerson: true,
      stale: false,
      staleFiles: [],
    });
  });

  test("a local folder's person-edited page is never marked stale", async () => {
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
    const overview = byKey(await pagesOf(book.id), "overview");
    await asPerson(() =>
      knowledge.updateSource(person, book.id, overview.sourceId, {
        revision: overview.revision,
        content: "人写的总览",
      }),
    );
    await runner.start(person, local.id, bot);
    await runner.idle();
    expect(await jobs.latest(person, book.id)).toMatchObject({
      status: "done",
    });
    for (const page of await pagesOf(book.id))
      expect(page.provenance).toMatchObject({ stale: false, staleFiles: [] });
  });

  test("a page the last update left that a person then edited is neither carried nor marked", async () => {
    const { project, book } = await generated(makeRunner());
    const first = await sync(
      makeRunner({ limits: { pagesPerRound: 1, maxRounds: 1 } }),
      project,
      ["src/a.ts", "server/a.ts"],
    );
    expect(first.status).toBe("incomplete");
    const key = first.plan?.pages.find((page) => !page.written)?.key ?? "";
    const left = byKey(await pagesOf(book.id), key);
    await asPerson(() =>
      knowledge.updateSource(person, book.id, left.sourceId, {
        revision: left.revision,
        content: "人写的这一页",
      }),
    );
    // The next sync changes only README.md: nothing the person's page cites.
    const second = await sync(makeRunner(), project, ["README.md"]);
    expect(second.status).toBe("done");
    expect(second.plan?.pages.map((page) => page.key)).toEqual(["overview"]);
    expect(byKey(await pagesOf(book.id), key).provenance).toMatchObject({
      editedByPerson: true,
      stale: false,
      staleFiles: [],
    });
  });

  test("a plan past the 60-page cap is cut to fit, and the book gets to ready", async () => {
    const extra = (index: number): PageSpec => ({
      key: `new-${index}`,
      title: `新页 ${index}`,
      cites: [`new/${index}.md`],
    });
    const runner = makeRunner({
      plan: () => [...THREE, ...[1, 2, 3, 4, 5].map(extra)],
    });
    const { project, book } = await generated(makeRunner());
    for (
      let index = 0;
      index < PROJECT_WIKI_MAX_PAGES - THREE.length - 2;
      index += 1
    )
      await wiki.writePage(person, {
        notebookId: book.id,
        role: "wiki",
        key: `extra-${index}`,
        title: `另一页 ${index}`,
        body: "正文",
        summary: "摘要",
        cites: [`extra/${index}.md`],
        commit: COMMIT,
        importance: 5,
        agentId: bot,
      });
    expect(await pagesOf(book.id)).toHaveLength(PROJECT_WIKI_MAX_PAGES - 2);
    // 「更新说明书」plans the book again: its three pages and five new ones, with room for two.
    await runner.start(person, project.id, bot);
    await runner.idle();
    const job = await jobs.latest(person, book.id);
    expect(job).toMatchObject({ status: "done" });
    expect(job?.plan?.pages.map((page) => page.key)).toEqual([
      "overview",
      "flows",
      "module-server",
      "new-1",
      "new-2",
    ]);
    expect(await pagesOf(book.id)).toHaveLength(PROJECT_WIKI_MAX_PAGES);
    expect((await wiki.notebookFor(person, project.id))?.book.state).toBe(
      "ready",
    );
    // The next sync carries nothing over and asks the Bot for nothing.
    const roundsBefore = rounds.length;
    const next = await sync(runner, project, ["new/9.md"]);
    expect(next).toMatchObject({ status: "done", round: 0 });
    expect(rounds.length).toBe(roundsBefore);
  });

  test("a page the cap refuses as it is written leaves the plan", async () => {
    const project = await gitProject();
    const book = await wiki.ensureNotebook(person, project);
    // The planning round runs first; as the writing round starts, the book fills up to one short.
    let roundsSeen = 0;
    const runner = makeRunner({
      beforeRound: async () => {
        roundsSeen += 1;
        if (roundsSeen !== 2) return;
        for (let index = 0; index < PROJECT_WIKI_MAX_PAGES - 1; index += 1)
          await wiki.writePage(person, {
            notebookId: book.id,
            role: "wiki",
            key: `extra-${index}`,
            title: `另一页 ${index}`,
            body: "正文",
            summary: "摘要",
            cites: [`extra/${index}.md`],
            commit: COMMIT,
            importance: 5,
            agentId: bot,
          });
      },
    });
    await runner.start(person, project.id, bot);
    await runner.idle();
    const job = await jobs.latest(person, book.id);
    // The first page fit; the two the book had no room for are out of the plan, not left over.
    expect(job).toMatchObject({ status: "done" });
    expect(job?.plan?.pages.map((page) => page.key)).toEqual(["overview"]);
    expect((await wiki.notebookFor(person, project.id))?.book.state).toBe(
      "ready",
    );
    expect(await pagesOf(book.id)).toHaveLength(PROJECT_WIKI_MAX_PAGES);
    const roundsBefore = rounds.length;
    const next = await sync(makeRunner(), project, ["src/a.ts"]);
    expect(next).toMatchObject({ status: "done", round: 0 });
    expect(rounds.length).toBe(roundsBefore);
  });

  test("a secret in a planned page's title is scrubbed from the plan and the page", async () => {
    const token = `ghp_${"A1b2C3d4E5".repeat(3)}abcdef`;
    const runner = makeRunner({
      plan: () => [
        { key: "overview", title: `令牌 ${token}`, cites: ["README.md"] },
      ],
    });
    const project = await gitProject();
    await runner.start(person, project.id, bot);
    await runner.idle();
    const book = await wiki.notebookFor(person, project.id);
    if (!book) throw new Error("no book");
    const job = await jobs.latest(person, book.id);
    expect(job?.plan?.pages.map((page) => page.title)).toEqual([
      "此处省略疑似密钥",
    ]);
    expect(byKey(await pagesOf(book.id), "overview").title).toBe(
      "此处省略疑似密钥",
    );
  });

  test("a wiki tool call that comes after its round ended changes nothing", async () => {
    let held: HeadlessTool[] = [];
    const runner = makeRunner({
      beforeRound: async () => {
        held = [...(projectWikiTurnNow()?.tools ?? [])];
      },
    });
    const { project, book } = await generated(runner);
    const job = await sync(runner, project, ["src/a.ts"]);
    expect(job.status).toBe("done");
    const flows = byKey(await pagesOf(book.id), "flows");
    const late = (name: string, args: Record<string, unknown>) => {
      const tool = held.find((each) => each.definition.name === name);
      if (!tool) throw new Error(`no ${name}`);
      return tool.execute(args, {
        toolCallId: randomUUID(),
        signal: new AbortController().signal,
      });
    };
    expect(
      await late(WRITE_TOOL, { key: "flows", summary: "迟到", body: "迟到的" }),
    ).toEqual({ ok: false, error: ROUND_OVER });
    expect(
      await late(PLAN_TOOL, {
        pages: [{ key: "late", title: "迟到", cites: [], importance: 1 }],
      }),
    ).toEqual({ ok: false, error: ROUND_OVER });
    expect(byKey(await pagesOf(book.id), "flows").revision).toBe(
      flows.revision,
    );
    expect((await jobs.get(person, job.id))?.plan).toEqual(job.plan);
  });
});
