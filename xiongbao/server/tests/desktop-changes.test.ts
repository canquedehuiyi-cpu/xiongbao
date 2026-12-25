import { describe, expect, test } from "bun:test";
import type {
  DesktopElement,
  DesktopSnapshot,
  DesktopWindow,
} from "../../shared/desktop-control";
import type { ApprovalCandidate } from "../src/approvals/types";
import type { ComputerTransport } from "../src/computer/client";
import {
  DESKTOP_CHANGES_FIRST_READ,
  DESKTOP_CHANGES_MOSTLY_NEW,
  DESKTOP_CHANGES_NOT_LAST,
  DESKTOP_CHANGES_NOTE,
} from "../src/computer/desktop-gateway";
import {
  desktopSessionKey,
  desktopTaskOf,
  mintDesktopSessionToken,
} from "../src/computer/desktop-session";
import {
  createDesktopTreeCache,
  diffDesktopTrees,
} from "../src/computer/desktop-state";
import { createComputerGateway } from "../src/computer/gateway";
import { createDeviceComputerProvider } from "../src/devices/selection";

/**
 * Reading a window again with `since` (the caller's last read of it): only the controls that changed,
 * were added or went away, and the refs of the rest carried over, so the model can go on naming them.
 */

const el = (
  snapshot: string,
  index: number,
  type: string,
  name: string,
  depth: number,
  more: Partial<DesktopElement> = {},
): DesktopElement => ({
  ref: `${snapshot}:${index}`,
  type,
  name,
  depth,
  ...more,
});

/** A form: a name box, an e-mail box, a checkbox, two OK buttons in two groups, and Save. */
const FORM_1 = [
  el("abc123-1", 0, "window", "表单", 0),
  el("abc123-1", 1, "textfield", "姓名", 1, { value: "" }),
  el("abc123-1", 2, "textfield", "邮箱", 1, { value: "" }),
  el("abc123-1", 3, "checkbox", "同意条款", 1),
  el("abc123-1", 4, "group", "甲", 1),
  el("abc123-1", 5, "button", "确定", 2),
  el("abc123-1", 6, "group", "乙", 1),
  el("abc123-1", 7, "button", "确定", 2),
  el("abc123-1", 8, "button", "保存", 1, { disabled: true }),
];

/** After typing the name: its value changed, Save became usable, and a hint line appeared. */
const FORM_2 = [
  el("abc123-2", 0, "window", "表单", 0),
  el("abc123-2", 1, "textfield", "姓名", 1, { value: "张三" }),
  el("abc123-2", 2, "text", "已自动保存草稿", 1),
  el("abc123-2", 3, "textfield", "邮箱", 1, { value: "" }),
  el("abc123-2", 4, "checkbox", "同意条款", 1),
  el("abc123-2", 5, "group", "甲", 1),
  el("abc123-2", 6, "button", "确定", 2),
  el("abc123-2", 7, "group", "乙", 1),
  el("abc123-2", 8, "button", "确定", 2),
  el("abc123-2", 9, "button", "保存", 1),
];

describe("diffDesktopTrees", () => {
  test("lists what changed with what it was, what is new, and carries the ref of every control as it was", () => {
    const diff = diffDesktopTrees(FORM_1, FORM_2);
    expect(diff.changed).toEqual([
      { ...FORM_2[1], was: { value: "" } } as never,
      { ...FORM_2[9], was: { disabled: true } } as never,
    ]);
    expect(diff.added).toEqual([FORM_2[2] as DesktopElement]);
    expect(diff.removed).toEqual([]);
    expect(diff.unchanged).toBe(7);
    // Same place, same control: the two OK buttons keep their own groups.
    expect(diff.carried.get("abc123-1:5")).toBe("abc123-2:6");
    expect(diff.carried.get("abc123-1:7")).toBe("abc123-2:8");
    expect(diff.carried.get("abc123-1:2")).toBe("abc123-2:3");
    // The name box and Save changed: listed with their new refs, the old ones not carried.
    expect(diff.carried.has("abc123-1:1")).toBeFalse();
    expect(diff.carried.has("abc123-1:8")).toBeFalse();
    expect(diff.carried.size).toBe(7);
  });

  test("rows told apart only by where they stand are never carried to another row", () => {
    // Three unnamed rows with a value each; A is deleted and D appended, so the count stays three.
    const row = (snapshot: string, at: number, value: string) => [
      el(snapshot, at, "item", "", 1, { value }),
      el(snapshot, at + 1, "button", "删除", 2),
    ];
    const before = [
      el("abc123-1", 0, "list", "待办", 0),
      ...row("abc123-1", 1, "A"),
      ...row("abc123-1", 3, "B"),
      ...row("abc123-1", 5, "C"),
    ];
    const after = [
      el("abc123-2", 0, "list", "待办", 0),
      ...row("abc123-2", 1, "B"),
      ...row("abc123-2", 3, "C"),
      ...row("abc123-2", 5, "D"),
    ];
    const diff = diffDesktopTrees(before, after);
    // No old row's ref (nor its Delete button's) reaches a new row.
    for (const old of ["1", "2", "3", "4", "5", "6"])
      expect(diff.carried.has(`abc123-1:${old}`)).toBeFalse();
    expect(diff.carried.get("abc123-1:0")).toBe("abc123-2:0");
    expect(diff.added).toHaveLength(6);
    expect(diff.removed).toHaveLength(6);
  });

  test("rows told apart by what is in them keep their own controls when the list moves", () => {
    const row = (snapshot: string, at: number, name: string) => [
      el(snapshot, at, "item", "", 1),
      el(snapshot, at + 1, "text", name, 2),
      el(snapshot, at + 2, "button", "删除", 2),
    ];
    const before = [
      el("abc123-1", 0, "list", "待办", 0),
      ...row("abc123-1", 1, "A"),
      ...row("abc123-1", 4, "B"),
      ...row("abc123-1", 7, "C"),
    ];
    const after = [
      el("abc123-2", 0, "list", "待办", 0),
      ...row("abc123-2", 1, "B"),
      ...row("abc123-2", 4, "C"),
      ...row("abc123-2", 7, "D"),
    ];
    const diff = diffDesktopTrees(before, after);
    // B's Delete button moved up a row and is still B's.
    expect(diff.carried.get("abc123-1:6")).toBe("abc123-2:3");
    expect(diff.carried.get("abc123-1:9")).toBe("abc123-2:6");
    // A's is gone: its ref goes nowhere.
    expect(diff.carried.has("abc123-1:3")).toBeFalse();
    expect(diff.added.map((e) => e.ref)).toEqual([
      "abc123-2:7",
      "abc123-2:8",
      "abc123-2:9",
    ]);
  });

  test("the only row of a list, deleted and replaced by another, is a different row", () => {
    const before = [
      el("abc123-1", 0, "list", "待办", 0),
      el("abc123-1", 1, "item", "", 1),
      el("abc123-1", 2, "text", "A", 2),
      el("abc123-1", 3, "button", "删除", 2),
    ];
    const after = [
      el("abc123-2", 0, "list", "待办", 0),
      el("abc123-2", 1, "item", "", 1),
      el("abc123-2", 2, "text", "B", 2),
      el("abc123-2", 3, "button", "删除", 2),
    ];
    const diff = diffDesktopTrees(before, after);
    expect(diff.carried.has("abc123-1:3")).toBeFalse();
    expect(diff.carried.get("abc123-1:0")).toBe("abc123-2:0");
  });

  test("a name the device sends cannot pass for another control's path", () => {
    const before = [
      el("abc123-1", 0, "pane", "Pane", 0),
      el("abc123-1", 1, "button", "OK", 1),
    ];
    const after = [
      el("abc123-2", 0, "button", "Pane\u0002button\u0001OK", 0),
      el("abc123-2", 1, "button", 'Pane"],["button","OK', 0),
    ];
    const diff = diffDesktopTrees(before, after);
    expect(diff.carried.size).toBe(0);
  });

  test("a place whose count changed is removed and added whole, never carried to another row", () => {
    const before = [
      el("abc123-1", 0, "list", "收件箱", 0),
      el("abc123-1", 1, "item", "未读邮件", 1),
      el("abc123-1", 2, "item", "未读邮件", 1),
    ];
    const after = [
      el("abc123-2", 0, "list", "收件箱", 0),
      el("abc123-2", 1, "item", "未读邮件", 1),
    ];
    const diff = diffDesktopTrees(before, after);
    expect(diff.added.map((e) => e.ref)).toEqual(["abc123-2:1"]);
    expect(diff.removed).toEqual([
      { type: "item", name: "未读邮件", depth: 1 },
      { type: "item", name: "未读邮件", depth: 1 },
    ]);
    expect(diff.carried.has("abc123-1:1")).toBeFalse();
    expect(diff.carried.has("abc123-1:2")).toBeFalse();
    expect(diff.carried.get("abc123-1:0")).toBe("abc123-2:0");
  });

  test("a control that moved to another parent is a different control", () => {
    const before = [
      el("abc123-1", 0, "group", "甲", 0),
      el("abc123-1", 1, "button", "删除", 1),
      el("abc123-1", 2, "group", "乙", 0),
    ];
    const after = [
      el("abc123-2", 0, "group", "甲", 0),
      el("abc123-2", 1, "group", "乙", 0),
      el("abc123-2", 2, "button", "删除", 1),
    ];
    const diff = diffDesktopTrees(before, after);
    expect(diff.carried.has("abc123-1:1")).toBeFalse();
    expect(diff.added.map((e) => e.ref)).toEqual(["abc123-2:2"]);
    expect(diff.removed).toEqual([{ type: "button", name: "删除", depth: 1 }]);
  });
});

describe("createDesktopTreeCache", () => {
  test("refs are carried along a chain of reads, and dropped once their control is gone", () => {
    const trees = createDesktopTreeCache();
    trees.remember(
      "k",
      "w",
      { snapshotId: "abc123-1", elements: FORM_1 },
      new Map(),
    );
    const first = diffDesktopTrees(FORM_1, FORM_2);
    trees.remember(
      "k",
      "w",
      { snapshotId: "abc123-2", elements: FORM_2 },
      first.carried,
    );
    expect(trees.carry("k", "abc123-1:7")).toBe("abc123-2:8");

    // The third read loses the second group: its OK button's ref is carried no further.
    const third = FORM_2.filter((_, i) => i !== 7 && i !== 8).map((e, i) => ({
      ...e,
      ref: `abc123-3:${i}`,
    }));
    const second = diffDesktopTrees(FORM_2, third);
    trees.remember(
      "k",
      "w",
      { snapshotId: "abc123-3", elements: third },
      second.carried,
    );
    expect(trees.carry("k", "abc123-1:7")).toBeUndefined();
    expect(trees.carry("k", "abc123-2:8")).toBeUndefined();
    // From the first read and from the second, the e-mail box is the third read's.
    expect(trees.carry("k", "abc123-1:2")).toBe("abc123-3:3");
    expect(trees.carry("k", "abc123-2:3")).toBe("abc123-3:3");
    // Save changed between the first read and the second: only the second's ref is carried.
    expect(trees.carry("k", "abc123-1:8")).toBeUndefined();
    expect(trees.carry("k", "abc123-2:9")).toBe("abc123-3:7");
    expect(trees.last("k", "w")?.snapshotId).toBe("abc123-3");
    // Another machine or Bot carries nothing.
    expect(trees.carry("other", "abc123-1:2")).toBeUndefined();
  });

  test("an old read is forgotten", () => {
    let clock = 0;
    const trees = createDesktopTreeCache({ now: () => clock, ttlMs: 1_000 });
    trees.remember(
      "k",
      "w",
      { snapshotId: "abc123-1", elements: FORM_1 },
      new Map(),
    );
    trees.remember(
      "k",
      "w",
      { snapshotId: "abc123-2", elements: FORM_2 },
      diffDesktopTrees(FORM_1, FORM_2).carried,
    );
    clock = 2_000;
    expect(trees.last("k", "w")).toBeUndefined();
    expect(trees.carry("k", "abc123-1:1")).toBeUndefined();
  });
});

/* --- through the gateway --- */

const OWNER = "owner";
const ACTOR = { id: OWNER };
const MACHINE = { tenantId: OWNER, deviceId: "dev-1" };
const FORM: DesktopWindow = {
  windowId: "a0123456789abcdef",
  title: "报名表",
  process: "forms",
  focused: true,
  minimized: false,
};

function harness(reads: DesktopElement[][]) {
  const posts: { path: string; payload: Record<string, unknown> }[] = [];
  const gated: ApprovalCandidate[] = [];
  const queue = [...reads];
  let current: DesktopElement[] = [];
  // A session of the task these calls belong to: none names a conversation.
  const token = mintDesktopSessionToken(
    desktopSessionKey(MACHINE, "bot", OWNER),
    desktopTaskOf(undefined),
  );
  const transport: ComputerTransport = {
    async post<T>(
      _address: string,
      _botId: string,
      path: string,
      payload: unknown,
    ): Promise<T> {
      const body = (payload ?? {}) as Record<string, unknown>;
      posts.push({ path, payload: body });
      if (path === "/desktop/windows") return { windows: [FORM] } as T;
      if (path === "/desktop/snapshot") {
        current = queue.length > 1 ? (queue.shift() ?? []) : (queue[0] ?? []);
        const snapshotId = current[0]?.ref.split(":")[0] ?? "abc123-9";
        return {
          snapshotId,
          window: FORM,
          truncated: false,
          elements: current,
        } satisfies DesktopSnapshot as T;
      }
      if (path === "/desktop/session_status")
        return { writable: true, platform: "macos", session: { token } } as T;
      // The device resolves a ref against its own latest read only.
      const ref = String(body.ref);
      if (!current.some((element) => element.ref === ref))
        throw new Error("stale ref");
      return {
        physical: false,
        durationMs: 5,
        delivery: "verified",
        window: {
          windowId: FORM.windowId,
          title: FORM.title,
          process: "forms",
        },
      } as T;
    },
    call: async () => {
      throw new Error("no GET expected");
    },
    navigate: async () => {
      throw new Error("no navigation expected");
    },
    download: async () => {
      throw new Error("no download expected");
    },
  };
  const replica = () =>
    createComputerGateway({
      provider: createDeviceComputerProvider(),
      auditStore: { insert: async () => {} },
      policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
      transport,
      resolveDevice: async () => MACHINE,
      approvalGate: async (candidate: ApprovalCandidate) => {
        gated.push(candidate);
        return undefined;
      },
    });
  return { gateway: replica(), replica, posts, gated };
}

describe("reading only what changed, through the gateway", () => {
  test("the first read is whole and says so; the next lists only the changes; a kept ref still clicks", async () => {
    const h = harness([FORM_1, FORM_2]);
    const first = await h.gateway.snapshotDesktop("bot", ACTOR, {
      windowId: FORM.windowId,
      since: "abc123-9",
    });
    expect(first.elements).toHaveLength(FORM_1.length);
    expect(first.changes).toEqual({
      since: null,
      note: DESKTOP_CHANGES_FIRST_READ,
    });

    const second = await h.gateway.snapshotDesktop("bot", ACTOR, {
      windowId: FORM.windowId,
      since: first.snapshotId,
    });
    expect(second.snapshotId).toBe("abc123-2");
    expect(second.elements.map((e) => e.ref)).toEqual([
      "abc123-2:1",
      "abc123-2:9",
      "abc123-2:2",
    ]);
    expect(second.changes).toEqual({
      since: "abc123-1",
      unchanged: 7,
      removed: [],
      note: DESKTOP_CHANGES_NOTE,
    });
    // What the window shows is still marked as outside content.
    expect(second.untrusted).toContain("changes");

    // The model names 乙's OK button by the first read's ref: the device gets the second read's.
    await h.gateway.clickDesktop("bot", ACTOR, { ref: "abc123-1:7" });
    const click = h.posts.filter((post) => post.path === "/desktop/click");
    expect(click.at(-1)?.payload.ref).toBe("abc123-2:8");
    // The floors judged the control the second read showed there.
    const asked = h.gated.find((c) => c.toolRef === "computer_desktop_click");
    expect(asked?.subject?.desktopWrite).toMatchObject({
      control: { type: "button", name: "确定" },
    });
  });

  test("without since the read is whole as before, and still carries refs for the next one", async () => {
    const h = harness([FORM_1, FORM_2]);
    await h.gateway.snapshotDesktop("bot", ACTOR, { windowId: FORM.windowId });
    const whole = await h.gateway.snapshotDesktop("bot", ACTOR, {
      windowId: FORM.windowId,
    });
    expect(whole.elements).toHaveLength(FORM_2.length);
    expect(whole.changes).toBeUndefined();
    await h.gateway.typeDesktop("bot", ACTOR, {
      ref: "abc123-1:2",
      text: "zhang@example.com",
      mode: "replace",
    });
    expect(
      h.posts.filter((post) => post.path === "/desktop/type").at(-1)?.payload
        .ref,
    ).toBe("abc123-2:3");
  });

  test("a mostly new window is answered whole", async () => {
    const other = Array.from({ length: 6 }, (_, i) =>
      el("abc123-2", i, "item", `新内容 ${i}`, 1),
    );
    const h = harness([FORM_1, other]);
    await h.gateway.snapshotDesktop("bot", ACTOR, { windowId: FORM.windowId });
    const next = await h.gateway.snapshotDesktop("bot", ACTOR, {
      windowId: FORM.windowId,
      since: "abc123-1",
    });
    expect(next.elements).toHaveLength(6);
    expect(next.changes).toEqual({
      since: "abc123-1",
      note: DESKTOP_CHANGES_MOSTLY_NEW,
    });
  });

  test("another replica carries nothing over: the old ref goes as it is, and the device refuses it", async () => {
    const h = harness([FORM_1, FORM_2]);
    await h.gateway.snapshotDesktop("bot", ACTOR, { windowId: FORM.windowId });
    await h.gateway.snapshotDesktop("bot", ACTOR, {
      windowId: FORM.windowId,
      since: "abc123-1",
    });
    const elsewhere = h.replica();
    await expect(
      elsewhere.clickDesktop("bot", ACTOR, { ref: "abc123-1:7" }),
    ).rejects.toThrow();
    expect(
      h.posts.filter((post) => post.path === "/desktop/click").at(-1)?.payload
        .ref,
    ).toBe("abc123-1:7");
  });

  test("a read under one control names it by a carried ref too, and is not kept as the whole window", async () => {
    const h = harness([FORM_1, FORM_2]);
    await h.gateway.snapshotDesktop("bot", ACTOR, { windowId: FORM.windowId });
    await h.gateway.snapshotDesktop("bot", ACTOR, { windowId: FORM.windowId });
    const under = await h.gateway.snapshotDesktop("bot", ACTOR, {
      windowId: FORM.windowId,
      from: "abc123-1:6",
      since: "abc123-2",
    });
    const asked = h.posts.filter((post) => post.path === "/desktop/snapshot");
    expect(asked.at(-1)?.payload.from).toBe("abc123-2:7");
    // A partial read is answered as it came, never as a list of changes.
    expect(under.changes).toBeUndefined();
  });

  test("a read someone else made in between is never taken for the caller's own: the whole window comes back", async () => {
    const third = FORM_2.map((e, i) => ({ ...e, ref: `abc123-3:${i}` }));
    const h = harness([FORM_1, FORM_2, third]);
    // This conversation reads the form; another one, for the same Bot, reads it after the name was typed.
    const mine = await h.gateway.snapshotDesktop("bot", ACTOR, {
      windowId: FORM.windowId,
    });
    await h.gateway.snapshotDesktop("bot", ACTOR, { windowId: FORM.windowId });
    const again = await h.gateway.snapshotDesktop("bot", ACTOR, {
      windowId: FORM.windowId,
      since: mine.snapshotId,
    });
    expect(again.elements).toHaveLength(third.length);
    expect(again.changes).toEqual({
      since: null,
      note: DESKTOP_CHANGES_NOT_LAST,
    });
  });
});
