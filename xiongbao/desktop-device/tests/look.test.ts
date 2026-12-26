import { expect, test } from "bun:test";
import { createLook } from "../ui/look.js";

/** A shell that answers when it is told to. */
function slowShell() {
  const waiting: { settle: (answer: unknown) => void }[] = [];
  const { ask, afresh } = createLook(
    (command: string) =>
      new Promise((resolve, reject) => {
        waiting.push({
          settle: (answer) =>
            answer instanceof Error
              ? reject(answer)
              : resolve(`${command}: ${answer}`),
        });
      }),
  );
  const heard: string[] = [];
  const say = (command: string) =>
    void ask(command).then(
      (answer) => heard.push(String(answer)),
      (error) => heard.push(String(error)),
    );
  return { waiting, afresh, heard, say };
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
