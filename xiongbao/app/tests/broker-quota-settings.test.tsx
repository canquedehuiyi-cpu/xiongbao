import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrokerQuotaSection } from "@/components/settings/team/broker-quota-section";
import { settleReactWork } from "./settle-react-work";

/**
 * 团队管理 › 第三方应用额度（own-apps 规格 §5.5）：管理员改每人每天通过第三方平台调用应用、浏览应用目录的
 * 次数，0 表示不限。两行各开一个对话框，保存时两个数一起发（`PUT /api/plugins/quota`），被拒时把服务器的原话
 * 写出来。整节只在团队管理页上，那一页只有团队版管理员进得去。
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const writes: { request: string; body: unknown }[] = [];
function serving(
  quota: { callsPerDay: number; browsesPerDay: number },
  refuse?: string,
) {
  writes.length = 0;
  let current = quota;
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "PUT") {
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : null;
      writes.push({ request: `${method} ${String(input)}`, body });
      if (refuse) return Response.json({ error: refuse }, { status: 403 });
      current = body;
      return Response.json(body);
    }
    return Response.json(current);
  }) as unknown as typeof fetch;
}

function draw() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <BrokerQuotaSection />
    </QueryClientProvider>,
  );
}

test("the two daily limits are summarised, and 0 reads as unlimited", async () => {
  serving({ callsPerDay: 2000, browsesPerDay: 0 });
  const view = draw();
  expect(await view.findByText("每日调用")).toBeTruthy();
  expect(view.getByText("每人每天 2000 次")).toBeTruthy();
  expect(view.getByText("每日浏览")).toBeTruthy();
  expect(view.getByText("不限")).toBeTruthy();
});

test("changing the call limit saves it with the browse limit unchanged", async () => {
  serving({ callsPerDay: 2000, browsesPerDay: 200 });
  const view = draw();
  const user = userEvent.setup({ document });
  await user.click(await view.findByRole("button", { name: /每日调用/ }));
  const field = await view.findByLabelText("每人每天最多调用几次");
  await user.clear(field);
  await user.type(field, "500");
  await user.click(view.getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(writes).toEqual([
      {
        request: "PUT /api/plugins/quota",
        body: { callsPerDay: 500, browsesPerDay: 200 },
      },
    ]),
  );
  expect(await view.findByText("每人每天 500 次")).toBeTruthy();
});

test("a number that is not a whole count cannot be saved", async () => {
  serving({ callsPerDay: 2000, browsesPerDay: 200 });
  const view = draw();
  const user = userEvent.setup({ document });
  await user.click(await view.findByRole("button", { name: /每日浏览/ }));
  const field = await view.findByLabelText("每人每天最多浏览几次");
  await user.clear(field);
  await user.type(field, "-1");
  expect(
    (view.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(writes).toEqual([]);
});

test("a refusal from the server is shown in its own words", async () => {
  serving(
    { callsPerDay: 2000, browsesPerDay: 200 },
    "你的管理员身份没能确认，没有改变任何东西。",
  );
  const view = draw();
  const user = userEvent.setup({ document });
  await user.click(await view.findByRole("button", { name: /每日浏览/ }));
  const field = await view.findByLabelText("每人每天最多浏览几次");
  await user.clear(field);
  await user.type(field, "0");
  await user.click(view.getByRole("button", { name: "保存" }));
  expect((await view.findByRole("alert")).textContent).toBe(
    "你的管理员身份没能确认，没有改变任何东西。",
  );
  expect(writes).toEqual([
    {
      request: "PUT /api/plugins/quota",
      body: { callsPerDay: 2000, browsesPerDay: 0 },
    },
  ]);
  // 被拒以后行上的数不变。
  expect(view.getByText("每人每天 200 次")).toBeTruthy();
});
