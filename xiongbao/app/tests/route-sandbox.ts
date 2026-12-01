/**
 * 测试改路由单例的唯一入口：`editRoute(Route, { id, path, getParentRoute, … })`，改动自动还原。
 *
 * 为什么要有：`routes/` 下每个文件导出的 `Route` 是模块单例，`routeTree.gen.ts` 把它们接成真树。测试想单独画一页，
 * 惯常写法是 `Route.update({ id, path, getParentRoute })` 把真路由挂到自己搭的小根上。`update` 是原地
 * `Object.assign(this.options, …)`，bun 又把一个分片的全部文件放在同一个进程里跑，于是前一个文件挂过的路由，
 * 后一个文件拿 `routeTree` 建路由器时还挂在别人的小根上：`init` 算出来的 id、父路由都不对，页面画不出来，
 * 失败的却是后一个文件，而且只在某种文件顺序下出现（设置整理终审 #63、#64）。
 *
 * 所以改路由一律经过这里，由它记下改之前的样子，按改的时机还原：
 *
 * - **测试里改的**（`beforeEach`、测试体里，`preload.ts` 的全局 `beforeEach`/`afterEach` 标出这段时间）：
 *   这条测试结束就还原（全局 `afterEach` 在文件自己的 `afterEach` 之后跑，`cleanup()` 时路由仍是改过的样子）。
 * - **测试外改的**（模块顶层、`beforeAll`）：整个文件都要用，留到文件跑完。
 *   - 模块顶层改的：本文件跑完就还原。第一次改时给本文件注册一个 `afterAll`（从这里注册、发生在测试文件模块求值期的
 *     `afterAll` 归那个测试文件，在下一个文件模块求值之前跑），所以下一个文件在模块顶层就拿真树建路由器
 *     （如 `router.test.ts` 经 `src/router` 建的单例）也看得到原样。
 *   - `beforeAll` 里改的：bun 1.4.4 会把 `beforeAll` 里注册的 `afterAll` 在那个 `beforeAll` 一结束就跑掉（早于
 *     本文件第一条测试），不能靠它，只能留到换文件时还原——下一个文件第一次 `editRoute`，或它的第一条测试开始前
 *     （全局 `beforeEach`），以先到者为准。**剩余窗口**：下一个文件的模块求值期和它的 `beforeAll` 仍看得到上一个
 *     文件在 `beforeAll` 里的改动；下一个文件一条真正跑的测试都没有（全 `skip`/`todo`）时，还原推迟到再下一个文件。
 *     在 `describe` 回调里（测试外）改的，`afterAll` 归那个 `describe`，它的测试跑完就还原。
 *   模块顶层的改动也走换文件时的还原兜底（比如本文件一条真正跑的测试都没有）。
 *
 * 还原是整份替换，不是再 `update` 一遍：`update` 只合并不删键，也碰不到 `init` 算出的 `_id`、`parentRoute`
 * 这些派生状态（详见 `agent-roster-error.test.tsx` 的说明）。所以记的是路由自己的全部属性，外加 `options`
 * 的浅拷贝和它原来那个对象；还原时删掉后加的键，其余照原样放回，`options` 还是原来那个对象。
 *
 * 生成文件可能晚于改动才加载：它加载时用 `update` 给每条路由定 id、path、父路由，用 `_addFileChildren` 给父路由
 * 挂子路由。若一条路由改的时候还没接线（`options` 里没有 `getParentRoute`），记下的「原样」就缺这份接线，还原反而
 * 把路由弄坏。所以给这样的路由换上转手的 `update` / `_addFileChildren`：别人（只会是生成文件，测试文件经本模块改）
 * 调它们时，那份接线也记进「原样」；测试自己 `addChildren` 挂的子路由不记。还原时连这两个转手函数一起换回原来的。
 * 同一条路由先在测试外、再在测试里改，会套两层转手函数：两层都记接线，`addChildren` 一律直接调最初的
 * `_addFileChildren`，绕开每一层的记账。
 *
 * 不在这里主动加载生成文件：那会在测试里、happy-dom 已注册时求值整棵树，有的模块（如 `lib/auth/client`）在那种
 * 环境下求值会抛错。
 *
 * `tests/route-sandbox.test.ts` 守着两件事：测试文件里没有绕过这里直接改路由的；一个文件改过路由，同一进程里之后跑的
 * 文件拿到的仍是原样的树，在它的模块顶层就是（另起一个 bun 进程，按这个顺序跑两个夹具文件）。
 */

import { afterAll } from "bun:test";

type RouteObject = Record<string, unknown> & {
  options: Record<string, unknown>;
  update: (options: never) => unknown;
};

type Snapshot = {
  own: Record<string, unknown>;
  options: Record<string, unknown>;
  optionsObject: Record<string, unknown>;
};

/** `preload.ts` 与本模块共用的那一份状态：preload 不 import 本模块（它也给服务器测试用），只认这个键。 */
const SANDBOX = Symbol.for("xiongbao.tests.route-sandbox");

export type RouteSandboxHooks = {
  /** 全局 `beforeEach`：换了文件就还原上一个文件测试外的改动，然后进入「测试里」。 */
  enterTest(): void;
  /** 全局 `afterEach`：还原这条测试里的改动，回到「测试外」。 */
  leaveTest(): void;
};

/** 测试外的改动：改之前的样子，和改它的文件。 */
const fileEdits = new Map<RouteObject, Snapshot>();
let fileOwner: string | undefined;
/** 这条测试里的改动：改之前的样子（可能已带着本文件测试外的改动）。 */
const testEdits = new Map<RouteObject, Snapshot>();
let inTest = false;
/** 路由自己的 `update`：换上转手函数之后，测试的改动仍走原来的，不记进「原样」。 */
const ownUpdate = new WeakMap<RouteObject, (options: never) => unknown>();
/** 路由自己的 `_addFileChildren`：套了几层转手函数，测试 `addChildren` 挂子路由都直接调它，哪一层都不记。 */
const ownAddFileChildren = new WeakMap<
  RouteObject,
  (children: unknown) => unknown
>();
/** 已进入过的测试条数（全局 `beforeEach` 计数）：文件级 `afterAll` 拿它分辨自己是不是被 bun 提前跑了。 */
let testsEntered = 0;
/** 给哪个文件注册过还原测试外改动的 `afterAll`。 */
let afterAllFor: string | undefined;

/** 夹具专用的开关：守护测试拿它证明「不经沙箱改，后一个文件就拿到坏树」。 */
const disabled = process.env.XIONGBAO_ROUTE_SANDBOX === "off";

function capture(route: RouteObject): Snapshot {
  const snapshot = {
    own: { ...route },
    options: { ...route.options },
    optionsObject: route.options,
  };
  if (typeof route.options.getParentRoute !== "function" && !route.isRoot) {
    followGeneratedWiring(route, snapshot);
  }
  return snapshot;
}

/** 还没接线的路由：生成文件之后加载时给它的接线，也记进「原样」。 */
function followGeneratedWiring(route: RouteObject, snapshot: Snapshot): void {
  const update = route.update;
  const addFileChildren = route._addFileChildren as (
    children: unknown,
  ) => unknown;
  if (!ownUpdate.has(route)) ownUpdate.set(route, update);
  if (!ownAddFileChildren.has(route)) {
    ownAddFileChildren.set(route, addFileChildren);
  }
  const attachChildren = ownAddFileChildren.get(route) ?? addFileChildren;
  route.update = (options: never) => {
    Object.assign(snapshot.options, options);
    return update(options);
  };
  route._addFileChildren = (children: unknown) => {
    const added = addFileChildren(children);
    snapshot.own.children = route.children;
    return added;
  };
  // 测试自己挂子路由走 `addChildren`（它原本转调 `_addFileChildren`），那不是接线，不记进「原样」：直接调最初的
  // `_addFileChildren`，外面若还套着一层（测试外改时装的），也不能经过它。
  route.addChildren = (children: unknown) => attachChildren(children);
}

function restore(route: RouteObject, snapshot: Snapshot): void {
  for (const key of Object.keys(route)) {
    if (!(key in snapshot.own)) delete route[key];
  }
  Object.assign(route, snapshot.own);
  const options = snapshot.optionsObject;
  for (const key of Object.keys(options)) {
    if (!(key in snapshot.options)) delete options[key];
  }
  Object.assign(options, snapshot.options);
  route.options = options;
}

function restoreAll(edits: Map<RouteObject, Snapshot>): void {
  for (const [route, snapshot] of edits) restore(route, snapshot);
  edits.clear();
}

/** 换文件了：上一个文件测试外的改动到此为止。 */
function settleForeignEdits(): void {
  if (fileOwner !== undefined && fileOwner !== Bun.main) {
    restoreAll(fileEdits);
    fileOwner = undefined;
  }
}

/**
 * 测试外改的路由，本文件跑完就还原：给当前文件注册一次 `afterAll`。
 *
 * 只有模块求值期注册的才在文件末尾跑。`beforeAll`（以及 `afterAll`）里注册的，bun 1.4.4 在那个钩子结束后立刻就跑，
 * 那时本文件后面的测试还要用这些改动：拿「注册以来有没有进过测试」分辨，没进过就什么也不做，留给换文件时还原。
 */
function restoreAtFileEnd(): void {
  if (afterAllFor === Bun.main) return;
  afterAllFor = Bun.main;
  const enteredBefore = testsEntered;
  afterAll(() => {
    if (testsEntered === enteredBefore) return;
    if (fileOwner === Bun.main) {
      restoreAll(fileEdits);
      fileOwner = undefined;
    }
  });
}

const hooks: RouteSandboxHooks = {
  enterTest() {
    settleForeignEdits();
    testsEntered += 1;
    inTest = true;
  },
  leaveTest() {
    restoreAll(testEdits);
    inTest = false;
  },
};
(globalThis as Record<symbol, unknown>)[SANDBOX] = hooks;

/** `update` 的返回类型：多数调用把它直接放进 `addChildren([...])`，所以照搬接收者自己的 `update` 签名。 */
type Updated<R> = R extends { update: (options: never) => infer U } ? U : R;
type UpdateOptions<R> = R extends { update: (options: infer O) => unknown }
  ? O
  : never;

/**
 * 代替 `route.update(options)`：先记下路由改之前的样子，再照常 `update`，返回值也一样。
 * 还原时机见文件开头。
 */
export function editRoute<R extends object>(
  route: R,
  options: UpdateOptions<R>,
): Updated<R> {
  const live = route as unknown as RouteObject;
  if (!disabled) {
    settleForeignEdits();
    const journal = inTest ? testEdits : fileEdits;
    if (!inTest) {
      fileOwner = Bun.main;
      restoreAtFileEnd();
    }
    if (!journal.has(live)) journal.set(live, capture(live));
  }
  const update = ownUpdate.get(live) ?? live.update;
  return update(options as never) as Updated<R>;
}
