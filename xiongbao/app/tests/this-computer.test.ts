import { afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { askToConnectThisComputer } from "@/lib/devices/this-computer";

/*
 * 在设备端的窗口里点了「暂不」，页面听得见（`workspace.rs` 的 `declined_note`）。测试里每个文件用自己的窗口，`window` 却一直
 * 是同一个对象：记着「这个窗口已经听过了」的，窗口一重建就再也听不见，请它的卡片一直等下去。
 */
const says = () => window.dispatchEvent(new Event("xiongbao-device-declined"));

function openWindow() {
  GlobalRegistrator.register({ url: "http://localhost/" });
  window.open = () => null;
}
afterEach(() => GlobalRegistrator.unregister());

test("a window made anew hears 「暂不」 like the one before it, once for each time it was asked", async () => {
  const heard: string[] = [];
  for (const name of ["first", "second", "third"]) {
    openWindow();
    // 先请过一次又请一次：只答最后请它的那一处，而且只答一次。
    askToConnectThisComputer(() => heard.push(`${name}-earlier`));
    askToConnectThisComputer(() => heard.push(name));
    says();
    says();
    // 改主意，再请一次，再点「暂不」。
    askToConnectThisComputer(() => heard.push(`${name}-again`));
    says();
    says();
    if (name !== "third") await GlobalRegistrator.unregister();
  }
  expect(heard).toEqual([
    "first",
    "first-again",
    "second",
    "second-again",
    "third",
    "third-again",
  ]);
});
