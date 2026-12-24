/**
 * The window's 「设备端版本」 row (ui/update.js): what each updater state says and whether it offers a button.
 */
import { expect, test } from "bun:test";
import { describeUpdate, updateNow } from "../ui/update.js";

test("a build without an updater shows only its version", () => {
  expect(describeUpdate("0.2.21", { state: "off" })).toEqual({
    text: "0.2.21",
    tone: "",
    action: null,
  });
  expect(describeUpdate("0.2.21", undefined)).toEqual({
    text: "0.2.21",
    tone: "",
    action: null,
  });
});

test("idle and up to date offer a check", () => {
  expect(describeUpdate("0.2.21", { state: "idle" }).action).toBe("检查更新");
  expect(describeUpdate("0.2.21", { state: "upToDate" })).toEqual({
    text: "0.2.21 · 已是最新版本",
    tone: "ok",
    action: "检查更新",
  });
});

test("nothing to click while checking, downloading or installing", () => {
  for (const update of [
    { state: "checking" },
    { state: "downloading", version: "0.2.22" },
    { state: "installing", version: "0.2.22" },
  ]) {
    expect(describeUpdate("0.2.21", update).action).toBeNull();
  }
});

test("a ready update offers to install it, a failure offers a retry and says why", () => {
  expect(
    describeUpdate("0.2.21", { state: "ready", version: "0.2.22" }),
  ).toEqual({
    text: "0.2.21 · 新版本 0.2.22 已下载",
    tone: "wait",
    action: "安装 0.2.22 并重新打开",
  });
  expect(
    describeUpdate("0.2.21", {
      state: "failed",
      message: "无法从 GitHub 读取版本列表",
    }),
  ).toEqual({
    text: "0.2.21 · 无法从 GitHub 读取版本列表",
    tone: "bad",
    action: "重试",
  });
});

test("the button calls the shell's update_now", async () => {
  const calls: string[] = [];
  await updateNow(async (command: string) => {
    calls.push(command);
  });
  expect(calls).toEqual(["update_now"]);
});
