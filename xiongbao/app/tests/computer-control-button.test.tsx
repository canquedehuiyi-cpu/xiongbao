import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, useState } from "react";
import {
  ComputerChatControls,
  ComputerControlButton,
  computerControlMode,
} from "@/components/computer/computer-controls";
import type { ControlState } from "@/lib/computers/control";
import { queryClient } from "@/query-client";

const originalFetch = globalThis.fetch;
beforeAll(() => GlobalRegistrator.register());
afterEach(() => {
  cleanup();
  // The fake server answers every path with the control state, the signed-in user's `/api/me`
  // included; left in the shared cache, that answer is the next file's "user" with no email.
  queryClient.clear();
  globalThis.fetch = originalFetch;
});
afterAll(() => GlobalRegistrator.unregister());

function server(initial: "bot" | "human" = "bot") {
  let state: ControlState = {
    holder: initial,
    since: "2026-09-26T00:00:00Z",
    requested: false,
    transitioning: false,
    resumeSnapshotRequired: false,
    recoveryRequired: false,
    ...(initial === "human"
      ? {
          request: {
            id: "request-1",
            status: "taken" as const,
            reason: "Please help",
            source: "manual" as const,
            createdAt: "2026-09-26T00:00:00Z",
            updatedAt: "2026-09-26T00:00:00Z",
          },
        }
      : {}),
  };
  const calls: { path: string; body: unknown }[] = [];
  let fail = false;
  let completeTake: (() => void) | undefined;
  let holdTake = false;
  globalThis.fetch = Object.assign(
    async (
      url: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const path = String(url);
      const body: unknown = init?.body
        ? JSON.parse(String(init.body))
        : undefined;
      calls.push({ path, body });
      if (fail && path.endsWith("/control/take"))
        return Response.json({ error: "Unavailable" }, { status: 503 });
      if (path.endsWith("/control/request"))
        state = {
          ...state,
          requested: true,
          request: {
            id: "request-1",
            status: "waiting",
            reason: "Manual control",
            source: "manual",
            createdAt: state.since,
            updatedAt: state.since,
          },
        };
      if (path.endsWith("/control/take")) {
        if (holdTake)
          await new Promise<void>((resolve) => {
            completeTake = resolve;
          });
        if (state.request)
          state = {
            ...state,
            requested: false,
            holder: "human",
            request: { ...state.request, status: "taken" },
          };
      }
      if (path.endsWith("/control/release") && state.request)
        state = {
          ...state,
          holder: "bot",
          request: { ...state.request, status: "completed" },
        };
      return Response.json(state);
    },
    { preconnect: () => undefined },
  );
  return {
    calls,
    fail: () => {
      fail = true;
    },
    recover: () => {
      fail = false;
    },
    delayTake: () => {
      holdTake = true;
    },
    finishTake: () => completeTake?.(),
    transition: () => {
      state = { ...state, transitioning: true };
    },
  };
}
function controls(botId = "control-test") {
  const view = render(
    <>
      <section aria-label="Chat">
        <ComputerControlButton computerId={botId} />
      </section>
      <section aria-label="电脑侧栏">
        <ComputerControlButton computerId={botId} />
      </section>
    </>,
  );
  return {
    ...view,
    chat: within(view.getByRole("region", { name: "Chat" })),
    sidebar: within(view.getByRole("region", { name: "电脑侧栏" })),
  };
}

test("chat and sidebar always show controls and update together using the exact request", async () => {
  const backend = server();
  const view = controls();
  await waitFor(() =>
    expect(
      view.chat.getByRole("button", { name: "接管" }).hasAttribute("disabled"),
    ).toBe(false),
  );
  fireEvent.click(view.chat.getByRole("button", { name: "接管" }));
  expect(
    await view.sidebar.findByRole("button", { name: "交还" }),
  ).toBeTruthy();
  expect(view.chat.getByRole("button", { name: "交还" })).toBeTruthy();
  fireEvent.click(view.sidebar.getByRole("button", { name: "交还" }));
  expect(await view.chat.findByRole("button", { name: "接管" })).toBeTruthy();
  expect(
    backend.calls
      .filter(
        (call) =>
          call.path.endsWith("/control/take") ||
          call.path.endsWith("/control/release"),
      )
      .map((call) => call.body),
  ).toEqual([{ requestId: "request-1" }, { requestId: "request-1" }]);
  expect(
    backend.calls.filter((call) => call.path.endsWith("/control/request")),
  ).toHaveLength(1);
});

test("an in-flight takeover disables both controls and prevents duplicate requests", async () => {
  const backend = server();
  backend.delayTake();
  const view = controls();
  await waitFor(() =>
    expect(
      view.chat.getByRole("button", { name: "接管" }).hasAttribute("disabled"),
    ).toBe(false),
  );
  fireEvent.click(view.chat.getByRole("button", { name: "接管" }));
  await waitFor(() =>
    expect(
      view.sidebar
        .getByRole("button", { name: "接管" })
        .hasAttribute("disabled"),
    ).toBe(true),
  );
  fireEvent.click(view.sidebar.getByRole("button", { name: "接管" }));
  backend.finishTake();
  await view.chat.findByRole("button", { name: "交还" });
  expect(
    backend.calls.filter((call) => call.path.endsWith("/control/take")),
  ).toHaveLength(1);
});

test("a failed takeover is visible in both surfaces and can be retried", async () => {
  const backend = server();
  backend.fail();
  const view = controls();
  await waitFor(() =>
    expect(
      view.chat.getByRole("button", { name: "接管" }).hasAttribute("disabled"),
    ).toBe(false),
  );
  fireEvent.click(view.chat.getByRole("button", { name: "接管" }));
  expect(await view.chat.findByRole("alert")).toBeTruthy();
  expect(view.sidebar.getByRole("alert")).toBeTruthy();
  backend.recover();
  fireEvent.click(view.sidebar.getByRole("button", { name: "接管" }));
  expect(await view.chat.findByRole("button", { name: "交还" })).toBeTruthy();
  expect(view.chat.queryByRole("alert")).toBeNull();
});

test("active human control is immediately offered as Hand back on mounting either surface", async () => {
  server("human");
  const view = controls();
  expect(await view.chat.findByRole("button", { name: "交还" })).toBeTruthy();
  expect(view.sidebar.getByRole("button", { name: "交还" })).toBeTruthy();
});

test("Strict Mode keeps chat and sidebar on one ownership store", async () => {
  const backend = server();
  const view = render(
    <StrictMode>
      <ComputerControlButton computerId="strict-control" />
      <ComputerControlButton computerId="strict-control" />
    </StrictMode>,
  );
  await waitFor(() =>
    expect(
      view
        .getAllByRole("button", { name: "接管" })
        .every((button) => !button.hasAttribute("disabled")),
    ).toBe(true),
  );
  fireEvent.click(view.getAllByRole("button", { name: "接管" })[0]!);
  await waitFor(() =>
    expect(view.getAllByRole("button", { name: "交还" })).toHaveLength(2),
  );
  expect(
    backend.calls.filter((call) => call.path.endsWith("/control/request")),
  ).toHaveLength(1);
});

test("a takeover stays shared when chat remounts before its response", async () => {
  const backend = server();
  backend.delayTake();
  const first = render(<ComputerControlButton computerId="remount-control" />);
  await waitFor(() =>
    expect(first.getByRole("button").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.click(first.getByRole("button"));
  await waitFor(() =>
    expect(
      backend.calls.some((call) => call.path.endsWith("/control/take")),
    ).toBe(true),
  );
  first.unmount();
  const second = render(<ComputerControlButton computerId="remount-control" />);
  expect(second.getByRole("button").hasAttribute("disabled")).toBe(true);
  backend.finishTake();
  expect(await second.findByRole("button", { name: "交还" })).toBeTruthy();
});

test("the labeled Computer toggle opens and closes without changing ownership", async () => {
  const backend = server();
  function Chat() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <ComputerChatControls
          computerId="toggle-control"
          open={open}
          onOpenChange={setOpen}
        />
        {open ? <p>Live computer sidebar</p> : null}
      </>
    );
  }
  const view = render(<Chat />);
  await waitFor(() =>
    expect(
      view.getByRole("button", { name: "接管" }).hasAttribute("disabled"),
    ).toBe(false),
  );
  fireEvent.click(view.getByRole("button", { name: "打开电脑" }));
  expect(view.getByText("Live computer sidebar")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "关闭电脑" }));
  expect(view.queryByText("Live computer sidebar")).toBeNull();
  expect(backend.calls.filter((call) => call.body)).toHaveLength(0);
});

test("an active human prompt opens once and does not fight closing the Computer", async () => {
  server("human");
  function Chat() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <ComputerChatControls
          computerId="human-toggle"
          open={open}
          onOpenChange={(next) => setOpen(next)}
        />
        {open ? <p>Live computer sidebar</p> : null}
      </>
    );
  }
  const view = render(<Chat />);
  expect(await view.findByText("Live computer sidebar")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "关闭电脑" }));
  view.rerender(<Chat />);
  expect(view.queryByText("Live computer sidebar")).toBeNull();
  expect(view.getByRole("button", { name: "交还" })).toBeTruthy();
});

test("both controls stay disabled while the current browser action drains", async () => {
  const backend = server();
  backend.transition();
  const view = controls("draining-control");
  expect(await view.chat.findByRole("status")).toBeTruthy();
  expect(view.sidebar.getByRole("status")).toBeTruthy();
  expect(
    view.chat.getByRole("button", { name: "接管" }).hasAttribute("disabled"),
  ).toBe(true);
  expect(
    view.sidebar.getByRole("button", { name: "接管" }).hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.click(view.chat.getByRole("button", { name: "接管" }));
  expect(backend.calls.filter((call) => call.body)).toHaveLength(0);
});

test("computerControlMode skips polling only when explicitly unpaired in device mode with no cloud computer", () => {
  const offline = {
    id: "dev-1",
    deviceId: "d1",
    name: "我的笔记本",
    platform: "darwin",
    online: false,
    pairedAt: "2026-12-01T00:00:00Z",
    lastSeenAt: null,
    roots: [],
    apps: [],
  };
  // Confirmed unpaired for owner in device mode (no cloud computer).
  expect(
    computerControlMode({
      computerId: "bot-1",
      employeesRunOn: "device",
      capabilitiesError: false,
      ownedByViewer: true,
      devices: [],
    }),
  ).toBe("unpaired");
  // Confirmed unpaired for non-owner ONLY when server explicitly sets unpaired: true.
  expect(
    computerControlMode({
      computerId: "bot-1",
      employeesRunOn: "device",
      capabilitiesError: false,
      ownedByViewer: false,
      sidebarEnvironment: { kind: "device", unpaired: true },
    }),
  ).toBe("unpaired");
  // Paired device offline: MUST keep polling.
  expect(
    computerControlMode({
      computerId: "bot-1",
      employeesRunOn: "device",
      capabilitiesError: false,
      ownedByViewer: true,
      devices: [offline],
    }),
  ).toBe("poll");
  // Stale/conflicting sidebar naming a device: fail closed and keep polling.
  expect(
    computerControlMode({
      computerId: "bot-1",
      employeesRunOn: "device",
      capabilitiesError: false,
      ownedByViewer: true,
      sidebarEnvironment: { kind: "device", deviceName: "旧电脑" },
      devices: [],
    }),
  ).toBe("poll");
  // Unknown/loading capabilities: checking (not unpaired).
  expect(
    computerControlMode({
      computerId: "bot-1",
      employeesRunOn: undefined,
      capabilitiesError: false,
      ownedByViewer: true,
    }),
  ).toBe("checking");
  // Capabilities error, devices error, sidebar error, cloud mode, non-owner without confirmation: ALL poll.
  expect(
    computerControlMode({
      computerId: "bot-1",
      employeesRunOn: undefined,
      capabilitiesError: true,
      ownedByViewer: true,
    }),
  ).toBe("poll");
  expect(
    computerControlMode({
      computerId: "bot-1",
      employeesRunOn: "device",
      capabilitiesError: false,
      ownedByViewer: true,
      devicesError: true,
    }),
  ).toBe("poll");
  expect(
    computerControlMode({
      computerId: "bot-1",
      employeesRunOn: "device",
      capabilitiesError: false,
      ownedByViewer: true,
      devices: [],
      sidebarError: true,
    }),
  ).toBe("poll");
  expect(
    computerControlMode({
      computerId: "bot-1",
      employeesRunOn: "cloud",
      capabilitiesError: false,
      ownedByViewer: true,
      devices: [],
    }),
  ).toBe("poll");
  expect(
    computerControlMode({
      computerId: "bot-1",
      employeesRunOn: "device",
      capabilitiesError: false,
      ownedByViewer: false,
      sidebarEnvironment: { kind: "device" },
    }),
  ).toBe("poll");
});

test("unpaired ComputerChatControls shows 未连接 with zero /control polls and no red alert, while poll mode keeps 503 protection", async () => {
  const hits: string[] = [];
  globalThis.fetch = Object.assign(
    async (url: Parameters<typeof fetch>[0]) => {
      hits.push(String(url));
      return Response.json({ error: "offline" }, { status: 503 });
    },
    { preconnect: () => undefined },
  );

  const unpairedView = render(
    <ComputerChatControls
      computerId="unpaired-bot"
      controlMode="unpaired"
      open={false}
      onOpenChange={() => {}}
    />,
  );
  const btn = unpairedView.getByRole("button", { name: "未连接电脑" });
  expect(btn.textContent).toContain("未连接");
  expect(btn.hasAttribute("disabled")).toBe(true);
  expect(unpairedView.queryByRole("alert")).toBeNull();
  expect(unpairedView.queryByRole("button", { name: "接管" })).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(hits.filter((path) => path.includes("/control"))).toHaveLength(0);
  unpairedView.unmount();

  const polledView = render(
    <ComputerChatControls
      computerId="offline-paired-bot"
      controlMode="poll"
      open={false}
      onOpenChange={() => {}}
    />,
  );
  await waitFor(() => {
    expect(
      hits.filter((path) => path.includes("/offline-paired-bot/control"))
        .length,
    ).toBeGreaterThanOrEqual(1);
    expect(polledView.getByRole("alert").textContent).toContain(
      "没能确认浏览器由谁操作，输入已暂停",
    );
  });
  expect(
    polledView.getByRole("button", { name: "接管" }).hasAttribute("disabled"),
  ).toBe(true);
});
