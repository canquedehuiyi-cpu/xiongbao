import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { UserPreferences } from "@xiongbao/shared/user-preferences";
import { SelfHostBanner } from "@/components/layout/self-host-banner";
import { authKeys } from "@/lib/auth/queries";
import { deploymentKeys } from "@/lib/deployment/queries";
import { appConfig } from "@/lib/generated/application-config";
import { userPreferencesQueryOptions } from "@/lib/settings/message-list";
import { settleReactWork } from "./settle-react-work";

const SUPPORT_URL = "https://support.example.com/help";
const originalSupportUrl = appConfig.brand.supportUrl;
const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];
let response: () => Promise<Response>;
let requests: { path: string; method: string; body: unknown }[];
beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
beforeEach(() => {
  appConfig.brand.supportUrl = SUPPORT_URL;
  requests = [];
  response = async () =>
    Response.json({
      preferences: {
        messageListEmphasis: "thread",
        selfHostBannerDismissed: true,
        skin: "xiongbao",
        proactive: "on",
        nextStepSuggestions: true,
      },
    });
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        path: String(input),
        method: init?.method ?? "GET",
        body: init?.body,
      });
      return response();
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  appConfig.brand.supportUrl = originalSupportUrl;
  cleanup();
  for (const client of clients) client.clear();
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  // Drain React before the document goes away, for the reason recorded in `settle-react-work.ts`.
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const banner = { name: "自行部署" } as const;

function setup({
  enabled = true,
  dismissed = false,
}: {
  enabled?: boolean;
  dismissed?: boolean;
} = {}) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(authKeys.currentUser(), {
    id: "alice",
    email: "alice@example.com",
    role: "user",
  });
  client.setQueryData(deploymentKeys.capabilities(), {
    generativeUi: true,
    selfHostBanner: enabled,
  });
  const preferences: UserPreferences = {
    messageListEmphasis: "thread",
    selfHostBannerDismissed: dismissed,
    skin: "xiongbao",
    proactive: "on",
    nextStepSuggestions: true,
  };
  client.setQueryData(
    userPreferencesQueryOptions("alice").queryKey,
    preferences,
  );
  const view = render(
    <QueryClientProvider client={client}>
      <SelfHostBanner />
    </QueryClientProvider>,
  );
  return { client, view };
}

test("offers help with a link to the tenant's own support address", () => {
  const { view } = setup();
  expect(view.getByText("为你的组织自行部署一套。")).toBeTruthy();
  const link = view.getByRole("link", { name: "联系工程师" });
  expect(link.getAttribute("href")).toBe(SUPPORT_URL);
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
});

test("stays hidden when the tenant has no support address to send anyone to", () => {
  appConfig.brand.supportUrl = undefined;
  const { view } = setup();
  expect(view.queryByRole("complementary", banner)).toBeNull();
});

test("stays hidden for somebody who closed it", () => {
  const { view } = setup({ dismissed: true });
  expect(view.queryByRole("complementary", banner)).toBeNull();
});

test("stays hidden when the deployment turned it off", () => {
  const { view } = setup({ enabled: false });
  expect(view.queryByRole("complementary", banner)).toBeNull();
});

test("closing it hides it at once and saves the choice to this person's preferences", async () => {
  const { client, view } = setup();
  fireEvent.click(view.getByRole("button", { name: "关闭" }));
  // Hidden from the cache patch, before the save has answered.
  await waitFor(() =>
    expect(view.queryByRole("complementary", banner)).toBeNull(),
  );
  await waitFor(() => expect(requests.length).toBe(1));
  expect(requests[0]).toEqual({
    path: "/api/settings/preferences",
    method: "PATCH",
    body: JSON.stringify({ selfHostBannerDismissed: true }),
  });
  await waitFor(() =>
    expect(
      client.getQueryData<UserPreferences>(
        userPreferencesQueryOptions("alice").queryKey,
      )?.selfHostBannerDismissed,
    ).toBe(true),
  );
});

test("comes back if the save fails, so the click is not silently lost", async () => {
  response = async () =>
    Response.json({ error: "Could not save" }, { status: 500 });
  const { view } = setup();
  fireEvent.click(view.getByRole("button", { name: "关闭" }));
  await waitFor(() =>
    expect(view.getByRole("complementary", banner)).toBeTruthy(),
  );
});
