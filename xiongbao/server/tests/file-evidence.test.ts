import { describe, expect, test } from "bun:test";
import {
  checkWorkspaceFiles,
  type FileProbe,
  type FileReader,
  verifyWorkspaceFiles,
} from "../src/tasks/file-evidence";

const base = { tenantId: "t", agentId: "a" };

describe("verifyWorkspaceFiles", () => {
  test("missing vs empty; device seat unverified", async () => {
    const probe: FileProbe = async ({ path }) =>
      path === "a"
        ? { kind: "file", bytes: 5 }
        : path === "z"
          ? { kind: "file", bytes: 0 }
          : "absent";
    expect(
      (await verifyWorkspaceFiles({ ...base, paths: ["a", "z", "n"], probe }))
        .failures,
    ).toEqual([
      { path: "z", reason: "empty" },
      { path: "n", reason: "missing" },
    ]);
    expect(
      (
        await verifyWorkspaceFiles({
          ...base,
          paths: ["a"],
          probe: async () => null,
        })
      ).unverified,
    ).toEqual(["a"]);
  });

  test("a folder counts as existing even with size zero", async () => {
    const result = await verifyWorkspaceFiles({
      ...base,
      paths: ["site"],
      probe: async () => ({ kind: "folder", bytes: 0 }),
    });
    expect(result).toEqual({ failures: [], unverified: [] });
  });

  test("a probe that throws leaves the path unverified, not failed", async () => {
    const result = await verifyWorkspaceFiles({
      ...base,
      paths: ["a"],
      probe: async () => {
        throw new Error("computer asleep");
      },
    });
    expect(result).toEqual({ failures: [], unverified: ["a"] });
  });

  test("probes at most four at a time", async () => {
    let running = 0;
    let peak = 0;
    const probe: FileProbe = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return { kind: "file", bytes: 1 };
    };
    const paths = Array.from({ length: 12 }, (_, index) => `f${index}`);
    await verifyWorkspaceFiles({ ...base, paths, probe });
    expect(peak).toBe(4);
  });
});

describe("checkWorkspaceFiles: reading", () => {
  const csv = new TextEncoder().encode("省份,金额\n广东,1\n");
  const files = Array.from({ length: 8 }, (_, index) => `r/f${index}.csv`);
  const none = { summaries: [], skip: new Set<string>() };

  test("reads at most four files at a time", async () => {
    let running = 0;
    let peak = 0;
    const reader: FileReader = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      return csv;
    };
    const started = Date.now();
    const checked = await checkWorkspaceFiles({
      ...base,
      ...none,
      files,
      reader,
    });
    expect(checked.refusal).toBeUndefined();
    expect(peak).toBe(4);
    // Eight 20 ms reads four at a time, not one after another.
    expect(Date.now() - started).toBeLessThan(120);
  });

  test("a reader slower than the budget is stopped and its files are left unverified", async () => {
    const aborted: string[] = [];
    const reader: FileReader = ({ path, signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted.push(path);
          reject(signal.reason);
        });
      });
    const started = Date.now();
    const checked = await checkWorkspaceFiles({
      ...base,
      ...none,
      files: files.slice(0, 2),
      reader,
      budgetMs: 50,
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(aborted.sort()).toEqual(["r/f0.csv", "r/f1.csv"]);
    expect(checked.fileChecks).toEqual([
      {
        path: "r/f0.csv",
        check: "format",
        result: "unverified",
        why: "读文件超时，没有检查",
      },
      {
        path: "r/f1.csv",
        check: "format",
        result: "unverified",
        why: "读文件超时，没有检查",
      },
    ]);
  });

  test("a refusal stops the reads still running", async () => {
    const aborted: string[] = [];
    const reader: FileReader = ({ path, signal }) =>
      path === "r/f0.csv"
        ? Promise.resolve(new TextEncoder().encode("省份,金额\n广东\n"))
        : new Promise((_, reject) => {
            signal.addEventListener("abort", () => {
              aborted.push(path);
              reject(signal.reason);
            });
          });
    const checked = await checkWorkspaceFiles({
      ...base,
      ...none,
      files: files.slice(0, 3),
      reader,
    });
    expect(checked.refusal?.path).toBe("r/f0.csv");
    expect(aborted.sort()).toEqual(["r/f1.csv", "r/f2.csv"]);
  });
});
