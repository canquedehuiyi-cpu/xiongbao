import {
  createFileRoute,
  createRootRoute,
  createRoute,
} from "@tanstack/react-router";

/*
 * `route-sandbox-edits.fixture.tsx` 与 `route-sandbox-reads.fixture.tsx` 共用的一条路由：从没进过生成树，`options` 里
 * 没有 `getParentRoute`，和生成文件加载之前的真路由一样，沙箱会给它套转手函数。两个夹具 import 的是同一个对象。
 */

export const Unwired = createFileRoute("/sandbox-fixture-unwired" as never)({
  component: () => null,
}) as unknown as {
  update: (options: unknown) => unknown;
  addChildren: (children: unknown) => unknown;
  options: Record<string, unknown>;
  children?: unknown;
};

const kidRoot = createRootRoute();
export const kid = createRoute({ path: "/kid", getParentRoute: () => kidRoot });
