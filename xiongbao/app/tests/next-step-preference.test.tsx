import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { NextSteps } from "@xiongbao/shared/next-steps";
import { NextStepPreference } from "@/components/settings/next-step-preference";
import { authKeys } from "@/lib/auth/queries";
import { requestNextStepsMutationOptions } from "@/lib/channels/mutations";
import { channelKeys, nextStepsQueryOptions } from "@/lib/channels/queries";

const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];
let requests: { path: string; method: string; body: unknown }[];
let preferences: Record<string, unknown>;
beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
beforeEach(() => {
  requests = [];
  preferences = { messageListEmphasis: "thread", nextStepSuggestions: true };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      requests.push({ path: String(input), method, body: init?.body });
      if (String(input).includes("/next-steps")) {
        return Response.json({ nextSteps: null });
      }
      if (method === "PATCH") {
        preferences = { ...preferences, ...JSON.parse(String(init?.body)) };
      }
      return Response.json({ preferences });
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(() => GlobalRegistrator.unregister());

function newClient() {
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
    onboarding: null,
  });
  return client;
}

test("设置页的开关默认开，点一下只保存 nextStepSuggestions: false", async () => {
  const client = newClient();
  const view = render(
    <QueryClientProvider client={client}>
      <NextStepPreference />
    </QueryClientProvider>,
  );
  const toggle = await view.findByRole("switch", { name: "输入框下一步提示" });
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  expect(toggle.getAttribute("data-setting-key")).toBe("appearance.nextSteps");
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(requests.find((r) => r.method === "PATCH")?.body).toBe(
      JSON.stringify({ nextStepSuggestions: false }),
    ),
  );
  await waitFor(() =>
    expect(toggle.getAttribute("aria-checked")).toBe("false"),
  );
});

test("关掉提示时 nextStepsQueryOptions 不发请求，打开才读", async () => {
  const client = newClient();
  expect(channelKeys.nextSteps("c1")).toEqual(["channels", "next-steps", "c1"]);
  const off = new QueryObserver(client, nextStepsQueryOptions("c1", false));
  const stopOff = off.subscribe(() => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  stopOff();
  expect(requests).toEqual([]);
  const on = new QueryObserver(client, nextStepsQueryOptions("c1", true));
  const stopOn = on.subscribe(() => {});
  await waitFor(() => expect(requests.length).toBe(1));
  stopOn();
  expect(requests).toEqual([
    { path: "/api/channels/c1/next-steps", method: "GET", body: undefined },
  ]);
});

test("请求下一步的变更 POST ending，并把结果放进缓存", async () => {
  const client = newClient();
  const steps: NextSteps = {
    messageId: "m1",
    suggestions: ["a", "b", "c"],
    source: "model",
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        path: String(input),
        method: init?.method ?? "GET",
        body: init?.body,
      });
      return Response.json({ nextSteps: steps });
    },
    { preconnect: originalFetch.preconnect },
  );
  const result = await client
    .getMutationCache()
    .build(client, requestNextStepsMutationOptions(client))
    .execute({ channelId: "c1", ending: "done" });
  expect(result).toEqual(steps);
  expect(requests[0]).toEqual({
    path: "/api/channels/c1/next-steps",
    method: "POST",
    body: JSON.stringify({ ending: "done" }),
  });
  expect(
    client.getQueryData<NextSteps | null>(channelKeys.nextSteps("c1")),
  ).toEqual(steps);
});
