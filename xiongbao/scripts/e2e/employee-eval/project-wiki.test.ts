import { afterAll, expect, test } from "bun:test";
import { checkProjectWiki, wikiGoldFiles } from "./check-project-wiki";
import { CHECKERS } from "./checkers";
import { materialize, selectTasks } from "./lib";
import { generateWiki } from "./project-wiki-run";
import { combineRepeat, type EvalRecord, wikiSaving } from "./records";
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
    rootRef: "root-1",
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
      rootRef: "root-1",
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
