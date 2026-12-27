import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLook, createSaying } from "../ui/look.js";

/** A shell that answers when it is told to. */
function slowShell() {
  const waiting: { settle: (answer: unknown) => void }[] = [];
  const heard: string[] = [];
  const { ask, read, change, afresh } = createLook(
    (command: string) =>
      new Promise((resolve, reject) => {
        waiting.push({
          settle: (answer) =>
            answer instanceof Error
              ? reject(answer)
              : resolve(`${command}: ${answer}`),
        });
      }),
    () => heard.push("read again"),
  );
  const say = (command: string, by = ask) =>
    void by(command).then(
      (answer) => heard.push(String(answer)),
      (error) => heard.push(String(error)),
    );
  return { waiting, afresh, heard, say, read, change };
}

test("an answer about the account before never arrives, nor what went wrong for it", async () => {
  const { waiting, afresh, heard, say } = slowShell();
  say("list_roots");
  say("remove_app");
  // Another account was connected, and the lists are read again.
  afresh();
  say("list_roots");
  waiting[0]?.settle("A 的账本");
  waiting[1]?.settle(new Error("A 的邮箱还在用"));
  waiting[2]?.settle("B 的账本");
  await Bun.sleep(5);
  expect(heard).toEqual(["list_roots: B 的账本"]);
});

test("everything arrives while the account stays the same", async () => {
  const { waiting, heard, say } = slowShell();
  say("list_roots");
  say("list_apps");
  waiting[1]?.settle(new Error("no"));
  waiting[0]?.settle("yes");
  await Bun.sleep(5);
  expect(heard.sort()).toEqual(["Error: no", "list_roots: yes"]);
});

test("a change that was answered too late is seen in the lists, not in its words", async () => {
  const { waiting, afresh, heard, say, change } = slowShell();
  say("enable_candidate", change);
  say("remove_root", change);
  afresh();
  waiting[0]?.settle("A 的邮箱已启用");
  waiting[1]?.settle(new Error("A 的合同没有移除"));
  await Bun.sleep(5);
  expect(heard).toEqual(["read again", "read again"]);
  say("set_app_enabled", change);
  waiting[2]?.settle("已停用");
  await Bun.sleep(5);
  expect(heard.slice(2)).toEqual(["set_app_enabled: 已停用"]);
});

test("a list that was asked for before a change was made is asked for again, not shown", async () => {
  const { waiting, heard, say, read, change } = slowShell();
  // Windows takes a second or two for a list, and a tenth of that to add a folder.
  say("list_roots", read);
  say("list_apps", read);
  say("add_root", change);
  waiting[2]?.settle("合同");
  await Bun.sleep(5);
  waiting[0]?.settle("还没有文件夹");
  waiting[1]?.settle(new Error("正在整理"));
  await Bun.sleep(5);
  expect(heard).toEqual(["add_root: 合同"]);
  waiting[3]?.settle("合同");
  waiting[4]?.settle("没有应用");
  await Bun.sleep(5);
  expect(heard.slice(1)).toEqual(["list_roots: 合同", "list_apps: 没有应用"]);
  expect(waiting).toHaveLength(5);
});

test("nor is it for a change that was refused: it may have been made all the same", async () => {
  const { waiting, heard, say, read, change } = slowShell();
  say("list_roots", read);
  say("add_root", change);
  waiting[1]?.settle(new Error("不能添加"));
  await Bun.sleep(5);
  waiting[0]?.settle("旧的");
  await Bun.sleep(5);
  waiting[2]?.settle("新的");
  await Bun.sleep(5);
  expect(heard).toEqual(["Error: 不能添加", "list_roots: 新的"]);
});

test("a list that is asked for again is not shown to another account either", async () => {
  const { waiting, afresh, heard, say, read, change } = slowShell();
  say("list_roots", read);
  say("add_root", change);
  waiting[1]?.settle("A 的合同");
  await Bun.sleep(5);
  waiting[0]?.settle("A 的旧列表");
  await Bun.sleep(5);
  afresh();
  waiting[2]?.settle("A 的合同");
  await Bun.sleep(5);
  expect(heard).toEqual(["add_root: A 的合同"]);
});

test("of two changes at once the one answered last may not know of the other, so the lists are read again", async () => {
  const { waiting, heard, say, change } = slowShell();
  say("remove_root", change);
  say("add_root", change);
  waiting[1]?.settle("合同和账本");
  await Bun.sleep(5);
  waiting[0]?.settle("什么都没有");
  await Bun.sleep(5);
  expect(heard).toEqual([
    "add_root: 合同和账本",
    "read again",
    "remove_root: 什么都没有",
  ]);
});

test("reading a list takes away only what reading it had said, not why something was refused", () => {
  const places: Record<string, string> = {};
  const writes: string[] = [];
  const { say, forget } = createSaying((place, text) => {
    writes.push(text);
    places[place] = text;
  });
  say("folder-error", "change", "不能添加这个文件夹。");
  say("folder-error", "read", "");
  expect(places["folder-error"]).toBe("不能添加这个文件夹。");
  say("folder-error", "read", "读不出列表。");
  expect(places["folder-error"]).toBe("不能添加这个文件夹。读不出列表。");
  say("app-error", "read", "读不出应用。");
  say("folder-error", "change", "");
  expect(places).toEqual({
    "folder-error": "读不出列表。",
    "app-error": "读不出应用。",
  });
  // The same thing in the way of both is said once.
  say("folder-error", "change", "读不出列表。");
  expect(places["folder-error"]).toBe("读不出列表。");
  say("folder-error", "change", "不能移除。");
  forget("folder-error");
  expect(places["folder-error"]).toBe("");
  say("folder-error", "read", "");
  expect(places["folder-error"]).toBe("");
  expect(writes).toContain("不能移除。读不出列表。");
});

test("the window asks about folders and apps in no other way", () => {
  const page = readFileSync(join(import.meta.dir, "../ui/main.js"), "utf8");
  for (const command of ["list_roots", "list_apps", "discover_apps"]) {
    expect(page).toContain(`shared.read("${command}")`);
    expect(page).not.toContain(` invoke("${command}")`);
  }
  // What is said where a list is also read goes through the one place that keeps the two apart.
  for (const place of ["folder-error", "app-error", "discover-status"])
    expect(page).not.toContain(`$("${place}").textContent`);
  for (const [name, by] of Object.entries({
    addFolder: "change",
    removeFolder: "change",
    addApp: "change",
    removeApp: "change",
    setAppEnabled: "change",
    toggleCandidate: "change",
    testApp: "ask",
  })) {
    const calls = page.split(`await ${name}(`).slice(1);
    expect(calls, name).toHaveLength(1);
    expect(/\bshared\.(\w+)/.exec(calls[0] ?? "")?.[1], name).toBe(by);
  }
  // Each time the window comes to show them, it starts afresh.
  expect(page).toMatch(/function readListsAfresh\(\) \{\s+shared\.afresh\(\);/);
});
