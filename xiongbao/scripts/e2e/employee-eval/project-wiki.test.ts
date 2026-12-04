import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkProjectWiki, wikiGoldFiles } from "./check-project-wiki";
import { CHECKERS } from "./checkers";
import { materialize, selectTasks, taskPrompt } from "./lib";
import { pairEmployees } from "./pair-quota";
import { generateWiki } from "./project-wiki-run";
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
  for (const where of ["eval/lookup-a", "eval/lookup-b"]) {
    const prompt = taskPrompt("project-wiki", where);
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
  ).rejects.toThrow("EVAL_WIKI_ROOT_REF");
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
