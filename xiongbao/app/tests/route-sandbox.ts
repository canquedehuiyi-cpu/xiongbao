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
 * - **测试外改的**（模块顶层、`beforeAll`）：整个文件都要用，留到文件跑完。换到下一个文件的第一时间还原——
 *   下一个文件第一次 `editRoute`，或它的第一条测试开始前（全局 `beforeEach`），以先到者为准。
 *
 * 还原是整份替换，不是再 `update` 一遍：`update` 只合并不删键，也碰不到 `init` 算出的 `_id`、`parentRoute`
 * 这些派生状态（详见 `agent-roster-error.test.tsx` 的说明）。所以记的是路由自己的全部属性，外加 `options`
 * 的浅拷贝和它原来那个对象；还原时删掉后加的键，其余照原样放回，`options` 还是原来那个对象。
 *
 * 记之前先把 `routeTree.gen.ts` 加载进来：它在加载时用 `update` 给每条路由定 id、path、父路由。若某个文件先改了
 * 一条还没接线的路由、生成文件后来才加载，记下的「原样」就缺这份接线，还原反而把路由弄坏。先加载，记下的就总是
 * 接好线的样子。
 *
 * `tests/route-sandbox.test.ts` 守着两件事：测试文件里没有绕过这里直接 `.update(` 的；一个文件改过路由，
 * 同一进程里之后跑的文件拿到的仍是原样的树（另起一个 bun 进程，按这个顺序跑两个夹具文件）。
 */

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
let generatedTreeLoaded = false;

/** 夹具专用的开关：守护测试拿它证明「不经沙箱改，后一个文件就拿到坏树」。 */
const disabled = process.env.XIONGBAO_ROUTE_SANDBOX === "off";

function capture(route: RouteObject): Snapshot {
  return {
    own: { ...route },
    options: { ...route.options },
    optionsObject: route.options,
  };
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

function loadGeneratedTree(): void {
  if (generatedTreeLoaded) return;
  // 同步加载，`editRoute` 才能在模块顶层照常返回；与各处 `import "@/routeTree.gen"` 是同一个模块实例。
  require("../src/routeTree.gen");
  generatedTreeLoaded = true;
}

const hooks: RouteSandboxHooks = {
  enterTest() {
    settleForeignEdits();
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
    loadGeneratedTree();
    const journal = inTest ? testEdits : fileEdits;
    if (!inTest) fileOwner = Bun.main;
    if (!journal.has(live)) journal.set(live, capture(live));
  }
  return live.update(options as never) as Updated<R>;
}
