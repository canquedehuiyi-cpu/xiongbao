/**
 * Loaded before any test file, so a component that portals can be rendered at all.
 *
 * Base UI decides ONCE, while its module is first evaluated, whether its isomorphic layout effect
 * is `useLayoutEffect` or a no-op:
 *
 *     export const useIsoLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : noop;
 *
 * Every DOM test here registers happy-dom in its own `beforeAll`, which is far too late: bun walks
 * all the test files into one process, so whichever of them imports a route first pulls Base UI in
 * while `document` is still undefined, and the no-op is what every later file gets. A portal needs
 * that effect to resolve its container — so `Dialog` mounts nothing, forever, and a test that opens
 * one is left asserting against an empty `<body>` with no error to explain it.
 *
 * Worse, it decided that by import order. The same test passed on its own and failed in the suite,
 * which is the failure `test-preload.ts` exists to stop in the other direction.
 *
 * React DOM's client makes the same kind of once-only decision. While it is first evaluated it asks
 * whether there is a DOM at all and whether it supports the `input` event; when there is none, every
 * text field and textarea falls back to React's old IE polyfill, which notices a new value only on
 * focus and key events. Then `onChange` never fires for an `input` or `change` event sent straight at
 * the element (`fireEvent.change`, a paste), and a controlled field keeps its old state while the DOM
 * shows the new value. A test file imports `@testing-library/react` (and with it `react-dom/client`)
 * before its own `beforeAll` registers happy-dom, so the client is evaluated here as well.
 *
 * The client also keeps the `setTimeout` and `queueMicrotask` it finds while it is evaluated, and
 * React flushes its synchronous work through that `queueMicrotask`. happy-dom's own versions stop
 * running anything once this window is closed below, so the client is handed Bun's (the ones it
 * would have kept had it been evaluated without a DOM) and only the DOM checks see happy-dom.
 *
 * So the DOM is registered here, those modules are evaluated against it, and the DOM is taken away
 * again. Nothing else is left holding browser globals: server and worker tests run exactly as
 * before, and each DOM test file still registers and unregisters its own happy-dom.
 *
 * `./react-teardown` comes first: it has to evaluate React's scheduler before anything else does,
 * and from then on every `GlobalRegistrator.unregister()` settles React's work before the document
 * goes.
 */

import "./react-teardown";
import { afterEach, beforeEach, mock } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const runtimeTimers = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  queueMicrotask: globalThis.queueMicrotask,
};

GlobalRegistrator.register();
/* `@base-ui/utils` is not a dependency of this package; the react package that owns it is. */
await import("@base-ui/react/dialog");
Object.assign(globalThis, runtimeTimers);
await import("react-dom/client");
printNodesShortly(globalThis.Node);
GlobalRegistrator.unregister();

/** The longest stretch of a node's markup a failed assertion prints. */
const PRINTED_NODE_CHARS = 300;

/**
 * A DOM node in a failed assertion is printed as its own markup, cut short, and not as everything it can reach.
 *
 * Bun prints the value a failed matcher received, and it printed a happy-dom node by walking every property it could
 * reach: its window and document, and the `__reactFiber$` and `__reactProps$` that React keeps on each element it
 * renders, which lead on to every component, query and client in the tree. The walk is synchronous, so a `waitFor`
 * whose check failed while it waited held the whole event loop until the walk was done. One failed
 * `expect(dialog).toBeNull()` in a dialog test (since deleted) took 3.3 s here and 8.8 s on GitHub's runner, where its test
 * timed out: the fake DELETE the test had just let go could not answer until the print was over. And what it printed
 * was the window's globals rather than the element.
 *
 * `Bun.inspect.custom` is what Bun's printer asks an object for first (bun.com/docs/runtime/utils; it is Node's
 * `util.inspect.custom`). happy-dom's `Node` is one class for every window a file registers, so set once here it holds
 * for every file.
 */
function printNodesShortly(node: typeof Node): void {
  Object.defineProperty(node.prototype, Bun.inspect.custom, {
    configurable: true,
    value(this: Node): string {
      // Read by its node type, not `instanceof Element`: a node can be printed after its file took the DOM away.
      const markup =
        this.nodeType === 1
          ? (this as Element).outerHTML
          : `${this.nodeName} ${JSON.stringify(this.textContent ?? "")}`;
      return markup.length > PRINTED_NODE_CHARS
        ? `${markup.slice(0, PRINTED_NODE_CHARS)}…`
        : markup;
    },
  });
}

/**
 * `markFor` globs the vendored brand marks, and `import.meta.glob` is Vite's — under `bun test` it
 * is undefined and calling it throws. Anything that renders the New Bot dialog imports it
 * transitively, so without this every such file would need its own stub, and two of them passed
 * only because a stub in a *different* file leaked process-wide: exactly the walk-order dependency
 * the note above exists to stop.
 *
 * Null for every brand, which is a real state — a row can have no mark. A file that needs a mark
 * drawn calls `mock.module` itself and wins, because a later registration replaces this one.
 */
mock.module("../src/lib/marks", () => ({ markFor: () => null }));

/**
 * 测试改过的路由单例由 `./route-sandbox` 记账，这里给它标出「一条测试」的起止：全局钩子在每个文件的每条测试
 * 前后都跑，`beforeEach` 早于文件自己的 `beforeEach`，`afterEach` 晚于文件自己的 `afterEach`。
 *
 * 不 import 沙箱本身：本文件也是服务器测试的 preload，服务器测试用不着它，没必要加载。沙箱被哪个测试文件用到、
 * 加载时把这对钩子挂在 `Symbol.for("xiongbao.tests.route-sandbox")` 上；没人用就什么也不做。
 */
type RouteSandboxHooks = { enterTest(): void; leaveTest(): void };
const routeSandbox = () =>
  (globalThis as Record<symbol, RouteSandboxHooks | undefined>)[
    Symbol.for("xiongbao.tests.route-sandbox")
  ];
beforeEach(() => routeSandbox()?.enterTest());
afterEach(() => routeSandbox()?.leaveTest());

/**
 * 输入框卸载时会把没发出的草稿存进 sessionStorage（切对话回来还在），没送到的回答存在 localStorage
 * （`src/lib/answer-drafts.ts`）。同一个文件里的测试共用一个 happy-dom，上一条测试留下的草稿会被下一条在同一个
 * 频道、同一个问题里读回来，所以每条测试前后都清掉草稿。只清草稿的键，别的存储照旧。
 */
const DRAFT_KEYS = [
  ["sessionStorage", "xiongbao:composer:draft:"],
  ["localStorage", "xiongbao:answer:"],
] as const;
function clearDrafts(): void {
  for (const [name, prefix] of DRAFT_KEYS) {
    const store = (globalThis as Partial<Record<typeof name, Storage>>)[name];
    if (!store) continue;
    try {
      for (let index = store.length - 1; index >= 0; index--) {
        const key = store.key(index);
        if (key?.startsWith(prefix)) store.removeItem(key);
      }
    } catch {
      // 窗口已经关掉时读不到存储，没有草稿可清。
    }
  }
}
beforeEach(clearDrafts);
afterEach(clearDrafts);
