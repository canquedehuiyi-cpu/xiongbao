import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { CopilotKitProvider as ChatRuntimeProvider } from "@copilotkit/react-core/v2";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { ConversationView } from "@/components/channels/conversation-view";
import { refreshNotificationPermission } from "@/lib/notifications/permission";
import { queryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

/**
 * A conversation offers notifications once somebody has asked a Bot for something, read off the
 * transcript, so the conversation a first message from home opens offers it too. It sits above the
 * composer.
 */

class OfflineWebSocket extends EventTarget {
  readyState = 0;
  onclose = null;
  onerror = null;
  onmessage = null;
  onopen = null;
  close() {}
  send() {}
}

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;
const originalNotification = (globalThis as { Notification?: unknown })
  .Notification;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
  globalThis.fetch = Object.assign(
    async () => Response.json({ error: "not served" }, { status: 404 }),
    { preconnect: originalFetch.preconnect },
  );
  (globalThis as { Notification?: unknown }).Notification = {
    permission: "default",
    requestPermission: async () => "default",
  };
  refreshNotificationPermission();
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  window.localStorage.clear();
});
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  (globalThis as { Notification?: unknown }).Notification =
    originalNotification;
  refreshNotificationPermission();
  GlobalRegistrator.unregister();
});

const prompt = (view: ReturnType<typeof render>) =>
  view.container.querySelector("[data-notify-prompt]");

test("a conversation nobody has asked anything in yet offers no notifications", () => {
  const view = render(
    <ConversationView channelId="c-1" messages={[]} onSubmit={() => {}} />,
  );

  expect(prompt(view)).toBeNull();
});

test("a Bot's message alone offers no notifications", () => {
  const view = render(
    <ConversationView
      channelId="c-1"
      messages={[{ id: "a1", role: "assistant", content: "Hello there." }]}
      onSubmit={() => {}}
    />,
  );

  expect(prompt(view)).toBeNull();
});

test("once somebody has asked for something, notifications are offered above the composer", () => {
  const view = render(
    <ConversationView
      channelId="c-1"
      messages={[{ id: "u1", role: "user", content: "Book a table" }]}
      onSubmit={() => {}}
    />,
  );

  const offer = prompt(view);
  expect(offer).not.toBeNull();
  expect(offer?.closest('[data-slot="composer-column"]')).not.toBeNull();
  expect(view.getByText("员工做完或需要你批准时，通知你。")).toBeTruthy();
});

test("an unanswered offer steps aside when the person asks for something else", () => {
  const first = { id: "one", role: "user", content: "写个标题" } as const;
  const view = render(
    <ConversationView channelId="c" messages={[first]} onSubmit={() => {}} />,
  );
  expect(prompt(view)).not.toBeNull();
  view.rerender(
    <ConversationView
      channelId="c"
      messages={[first, { id: "two", role: "user", content: "看一下桌面文件" }]}
      onSubmit={() => {}}
    />,
  );
  expect(prompt(view)).toBeNull();
});

test("do not compete with access cards, pending decisions, or errors", () => {
  const user = { id: "one", role: "user", content: "请帮忙" } as const;
  for (const props of [
    { pending: true },
    { busy: true },
    { disabled: true },
    { stopped: "服务不可用" },
    { attached: <div>需要回答</div> },
    { restoring: true },
    { notificationBlocked: true },
    { notice: "请稍后重试" },
  ]) {
    const view = render(
      <ConversationView
        channelId="c"
        messages={[user]}
        onSubmit={() => {}}
        {...props}
      />,
    );
    expect(prompt(view)).toBeNull();
    view.unmount();
  }
  for (const name of ["offer_connect_computer", "show_app_access"]) {
    const view = render(
      <QueryClientProvider client={queryClient}>
        <ChatRuntimeProvider>
          <ConversationView
            channelId="c"
            messages={[
              user,
              {
                id: "a",
                role: "assistant",
                content: "",
                toolCalls: [
                  {
                    id: name,
                    type: "function",
                    function: { name, arguments: "{}" },
                  },
                ],
              },
            ]}
            onSubmit={() => {}}
          />
        </ChatRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(prompt(view)).toBeNull();
    view.unmount();
  }
});

test("an idle channel can offer notifications while its empty status slots stay mounted", () => {
  const props = {
    channelId: "c-simple",
    onSubmit: () => {},
    acpApprovals: true,
    notice: <></>,
    messages: [{ id: "u", role: "user", content: "写个标题" }] as const,
  };
  const view = render(
    <ConversationView {...props} notificationBlocked={false} />,
  );
  expect(prompt(view)).not.toBeNull();
  view.rerender(<ConversationView {...props} notificationBlocked />);
  expect(prompt(view)).toBeNull();
});
