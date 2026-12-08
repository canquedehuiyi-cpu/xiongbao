import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { createRunnerExecutor } from "../../runner/src/execute";
import { createGit } from "../../runner/src/git";
import { createRootRegistry } from "../../runner/src/roots";
import {
  fixtureGit,
  gitHttpBackend,
} from "../../runner/tests/support/git-http";
import type { AppVariables } from "../src/auth/guards";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  projectWikiJobs,
  registeredDevices,
  users,
} from "../src/db/schema";
import { createDeviceChannel } from "../src/devices/channel";
import {
  createProjectWikiJobStore,
  type ProjectWikiJob,
  type ProjectWikiPlan,
  queueUpdateOnSync,
} from "../src/project-wiki/jobs";
import { createProjectWikiStore } from "../src/project-wiki/store";
import {
  createProjectRoutes,
  PROJECT_SYNC_ACTION,
  type ProjectDevices,
  type ProjectRouteHooks,
} from "../src/projects/routes";
import {
  createProjectStore,
  parseProjectInput,
  type Project,
  type SyncChange,
} from "../src/projects/store";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Project wiki, Task 3: a resync tells which files changed, and a project with a wiki book queues
 * one update for them.
 *
 * The real routes, device channel and runner executor, and the runner's real `git` against a bare
 * repository served on 127.0.0.1 by `git http-backend` (no network). The stored project's address
 * is an `https` one, because the server refuses anything else; the test's machine is pointed at the
 * loopback copy, the one thing the test changes in the frame. The job queue is real rows.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const projects = createProjectStore(database);
const wiki = createProjectWikiStore(database);
const jobs = createProjectWikiJobStore(database);
const suite = randomUUID().slice(0, 8);
const person = `pws-${suite}`;
const botX = `pws-${suite}-x`;
const botY = `pws-${suite}-y`;
const scratch = mkdtempSync(join(tmpdir(), "project-wiki-sync-"));
const asPerson = <T>(work: () => Promise<T>) => runAsTenant(person, work);
const LEASE = 30 * 60_000;

// --- a repository on 127.0.0.1 ---------------------------------------------------------------

const repos = join(scratch, "repos");
const work = join(scratch, "work");
let server: ReturnType<typeof Bun.serve> | undefined;
let repoUrl = "";

/** Commit `files` on `main` and push it; the new tip. */
function push(files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), text);
  }
  fixtureGit(["add", "."], work);
  fixtureGit(["commit", "-m", message], work);
  fixtureGit(["push", "origin", "main"], work);
  return fixtureGit(["rev-parse", "HEAD"], work);
}

// --- the person's machine, connected through the real device channel -------------------------

const channel = createDeviceChannel();
const runnerId = `${person}-runner`;
const target = { tenantId: person, deviceId: runnerId };
/** The sync frames the machine received, as the server sent them. */
const frames: Array<Record<string, unknown>> = [];
let deviceRowId = "";

function connect() {
  const dataDir = join(scratch, "machine", "data");
  const workspace = join(dataDir, "runner-workspace");
  mkdirSync(workspace, { recursive: true });
  const registry = createRootRegistry({ dataDir, privatePaths: [dataDir] });
  const execute = createRunnerExecutor(
    workspace,
    undefined,
    registry,
    createGit({ testOnlyLoopbackHttp: true }),
  );
  channel.attach(target, {
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame.type !== "action") return;
      if (frame.action === PROJECT_SYNC_ACTION) {
        frames.push({ ...frame.payload });
        // The stored https address, reached on this test's loopback copy.
        frame.payload = { ...frame.payload, url: repoUrl };
      }
      void execute(frame).then((outcome) =>
        channel.settle(target, { id: frame.id, ...outcome }),
      );
    },
  });
}

const realDevices: ProjectDevices = {
  isReachable: (at) => channel.isReachable(at),
  dispatch: (at, action, payload, timeoutMs) =>
    channel.dispatch(at, action, payload, timeoutMs),
};

const actor: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  context.set("actor", {
    id: person,
    email: `${person}@example.test`,
    role: "user",
  });
  await runAsTenant(person, () => next());
};

async function sync(
  projectId: string,
  hooks: ProjectRouteHooks,
  devices: ProjectDevices = realDevices,
) {
  const routes = createProjectRoutes(projects, actor, devices, hooks);
  const response = await routes.request(
    new Request(`http://xiongbao.test/${projectId}/sync`, { method: "POST" }),
  );
  const body = (await response.json()) as { project?: Project; error?: string };
  // The refusal sentence, when there is one, says why a sync failed.
  expect(body.error ?? "").toBe("");
  expect(response.status).toBe(200);
  return body.project as Project;
}

const commitOf = (project: Project) =>
  project.source.kind === "git" ? project.source.commit : null;

async function gitProject(name: string) {
  return projects.create(
    person,
    parseProjectInput({
      deviceId: deviceRowId,
      scope: "public",
      name,
      description: "",
      source: {
        kind: "git",
        url: `https://git.example.test/${name}.git`,
        branch: "main",
      },
    }),
  );
}

/** The jobs of a project, oldest first. */
const jobsOf = (projectId: string) =>
  asPerson(() =>
    database
      .select()
      .from(projectWikiJobs)
      .where(eq(projectWikiJobs.projectId, projectId))
      .orderBy(projectWikiJobs.createdAt),
  );

/** A book with a finished generate by `agentId`, as Task 5 leaves one. */
async function bookWithGenerate(project: Project, agentId: string) {
  const book = await wiki.ensureNotebook(person, project);
  const job = await jobs.enqueue(person, {
    notebookId: book.id,
    projectId: project.id,
    agentId,
    kind: "generate",
    fromCommit: null,
    toCommit: commitOf(project),
    changedPaths: null,
  });
  expect(await jobs.claim(person, job.id, LEASE)).toMatchObject({
    status: "running",
  });
  await jobs.update(person, job.id, { status: "done" });
  return book;
}

/** Make a job look idle for `ms`: its lease runs out. */
const idle = (jobId: string, ms: number) =>
  asPerson(() =>
    database
      .update(projectWikiJobs)
      .set({ updatedAt: new Date(Date.now() - ms) })
      .where(eq(projectWikiJobs.id, jobId)),
  );

beforeAll(async () => {
  mkdirSync(repos, { recursive: true });
  fixtureGit(["init", "--bare", "-b", "main", join(repos, "site.git")]);
  fixtureGit(["init", "-b", "main", work]);
  fixtureGit(["remote", "add", "origin", join(repos, "site.git")], work);
  push({ "README.md": "# 官网\n", "src/a.ts": "export const a = 1;\n" }, "一");
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: gitHttpBackend(repos),
  });
  repoUrl = `http://127.0.0.1:${server.port}/site.git`;

  await runAsTenant(person, () =>
    database
      .insert(users)
      .values({ id: person, email: `${person}@example.test`, name: person }),
  );
  await asPerson(async () => {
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
    const [row] = await database
      .insert(registeredDevices)
      .values({
        tenantId: person,
        deviceId: runnerId,
        name: "书房电脑",
        platform: "linux",
        tokenHash: randomUUID(),
        lastSeenAt: new Date(),
      })
      .returning({ id: registeredDevices.id });
    if (!row) throw new Error("no device row");
    deviceRowId = row.id;
  });
  connect();
});

afterAll(async () => {
  server?.stop(true);
  await asPerson(() =>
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

describe("a sync reports what changed", () => {
  test("sync sends the stored commit and hands the change to the hook", async () => {
    const project = await gitProject("hook");
    const seen: Array<{ projectId: string; change: SyncChange }> = [];
    const hooks: ProjectRouteHooks = {
      onSynced: async (personId, synced, change) => {
        expect(personId).toBe(person);
        seen.push({ projectId: synced.id, change });
      },
    };
    frames.length = 0;
    const first = await sync(project.id, hooks);
    const firstCommit = commitOf(first);
    if (!firstCommit) throw new Error("the first sync recorded no commit");
    expect(firstCommit).toMatch(/^[0-9a-f]{40}$/);
    // Never synced: nothing to compare with.
    expect(frames.at(-1)).toMatchObject({ fromCommit: null });
    expect(seen).toEqual([
      {
        projectId: project.id,
        change: { fromCommit: null, toCommit: firstCommit, changedPaths: null },
      },
    ]);

    const next = push({ "src/a.ts": "export const a = 2;\n" }, "改 a");
    const second = await sync(project.id, hooks);
    expect(commitOf(second)).toBe(next);
    expect(frames.at(-1)).toMatchObject({
      fromCommit: firstCommit,
      url: "https://git.example.test/hook.git",
      branch: "main",
    });
    expect(seen.at(-1)).toEqual({
      projectId: project.id,
      change: {
        fromCommit: firstCommit,
        toCommit: next,
        changedPaths: ["src/a.ts"],
      },
    });
  });

  /** A machine that answers a sync with `commit` and, if given, `changedPaths`. */
  const answering = (
    commit: string,
    changedPaths?: unknown,
  ): ProjectDevices => ({
    isReachable: () => true,
    dispatch: async <T>() =>
      ({
        rootRef: "fld_SSSSSSSSSSSSSSSSSSSSSS",
        commit,
        ...(changedPaths !== undefined ? { changedPaths } : {}),
      }) as T,
  });
  /** A distinct commit id for the `n`th answer. */
  const commitNo = (n: number) => n.toString(16).padStart(40, "0");

  /** Sync once through `devices`; the change the hook was handed. */
  async function changeOf(projectId: string, devices: ProjectDevices) {
    const seen: SyncChange[] = [];
    await sync(
      projectId,
      {
        onSynced: async (_personId, _project, change) => {
          seen.push(change);
        },
      },
      devices,
    );
    expect(seen).toHaveLength(1);
    return seen[0] as SyncChange;
  }

  test("a device answer with bad paths counts as unknown", async () => {
    const project = await gitProject("bad-paths");
    // A first sync, so every answer below is compared against a commit the server sent.
    expect(await changeOf(project.id, answering(commitNo(1)))).toEqual({
      fromCommit: null,
      toCommit: commitNo(1),
      changedPaths: null,
    });
    const answers: unknown[] = [
      ["/etc/passwd"],
      ["src/a.ts", "../x"],
      ["src/a.ts", "C:\\x"],
      "src/a.ts",
      [3],
      Array.from({ length: 5001 }, (_, at) => `f/${at}.ts`),
    ];
    let n = 1;
    for (const changedPaths of answers) {
      n += 1;
      expect(
        await changeOf(project.id, answering(commitNo(n), changedPaths)),
      ).toEqual({
        fromCommit: commitNo(n - 1),
        toCommit: commitNo(n),
        changedPaths: null,
      });
    }
    // The control: a whole list of repository paths passes through as it is.
    n += 1;
    expect(
      await changeOf(
        project.id,
        answering(commitNo(n), ["src/a.ts", "docs/b.md"]),
      ),
    ).toEqual({
      fromCommit: commitNo(n - 1),
      toCommit: commitNo(n),
      changedPaths: ["src/a.ts", "docs/b.md"],
    });
  });

  test("an unchanged commit is no change, whatever the machine said", async () => {
    const project = await gitProject("unchanged");
    await changeOf(project.id, answering(commitNo(7)));
    // An older runner says nothing about changed files; a re-cloned copy says null.
    for (const device of [
      answering(commitNo(7)),
      answering(commitNo(7), null),
      answering(commitNo(7), ["src/a.ts"]),
    ])
      expect(await changeOf(project.id, device)).toEqual({
        fromCommit: commitNo(7),
        toCommit: commitNo(7),
        changedPaths: [],
      });
  });

  test("a hook failure does not fail the sync", async () => {
    const project = await gitProject("hook-fails");
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      const synced = await sync(project.id, {
        onSynced: async () => {
          throw new Error("hook broke");
        },
      });
      expect(commitOf(synced)).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      console.error = original;
    }
    expect(JSON.stringify(errors)).toContain("project-synced-hook-failed");
  });
});

describe("a project with a wiki book queues one update", () => {
  // As index.ts wires it: the hook queues the update; what it queued is the runner's business.
  const queue = queueUpdateOnSync(wiki, jobs);
  const hooks: ProjectRouteHooks = {
    onSynced: async (personId, project, change) => {
      await queue(personId, project, change);
    },
  };

  test("sync of a project with a book queues one update", async () => {
    const project = await gitProject("queued");
    const cloned = await sync(project.id, hooks);
    const base = commitOf(cloned);
    // No book yet: nothing queued.
    expect(await jobsOf(project.id)).toEqual([]);

    const book = await bookWithGenerate(cloned, botX);
    push({ "src/a.ts": "export const a = 3;\n" }, "改 a");
    await sync(project.id, hooks);
    const tip = push({ "docs/b.md": "# b\n" }, "加 b");
    await sync(project.id, hooks);

    const queued = (await jobsOf(project.id)).filter(
      (job) => job.status === "queued",
    );
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      notebookId: book.id,
      agentId: botX,
      kind: "update",
      fromCommit: base,
      toCommit: tip,
    });
    expect([...(queued[0]?.changedPaths ?? [])].sort()).toEqual([
      "docs/b.md",
      "src/a.ts",
    ]);
    expect(await jobs.active(person, book.id)).toMatchObject({
      id: queued[0]?.id,
      status: "queued",
    });

    // A resync with nothing new adds nothing to it.
    await sync(project.id, hooks);
    expect(
      (await jobsOf(project.id)).filter((job) => job.status === "queued"),
    ).toEqual(queued);
  });

  test("a book with no job yet: sync queues nothing", async () => {
    const project = await gitProject("never-generated");
    const cloned = await sync(project.id, hooks);
    await wiki.ensureNotebook(person, cloned);
    push({ "src/c.ts": "export const c = 1;\n" }, "加 c");
    await sync(project.id, hooks);
    expect(await jobsOf(project.id)).toEqual([]);
  });
});

describe("the job queue", () => {
  /** A project and its book with no jobs, for one test's queue. */
  async function freshBook(name: string) {
    const project = await gitProject(name);
    const book = await wiki.ensureNotebook(person, project);
    const input = {
      notebookId: book.id,
      projectId: project.id,
      agentId: botX,
    };
    return { project, book, input };
  }
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const C = "c".repeat(40);
  const D = "d".repeat(40);
  const plan: ProjectWikiPlan = {
    pages: [
      {
        key: "overview",
        title: "总览",
        cites: ["README.md"],
        importance: 1,
        written: true,
        sourceId: randomUUID(),
        revision: 2,
        unread: [],
      },
    ],
  };

  test("enqueue merges into the queued job: paths united, earliest from, newest to, generate wins", async () => {
    const { book, input } = await freshBook("merge");
    const first = await jobs.enqueue(person, {
      ...input,
      kind: "update",
      fromCommit: A,
      toCommit: B,
      changedPaths: ["src/a.ts"],
    });
    const second = await jobs.enqueue(person, {
      ...input,
      agentId: botY,
      kind: "update",
      fromCommit: B,
      toCommit: C,
      changedPaths: ["src/a.ts", "docs/b.md"],
    });
    expect(second).toMatchObject({
      id: first.id,
      status: "queued",
      kind: "update",
      fromCommit: A,
      toCommit: C,
      changedPaths: ["src/a.ts", "docs/b.md"],
      agentId: botY,
    });
    // Stored as a JSON array, so SQL can read it as one.
    const [stored] = await asPerson(() =>
      database
        .select({
          type: sql<string>`jsonb_typeof(${projectWikiJobs.changedPaths})`,
        })
        .from(projectWikiJobs)
        .where(eq(projectWikiJobs.id, first.id)),
    );
    expect(stored?.type).toBe("array");
    const third = await jobs.enqueue(person, {
      ...input,
      kind: "generate",
      fromCommit: null,
      toCommit: D,
      changedPaths: null,
    });
    expect(third).toMatchObject({
      id: first.id,
      kind: "generate",
      fromCommit: A,
      toCommit: D,
      changedPaths: null,
    });
    // An update after a whole-book run stays whole: unknown stays unknown.
    expect(
      (
        await jobs.enqueue(person, {
          ...input,
          kind: "update",
          fromCommit: D,
          toCommit: D,
          changedPaths: ["src/z.ts"],
        })
      ).changedPaths,
    ).toBeNull();
    expect(await jobs.latest(person, book.id)).toMatchObject({ id: first.id });
  });

  test("enqueue refuses a book that is not the project's", async () => {
    const { input } = await freshBook("not-mine");
    const other = await freshBook("other-book");
    await expect(
      jobs.enqueue(person, {
        ...input,
        notebookId: other.book.id,
        kind: "update",
        fromCommit: null,
        toCommit: null,
        changedPaths: null,
      }),
    ).rejects.toThrow();
    // Another person cannot queue into this one's book, nor read its jobs.
    await expect(
      jobs.enqueue(`pws-${suite}-stranger`, {
        ...input,
        kind: "update",
        fromCommit: null,
        toCommit: null,
        changedPaths: null,
      }),
    ).rejects.toThrow();
  });

  test("claim starts a queued job once, and takes back a running one whose lease ran out", async () => {
    const { book, input } = await freshBook("claim");
    const job = await jobs.enqueue(person, {
      ...input,
      kind: "generate",
      fromCommit: null,
      toCommit: A,
      changedPaths: null,
    });
    const claimed = await jobs.claim(person, job.id, LEASE);
    expect(claimed).toMatchObject({ id: job.id, status: "running" });
    // Running and alive: not claimed again.
    expect(await jobs.claim(person, job.id, LEASE)).toBeNull();
    await idle(job.id, LEASE + 60_000);
    const back = await jobs.claim(person, job.id, LEASE);
    expect(back).toMatchObject({ id: job.id, status: "running" });
    expect(Date.parse(back?.updatedAt ?? "")).toBeGreaterThan(
      Date.now() - 60_000,
    );
    const updated = await jobs.update(person, job.id, {
      round: 1,
      plan,
      filesRead: 12,
      tokens: 3400,
    });
    expect(updated).toMatchObject({ round: 1, plan, filesRead: 12 });
    await jobs.update(person, job.id, { status: "done", note: "写完了" });
    // A finished job is never claimed.
    expect(await jobs.claim(person, job.id, LEASE)).toBeNull();
    expect(await jobs.active(person, book.id)).toBeNull();
    expect(await jobs.latest(person, book.id)).toMatchObject({
      id: job.id,
      status: "done",
      note: "写完了",
      tokens: 3400,
    });
  });

  test("claim refuses while the same book has a live running job", async () => {
    const { book, input } = await freshBook("one-running");
    const running = await jobs.enqueue(person, {
      ...input,
      kind: "generate",
      fromCommit: null,
      toCommit: A,
      changedPaths: null,
    });
    await jobs.claim(person, running.id, LEASE);
    const queued = await jobs.enqueue(person, {
      ...input,
      kind: "update",
      fromCommit: A,
      toCommit: B,
      changedPaths: ["src/a.ts"],
    });
    expect(queued.id).not.toBe(running.id);
    expect(await jobs.claim(person, queued.id, LEASE)).toBeNull();
    expect(await jobs.active(person, book.id)).toMatchObject({
      id: running.id,
      status: "running",
    });
    expect(await jobs.queuedFor(person, [input.projectId])).toEqual([
      expect.objectContaining({ id: queued.id }),
    ]);

    // Once the running one's lease ran out, the queued one may start: the abandoned one is folded
    // into it (its plan and progress kept), never two running at once.
    await jobs.update(person, running.id, { round: 2, plan, filesRead: 30 });
    await idle(running.id, LEASE + 60_000);
    const started = await jobs.claim(person, queued.id, LEASE);
    expect(started).toMatchObject({
      id: queued.id,
      status: "running",
      kind: "generate",
      fromCommit: null,
      toCommit: B,
      changedPaths: null,
      plan,
      round: 2,
      filesRead: 30,
    });
    const rows = await jobsOf(input.projectId);
    expect(rows.find((row) => row.id === running.id)).toMatchObject({
      status: "incomplete",
    });
  });

  test("parking a running job merges into an existing queued job", async () => {
    const { book, input } = await freshBook("park");
    const running = await jobs.enqueue(person, {
      ...input,
      kind: "update",
      fromCommit: A,
      toCommit: B,
      changedPaths: ["src/a.ts"],
    });
    await jobs.claim(person, running.id, LEASE);
    await jobs.update(person, running.id, { round: 1, plan, filesRead: 5 });
    const queued = await jobs.enqueue(person, {
      ...input,
      agentId: botY,
      kind: "update",
      fromCommit: B,
      toCommit: C,
      changedPaths: ["docs/b.md"],
    });
    const parked = await jobs.park(person, running.id, {
      waitingForDevice: true,
      tokens: 999,
    });
    expect(parked).toMatchObject({
      id: queued.id,
      status: "queued",
      agentId: botY,
      kind: "update",
      fromCommit: A,
      toCommit: C,
      plan,
      round: 1,
      filesRead: 5,
      tokens: 999,
      waitingForDevice: true,
    });
    expect([...(parked.changedPaths ?? [])].sort()).toEqual([
      "docs/b.md",
      "src/a.ts",
    ]);
    const rows = await jobsOf(input.projectId);
    expect(rows.find((row) => row.id === running.id)).toMatchObject({
      status: "incomplete",
    });
    expect(rows.filter((row) => row.status === "queued")).toHaveLength(1);
    expect(rows.filter((row) => row.status === "running")).toHaveLength(0);
    expect(await jobs.active(person, book.id)).toMatchObject({
      id: queued.id,
    });
  });

  test("parking with nothing queued puts the running job back in the queue as it is", async () => {
    const { input } = await freshBook("park-alone");
    const job = await jobs.enqueue(person, {
      ...input,
      kind: "generate",
      fromCommit: null,
      toCommit: A,
      changedPaths: null,
    });
    await jobs.claim(person, job.id, LEASE);
    await jobs.update(person, job.id, { round: 1, plan });
    const parked: ProjectWikiJob = await jobs.park(person, job.id, {
      waitingForDevice: true,
    });
    expect(parked).toMatchObject({
      id: job.id,
      status: "queued",
      round: 1,
      plan,
      waitingForDevice: true,
    });
    // Only a running job is parked.
    await expect(jobs.park(person, job.id, {})).rejects.toThrow();
    // And claimed again from the queue.
    expect(await jobs.claim(person, job.id, LEASE)).toMatchObject({
      status: "running",
      round: 1,
    });
  });

  test("a stale chain cannot touch a job that was folded into another", async () => {
    const { input } = await freshBook("folded");
    const running = await jobs.enqueue(person, {
      ...input,
      kind: "generate",
      fromCommit: null,
      toCommit: A,
      changedPaths: null,
    });
    await jobs.claim(person, running.id, LEASE);
    await jobs.enqueue(person, {
      ...input,
      kind: "update",
      fromCommit: A,
      toCommit: B,
      changedPaths: ["src/a.ts"],
    });
    // Parked by one chain, the running job is folded into the queued one and ends incomplete.
    const kept = await jobs.park(person, running.id, {
      waitingForDevice: true,
    });
    // A chain still holding the old job can neither finish it nor count progress on it.
    expect(
      await jobs.update(person, running.id, { status: "done" }),
    ).toBeNull();
    expect(await jobs.update(person, running.id, { round: 9 })).toBeNull();
    const rows = await jobsOf(input.projectId);
    expect(rows.find((row) => row.id === running.id)).toMatchObject({
      status: "incomplete",
    });
    expect(rows.find((row) => row.id === kept.id)).toMatchObject({
      status: "queued",
      round: 0,
    });
  });

  test("a job's row is the owner's alone", async () => {
    const { input } = await freshBook("rls");
    const job = await jobs.enqueue(person, {
      ...input,
      kind: "update",
      fromCommit: null,
      toCommit: null,
      changedPaths: null,
    });
    const stranger = `pws-${suite}-other`;
    const seen = await runAsTenant(stranger, () =>
      database
        .select({ id: projectWikiJobs.id })
        .from(projectWikiJobs)
        .where(eq(projectWikiJobs.id, job.id)),
    );
    expect(seen).toEqual([]);
    await expect(jobs.claim(stranger, job.id, LEASE)).resolves.toBeNull();
  });
});
