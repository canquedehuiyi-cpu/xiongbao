import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  createFileRoute,
  createRootRoute,
  createRoute,
} from "@tanstack/react-router";
import "@/routeTree.gen";
import { Route as ConnectionsRoute } from "@/routes/_authed/settings/connections/index";
import { Route as DescribeRoute } from "@/routes/_authed/settings/team/permissions.describe";
import { editRoute } from "./route-sandbox";

/*
 * 守着 `./route-sandbox` 的两头：改路由只经 `editRoute`（静态扫描），经它改的路由按时还原（本进程里看一条测试，
 * 另起进程看两个文件）。为什么要有沙箱，见 `route-sandbox.ts` 开头。
 */

const APP = join(import.meta.dir, "..");

/* -------------------- 同一进程、同一文件：两种时机 -------------------- */

const fileRoot = { isRoot: true };

/*
 * 模块顶层改的：本文件每条测试都看得到，本文件跑完才还原。分两步改：第一次 `editRoute` 会先把前一个文件留下的
 * 测试外改动还原（它在 `beforeAll` 里改的，要到这时才还原），之后再抓下面比对用的「原样」，最后才去掉守卫。
 */
editRoute(DescribeRoute, { getParentRoute: () => fileRoot } as never);
const pristineConnections = { ...ConnectionsRoute.options };
const pristineDescribeGuard = DescribeRoute.options.beforeLoad;
editRoute(DescribeRoute, { beforeLoad: undefined } as never);

describe("一个文件之内", () => {
  test("测试里改的，在这条测试里生效", () => {
    editRoute(ConnectionsRoute, {
      id: "/settings/connections",
      path: "/settings/connections",
      getParentRoute: () => fileRoot,
      staticData: { planted: true },
    } as never);
    expect((ConnectionsRoute.options as { path?: string }).path).toBe(
      "/settings/connections",
    );
    expect(ConnectionsRoute.options.staticData).toEqual({ planted: true });
  });

  test("……这条测试结束就还原：多加的键删掉，原来的值放回，options 还是原来那个对象", () => {
    expect(ConnectionsRoute.options).toEqual(pristineConnections);
    expect("staticData" in ConnectionsRoute.options).toBe(
      "staticData" in pristineConnections,
    );
  });

  test("模块顶层改的，整个文件里一直在", () => {
    expect(DescribeRoute.options.beforeLoad).toBeUndefined();
    expect(DescribeRoute.options.getParentRoute?.()).toBe(fileRoot as never);
    expect(typeof pristineDescribeGuard).toBe("function");
  });
});

/*
 * 还没接线的路由（生成文件还没加载）：之后到的接线记进「原样」，测试自己挂的子路由不记。拿一条从没进过生成树的
 * 文件路由来演：它和生成文件加载之前的真路由一样，`options` 里没有 `getParentRoute`。
 * 先在测试外、再在测试里改同一条（两层转手函数）的情形，要到换文件时才看得出，放在下面的跨文件夹具里。
 */
const Unwired = createFileRoute("/sandbox-unwired" as never)({
  component: () => null,
}) as unknown as {
  update: (options: unknown) => unknown;
  addChildren: (children: unknown) => unknown;
  options: Record<string, unknown>;
  children?: unknown;
};
const wiredParent = createRootRoute();

describe("还没接线的路由", () => {
  test("测试里改它、挂子路由，期间生成文件给它接了线", () => {
    const decoy = createRootRoute();
    editRoute(Unwired, {
      id: "/decoy",
      path: "/decoy",
      getParentRoute: () => decoy,
    });
    Unwired.addChildren([
      createRoute({ path: "/kid", getParentRoute: () => decoy }),
    ]);
    // 生成文件的写法：`XImport.update({ id, path, getParentRoute } as any)`。
    Unwired.update({
      id: "/wired",
      path: "/wired",
      getParentRoute: () => wiredParent,
    });
    expect(Unwired.options.id).toBe("/wired");
  });

  test("……还原成接好线的样子，测试挂的子路由不在", () => {
    expect(Unwired.options.id).toBe("/wired");
    expect(Unwired.options.path).toBe("/wired");
    expect((Unwired.options.getParentRoute as () => unknown)()).toBe(
      wiredParent,
    );
    expect(Unwired.children).toBeUndefined();
  });
});

/* -------------------- 同一进程、前后两个文件 -------------------- */

/** 另起一个 bun 进程（在 app/ 下，读同一份 bunfig 的 preload），按给定顺序跑两个夹具文件。 */
function runFixtures(env: Record<string, string> = {}) {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "test",
      "./tests/route-sandbox-edits.fixture.tsx",
      "./tests/route-sandbox-reads.fixture.tsx",
    ],
    cwd: APP,
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

describe("一个文件改了路由，同一进程里之后跑的文件", () => {
  test("拿到的仍是生成文件接的那棵树", () => {
    const { exitCode, output } = runFixtures();
    expect(output).toContain(" 7 pass");
    expect(output).toContain(" 0 fail");
    expect(exitCode).toBe(0);
  }, 60000);

  test("不经沙箱还原就拿到坏树：夹具确实把路由改坏了，上一条不是白过", () => {
    const { exitCode, output } = runFixtures({ XIONGBAO_ROUTE_SANDBOX: "off" });
    expect(output).toContain(
      "(fail) 前一个文件改过的路由，这里拿到的是生成文件接的样子",
    );
    expect(output).toContain(
      "(fail) 模块顶层建路由器时，前一个文件模块顶层改的路由已经还原",
    );
    expect(exitCode).not.toBe(0);
  }, 60000);
});

/* -------------------- 静态：没有绕过沙箱的 `.update(` -------------------- */

/**
 * 一段源码里改路由的 `.update(` 调用：接收者看着像路由（名字里有 route，或是带 `update:` 的类型断言），
 * 或参数里有 `getParentRoute`。注释里的不算；`createHash(…).update(…)` 这类不是路由的不算。
 */
function routeUpdatesIn(source: string): string[] {
  const code = withoutComments(source);
  const found: string[] = [];
  for (const match of code.matchAll(/\.update\(/g)) {
    const at = match.index ?? 0;
    let end = at - 1;
    while (end >= 0 && /\s/.test(code[end] ?? "")) end -= 1;
    let start = end;
    if (code[end] === ")") {
      let depth = 0;
      for (; start >= 0; start -= 1) {
        if (code[start] === ")") depth += 1;
        else if (code[start] === "(") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
    } else {
      while (start > 0 && /[\w.$]/.test(code[start - 1] ?? "")) start -= 1;
    }
    const receiver = code.slice(start, end + 1);
    const args = code.slice(at, at + 400);
    if (
      /route/i.test(receiver) ||
      /update:/.test(receiver) ||
      /getParentRoute/.test(args.split(/\)\s*[;,\]]/)[0] ?? "")
    ) {
      const line = code.slice(0, at).split("\n").length;
      found.push(`${line}: ${receiver.replace(/\s+/g, " ").trim()}.update(`);
    }
  }
  return found;
}

/** 注释换成等长的空白（行号不变）。 */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\"'`])\/\/.*$/gm, "$1");
}

/** 名字看着像路由：带 route，但不是 router（`Object.assign(view, { router })` 之类不算）。 */
const ROUTE_LIKE = /route(?!r)/i;

/**
 * 一段源码里不经 `update`、直接写路由的地方：`Object.assign(XRoute.options, …)`、`Object.assign(XRoute, …)`、
 * `XRoute.options.k = …`、`XRoute.options[k] = …`。接收者名字里有 route（不算 router）。注释里的不算。
 */
function routeWritesIn(source: string): string[] {
  const code = withoutComments(source);
  const found: string[] = [];
  const record = (at: number, what: string) => {
    const line = code.slice(0, at).split("\n").length;
    found.push(`${line}: ${what}`);
  };
  for (const match of code.matchAll(
    /Object\.assign\(\s*([\w$]+(?:\.[\w$]+)*)\s*,/g,
  )) {
    const target = match[1] ?? "";
    if (ROUTE_LIKE.test(target)) {
      record(match.index ?? 0, `Object.assign(${target}, …)`);
    }
  }
  for (const match of code.matchAll(
    /([\w$]+(?:\.[\w$]+)*)\.options(\.[\w$]+|\[[^\]\n]*\])\s*=(?![=>])/g,
  )) {
    const target = match[1] ?? "";
    if (ROUTE_LIKE.test(target)) {
      record(match.index ?? 0, `${target}.options${match[2]} =`);
    }
  }
  return found.sort((a, b) => Number.parseInt(a) - Number.parseInt(b));
}

/**
 * 自带「抓快照、`afterEach` 放回」的文件，扫描放过它们直接写路由的那几行。只收删不掉的，每条写明原因。
 */
const WRITES_ALLOWED: Record<string, string> = {
  "tests/agent-roster-error.test.tsx":
    "文件末尾两条用例专门验证本文件自己的 captureRouteState/restoreRouteState（还原不留痕、快照的 options 不与真路由共用），自带还原删了这两条就没有对象；它们在沙箱之前跑，与沙箱不冲突",
};

/** app 下的测试与测试支撑文件：`tests/` 全部，加上 `src/` 里与源码放在一起的 `*.test.*`。 */
function testSources(): string[] {
  const files: string[] = [];
  const walk = (directory: string, all: boolean) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path, all);
      else if (
        /\.(ts|tsx)$/.test(entry.name) &&
        (all || /\.test\.(ts|tsx)$/.test(entry.name))
      ) {
        files.push(path);
      }
    }
  };
  walk(join(APP, "tests"), true);
  walk(join(APP, "src"), false);
  return files;
}

describe("改路由只经 editRoute", () => {
  test("扫描认得出改路由的写法，也放过不是路由的 update", () => {
    expect(
      routeUpdatesIn(
        [
          "const a = TasksRoute.update({ id: '/tasks', getParentRoute: () => root });",
          "const b = (",
          "  ArcadeRoute as unknown as { update: (options: unknown) => never }",
          ").update({ path: '/x' });",
          "const c = route.update({ getParentRoute: () => app, path } as never);",
          "const d = createHash('sha256').update(text).digest('hex');",
          "// 不少测试用 `Route.update({ id, path, getParentRoute })` 挂到小根上",
          "/* 或者 `(X as never).update({ getParentRoute })` */",
        ].join("\n"),
      ),
    ).toEqual([
      "1: TasksRoute.update(",
      "4: ( ArcadeRoute as unknown as { update: (options: unknown) => never } ).update(",
      "5: route.update(",
    ]);
  });

  test("测试文件里没有直接 .update( 路由的", () => {
    const offenders: string[] = [];
    for (const file of testSources()) {
      if (file.endsWith(join("tests", "route-sandbox.ts"))) continue;
      if (file === import.meta.path) continue;
      for (const hit of routeUpdatesIn(readFileSync(file, "utf8"))) {
        offenders.push(`${relative(APP, file)}:${hit}`);
      }
    }
    // 改用 `editRoute(Route, { … })`（`./route-sandbox`）：它记下改之前的样子，按时还原。
    expect(offenders).toEqual([]);
  });

  test("扫描认得出直接写路由的写法，也放过不是路由的", () => {
    expect(
      routeWritesIn(
        [
          "Object.assign(ComposioRoute.options, originalOptions);",
          "Object.assign(route, snapshot);",
          "TasksRoute.options.beforeLoad = undefined;",
          "route.options['component'] = () => null;",
          "return Object.assign(view, { router });",
          "globalThis.fetch = Object.assign(() => null, { preconnect });",
          "if (TasksRoute.options.path === '/tasks') {}",
          "const f = (router.options.context = {});",
          "// Object.assign(ArcadeRoute.options, originalOptions);",
        ].join("\n"),
      ),
    ).toEqual([
      "1: Object.assign(ComposioRoute.options, …)",
      "2: Object.assign(route, …)",
      "3: TasksRoute.options.beforeLoad =",
      "4: route.options['component'] =",
    ]);
  });

  test("测试文件里没有不经 update 直接写路由的（白名单除外）", () => {
    const offenders: string[] = [];
    const allowedSeen = new Set<string>();
    for (const file of testSources()) {
      if (file.endsWith(join("tests", "route-sandbox.ts"))) continue;
      if (file === import.meta.path) continue;
      const name = relative(APP, file).split("\\").join("/");
      const hits = routeWritesIn(readFileSync(file, "utf8"));
      if (name in WRITES_ALLOWED) {
        if (hits.length > 0) allowedSeen.add(name);
        continue;
      }
      for (const hit of hits) offenders.push(`${name}:${hit}`);
    }
    // 改用 `editRoute`，还原交给沙箱；文件自带的快照与还原在沙箱下是多余的。
    expect(offenders).toEqual([]);
    // 白名单里的文件不再直接写路由了，就把它从白名单里拿掉。
    expect([...allowedSeen].sort()).toEqual(Object.keys(WRITES_ALLOWED).sort());
  });
});
