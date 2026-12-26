import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLook } from "../ui/look.js";

/** A shell that answers when it is told to. */
function slowShell() {
  const waiting: { settle: (answer: unknown) => void }[] = [];
  const heard: string[] = [];
  const { ask, change, afresh } = createLook(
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
  return { waiting, afresh, heard, say, change };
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

test("the window asks about folders and apps in no other way", () => {
  const page = readFileSync(join(import.meta.dir, "../ui/main.js"), "utf8");
  for (const command of ["list_roots", "list_apps", "discover_apps"]) {
    expect(page).toContain(`shared.ask("${command}")`);
    expect(page).not.toContain(` invoke("${command}")`);
  }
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
  expect(page).toMatch(/function readShared\(\) \{\s+shared\.afresh\(\);/);
});
