import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, waitFor } from "@testing-library/react";
import { text } from "prompt-area/helpers";
import {
  clearStashedDraft,
  saveReturnPoint,
  stashDraft,
  takeReturnPoint,
} from "@/components/channels/composer/draft";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { queryClient } from "@/query-client";
import { USER } from "./parity/fixtures";
import { OfflineWebSocket, renderAt } from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/**
 * 从对话里的卡片去设置办事，设置的每一页都有同一条「回到原来的对话」。它画在设置的外壳上、不跟着页面滚动：卡片
 * 常常直接指到页面靠下的一节（「审批与安全」的授权清单），画在页面顶上就看不见；以前每页各画各的，「审批与安全」
 * 就漏了（2026-12-26）。
 */

const originalFetch = globalThis.fetch;
const scope = { accountId: USER.id };
const originalWebSocket = globalThis.WebSocket;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
beforeEach(() => {
  takeReturnPoint(scope);
  clearStashedDraft("c1", scope);
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

const PAGE_MS = 60000;
const bars = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>(
    "[data-slot=return-to-conversation]",
  ),
];

test(
  "a mounted settings page drops the previous account's return link on switch",
  async () => {
    saveReturnPoint("c1", scope);
    const { container } = await renderAt("/settings", "team-member");
    await waitFor(() => expect(bars(container)).toHaveLength(1));
    await act(async () => {
      queryClient.setQueryData(currentUserQueryOptions().queryKey, {
        ...USER,
        id: "other-account",
        role: "user",
      });
    });
    await waitFor(() => expect(bars(container)).toHaveLength(0));
  },
  PAGE_MS,
);

test.each([
  "/settings",
  "/settings/approvals",
  "/settings/devices",
  "/settings/connections/apps",
  "/settings/notifications",
])(
  "%s offers the way back once, outside what scrolls, and only to somebody who came from a conversation",
  async (page) => {
    const plain = await renderAt(page, "team-member");
    await waitFor(() =>
      expect(plain.container.querySelector("h1")).toBeTruthy(),
    );
    expect(bars(plain.container)).toEqual([]);
    cleanup();
    queryClient.clear();

    saveReturnPoint("c1", scope);
    const { container } = await renderAt(page, "team-member");
    const [bar, ...more] = await waitFor(() => {
      const found = bars(container);
      expect(found).toHaveLength(1);
      expect(container.querySelector("h1")).toBeTruthy();
      return found;
    });
    expect(more).toEqual([]);
    const link = bar?.querySelector("a");
    expect(link?.textContent).toBe("回到原来的对话");
    expect(link?.getAttribute("href")).toBe("/channel/c1");
    expect(bar?.closest(".overflow-y-auto")).toBeNull();
    // 没有存下的草稿，就不说草稿还在。
    expect(bar?.textContent).not.toContain("没发出的消息");
  },
  PAGE_MS,
);

test(
  "what was typed and not sent is said to be kept only when it is",
  async () => {
    saveReturnPoint("c1", scope);
    stashDraft(
      "c1",
      {
        segments: [text("帮我整理报表")],
        attachments: [],
      },
      scope,
    );
    const { container } = await renderAt("/settings/approvals", "team-member");
    await waitFor(() =>
      expect(bars(container)[0]?.textContent).toContain(
        "没发出的消息和附件都还在，回去可以接着写。",
      ),
    );
  },
  PAGE_MS,
);
