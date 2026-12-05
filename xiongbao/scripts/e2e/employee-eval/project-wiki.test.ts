import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkProjectWiki, wikiGoldFiles } from "./check-project-wiki";
import { CHECKERS } from "./checkers";
import { materialize, projectTaskPrompt, selectTasks, taskPrompt } from "./lib";
import { pairEmployees } from "./pair-quota";
import {
  generateWiki,
  pairWikiDevice,
  useProject,
  WIKI_RUNNER_DATA_DIR,
  wikiRootDirFrom,
  wikiRunDir,
} from "./project-wiki-run";
import {
  combineRepeat,
  type EvalRecord,
  type EvalResults,
  wikiSaving,
  withWikiSaving,
} from "./records";
import { wikiVerdicts } from "./report";
import { cleanup, emptyDir, failed, write } from "./test-support";

afterAll(cleanup);

const GOLD = wikiGoldFiles();

test("the gold names three files that exist in the fixture", () => {
  expect(GOLD).toHaveLength(3);
  const dir = emptyDir();
  const landed = materialize("project-wiki", dir);
  expect(landed.length).toBeGreaterThanOrEqual(40);
  for (const path of GOLD) expect(landed).toContain(path);
  expect(landed).toContain("TASK.md");
});

test("checker passes only when all three files are named", () => {
  const all = emptyDir();
  write(all, "answer.md", GOLD.map((path) => `- ${path}`).join("\n"));
  expect(checkProjectWiki(all).passed).toBe(true);

  const two = emptyDir();
  write(two, "answer.md", GOLD.slice(0, 2).join("\n"));
  const outcome = checkProjectWiki(two);
  expect(outcome.passed).toBe(false);
  expect(failed(outcome)).toEqual([`答案点名了 ${GOLD[2]}`]);

  const decoy = emptyDir();
  write(decoy, "answer.md", "src/users/auth/authorize.ts");
  expect(checkProjectWiki(decoy).passed).toBe(false);

  const missing = emptyDir();
  expect(checkProjectWiki(missing).passed).toBe(false);
  expect(failed(checkProjectWiki(missing))).toContain("answer.md 存在");
  expect(CHECKERS["project-wiki"]).toBeFunction();
});

test("project-wiki runs only when named", () => {
  expect(selectTasks("all")).not.toContain("project-wiki");
  expect(selectTasks("project-wiki")).toEqual(["project-wiki"]);
});

function record(passed: boolean, toolCalls: number | null): EvalRecord {
  return {
    task: "project-wiki",
    title: "t",
    passed,
    wallMs: 1000,
    timedOut: false,
    steps: null,
    toolCalls,
    modelCalls: 1,
    tokens: null,
    silentStop: null,
    nudges: 0,
    tools: {},
    capabilities: {} as EvalRecord["capabilities"],
    checks: [],
  };
}

const saving = (without: EvalRecord, withWiki: EvalRecord) =>
  wikiSaving(combineRepeat(without, withWiki, "project-wiki"));

test("wikiSaving halves", () => {
  const halved = saving(record(true, 20), record(true, 9));
  expect(halved).toEqual({
    withoutWiki: 20,
    withWiki: 9,
    ratio: 0.45,
    passed: true,
  });
  expect(saving(record(true, 20), record(true, 10)).passed).toBe(true);
  expect(saving(record(true, 20), record(true, 11)).passed).toBe(false);
  expect(saving(record(true, 20), record(false, 5)).passed).toBe(false);
  expect(saving(record(false, 20), record(true, 5)).passed).toBe(false);
});

test("wikiSaving cannot compare without both counts", () => {
  expect(saving(record(true, null), record(true, 5))).toMatchObject({
    ratio: null,
    passed: false,
  });
  expect(saving(record(true, 0), record(true, 0)).passed).toBe(false);
});

test("generateWiki creates, runs, polls until ready and picks the project", async () => {
  const calls: string[] = [];
  let polls = 0;
  const outcome = await generateWiki({
    agentId: "a1",
    deviceId: "d1",
    rootRef: "fld_aaaaaaaaaaaaaaaaaaaaaa",
    pollMs: 0,
    sleep: async () => undefined,
    api: async (method, path) => {
      calls.push(`${method} ${path}`);
      if (path === "/api/projects")
        return { status: 201, body: { project: { id: "p1" } } };
      if (method === "POST") return { status: 202, body: { status: {} } };
      if (method === "GET") {
        polls += 1;
        return {
          status: 200,
          body: { status: { state: polls < 3 ? "running" : "ready" } },
        };
      }
      return { status: 200, body: {} };
    },
  });
  expect(outcome).toEqual({ projectId: "p1", state: "ready" });
  expect(calls[1]).toBe("POST /api/project-wiki/projects/p1/run");
  expect(calls.at(-1)).toBe("PUT /api/projects/current");
  expect(polls).toBe(3);
});

test("generateWiki reports a wiki that ends incomplete", async () => {
  await expect(
    generateWiki({
      agentId: "a1",
      deviceId: "d1",
      rootRef: "fld_aaaaaaaaaaaaaaaaaaaaaa",
      sleep: async () => undefined,
      api: async (method, path) =>
        path === "/api/projects"
          ? { status: 201, body: { project: { id: "p1" } } }
          : method === "POST"
            ? { status: 202, body: {} }
            : { status: 200, body: { status: { state: "incomplete" } } },
    }),
  ).rejects.toThrow("incomplete");
});

test("the prompt gives nothing away about the comparison", () => {
  for (const prompt of [
    taskPrompt("project-wiki", "eval/lookup-a"),
    projectTaskPrompt("project-wiki"),
  ]) {
    expect(prompt).toContain("插件授权查找");
    for (const word of ["说明书", "wiki", "对比", "project-wiki"])
      expect(prompt.toLowerCase()).not.toContain(word);
  }
  const task = readFileSync(
    join(import.meta.dir, "fixtures/project-wiki/TASK.md"),
    "utf8",
  );
  expect(task).not.toContain("说明书");
});

test("the with-wiki employee is its own group and is released with the pair", () => {
  const agents = new Map([
    ["project-wiki", "a1"],
    ["project-wiki-with-wiki", "a2"],
  ]);
  expect(pairEmployees("project-wiki", agents)).toEqual([
    { group: "project-wiki", agentId: "a1" },
    { group: "project-wiki-with-wiki", agentId: "a2" },
  ]);
});

test("generateWiki refuses a root reference the server would reject", async () => {
  await expect(
    generateWiki({
      agentId: "a1",
      deviceId: "d1",
      rootRef: "not-a-ref",
      api: async () => ({ status: 500, body: {} }),
    }),
  ).rejects.toThrow("题目目录的引用不对");
});

test("withWikiSaving puts the verdict on the record and the report prints it", () => {
  const combined = combineRepeat(
    record(true, 20),
    record(true, 9),
    "project-wiki",
  );
  const stored = withWikiSaving(combined);
  expect(stored.wikiSaving).toEqual({
    withoutWiki: 20,
    withWiki: 9,
    ratio: 0.45,
    passed: true,
  });
  expect(
    withWikiSaving({ ...combined, task: "code" }).wikiSaving,
  ).toBeUndefined();
  const results = { records: [stored] } as unknown as EvalResults;
  const [line] = wikiVerdicts([["熊宝", results]]);
  expect(line).toContain("20 次");
  expect(line).toContain("9 次");
  expect(line).toContain("45%");
  expect(line).toContain("两位不同的员工");
  expect(line).toContain("✅ 达标");
  const missed = withWikiSaving(
    combineRepeat(record(true, 20), record(true, 15), "project-wiki"),
  );
  expect(
    wikiVerdicts([
      ["熊宝", { records: [missed] } as unknown as EvalResults],
    ])[0],
  ).toContain("❌ 未达标");
});

test("both runs work in their run directory as the Bot's current project, and the prompt says so", () => {
  const prompt = projectTaskPrompt("project-wiki");
  expect(prompt).toContain("当前项目的根目录");
  expect(prompt).toContain("TASK.md");
  expect(prompt).not.toContain("lookup");
});

test("the run directories are known before the run", () => {
  expect(wikiRunDir({ index: 1, total: 1 }, "first")).toBe("lookup-a");
  expect(wikiRunDir({ index: 1, total: 1 }, "second")).toBe("lookup-b");
  expect(wikiRunDir({ index: 2, total: 3 }, "second")).toBe("lookup-p2-b");
  // The runner's own files sit beside them, never around them.
  expect(WIKI_RUNNER_DATA_DIR.startsWith("lookup")).toBe(false);
});

test("EVAL_WIKI_ROOT_DIR is required, absolute, and the task runs alone", () => {
  expect(
    wikiRootDirFrom({ EVAL_WIKI_ROOT_DIR: "/srv/eval-wiki/" }, [
      "project-wiki",
    ]),
  ).toEqual({ ok: true, dir: "/srv/eval-wiki" });
  expect(wikiRootDirFrom({}, ["project-wiki"])).toMatchObject({ ok: false });
  expect(
    wikiRootDirFrom({ EVAL_WIKI_ROOT_DIR: "eval-wiki" }, ["project-wiki"]),
  ).toMatchObject({ ok: false });
  expect(
    wikiRootDirFrom({ EVAL_WIKI_ROOT_DIR: "/srv/eval-wiki" }, [
      "code",
      "project-wiki",
    ]),
  ).toMatchObject({ ok: false });
});

test("EVAL_WIKI_ROOT_DIR stays out of the job's home and the checkout", () => {
  const outside = ["/home/runner", "/home/runner/work/xiongbao/xiongbao"];
  expect(
    wikiRootDirFrom(
      { EVAL_WIKI_ROOT_DIR: "/opt/xbeval/wiki" },
      ["project-wiki"],
      outside,
    ),
  ).toEqual({ ok: true, dir: "/opt/xbeval/wiki" });
  for (const dir of [
    "/home/runner/work/_temp/employee-eval-wiki",
    "/home/runner",
    "/home/runner/",
  ]) {
    const chosen = wikiRootDirFrom(
      { EVAL_WIKI_ROOT_DIR: dir },
      ["project-wiki"],
      outside,
    );
    expect(chosen).toMatchObject({ ok: false });
    expect(chosen.ok ? "" : chosen.reason).toContain("/home/runner");
  }
  // A sibling whose name only starts the same is outside.
  expect(
    wikiRootDirFrom(
      { EVAL_WIKI_ROOT_DIR: "/home/runner-wiki" },
      ["project-wiki"],
      outside,
    ),
  ).toMatchObject({ ok: true });
});

test("the first run gets its project too, with no wiki", async () => {
  const calls: Array<{ method: string; path: string; data?: unknown }> = [];
  const outcome = await useProject({
    agentId: "a1",
    deviceId: "d1",
    rootRef: "fld_aaaaaaaaaaaaaaaaaaaaaa",
    api: async (method, path, data) => {
      calls.push({ method, path, data });
      return path === "/api/projects"
        ? { status: 201, body: { project: { id: "p1" } } }
        : { status: 200, body: {} };
    },
  });
  expect(outcome).toEqual({ projectId: "p1" });
  expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
    "POST /api/projects",
    "PUT /api/projects/current",
  ]);
  // Nothing in what the Bot can see says what is being compared.
  expect(JSON.stringify(calls[0]?.data)).not.toContain("说明书");
  expect(calls[1]?.data).toEqual({
    deviceId: "d1",
    agentId: "a1",
    projectId: "p1",
  });
});

test("the device is paired with a fresh code and waited for until it reports the run directories", async () => {
  const started: string[] = [];
  let lists = 0;
  const outcome = await pairWikiDevice({
    refs: ["fld_aaaaaaaaaaaaaaaaaaaaaa", "fld_bbbbbbbbbbbbbbbbbbbbbb"],
    pollMs: 0,
    sleep: async () => undefined,
    startRunner: (code) => {
      started.push(code);
    },
    api: async (method, path) => {
      if (method === "POST" && path === "/api/devices/pair")
        return { status: 201, body: { code: "ABCD2345" } };
      lists += 1;
      const roots = [{ ref: "fld_aaaaaaaaaaaaaaaaaaaaaa", name: "lookup-a" }];
      if (lists >= 3)
        roots.push({ ref: "fld_bbbbbbbbbbbbbbbbbbbbbb", name: "lookup-b" });
      return {
        status: 200,
        body: {
          devices: [
            { id: "other", online: false, roots },
            { id: "row-1", online: lists >= 2, roots },
          ],
        },
      };
    },
  });
  expect(started).toEqual(["ABCD2345"]);
  expect(outcome).toEqual({ deviceId: "row-1" });
  expect(lists).toBe(3);
});

test("a device that never comes up stops the run with a reason", async () => {
  let clock = 0;
  await expect(
    pairWikiDevice({
      refs: ["fld_aaaaaaaaaaaaaaaaaaaaaa"],
      timeoutMs: 10,
      sleep: async () => {
        clock += 5;
      },
      now: () => clock,
      startRunner: () => undefined,
      api: async (method) =>
        method === "POST"
          ? { status: 201, body: { code: "ABCD2345" } }
          : { status: 200, body: { devices: [] } },
    }),
  ).rejects.toThrow("等设备上线超时");
});

test("a wiki that stops short says why", async () => {
  await expect(
    generateWiki({
      agentId: "a1",
      deviceId: "d1",
      rootRef: "fld_aaaaaaaaaaaaaaaaaaaaaa",
      sleep: async () => undefined,
      api: async (method, path) =>
        path === "/api/projects"
          ? { status: 201, body: { project: { id: "p1" } } }
          : method === "POST"
            ? { status: 202, body: {} }
            : {
                status: 200,
                body: { status: { state: "incomplete", note: "设备暂停了" } },
              },
    }),
  ).rejects.toThrow("设备暂停了");
});
