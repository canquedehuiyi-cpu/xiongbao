import { describe, expect, test } from "bun:test";
import { wordsOnly } from "../src/tasks/answer-only";
import { mergeDeliverables } from "../src/tasks/delivery";

test("交过一段话的卡后来真的交了东西：「只答了一段话，还没有做完」不再跟着", () => {
  const words = wordsOnly([]);
  const file = {
    kind: "deliverable" as const,
    workspaceFiles: ["reports/订单.xlsx"],
    notes: ["12 行"],
  };
  expect(mergeDeliverables(words, file)).toEqual(file);
  // 别的记录照旧合在一起。
  expect(
    mergeDeliverables({ kind: "deliverable", notes: ["初稿"] }, file).notes,
  ).toEqual(["初稿", "12 行"]);
});

describe("mergeDeliverables: unverifiedFiles", () => {
  test("a later hand-in that checked the path takes it off the unverified list", () => {
    const merged = mergeDeliverables(
      {
        kind: "deliverable",
        workspaceFiles: ["a.md", "b.md"],
        unverifiedFiles: ["a.md", "b.md"],
      },
      { kind: "deliverable", workspaceFiles: ["a.md"] },
    );
    expect(merged.workspaceFiles).toEqual(["a.md", "b.md"]);
    expect(merged.unverifiedFiles).toEqual(["b.md"]);
  });

  test("a path the later hand-in could not check stays unverified", () => {
    const merged = mergeDeliverables(
      { kind: "deliverable", workspaceFiles: ["a.md"] },
      {
        kind: "deliverable",
        workspaceFiles: ["a.md"],
        unverifiedFiles: ["a.md"],
      },
    );
    expect(merged.unverifiedFiles).toEqual(["a.md"]);
  });

  test("every unverified path is still one of the workspace files", () => {
    const merged = mergeDeliverables(
      {
        kind: "deliverable",
        workspaceFiles: ["a.md"],
        unverifiedFiles: ["a.md", "ghost.md"],
      },
      {
        kind: "deliverable",
        workspaceFiles: ["c.md"],
        unverifiedFiles: ["c.md"],
      },
    );
    expect(merged.workspaceFiles).toEqual(["a.md", "c.md"]);
    expect(merged.unverifiedFiles).toEqual(["a.md", "c.md"]);
    for (const path of merged.unverifiedFiles ?? [])
      expect(merged.workspaceFiles).toContain(path);
  });

  test("nothing unverified leaves the field off", () => {
    const merged = mergeDeliverables(undefined, {
      kind: "deliverable",
      workspaceFiles: ["a.md"],
    });
    expect(merged.unverifiedFiles).toBeUndefined();
  });
});

describe("mergeDeliverables: seat", () => {
  test("the seat a hand-in was taken on is kept, and a later hand-in's replaces it", () => {
    const first = mergeDeliverables(undefined, {
      kind: "deliverable",
      workspaceFiles: ["a.md"],
      seat: "person:p1",
    });
    expect(first.seat).toBe("person:p1");
    // A later words-only hand-in names no computer: the card keeps the one it had.
    const words = mergeDeliverables(first, {
      kind: "deliverable",
      notes: ["结论"],
    });
    expect(words.seat).toBe("person:p1");
    const moved = mergeDeliverables(words, {
      kind: "deliverable",
      workspaceFiles: ["b.md"],
      seat: "bot:b1",
    });
    expect(moved.seat).toBe("bot:b1");
  });

  test("no seat anywhere leaves the field off", () => {
    expect(
      mergeDeliverables(undefined, { kind: "deliverable", notes: ["x"] }).seat,
    ).toBeUndefined();
  });
});

describe("mergeDeliverables: reruns", () => {
  test("each re-run check is kept once, as the latest hand-in that named it found it", () => {
    const first = mergeDeliverables(undefined, {
      kind: "deliverable",
      notes: ["结论"],
      reruns: [
        { command: "bun test", result: "mismatch", why: "退出码从 0 变成了 1" },
        { command: "wc -l a.csv", result: "passed" },
      ],
    });
    const again = mergeDeliverables(first, {
      kind: "deliverable",
      notes: ["补充"],
      reruns: [{ command: "bun test", result: "passed" }],
    });
    expect(again.reruns).toEqual([
      { command: "bun test", result: "passed" },
      { command: "wc -l a.csv", result: "passed" },
    ]);
    expect(
      mergeDeliverables(undefined, { kind: "deliverable", notes: ["x"] })
        .reruns,
    ).toBeUndefined();
  });
});

describe("mergeDeliverables: fileChecks", () => {
  test("fileChecks keep the latest per path and check", () => {
    const first = mergeDeliverables(undefined, {
      kind: "deliverable",
      workspaceFiles: ["reports/a.csv"],
      fileChecks: [
        {
          path: "reports/a.csv",
          check: "recompute",
          result: "mismatch",
          why: "广东：金额 交的是 130.50，按来源算是 130.00（2 笔）",
        },
        { path: "reports/a.csv", check: "format", result: "passed" },
      ],
    });
    const again = mergeDeliverables(first, {
      kind: "deliverable",
      workspaceFiles: ["reports/a.csv"],
      fileChecks: [
        { path: "reports/a.csv", check: "recompute", result: "passed" },
      ],
    });
    // The file was handed in again: only what this hand-in found about it stands.
    expect(again.fileChecks).toEqual([
      { path: "reports/a.csv", check: "recompute", result: "passed" },
    ]);
    expect(
      mergeDeliverables(undefined, { kind: "deliverable", notes: ["x"] })
        .fileChecks,
    ).toBeUndefined();
  });

  test("a file handed in again drops what earlier hand-ins said of it, even when this one says nothing", () => {
    const held = mergeDeliverables(undefined, {
      kind: "deliverable",
      workspaceFiles: ["reports/s.csv", "reports/other.csv"],
      fileChecks: [
        {
          path: "reports/s.csv",
          check: "recompute",
          result: "mismatch",
          why: "广东：金额 交的是 130.50，按来源算是 130.00（2 笔）",
        },
        {
          path: "reports/s.csv",
          check: "format",
          result: "unverified",
          why: "读不到文件内容",
        },
        { path: "reports/other.csv", check: "recompute", result: "passed" },
      ],
    });
    // Clean format and no recompute declared this time: no line for s.csv at all.
    const again = mergeDeliverables(held, {
      kind: "deliverable",
      workspaceFiles: ["reports/s.csv"],
    });
    expect(again.fileChecks).toEqual([
      { path: "reports/other.csv", check: "recompute", result: "passed" },
    ]);
  });
});

/*
 * 每次交付记下的那一版（`keptFiles`）：重新交过的路径只认这次的。旧的那一版留在第一次交付的流水里，
 * 合并时还带着它，任务页就会把新交的文件指到上一版去。
 */
describe("mergeDeliverables: keptFiles", () => {
  const kept = (path: string, mark: string, id?: string) => ({
    path,
    sha256: mark.repeat(64),
    ...(id ? { id } : {}),
  });

  test("a file handed in again is the new version; an untouched one keeps its own", () => {
    const merged = mergeDeliverables(
      {
        kind: "deliverable",
        workspaceFiles: ["a.md", "b.md"],
        keptFiles: [kept("a.md", "1", "old-a"), kept("b.md", "2", "old-b")],
      },
      {
        kind: "deliverable",
        workspaceFiles: ["a.md"],
        keptFiles: [kept("a.md", "3", "new-a")],
      },
    );
    expect(merged.keptFiles).toEqual([
      kept("b.md", "2", "old-b"),
      kept("a.md", "3", "new-a"),
    ]);
  });

  test("a file handed in again with nothing kept this time does not fall back to the earlier version", () => {
    const merged = mergeDeliverables(
      {
        kind: "deliverable",
        workspaceFiles: ["a.md"],
        keptFiles: [kept("a.md", "1", "old-a")],
      },
      { kind: "deliverable", workspaceFiles: ["a.md"] },
    );
    expect(merged.keptFiles).toBeUndefined();
  });
});
