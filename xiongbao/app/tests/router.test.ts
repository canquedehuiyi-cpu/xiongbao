import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { LIBRARY_LOWER, LIBRARY_SCOPE } from "../../scripts/brand/guard/words";
import { router } from "../src/router";
import viteConfig, {
  routeBuildRollupOutputOptions,
  routeCodeSplittingOptions,
  selectedRouteSplitBehavior,
  selectXiongBaoManualChunk,
} from "../vite.config";

test("provides the generated index route", () => {
  expect(router.routesByPath["/"]?.fullPath).toBe("/");
});

test("provides the generated sign-in and chat routes", () => {
  expect(router.routesByPath["/sign"]?.fullPath).toBe("/sign");
  expect(router.routesByPath["/channel/$channelId"]?.fullPath).toBe(
    "/channel/$channelId",
  );
});

test("provides the protected administration route", () => {
  // 原来拿 /admin/credentials、/admin/permissions 举例；它们搬进了设置（Task 25、Task 27）。
  expect(router.routesByPath["/settings/team/people"]?.fullPath).toBe(
    "/settings/team/people",
  );
});

test("splits route components without splitting loaders or providers", () => {
  expect(routeCodeSplittingOptions.defaultBehavior).toEqual([]);
  expect(selectedRouteSplitBehavior({ routeId: "/sign" })).toEqual([
    ["component"],
  ]);
  expect(
    selectedRouteSplitBehavior({ routeId: "/_authed/_app/channel/$channelId" }),
  ).toEqual([["component"]]);
  expect(
    selectedRouteSplitBehavior({ routeId: "/settings/team/people" }),
  ).toEqual([["component"]]);
  expect(
    selectedRouteSplitBehavior({ routeId: "/settings/connected-accounts/" }),
  ).toEqual([["component"]]);
  expect(selectedRouteSplitBehavior({ routeId: "/" })).toBeUndefined();
});

test("uses explicit manual chunks for route components", () => {
  expect(routeBuildRollupOutputOptions.onlyExplicitManualChunks).toBe(true);
  expect(
    selectXiongBaoManualChunk(
      "/repo/app/src/routes/sign.tsx?tsr-split=component",
    ),
  ).toBe("route-sign");
  expect(
    selectXiongBaoManualChunk(
      "C:\\repo\\app\\src\\routes\\_authed\\_app\\channel\\$channelId.tsx?tsr-split=component",
    ),
  ).toBe("route-chat-core");
  expect(
    selectXiongBaoManualChunk(
      "/repo/app/src/routes/_authed/admin/permissions.tsx?tsr-split=component",
    ),
  ).toBe("route-admin");
  expect(
    selectXiongBaoManualChunk(
      "/repo/app/src/routes/_authed/settings/connected-accounts/index.tsx?tsr-split=component",
    ),
  ).toBe("route-settings");
  expect(
    selectXiongBaoManualChunk(
      "/repo/app/src/routes/_authed/_app/agents/index.tsx?tsr-split=component",
    ),
  ).toBe("route-app-secondary");
});

test("does not manually chunk lazy content or dependencies", () => {
  expect(
    selectXiongBaoManualChunk(
      "/repo/app/src/routes/_authed/_app/channel/$channelId.tsx?tsr-split=loader",
    ),
  ).toBeUndefined();
  expect(
    selectXiongBaoManualChunk(
      "/repo/app/src/components/markdown/lazy-mermaid.tsx",
    ),
  ).toBeUndefined();
  expect(
    selectXiongBaoManualChunk(
      "/repo/node_modules/.bun/mermaid@11.12.1/node_modules/mermaid/dist/mermaid.core.mjs",
    ),
  ).toBeUndefined();
  expect(
    selectXiongBaoManualChunk(
      `/repo/node_modules/.bun/@${LIBRARY_LOWER}+react-core@1.70.1/node_modules/${LIBRARY_SCOPE}react-core/dist/index.js`,
    ),
  ).toBeUndefined();
  expect(
    selectXiongBaoManualChunk(
      "/repo/node_modules/.bun/react-dom@19.2.0/node_modules/react-dom/client.js",
    ),
  ).toBeUndefined();
});

test("deduplicates streamdown so nested v1 does not emit duplicate Shiki chunks", () => {
  expect(viteConfig.resolve?.dedupe).toContain("streamdown");
});

test("activity.ts reads the chat runtime hook from v2/context rather than the full v2 barrel", () => {
  const read = (path: string) =>
    readFileSync(new URL(`../src/lib/${path}`, import.meta.url), "utf8");
  // It takes the hook through `chat-core.ts`, so neither of the two may name the barrel.
  const activity = read("computers/activity.ts");
  expect(activity).toContain('from "@/lib/copilot/chat-core"');
  expect(activity).not.toContain(`from "${LIBRARY_SCOPE}react-core/v2"`);
  const core = read("copilot/chat-core.ts");
  expect(core).toContain(`from "${LIBRARY_SCOPE}react-core/v2/context"`);
  expect(core).not.toContain(`from "${LIBRARY_SCOPE}react-core/v2"`);
});
