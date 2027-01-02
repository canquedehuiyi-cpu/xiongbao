import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MyDevices } from "@/components/settings/my-devices";
import { authKeys } from "@/lib/auth/queries";
import { deploymentKeys } from "@/lib/deployment/queries";
import { deviceKeys, type RegisteredDevice } from "@/lib/devices/queries";
import { quotaKeys } from "@/lib/quota/queries";

/**
 * Ticket 016 acceptance, at the screen where a person actually decides it: pairing a machine has to
 * give them something they can type, and a list has to say which machines are here now.
 *
 * The device rows are seeded rather than fetched, because the two things worth asserting are the write
 * the button makes and the command the answer turns into.
 */
beforeAll(() => GlobalRegistrator.register());
afterEach(() => {
  cleanup();
  calls.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(() => GlobalRegistrator.unregister());

const originalFetch = globalThis.fetch;
const calls: { method: string; path: string; body?: string }[] = [];

const studio: RegisteredDevice = {
  id: "device-1",
  deviceId: "studio-1",
  name: "Studio desktop",
  platform: "win32",
  lastSeenAt: new Date().toISOString(),
  online: true,
};

const laptop: RegisteredDevice = {
  ...studio,
  id: "device-2",
  deviceId: "laptop-2",
  name: "Travel laptop",
  lastSeenAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  online: false,
};

function draw(
  devices: RegisteredDevice[],
  employeesRunOn?: "cloud" | "device",
) {
  const status: { value: { state: string; deviceId?: string } } = {
    value: { state: "waiting" },
  };
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(deviceKeys.list(), [...devices]);
  queryClient.setQueryData(deploymentKeys.capabilities(), { employeesRunOn });

  globalThis.fetch = (async (
    path: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = String(path);
    calls.push({
      method: init?.method ?? "GET",
      path: url,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (url.includes("/trust")) {
      const trusted = JSON.parse(String(init?.body)).trusted as boolean;
      return new Response(
        JSON.stringify({
          app: {
            ref: "app_AAAAAAAAAAAAAAAAAAAAAA",
            name: "Excel",
            trustReadOnly: trusted,
          },
        }),
        { status: 200 },
      );
    }
    if (url === "/api/devices/pair/pending")
      return new Response(JSON.stringify({ count: 0, latestExpiresAt: null }), {
        status: 200,
      });
    if (url === "/api/devices/pair/status")
      return new Response(JSON.stringify(status.value), { status: 200 });
    if (url === "/api/devices/pair/cancel") {
      if (status.value.state !== "used")
        status.value = { state: "unavailable" };
      return new Response(null, { status: 204 });
    }
    if (url === "/api/devices/pair") {
      return new Response(
        JSON.stringify({
          code: "K7M2QP4R",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        { status: 201 },
      );
    }
    return new Response(JSON.stringify({ devices }), { status: 200 });
  }) as typeof fetch;

  return {
    status,
    queryClient,
    view: render(
      <QueryClientProvider client={queryClient}>
        <MyDevices />
      </QueryClientProvider>,
    ),
  };
}

test("the list says which machines are here now", async () => {
  const { view } = draw([studio, laptop]);

  expect(await view.findByText("Studio desktop")).toBeTruthy();
  expect(view.getByText("已连接")).toBeTruthy();
  // An absent machine is said to be absent, with the last moment it was seen — not left blank.
  expect(view.getByText(/最后在线 /)).toBeTruthy();
});

/** 收起来的 `<details>` 之外，人一眼看得到的字。 */
function visibleText(root: HTMLElement): string {
  const copy = root.cloneNode(true) as HTMLElement;
  for (const details of copy.querySelectorAll("details:not([open])"))
    for (const child of [...details.children])
      if (child.tagName !== "SUMMARY") child.remove();
  return copy.textContent ?? "";
}

test("a connected computer comes first: that it is connected, what it is for and what is missing; pairing another is the smaller step", async () => {
  const { view } = draw(
    [
      {
        ...studio,
        roots: [
          { ref: "root_a", name: "合同", mode: "read" },
          { ref: "root_b", name: "报表", mode: "write" },
        ],
      },
      laptop,
    ],
    "cloud",
  );
  await view.findByText("Studio desktop");
  const text = visibleText(view.container);
  expect(text).toContain("已连接");
  expect(text).toContain("· Windows");
  expect(text).toContain("员工现在可以");
  expect(text).toContain("每个任务都先请你当场允许");
  expect(text).toContain("合同（只能读）、报表（可以改）");
  // The one that is away says how it comes back, and what it is for once it does.
  expect(text).toContain("不在线，最后在线");
  expect(text).toContain(
    "通常会自动连上。一直连不上，就在那台电脑上重新连接一次。",
  );
  expect(text).toContain("连上以后，员工可以");
  // It shares no folder, and says so once: the other one has two.
  expect(view.getAllByText("还缺什么")).toHaveLength(1);
  // The devices are read before the button that adds another.
  const add = view.getByRole("button", { name: "配对另一台电脑" });
  expect(
    view.getByText("Studio desktop").compareDocumentPosition(add) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  // Nothing about how it connects before somebody opens 技术细节.
  for (const technical of ["端口", "网络地址转换", "win32", "studio-1"])
    expect(text).not.toContain(technical);
  expect(view.getAllByText("技术细节")).toHaveLength(2);
  expect(view.container.textContent).toContain("不开放任何端口");
});

test("with no computer the page says chatting needs none, and does not say so where employees run on one", async () => {
  const cloud = draw([], "cloud");
  expect(
    await cloud.view.findByText("还没有连接电脑，不影响聊天。"),
  ).toBeTruthy();
  cleanup();
  const onDevice = draw([], "device");
  expect(
    await onDevice.view.findByText(/要员工动手做事时再连接一台/),
  ).toBeTruthy();
  expect(onDevice.view.container.textContent).not.toContain("不影响聊天");
});

test("what is uncertain stays in the open, with the way to settle it", async () => {
  const { view } = draw([{ ...studio, uncertain: 2 }], "cloud");
  await view.findByText("Studio desktop");
  const text = visibleText(view.container);
  expect(text).toContain("2 项结果不明，已暂停自动执行");
  expect(text).toContain("核查并恢复");
});

test("a device with apps shows 本机应用：Excel、Blender, and one without shows none", async () => {
  const { view } = draw([
    {
      ...studio,
      apps: [
        { ref: "app_AAAAAAAAAAAAAAAAAAAAAA", name: "Excel" },
        { ref: "app_BBBBBBBBBBBBBBBBBBBBBB", name: "Blender" },
      ],
    },
    laptop,
  ]);

  expect(await view.findByText(/本机应用：Excel、Blender/)).toBeTruthy();
  expect(view.queryAllByText(/本机应用：/)).toHaveLength(1);
});

test("each local app has its own 只读免审 switch, off until the owner turns it on, and turning it on is a write against that app alone", async () => {
  const { view } = draw([
    {
      ...studio,
      apps: [
        {
          ref: "app_AAAAAAAAAAAAAAAAAAAAAA",
          name: "Excel",
          trustReadOnly: false,
        },
        {
          ref: "app_BBBBBBBBBBBBBBBBBBBBBB",
          name: "Blender",
          trustReadOnly: true,
        },
      ],
    },
  ]);

  const excel = await view.findByRole("switch", { name: "只读免审：Excel" });
  const blender = view.getByRole("switch", { name: "只读免审：Blender" });
  expect(excel.getAttribute("aria-checked")).toBe("false");
  expect(blender.getAttribute("aria-checked")).toBe("true");
  // The person is told why it is off by default before they reach for it.
  expect(view.getByText(/这里无法核实/)).toBeTruthy();

  await userEvent
    .setup({ document: view.baseElement.ownerDocument })
    .click(excel);

  await waitFor(() =>
    expect(
      calls.some(
        (c) =>
          c.method === "PUT" &&
          c.path.endsWith(
            "/api/devices/device-1/apps/app_AAAAAAAAAAAAAAAAAAAAAA/trust",
          ) &&
          c.body === JSON.stringify({ trusted: true }),
      ),
    ).toBeTrue(),
  );
});

test("an app list from an older server, without the trust field, shows no switches", async () => {
  const { view } = draw([
    {
      ...studio,
      apps: [{ ref: "app_AAAAAAAAAAAAAAAAAAAAAA", name: "Excel" }],
    },
  ]);

  expect(await view.findByText(/本机应用：Excel/)).toBeTruthy();
  expect(view.queryAllByRole("switch")).toHaveLength(0);
});

test("a device with an empty apps list shows no 本机应用 line", async () => {
  const { view } = draw([{ ...studio, apps: [] }]);

  expect(await view.findByText("Studio desktop")).toBeTruthy();
  expect(view.queryAllByText(/本机应用/)).toHaveLength(0);
});

test("pairing mints a code and shows the desktop app's two fields, with the command as a fallback", async () => {
  const { view } = draw([]);

  await userEvent
    .setup({ document: view.baseElement.ownerDocument })
    .click(await view.findByRole("button", { name: "配对一台电脑" }));

  await waitFor(() =>
    expect(calls.some((c) => c.path.includes("/api/devices/pair"))).toBeTrue(),
  );
  // The two fields the desktop app asks for, each alone, so neither is pasted with anything around
  // it: the app's code field refuses a value with a space, which is what the whole command has.
  // Exact-text queries: each matches only an element holding that value and nothing else.
  expect(await view.findByText("K7M2QP4R")).toBeTruthy();
  expect(view.getByText(window.location.origin)).toBeTruthy();
  // The source-checkout command is still there, for a runner started from a checkout.
  const command = view.getByText(/--pair K7M2QP4R/);
  expect(command.textContent).toContain("--server");
});

test("the pairing card says by itself that the computer connected, for a new one and for one paired again", async () => {
  for (const [before, after, name] of [
    [[], [studio], "Studio desktop"],
    [
      [{ ...studio, pairedAt: "2026-12-01T00:00:00.000Z" }],
      [{ ...studio, pairedAt: "2026-12-26T00:00:00.000Z" }],
      "Studio desktop",
    ],
  ] as const) {
    const { view, queryClient, status } = draw([...before]);
    await userEvent
      .setup({ document: view.baseElement.ownerDocument })
      .click(await view.findByRole("button", { name: /^配对.*电脑$/ }));
    expect(await view.findByText("K7M2QP4R")).toBeTruthy();
    expect(view.queryByText(/已经连接，可以用了/)).toBeNull();
    status.value = { state: "used", deviceId: studio.deviceId };
    queryClient.setQueryData(deviceKeys.list(), [...after]);
    expect(
      await view.findByText(`「${name}」已经连接，可以用了。`),
    ).toBeTruthy();
    // The code is spent, so it is gone from the screen.
    expect(view.queryByText("K7M2QP4R")).toBeNull();
    cleanup();
  }
});

test("pairing names the desktop app by its window title, with the space between product and 设备端", async () => {
  const { view } = draw([]);

  await userEvent
    .setup({ document: view.baseElement.ownerDocument })
    .click(await view.findByRole("button", { name: "配对一台电脑" }));

  // The desktop app's window is titled 「熊宝数字员工 设备端」 (tauri.conf.json productName); a person
  // looks for that exact title, so the sentence must not run the two words together.
  const step = await view.findByText(/还没有安装/);
  expect(step.textContent).toContain("打开「熊宝数字员工 设备端」");
});

test("pairing says the steps on the other computer in order: install or open, unfold 用配对码连接, then the two values", async () => {
  const { queryClient, view } = draw([]);
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
  const steps = () =>
    view.getAllByRole("listitem").map((item) => item.textContent ?? "");
  await view.findByText("K7M2QP4R");
  expect(steps()).toHaveLength(3);
  expect(steps()[0]).toContain("找管理员要安装包，装好再打开。");
  expect(steps()[1]).toContain("点开「用配对码连接」。");
  expect(steps()[2]).toContain("填上下面两项，点「配对」。");
  expect(view.queryByRole("link", { name: "下载安装包" })).toBeNull();
  // Only an administrator can do something about there being no link.
  expect(view.container.textContent).not.toContain("DEVICE_DOWNLOAD_URL");
  act(() => {
    queryClient.setQueryData(authKeys.currentUser(), { role: "admin" });
  });
  await view.findByText(/XIONGBAO_DEVICE_DOWNLOAD_URL/);

  // The operator said where the app is: the same step leads there, for everybody.
  act(() => {
    queryClient.setQueryData(deploymentKeys.capabilities(), {
      deviceDownloadUrl: "https://files.example.com/device",
    });
  });
  const link = await view.findByRole("link", { name: "下载安装包" });
  expect(link.getAttribute("href")).toBe("https://files.example.com/device");
  expect(steps()[0]).not.toContain("找管理员");
  expect(view.container.textContent).not.toContain("DEVICE_DOWNLOAD_URL");
});

test("the words for the steps are the ones on the desktop app's own screen", () => {
  const client = readFileSync(
    join(import.meta.dir, "../../desktop-device/ui/index.html"),
    "utf8",
  );
  expect(client).toContain("<summary>用配对码连接</summary>");
  expect(client).toContain('<button type="submit">配对</button>');
  expect(client).toContain("更换服务器</button>");
  expect(client).toContain("<summary>高级</summary>");
});

test("removing a device asks first, and is then a delete against that device alone", async () => {
  const { view } = draw([studio, { ...laptop, queued: 3 }]);
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  const deletes = () => calls.filter((call) => call.method === "DELETE");
  const remove = await view.findByRole("button", {
    name: "移除 Travel laptop",
  });

  // A double click opens the question and answers nothing: the question is not drawn under the cursor.
  await user.dblClick(remove);
  const asking = view.getByRole("group", { name: "移除「Travel laptop」" });
  expect(asking.textContent).toContain(
    "有 3 项操作在等它上线，移除后作废，不再执行。",
  );
  expect(asking.textContent).not.toContain("它现在连着");
  await user.click(view.getByRole("button", { name: "取消" }));
  expect(view.queryByRole("group", { name: /^移除/ })).toBeNull();
  // By keyboard: Enter opens it, and one more by habit takes it back, with the focus where it was.
  remove.focus();
  await user.keyboard("{Enter}");
  expect(view.getByRole("group", { name: /^移除/ })).toBeTruthy();
  await user.keyboard("{Enter}");
  expect(view.queryByRole("group", { name: /^移除/ })).toBeNull();
  expect(document.activeElement).toBe(remove);
  expect(deletes()).toEqual([]);

  await user.click(remove);
  await user.click(view.getByRole("button", { name: "确认移除" }));
  await waitFor(() =>
    expect(deletes().map((call) => call.path)).toEqual([
      "/api/devices/device-2",
    ]),
  );
});

test("removing a connected computer says what stops halfway, and which one this is", async () => {
  inTheClient("studio-1");
  try {
    const { view } = draw([{ ...studio, queued: 1, uncertain: 2 }]);
    await userEvent
      .setup({ document: view.baseElement.ownerDocument })
      .click(await view.findByRole("button", { name: "移除 Studio desktop" }));
    const text =
      view.getByRole("group", { name: "移除「Studio desktop」" }).textContent ??
      "";
    expect(text).toContain("这就是你正在用的这台电脑。");
    expect(text).toContain("移除后马上断开");
    expect(text).toContain("有 1 项操作还没做完，没开始的会作废，不再执行。");
    expect(text).toContain("有 2 项操作结果不明，还没核查。");
    expect(text).toContain("那台电脑上的文件不受影响。");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
  } finally {
    delete window.xiongbaoDevice;
  }
});

test("this very computer, not getting through, can be connected again from its own card", async () => {
  inTheClient("studio-1");
  const originalOpen = window.open;
  const opened: string[] = [];
  window.open = ((url: string) => {
    opened.push(url);
    return null;
  }) as typeof window.open;
  try {
    const { view } = draw([{ ...studio, online: false }]);
    await userEvent
      .setup({ document: view.baseElement.ownerDocument })
      .click(await view.findByRole("button", { name: "重新连接这台电脑" }));
    expect(opened).toEqual(["/__xiongbao-device/connect"]);
    expect(view.queryByText(/这台电脑还没有连接/)).toBeNull();
  } finally {
    window.open = originalOpen;
    delete window.xiongbaoDevice;
  }
});

test("with two connected, the page says which one employees use and moves them on one press", async () => {
  const both = [
    { ...studio, inUse: true },
    { ...laptop, online: true, inUse: false },
  ];
  const { view } = draw(both);
  await view.findByText("Travel laptop");
  const card = (id: string) =>
    view.container.querySelector(`[data-device="${id}"]`)?.textContent;
  expect(card("device-1")).toContain("员工用的是这台");
  expect(card("device-2")).not.toContain("员工用的是这台");
  expect(
    view.queryByRole("button", { name: "让员工改用 Studio desktop" }),
  ).toBeNull();
  await userEvent
    .setup({ document: view.baseElement.ownerDocument })
    .click(view.getByRole("button", { name: "让员工改用 Travel laptop" }));
  await waitFor(() =>
    expect(
      calls.filter((call) => call.method === "POST").map((call) => call.path),
    ).toEqual(["/api/devices/device-2/use"]),
  );
});

test("one computer needs no word about which, and one that is off cannot be switched to", async () => {
  const { view } = draw([{ ...studio, inUse: true }]);
  await view.findByText("Studio desktop");
  expect(view.container.textContent).not.toContain("员工用的是这台");
  cleanup();
  const two = draw([
    { ...studio, inUse: true },
    { ...laptop, online: false, inUse: false },
  ]);
  await two.view.findByText("Travel laptop");
  expect(two.view.queryByRole("button", { name: /^让员工改用/ })).toBeNull();
});

test("none said to be the one: the page says so first, and one press says it", async () => {
  const none = [
    { ...studio, inUse: false },
    { ...laptop, inUse: false },
  ];
  const { view } = draw(none);
  await view.findByText(/还没有选员工用哪一台电脑/);
  expect(view.container.textContent).toContain("会先停下来问你");
  // The one that is off waits; nothing is said to be 「改」, as there is nothing to change from.
  expect(view.queryByRole("button", { name: /Travel laptop.*用|改用/ })).toBe(
    null,
  );
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  const use = view.getByRole("button", { name: "让员工用 Studio desktop" });
  // What the server answers from here on.
  none[0] = { ...studio, inUse: true };
  await user.click(use);
  await waitFor(() =>
    expect(
      calls.filter((call) => call.method === "POST").map((call) => call.path),
    ).toEqual(["/api/devices/device-1/use"]),
  );
  await waitFor(() =>
    expect(view.queryByText(/还没有选员工用哪一台电脑/)).toBeNull(),
  );
  // An older server, and one where every task picks its own, say nothing about it.
  cleanup();
  const silent = draw([studio, laptop]);
  await silent.view.findByText("Travel laptop");
  expect(silent.view.queryByText(/还没有选员工用哪一台电脑/)).toBeNull();
});

test("a second computer paired from here does not take the work: the card says which one is used and how to change it", async () => {
  const { view, queryClient, status } = draw([{ ...studio, inUse: true }]);
  await userEvent
    .setup({ document: view.baseElement.ownerDocument })
    .click(await view.findByRole("button", { name: "配对另一台电脑" }));
  await view.findByText("K7M2QP4R");
  status.value = { state: "used", deviceId: laptop.deviceId };
  queryClient.setQueryData(deviceKeys.list(), [
    { ...studio, inUse: true },
    { ...laptop, online: true, inUse: false },
  ]);
  const said = (await view.findByText(/「Travel laptop」已经连接。/)).closest(
    '[role="status"]',
  );
  expect(said?.textContent).toContain(
    "员工用的还是「Studio desktop」，不会自己换。要换成新连接的，在上面点「改用这台」。",
  );
  expect(said?.textContent).not.toContain("可以用了");
});

test("removing the one employees use says that no other takes its place by itself", async () => {
  const { view } = draw([
    { ...studio, inUse: true },
    { ...laptop, inUse: false },
  ]);
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(
    await view.findByRole("button", { name: "移除 Studio desktop" }),
  );
  const asking = () => view.getByRole("group", { name: /^移除/ }).textContent;
  expect(asking()).toContain("移除后不会自己换到别的电脑");
  await user.click(view.getByRole("button", { name: "取消" }));
  await user.click(view.getByRole("button", { name: "移除 Travel laptop" }));
  expect(asking()).not.toContain("员工用的是这台");
});

test("computers of one name are told apart, and one of its own name needs no number", async () => {
  const twin = {
    ...laptop,
    id: "device-3",
    deviceId: "laptop-00c4d2",
    name: studio.name,
    pairedAt: "2024-03-02T04:00:00.000Z",
  };
  const { view } = draw([studio, twin, laptop]);
  await view.findByText("Travel laptop");
  const line = (id: string) =>
    view.container.querySelector(`[data-device="${id}"] h3 + p`)?.textContent;
  expect(line("device-1")).toBe("已连接· Windows· 编号尾号 udio-1");
  expect(line("device-3")).toContain("· 2024年3月2日配对· 编号尾号 00c4d2");
  expect(line("device-2")).not.toContain("编号");
});

test("a refusal from the server is said on the screen in its own words", async () => {
  const { view } = draw([]);
  globalThis.fetch = (async (
    _path: Parameters<typeof fetch>[0],
    _init?: Parameters<typeof fetch>[1],
  ) =>
    new Response(
      JSON.stringify({ error: "This deployment has pairing switched off." }),
      { status: 403 },
    )) as typeof fetch;

  await userEvent
    .setup({ document: view.baseElement.ownerDocument })
    .click(await view.findByRole("button", { name: "配对一台电脑" }));

  // The server's sentence rather than a generic one: "pairing is switched off" is the answer, and a
  // fallback would send the person looking for a bug that is not there.
  expect(await view.findByText(/pairing switched off/i)).toBeTruthy();
});

test("reviewing an uncertain action requires a note and an explicit check before saving", async () => {
  const { view } = draw([{ ...studio, uncertain: 1 }]);
  const action = {
    key: "lost-ack",
    action: "files.write",
    payload: { path: "proof.txt", append: true },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    review: null,
  };
  let saved: Record<string, unknown> | undefined;
  globalThis.fetch = (async (path, init) => {
    const url = String(path);
    if (init?.method === "POST") {
      saved = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({ ok: true, uncertain: 0, paused: false }),
      );
    }
    return new Response(
      JSON.stringify(
        url.endsWith("/actions")
          ? { actions: [action] }
          : { devices: [{ ...studio, uncertain: saved ? 0 : 1 }] },
      ),
    );
  }) as typeof fetch;
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "核查并恢复" }));
  expect(await view.findByText(/proof.txt/)).toBeTruthy();
  const submit = (await view.findByRole("button", {
    name: "保存核查结果",
  })) as HTMLButtonElement;
  expect(submit.disabled).toBeTrue();
  await user.type(
    view.getByRole("textbox", { name: "核查说明" }),
    "I checked the file and stopped the related command.",
  );
  expect(submit.disabled).toBeTrue();
  expect(saved).toBeUndefined();
  await user.click(view.getByRole("checkbox", { name: /我已在设备上核查/ }));
  expect(submit.disabled).toBeFalse();
  await user.click(submit);
  await waitFor(() =>
    expect(saved).toMatchObject({
      key: "lost-ack",
      confirmedChecked: true,
      resolution: "checked_executed",
    }),
  );
  expect(
    await view.findByText("核查已保存，后续动作可以继续；原动作不会重放。"),
  ).toBeTruthy();
});

test("a rejected review keeps the paused receipt visible and displays the server error", async () => {
  const { view } = draw([{ ...studio, uncertain: 1 }]);
  globalThis.fetch = (async (_path, init) =>
    new Response(
      JSON.stringify(
        init?.method === "POST"
          ? {
              error: "This action is not awaiting review. Refresh its receipt.",
            }
          : {
              actions: [
                {
                  key: "lost",
                  action: "exec",
                  payload: { command: "echo marker" },
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  review: null,
                },
              ],
            },
      ),
      { status: init?.method === "POST" ? 409 : 200 },
    )) as typeof fetch;
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "核查并恢复" }));
  await user.type(
    await view.findByRole("textbox", { name: "核查说明" }),
    "Checked command status.",
  );
  await user.click(view.getByRole("checkbox", { name: /我已在设备上核查/ }));
  await user.click(view.getByRole("button", { name: "保存核查结果" }));
  expect(await view.findByRole("alert")).toBeTruthy();
  expect(view.getByText(/Refresh its receipt/)).toBeTruthy();
  expect(view.getByText(/项结果不明，已暂停/)).toBeTruthy();
});

/** 设备端写在它自己窗口里那一页上的话（`desktop-device/src-tauri/src/workspace.rs` 的 `page_note`）。 */
function inTheClient(deviceId: string | null) {
  window.xiongbaoDevice = Object.freeze({ version: "0.2.29", deviceId });
  window.dispatchEvent(new Event("xiongbao-device"));
}

test("inside the desktop client, the computer in front of the person is connected with one button and no code", async () => {
  inTheClient(null);
  const originalOpen = window.open;
  const opened: string[] = [];
  window.open = ((url: string) => {
    opened.push(url);
    return null;
  }) as typeof window.open;
  try {
    const { queryClient, view } = draw([]);
    await userEvent
      .setup({ document })
      .click(await view.findByRole("button", { name: "连接这台电脑" }));
    expect(opened).toEqual(["/__xiongbao-device/connect"]);
    // Pairing another computer stays, as the smaller step; no code was minted for this one.
    expect(view.getByRole("button", { name: "配对另一台电脑" })).toBeTruthy();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    // The client says who this computer is once it is paired, and the list has it by then.
    act(() => {
      queryClient.setQueryData(deviceKeys.list(), [studio, laptop]);
      inTheClient("studio-1");
    });
    await view.findByText("· 就是这台电脑");
    expect(view.queryByRole("button", { name: "连接这台电脑" })).toBeNull();
  } finally {
    window.open = originalOpen;
    delete window.xiongbaoDevice;
  }
});

test("with the plan's seats full it says to remove one first, instead of buttons that would be refused", async () => {
  const seats = (devices: number) => ({
    plan: { id: "free", name: "Free" },
    limits: { devices },
  });
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  try {
    const { queryClient, view } = draw([laptop], "cloud");
    // The read this screen makes of itself has answered (with nothing) before the plan is set.
    await waitFor(() =>
      expect(queryClient.getQueryData(quotaKeys.usage())).toBeDefined(),
    );
    act(() => {
      queryClient.setQueryData(quotaKeys.usage(), seats(1));
    });
    await view.findByText(/你的套餐最多连接 1 台电脑，不在线的也算。/);
    expect(
      view.getByText("先移除下面一台不再用的电脑，再连接这一台。"),
    ).toBeTruthy();
    expect(view.queryByRole("button", { name: "连接这台电脑" })).toBeNull();
    expect(view.queryByRole("button", { name: /^配对/ })).toBeNull();
    expect(
      view.getByRole("button", { name: "移除 Travel laptop" }),
    ).toBeTruthy();
    // 还有空位，或者移除了一台，就和平时一样。
    act(() => {
      queryClient.setQueryData(quotaKeys.usage(), seats(3));
    });
    await view.findByRole("button", { name: "连接这台电脑" });
    expect(view.getByRole("button", { name: "配对另一台电脑" })).toBeTruthy();
    expect(view.container.textContent).not.toContain("套餐");
  } finally {
    delete window.xiongbaoDevice;
  }
});

test("a computer removed here, or paired to another account, can be connected again", async () => {
  inTheClient("gone-3");
  try {
    const { view } = draw([laptop]);
    expect(await view.findByText("这台电脑还没有连接")).toBeTruthy();
  } finally {
    delete window.xiongbaoDevice;
  }
});

test("anything else calling itself the client is not believed", async () => {
  for (const said of [null, "0.2.29", {}, { version: 3 }]) {
    window.xiongbaoDevice = said;
    const { view } = draw([]);
    expect(
      await view.findByRole("button", { name: "配对一台电脑" }),
    ).toBeTruthy();
    expect(view.queryByRole("button", { name: "连接这台电脑" })).toBeNull();
    cleanup();
  }
  delete window.xiongbaoDevice;
});

test("cancel invalidates just the displayed code by body and waits for confirmation", async () => {
  const { view } = draw([]);
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
  const stop = await view.findByRole("button", { name: "取消配对" });
  const fetchBefore = globalThis.fetch;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  globalThis.fetch = (async (path, init) => {
    if (String(path).endsWith("/cancel")) await pending;
    return fetchBefore(path, init);
  }) as typeof fetch;
  await user.click(stop);
  expect(view.getByText("K7M2QP4R")).toBeTruthy();
  expect(
    (view.getByRole("button", { name: "正在取消…" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  finish();
  await view.findByRole("button", { name: "配对一台电脑" });
  expect(view.queryByText("K7M2QP4R")).toBeNull();
  expect(calls.filter((c) => c.path.includes("/cancel"))).toEqual([
    {
      method: "POST",
      path: "/api/devices/pair/cancel",
      body: JSON.stringify({ code: "K7M2QP4R" }),
    },
  ]);
});
test("an offline or incompatible server never appears to have cancelled the code", async () => {
  const { view } = draw([]);
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
  const stop = await view.findByRole("button", { name: "取消配对" });
  const previous = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async (path, init) => {
    if (String(path).endsWith("/cancel")) {
      attempts++;
      if (attempts === 1) throw new TypeError("offline");
      if (attempts === 2)
        return new Response("<html>old server</html>", { status: 200 });
    }
    return previous(path, init);
  }) as typeof fetch;
  await user.click(stop);
  for (let i = 0; i < 2; i++) {
    expect((await view.findByRole("alert")).textContent).toContain(
      "可能仍然有效",
    );
    expect(view.getByText("K7M2QP4R")).toBeTruthy();
    await user.click(await view.findByRole("button", { name: "重试取消" }));
  }
  await view.findByRole("button", { name: "配对一台电脑" });
  expect(attempts).toBe(3);
  expect(calls.filter((c) => c.path.endsWith("/pair"))).toHaveLength(1);
});

test("another tab pairing a different computer never consumes this code or hides its cancel button", async () => {
  const devices: RegisteredDevice[] = [];
  const { view, queryClient } = draw(devices);
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
  await view.findByText("K7M2QP4R");
  devices.push(laptop);
  queryClient.setQueryData(deviceKeys.list(), [...devices]);
  await view.findByText("Travel laptop");
  await waitFor(() =>
    expect(
      calls.filter((c) => c.path.endsWith("/pair/status")).length,
    ).toBeGreaterThan(1),
  );
  expect(view.queryByText("完成")).toBeNull();
  expect(view.getByText("K7M2QP4R")).toBeTruthy();
  await user.click(view.getByRole("button", { name: "取消配对" }));
  await view.findByRole("button", { name: "配对另一台电脑" });
  for (const entry of calls.filter((c) => c.path.endsWith("/pair/status"))) {
    expect(entry.method).toBe("POST");
    expect(entry.body).toBe(JSON.stringify({ code: "K7M2QP4R" }));
    expect(entry.path).toBe("/api/devices/pair/status");
  }
});

test("a spent code names only the matching device even if two appear at once", async () => {
  const { view, queryClient, status } = draw([]);
  await userEvent
    .setup({ document: view.baseElement.ownerDocument })
    .click(await view.findByRole("button", { name: "配对一台电脑" }));
  await view.findByText("K7M2QP4R");
  status.value = { state: "used", deviceId: studio.deviceId };
  queryClient.setQueryData(deviceKeys.list(), [laptop, studio]);
  expect(
    await view.findByText("「Studio desktop」已经连接，可以用了。"),
  ).toBeTruthy();
  expect(view.queryByText(/「Travel laptop」已经连接/)).toBeNull();
  expect(view.queryByText("K7M2QP4R")).toBeNull();
});

test("if registration won the cancel race the person is told how to remove the computer", async () => {
  const { view, status } = draw([]);
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
  await view.findByText("K7M2QP4R");
  status.value = { state: "used", deviceId: laptop.deviceId };
  await user.click(view.getByRole("button", { name: "取消配对" }));
  expect(await view.findByText(/取消前完成配对/)).toBeTruthy();
  expect(view.queryByText("K7M2QP4R")).toBeNull();
  expect(view.queryByText("完成")).toBeNull();
});

test("the page stops showing an expired code, and only the user can mint another", async () => {
  const { view, status } = draw([]);
  status.value = { state: "unavailable" };
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
  expect(await view.findByText(/配对码已失效/)).toBeTruthy();
  expect(view.queryByText("K7M2QP4R")).toBeNull();
  expect(calls.filter((c) => c.path.endsWith("/pair"))).toHaveLength(1);
  await user.click(view.getByRole("button", { name: "知道了" }));
  expect(
    await view.findByRole("button", { name: "配对一台电脑" }),
  ).toBeTruthy();
});

test("an old server or unreadable reply cannot turn a change of list into an apparent success", async () => {
  const { view, queryClient } = draw([]);
  const original = globalThis.fetch;
  globalThis.fetch = (async (path, init) =>
    String(path).endsWith("/pair/status")
      ? new Response("<html>old server</html>", { status: 200 })
      : original(path, init)) as typeof fetch;
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
  await view.findByText(/暂时无法核对/);
  queryClient.setQueryData(deviceKeys.list(), [studio]);
  await view.findByText("Studio desktop");
  expect(view.queryByText("完成")).toBeNull();
  expect(view.getByText("K7M2QP4R")).toBeTruthy();
  await user.click(view.getByRole("button", { name: "取消配对" }));
  expect((await view.findByRole("alert")).textContent).toContain(
    "可能仍然有效",
  );
});

test("offline mint fails immediately with clear guidance and never auto-replays on reconnect", async () => {
  const originalOnline = Object.getOwnPropertyDescriptor(
    window.navigator,
    "onLine",
  );
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    get: () => false,
  });
  try {
    const { view } = draw([]);
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
    expect((await view.findByRole("alert")).textContent).toContain(
      "没有连上服务器",
    );
    expect(calls.filter((c) => c.path === "/api/devices/pair")).toHaveLength(0);
    // Restoring network must not silently replay a paused mint mutation.
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      get: () => true,
    });
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls.filter((c) => c.path === "/api/devices/pair")).toHaveLength(0);
    // Manual retry after reconnecting succeeds.
    await user.click(view.getByRole("button", { name: "配对一台电脑" }));
    expect(await view.findByText("K7M2QP4R")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/api/devices/pair")).toHaveLength(1);
  } finally {
    if (originalOnline) {
      Object.defineProperty(window.navigator, "onLine", originalOnline);
    } else {
      delete (window.navigator as { onLine?: boolean }).onLine;
    }
  }
});

test("mint timeout reports an ambiguous result and allows manual retry", async () => {
  const { view } = draw([]);
  const original = globalThis.fetch;
  let attempt = 0;
  globalThis.fetch = (async (path, init) => {
    if (String(path) === "/api/devices/pair") {
      attempt += 1;
      if (attempt === 1) {
        const err = new Error("timeout");
        err.name = "TimeoutError";
        throw err;
      }
    }
    return original(path, init);
  }) as typeof fetch;
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("超时");
  expect(alert.textContent).toContain("可能已经生成");
  await user.click(view.getByRole("button", { name: "配对一台电脑" }));
  expect(await view.findByText("K7M2QP4R")).toBeTruthy();
  expect(attempt).toBe(2);
});

test("devices loading or unknown quota blocks minting until ready", async () => {
  // Unloaded devices list keeps pairing disabled.
  const pendingClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  pendingClient.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  let releaseDevices!: () => void;
  const waitDevices = new Promise<void>((resolve) => {
    releaseDevices = resolve;
  });
  globalThis.fetch = (async (path, init) => {
    const url = String(path);
    calls.push({ method: init?.method ?? "GET", path: url });
    if (url === "/api/devices") {
      await waitDevices;
      return new Response(JSON.stringify({ devices: [studio] }), {
        status: 200,
      });
    }
    if (url === "/api/quota") {
      return new Response(JSON.stringify({ error: "quota down" }), {
        status: 500,
      });
    }
    if (url === "/api/devices/pair") {
      return new Response(
        JSON.stringify({
          code: "K7M2QP4R",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        { status: 201 },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  const view = render(
    <QueryClientProvider client={pendingClient}>
      <MyDevices />
    </QueryClientProvider>,
  );
  expect(
    (await view.findByRole("button", {
      name: /正在读取设备/,
    })) as HTMLButtonElement,
  ).toHaveProperty("disabled", true);
  expect(calls.filter((c) => c.path === "/api/devices/pair")).toHaveLength(0);

  // Once device list arrives with 1 device and quota fails, still block minting.
  releaseDevices();
  expect(await view.findByText(/暂时读不到套餐设备额度/)).toBeTruthy();
  expect(view.queryByRole("button", { name: /^配对/ })).toBeNull();
  expect(calls.filter((c) => c.path === "/api/devices/pair")).toHaveLength(0);
});

test("session switch discards late mint and never sends old code under new account", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(authKeys.currentUser(), { id: "user-a" });
  queryClient.setQueryData(deviceKeys.list(), []);
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  let currentMe = "user-a";
  let releaseMint!: () => void;
  let mintCount = 0;
  let cancelCount = 0;
  let statusCount = 0;
  globalThis.fetch = (async (path) => {
    const url = String(path);
    if (url === "/api/me")
      return Response.json({ user: { id: currentMe } }, { status: 200 });
    if (url === "/api/devices/pair") {
      mintCount += 1;
      if (mintCount === 1) {
        await new Promise<void>((resolve) => {
          releaseMint = resolve;
        });
      }
      return Response.json(
        {
          code: "K7M2QP4R",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
        { status: 201 },
      );
    }
    if (url === "/api/devices/pair/cancel") {
      cancelCount += 1;
      return new Response(null, { status: 204 });
    }
    if (url === "/api/devices/pair/status") {
      statusCount += 1;
      return Response.json({ state: "waiting" }, { status: 200 });
    }
    return Response.json({ devices: [] }, { status: 200 });
  }) as typeof fetch;

  // Prevent real navigation during SessionWatch redirect inside happy-dom.
  const origReplace = window.location.replace;
  const replaced: string[] = [];
  Object.defineProperty(window.location, "replace", {
    configurable: true,
    value: (p: string) => replaced.push(p),
  });
  try {
    const view = render(
      <QueryClientProvider client={queryClient}>
        <SessionWatch />
        <MyDevices />
      </QueryClientProvider>,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
    await waitFor(() => expect(mintCount).toBe(1));
    // Switch account in backend before late mint resolves.
    currentMe = "user-b";
    releaseMint();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(view.queryByText("K7M2QP4R")).toBeNull();
    expect(cancelCount).toBe(0);
    expect(statusCount).toBe(0);
  } finally {
    Object.defineProperty(window.location, "replace", {
      configurable: true,
      value: origReplace,
    });
  }
});

test("cancel failure differentiates old server and 401, triggers session check, and offers safe exit", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(authKeys.currentUser(), { id: "user-a" });
  queryClient.setQueryData(deviceKeys.list(), []);
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  let cancelMode: "html" | "401" = "html";
  let meChecks = 0;
  let cancelCalls = 0;
  globalThis.fetch = (async (path) => {
    const url = String(path);
    if (url === "/api/me") {
      meChecks += 1;
      return Response.json({ user: { id: "user-a" } }, { status: 200 });
    }
    if (url === "/api/devices/pair") {
      return Response.json(
        {
          code: "K7M2QP4R",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
        { status: 201 },
      );
    }
    if (url === "/api/devices/pair/status") {
      return Response.json({ state: "waiting" }, { status: 200 });
    }
    if (url === "/api/devices/pair/cancel") {
      cancelCalls += 1;
      if (cancelMode === "html")
        return new Response("<html>old server</html>", { status: 200 });
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    return Response.json({ devices: [] }, { status: 200 });
  }) as typeof fetch;

  const view = render(
    <QueryClientProvider client={queryClient}>
      <SessionWatch />
      <MyDevices />
    </QueryClientProvider>,
  );
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
  await view.findByText("K7M2QP4R");
  await user.click(view.getByRole("button", { name: "取消配对" }));
  expect((await view.findByRole("alert")).textContent).toContain("服务版本");
  const meBefore401 = meChecks;
  cancelMode = "401";
  await user.click(view.getByRole("button", { name: "重试取消" }));
  await waitFor(() => expect(meChecks).toBeGreaterThan(meBefore401));
  expect((await view.findByRole("alert")).textContent).toContain("登录状态");
  expect(cancelCalls).toBe(2);
  // Safe exit closes the card without pretending cancellation succeeded.
  await user.click(view.getByRole("button", { name: /关闭（码可能仍有效）/ }));
  expect(
    await view.findByRole("button", { name: "配对一台电脑" }),
  ).toBeTruthy();
  expect(view.queryByText("K7M2QP4R")).toBeNull();
});

test("cross-tab account switch before cancel never sends old code under new account cookie", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(authKeys.currentUser(), { id: "user-a" });
  queryClient.setQueryData(deviceKeys.list(), []);
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  let currentMe = "user-a";
  let cancelSent = 0;
  globalThis.fetch = (async (path) => {
    const url = String(path);
    if (url === "/api/me")
      return Response.json({ user: { id: currentMe } }, { status: 200 });
    if (url === "/api/devices/pair") {
      return Response.json(
        {
          code: "K7M2QP4R",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
        { status: 201 },
      );
    }
    if (url === "/api/devices/pair/status") {
      return Response.json({ state: "waiting" }, { status: 200 });
    }
    if (url === "/api/devices/pair/cancel") {
      cancelSent += 1;
      return new Response(null, { status: 204 });
    }
    return Response.json({ devices: [] }, { status: 200 });
  }) as typeof fetch;

  const origReplace = window.location.replace;
  const replaced: string[] = [];
  Object.defineProperty(window.location, "replace", {
    configurable: true,
    value: (p: string) => replaced.push(p),
  });
  try {
    const view = render(
      <QueryClientProvider client={queryClient}>
        <SessionWatch />
        <MyDevices />
      </QueryClientProvider>,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
    await view.findByText("K7M2QP4R");
    currentMe = "user-b";
    await user.click(view.getByRole("button", { name: "取消配对" }));
    await waitFor(() => expect(replaced).toContain("/"));
    expect(cancelSent).toBe(0);
    expect(view.queryByText("K7M2QP4R")).toBeNull();
  } finally {
    Object.defineProperty(window.location, "replace", {
      configurable: true,
      value: origReplace,
    });
  }
});

test("mintPairCodeMutationOptions aborts a hanging request on timeout", async () => {
  const { mintPairCodeMutationOptions } = await import(
    "@/lib/devices/mutations"
  );
  let sawAbort = false;
  globalThis.fetch = (async (_path, init) => {
    const signal = init?.signal;
    return await new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        sawAbort = true;
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    });
  }) as typeof fetch;
  const opts = mintPairCodeMutationOptions(20);
  let caught: unknown;
  try {
    await opts.mutationFn?.(undefined as never, {} as never);
  } catch (err) {
    caught = err;
  }
  expect(sawAbort).toBe(true);
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain("超时");
  expect((caught as Error).message).toContain("可能已经生成");
});

test("joined card offers 回到原来的对话 beside 完成 when a scoped return point exists", async () => {
  const {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    RouterProvider,
  } = await import("@tanstack/react-router");
  const { peekReturnPoint, saveReturnPoint, takeReturnPoint } = await import(
    "@/components/channels/composer/draft"
  );
  const scope = { accountId: "user-return-1" };
  saveReturnPoint("chan-42", scope);
  try {
    const status: { value: { state: string; deviceId?: string } } = {
      value: { state: "waiting" },
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(authKeys.currentUser(), {
      id: "user-return-1",
      role: "user",
    });
    queryClient.setQueryData(deviceKeys.list(), []);
    queryClient.setQueryData(deploymentKeys.capabilities(), {
      employeesRunOn: "device",
    });
    globalThis.fetch = (async (path) => {
      const url = String(path);
      if (url === "/api/devices/pair") {
        return Response.json(
          {
            code: "K7M2QP4R",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      if (url === "/api/devices/pair/status")
        return Response.json(status.value, { status: 200 });
      return Response.json({ devices: [studio] }, { status: 200 });
    }) as typeof fetch;

    const rootRoute = createRootRoute({
      component: () => (
        <QueryClientProvider client={queryClient}>
          <MyDevices />
        </QueryClientProvider>
      ),
    });
    const channelRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/$channelId",
      component: () => <p>回到目标对话</p>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([channelRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    const view = render(<RouterProvider router={router} />);
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
    await view.findByText("K7M2QP4R");
    act(() => {
      status.value = { state: "used", deviceId: studio.deviceId };
      queryClient.setQueryData(deviceKeys.list(), [studio]);
    });
    expect(
      await view.findByText("「Studio desktop」已经连接，可以用了。"),
    ).toBeTruthy();
    expect(view.getByRole("button", { name: "完成" })).toBeTruthy();
    const backLink = view.getByRole("button", { name: "回到原来的对话" });
    expect(backLink.getAttribute("href")).toBe("/channel/chan-42");
    await user.click(backLink);
    expect(peekReturnPoint(scope)).toBeNull();
  } finally {
    takeReturnPoint(scope);
  }
});

test("classic skin phone settings stacks compact nav with a back link", async () => {
  const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
    await import("@tanstack/react-router");
  const { SettingsNav } = await import(
    "@/components/settings/settings-sidebar"
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "user-classic",
    role: "user",
  });
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <SettingsNav backLink compact />
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const view = render(<RouterProvider router={router} />);
  expect(view.getByText("切换设置")).toBeTruthy();
  const back = view.getByRole("link", { name: "返回" });
  expect(back.getAttribute("href")).toBe("/");
  const appShellSource = readFileSync(
    join(
      import.meta.dir,
      "..",
      "src",
      "components",
      "app-sidebar",
      "app-shell.tsx",
    ),
    "utf8",
  );
  const routeSource = readFileSync(
    join(
      import.meta.dir,
      "..",
      "src",
      "routes",
      "_authed",
      "settings",
      "route.tsx",
    ),
    "utf8",
  );
  expect(appShellSource).toContain(
    'stackSecondaryOnPhone && "flex-col md:flex-row"',
  );
  expect(routeSource).toContain("stackSecondaryOnPhone={phone}");
  expect(routeSource).toContain("backLink={phone}");
});

test("a signed-in device can reach the local service even when the browser reports offline", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(authKeys.currentUser(), { id: "local-user" });
  client.setQueryData(deviceKeys.list(), []);
  client.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  const online = Object.getOwnPropertyDescriptor(window.navigator, "onLine");
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    get: () => false,
  });
  let reachable = false;
  let bounded = false;
  let cancelled = false;
  const writes: [string, string | null][] = [];
  globalThis.fetch = (async (path, init) => {
    const url = String(path);
    if (url === "/api/me") {
      bounded = Boolean(init?.signal);
      if (!reachable) throw new TypeError("Failed to fetch");
      return Response.json({ user: { id: "local-user" } });
    }
    if (url === "/api/devices/pair/pending") {
      if (!reachable) throw new TypeError("Failed to fetch");
      return Response.json({ count: 0, latestExpiresAt: null });
    }
    if (url.startsWith("/api/devices/pair")) {
      writes.push([
        url,
        new Headers(init?.headers).get("X-Xiongbao-Expected-User-Id"),
      ]);
    }
    if (url === "/api/devices/pair") {
      return Response.json(
        {
          code: "K7M2QP4R",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
        { status: 201 },
      );
    }
    if (url === "/api/devices/pair/cancel") {
      cancelled = true;
      return new Response(null, { status: 204 });
    }
    if (url === "/api/devices/pair/status") {
      return Response.json({ state: cancelled ? "unavailable" : "waiting" });
    }
    return Response.json({ devices: [] });
  }) as typeof fetch;
  try {
    const view = render(
      <QueryClientProvider client={client}>
        <SessionWatch />
        <MyDevices />
      </QueryClientProvider>,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    const connect = await view.findByRole("button", { name: "配对一台电脑" });
    await user.click(connect);
    expect((await view.findByRole("alert")).textContent).toContain("检查网络");
    expect(writes).toHaveLength(0);
    reachable = true;
    await user.click(connect);
    expect(await view.findByText("K7M2QP4R")).toBeTruthy();
    await waitFor(() =>
      expect(writes.some(([path]) => path.endsWith("/status"))).toBe(true),
    );
    await user.click(view.getByRole("button", { name: "取消配对" }));
    await waitFor(() => expect(view.queryByText("K7M2QP4R")).toBeNull());
    expect(cancelled).toBe(true);
    expect(bounded).toBe(true);
    expect(
      writes.filter(([path]) => path === "/api/devices/pair"),
    ).toHaveLength(1);
    expect(writes.every(([, id]) => id === "local-user")).toBe(true);
  } finally {
    if (online) Object.defineProperty(window.navigator, "onLine", online);
    else delete (window.navigator as { onLine?: boolean }).onLine;
  }
});

test("a conflicting account followed by an unreachable session hides the code and gives a safe next step", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");
  for (const operation of ["", "/status", "/cancel"]) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(authKeys.currentUser(), { id: "local-user" });
    client.setQueryData(deviceKeys.list(), []);
    client.setQueryData(deploymentKeys.capabilities(), {
      employeesRunOn: "device",
    });
    let conflict = false;
    let probes = 0;
    let writes = 0;
    globalThis.fetch = (async (path) => {
      const url = String(path);
      if (url === "/api/me") {
        if (conflict) {
          probes++;
          throw new TypeError("offline");
        }
        return Response.json({ user: { id: "local-user" } });
      }
      if (url === "/api/devices/pair/pending") {
        return Response.json({ count: 0, latestExpiresAt: null });
      }
      if (url.startsWith("/api/devices/pair")) {
        writes++;
        if (url === `/api/devices/pair${operation}`) {
          conflict = true;
          return Response.json(
            { code: "session_account_changed", error: "test-only" },
            { status: 409 },
          );
        }
        if (url.endsWith("/status")) return Response.json({ state: "waiting" });
        return Response.json(
          {
            code: "K7M2QP4R",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      return Response.json({ devices: [] });
    }) as typeof fetch;
    const view = render(
      <QueryClientProvider client={client}>
        <SessionWatch />
        <MyDevices />
      </QueryClientProvider>,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
    if (operation === "/cancel") {
      await user.click(await view.findByRole("button", { name: "取消配对" }));
    }
    await waitFor(() => expect(probes).toBeGreaterThan(0));
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain("账号");
    if (operation === "") {
      expect(alert.textContent).toContain("未生成配对码");
      expect(alert.textContent).not.toContain("之前生成");
    } else {
      expect(alert.textContent).toContain("过期");
      expect(alert.textContent).toContain("之前生成");
    }
    expect(alert.textContent).not.toContain("K7M2QP4R");
    expect(view.queryByText("K7M2QP4R")).toBeNull();
    expect(view.getByRole("button", { name: "刷新页面" })).toBeTruthy();
    expect(view.queryByRole("button", { name: "配对一台电脑" })).toBeNull();
    expect(writes).toBe(operation === "" ? 1 : operation === "/status" ? 2 : 3);
    cleanup();
  }
});

test("a heartbeat alone does not restart the check for this pairing code", async () => {
  const { view, queryClient, status } = draw([studio]);
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  const statusReads = () =>
    calls.filter((call) => call.path.endsWith("/pair/status")).length;
  await user.click(await view.findByRole("button", { name: "配对另一台电脑" }));
  await waitFor(() => expect(statusReads()).toBe(1));
  const refreshed = {
    ...studio,
    lastSeenAt: new Date(Date.now() + 3000).toISOString(),
  };
  await act(async () => {
    queryClient.setQueryData(deviceKeys.list(), [refreshed]);
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(statusReads()).toBe(1);
  status.value = { state: "used", deviceId: studio.deviceId };
  queryClient.setQueryData(deviceKeys.list(), [
    { ...refreshed, pairedAt: new Date().toISOString() },
  ]);
  await view.findByText("「Studio desktop」已经连接，可以用了。");
  expect(statusReads()).toBe(2);
});

test("device read failure gives one safe retry without minting a code", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "cloud",
  });
  const writes: string[] = [];
  let reads = 0;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  globalThis.fetch = (async (path, init) => {
    if ((init?.method ?? "GET") !== "GET") writes.push(String(path));
    if (String(path) === "/api/devices") {
      reads++;
      if (reads === 1) return new Response(null, { status: 503 });
      await pending;
      return Response.json({ devices: [] });
    }
    return Response.json({});
  }) as typeof fetch;
  const view = render(
    <QueryClientProvider client={client}>
      <MyDevices />
    </QueryClientProvider>,
  );
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  const retry = await view.findByRole("button", { name: "重新读取设备" });
  expect(view.queryByRole("button", { name: "配对一台电脑" })).toBeNull();
  await user.click(retry);
  await waitFor(() => expect(reads).toBe(2));
  expect(view.queryByRole("button", { name: "配对一台电脑" })).toBeNull();
  await act(async () => finish());
  expect(
    await view.findByRole("button", { name: "配对一台电脑" }),
  ).toBeTruthy();
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.queryByRole("button", { name: "重新读取设备" })).toBeNull();
  expect(reads).toBe(2);
  expect(writes).toEqual([]);
});

test("cached device refresh failure hides pairing button while keeping cached devices and retrying cleanly", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  const writes: string[] = [];
  let failReads = false;
  let reads = 0;
  globalThis.fetch = (async (path, init) => {
    if ((init?.method ?? "GET") !== "GET") writes.push(String(path));
    if (String(path) === "/api/devices") {
      reads++;
      if (failReads) return new Response(null, { status: 503 });
      return Response.json({ devices: [studio] });
    }
    return Response.json({});
  }) as typeof fetch;
  const view = render(
    <QueryClientProvider client={client}>
      <MyDevices />
    </QueryClientProvider>,
  );
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await view.findByRole("button", { name: "配对另一台电脑" });
  expect(view.getByText("Studio desktop")).toBeTruthy();

  failReads = true;
  await act(async () => {
    await client.refetchQueries({ queryKey: deviceKeys.list() });
  });
  expect(view.getByText("Studio desktop")).toBeTruthy();
  const retry = await view.findByRole("button", { name: "重新读取设备" });
  expect(view.queryByRole("button", { name: "配对另一台电脑" })).toBeNull();
  expect(view.queryByRole("alert")).toBeTruthy();

  failReads = false;
  await user.click(retry);
  expect(
    await view.findByRole("button", { name: "配对另一台电脑" }),
  ).toBeTruthy();
  expect(view.queryByRole("button", { name: "重新读取设备" })).toBeNull();
  expect(view.queryByRole("alert")).toBeNull();
  expect(reads).toBe(3);
  expect(writes).toEqual([]);
});

test("expired pairing code stops automatic polling on persistent unknown status and allows manual re-check", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(authKeys.currentUser(), { id: "local-user" });
  client.setQueryData(deviceKeys.list(), []);
  client.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  let statusCalls = 0;
  let statusMode: "503" | "unavailable" = "503";
  let cancelMode: "503" | "204" = "503";
  const origSetTimeout = globalThis.setTimeout;
  const longDelays: number[] = [];
  globalThis.setTimeout = ((
    fn: TimerHandler,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (typeof ms === "number" && ms >= 9000) longDelays.push(ms);
    return origSetTimeout(fn, ms, ...(args as []));
  }) as typeof setTimeout;
  globalThis.fetch = (async (path) => {
    const url = String(path);
    if (url === "/api/me") return Response.json({ user: { id: "local-user" } });
    if (url === "/api/devices/pair") {
      return Response.json(
        {
          code: "EXP12345",
          expiresAt: new Date(Date.now() - 5_000).toISOString(),
        },
        { status: 201 },
      );
    }
    if (url === "/api/devices/pair/status") {
      statusCalls++;
      if (statusCalls === 1) longDelays.length = 0;
      if (statusMode === "503") return new Response(null, { status: 503 });
      return Response.json({ state: "unavailable" });
    }
    if (url === "/api/devices/pair/cancel") {
      longDelays.length = 0;
      if (cancelMode === "503") return new Response(null, { status: 503 });
      return new Response(null, { status: 204 });
    }
    return Response.json({ devices: [] });
  }) as typeof fetch;
  try {
    const view = render(
      <QueryClientProvider client={client}>
        <SessionWatch />
        <MyDevices />
      </QueryClientProvider>,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
    await waitFor(() => expect(statusCalls).toBe(1));
    await view.findByText(/自动检查已停止/);
    expect(longDelays).toEqual([]);
    expect(
      view.getByRole("button", { name: "关闭（未确认结果）" }),
    ).toBeTruthy();

    // Failed cancel on an expired code must not restart automatic polling.
    await user.click(view.getByRole("button", { name: "取消配对" }));
    await view.findByRole("button", { name: "重试取消" });
    expect(longDelays.filter((ms) => ms === 15_000)).toEqual([]);
    expect(statusCalls).toBe(1);

    // Manual re-check triggers exactly one status read and closes cleanly once unavailable.
    statusMode = "unavailable";
    cancelMode = "204";
    await user.click(view.getByRole("button", { name: "重新核对" }));
    await view.findByText("这个配对码已失效。如需连接，请重新生成。");
    expect(statusCalls).toBe(2);
    expect(longDelays.filter((ms) => ms === 15_000)).toEqual([]);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test("post-mint account switch and prior uncancelled code keep the existing-code warning; cancelled code does not", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");

  // Case 1: POST /pair returned 201, then follow-up /api/me shows a different account.
  {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(authKeys.currentUser(), { id: "user-a" });
    client.setQueryData(deviceKeys.list(), []);
    client.setQueryData(deploymentKeys.capabilities(), {
      employeesRunOn: "device",
    });
    let minted = false;
    globalThis.fetch = (async (path) => {
      const url = String(path);
      if (url === "/api/me") {
        return Response.json({
          user: { id: minted ? "user-b" : "user-a" },
        });
      }
      if (url === "/api/devices/pair") {
        minted = true;
        return Response.json(
          {
            code: "MINT201X",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      return Response.json({ devices: [] });
    }) as typeof fetch;
    const view = render(
      <QueryClientProvider client={client}>
        <SessionWatch />
        <MyDevices />
      </QueryClientProvider>,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain("之前生成");
    expect(alert.textContent).toContain("过期");
    expect(alert.textContent).not.toContain("MINT201X");
    cleanup();
  }

  // Case 2: prior code cancelled cleanly, then second mint hits 409 -> no existing-code warning.
  {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(authKeys.currentUser(), { id: "user-a" });
    client.setQueryData(deviceKeys.list(), []);
    client.setQueryData(deploymentKeys.capabilities(), {
      employeesRunOn: "device",
    });
    let pairCount = 0;
    let cancelled = false;
    globalThis.fetch = (async (path) => {
      const url = String(path);
      if (url === "/api/me") return Response.json({ user: { id: "user-a" } });
      if (url === "/api/devices/pair") {
        pairCount++;
        if (pairCount === 1) {
          return Response.json(
            {
              code: "FIRST234",
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
            },
            { status: 201 },
          );
        }
        return Response.json(
          { code: "session_account_changed", error: "changed" },
          { status: 409 },
        );
      }
      if (url === "/api/devices/pair/cancel") {
        cancelled = true;
        return new Response(null, { status: 204 });
      }
      if (url === "/api/devices/pair/status") {
        return Response.json({ state: cancelled ? "unavailable" : "waiting" });
      }
      return Response.json({ devices: [] });
    }) as typeof fetch;
    const view = render(
      <QueryClientProvider client={client}>
        <SessionWatch />
        <MyDevices />
      </QueryClientProvider>,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
    await user.click(await view.findByRole("button", { name: "取消配对" }));
    await view.findByRole("button", { name: "配对一台电脑" });
    await user.click(view.getByRole("button", { name: "配对一台电脑" }));
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain("未生成配对码");
    expect(alert.textContent).not.toContain("之前生成");
    cleanup();
  }

  // Case 3: prior code cancel failed and closed unconfirmed, then second mint hits 409 -> warn existing code.
  {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(authKeys.currentUser(), { id: "user-a" });
    client.setQueryData(deviceKeys.list(), []);
    client.setQueryData(deploymentKeys.capabilities(), {
      employeesRunOn: "device",
    });
    let pairCount = 0;
    globalThis.fetch = (async (path) => {
      const url = String(path);
      if (url === "/api/me") return Response.json({ user: { id: "user-a" } });
      if (url === "/api/devices/pair") {
        pairCount++;
        if (pairCount === 1) {
          return Response.json(
            {
              code: "STILL234",
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
            },
            { status: 201 },
          );
        }
        return Response.json(
          { code: "session_account_changed", error: "changed" },
          { status: 409 },
        );
      }
      if (url === "/api/devices/pair/cancel") {
        return new Response(null, { status: 503 });
      }
      if (url === "/api/devices/pair/status") {
        return Response.json({ state: "waiting" });
      }
      return Response.json({ devices: [] });
    }) as typeof fetch;
    const view = render(
      <QueryClientProvider client={client}>
        <SessionWatch />
        <MyDevices />
      </QueryClientProvider>,
    );
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
    await user.click(await view.findByRole("button", { name: "取消配对" }));
    await user.click(
      await view.findByRole("button", { name: "关闭（码可能仍有效）" }),
    );
    await user.click(await view.findByRole("button", { name: "配对一台电脑" }));
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain("之前生成");
    expect(alert.textContent).toContain("过期");
    cleanup();
  }
});

test("zero pending codes and unsupported older servers keep my-devices clean", async () => {
  for (const respond of [
    () => Response.json({ count: 0, latestExpiresAt: null }),
    () => new Response(null, { status: 404 }),
    () =>
      new Response("<!doctype html><html></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
  ]) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(deviceKeys.list(), []);
    client.setQueryData(deploymentKeys.capabilities(), {
      employeesRunOn: "device",
    });
    let pendingReads = 0;
    globalThis.fetch = (async (path) => {
      if (String(path) === "/api/devices/pair/pending") {
        pendingReads++;
        return respond();
      }
      return Response.json({ devices: [] });
    }) as typeof fetch;
    const view = render(
      <QueryClientProvider client={client}>
        <MyDevices />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(pendingReads).toBe(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(view.queryByRole("button", { name: "取消全部待配对码" })).toBeNull();
    expect(view.queryByText(/仍有效的未使用配对码/)).toBeNull();
    expect(view.queryByRole("alert")).toBeNull();
    cleanup();
  }
});

test("refreshed page shows pending count without code, requires explicit scope confirmation, never auto-cancels, and handles concurrent new codes", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(authKeys.currentUser(), { id: "user-a" });
  client.setQueryData(deviceKeys.list(), []);
  client.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  let pendingCount = 2;
  let cancelPosts = 0;
  const captured: { header: string | null; body: string | undefined }[] = [];
  let concurrentAfterCancel = false;
  globalThis.fetch = (async (path, init) => {
    const url = String(path);
    if (url === "/api/me") return Response.json({ user: { id: "user-a" } });
    if (url === "/api/devices/pair/pending") {
      return Response.json({
        count: pendingCount,
        latestExpiresAt: pendingCount > 0 ? expiresAt : null,
      });
    }
    if (url === "/api/devices/pair/cancel-pending") {
      cancelPosts++;
      captured.push({
        header: new Headers(init?.headers).get("X-Xiongbao-Expected-User-Id"),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      const cancelled = pendingCount;
      pendingCount = concurrentAfterCancel ? 1 : 0;
      return Response.json({ cancelled });
    }
    return Response.json({ devices: [] });
  }) as typeof fetch;

  const view = render(
    <QueryClientProvider client={client}>
      <SessionWatch />
      <MyDevices />
    </QueryClientProvider>,
  );
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  expect(await view.findByText(/你有 2 个仍有效的未使用配对码/)).toBeTruthy();
  expect(view.getByText(/刷新页面后不再显示原配对码/)).toBeTruthy();
  expect(cancelPosts).toBe(0);
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);

  // Opening and dismissing confirmation sends 0 POSTs.
  await user.click(view.getByRole("button", { name: "取消全部待配对码" }));
  expect(
    view.getByText(
      /包括其他窗口刚生成的.*已绑定的电脑和已使用过的配对码不受影响/,
    ),
  ).toBeTruthy();
  await user.click(view.getByRole("button", { name: "暂不取消" }));
  expect(cancelPosts).toBe(0);

  // Confirming when another window concurrently mints a new code right after cancel shows the honest warning.
  concurrentAfterCancel = true;
  await user.click(view.getByRole("button", { name: "取消全部待配对码" }));
  await user.click(view.getByRole("button", { name: "确认取消全部待配对码" }));
  expect(
    await view.findByText(
      /已取消 2 个未使用的待配对码。.*之后又有 1 个新的未使用配对码生成/,
    ),
  ).toBeTruthy();
  expect(cancelPosts).toBe(1);
  expect(captured).toEqual([
    { header: "user-a", body: JSON.stringify({ confirmAll: true }) },
  ]);
  expect(await view.findByText(/你有 1 个仍有效的未使用配对码/)).toBeTruthy();

  // Confirming again clears the remaining code cleanly.
  concurrentAfterCancel = false;
  await user.click(view.getByRole("button", { name: "取消全部待配对码" }));
  await user.click(view.getByRole("button", { name: "确认取消全部待配对码" }));
  await waitFor(() =>
    expect(view.queryByText(/仍有效的未使用配对码/)).toBeNull(),
  );
  expect(await view.findByText("已取消 1 个未使用的待配对码。")).toBeTruthy();
  expect(cancelPosts).toBe(2);
});

test("cancel-pending blocks duplicate clicks and concurrent mint, and preserves retry state on weak network or offline", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(authKeys.currentUser(), { id: "user-a" });
  client.setQueryData(deviceKeys.list(), []);
  client.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  let cancelPosts = 0;
  let mintPosts = 0;
  let resolveCancel!: (res: Response) => void;
  let failMode: "hang" | "timeout" | "ok" = "hang";
  globalThis.fetch = (async (path) => {
    const url = String(path);
    if (url === "/api/me") return Response.json({ user: { id: "user-a" } });
    if (url === "/api/devices/pair/pending") {
      return Response.json({
        count: failMode === "ok" ? 0 : 1,
        latestExpiresAt:
          failMode === "ok"
            ? null
            : new Date(Date.now() + 600_000).toISOString(),
      });
    }
    if (url === "/api/devices/pair") {
      mintPosts++;
      return Response.json(
        {
          code: "NEWCODE2",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
        { status: 201 },
      );
    }
    if (url === "/api/devices/pair/cancel-pending") {
      cancelPosts++;
      if (failMode === "hang") {
        return new Promise<Response>((resolve) => {
          resolveCancel = resolve;
        });
      }
      if (failMode === "timeout") {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      return Response.json({ cancelled: 1 });
    }
    return Response.json({ devices: [] });
  }) as typeof fetch;

  const view = render(
    <QueryClientProvider client={client}>
      <SessionWatch />
      <MyDevices />
    </QueryClientProvider>,
  );
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.click(
    await view.findByRole("button", { name: "取消全部待配对码" }),
  );
  const confirm = view.getByRole("button", { name: "确认取消全部待配对码" });
  const mintBtn = view.getByRole("button", { name: "配对一台电脑" });

  // Double-click while in flight sends only 1 POST and disables mint.
  await user.click(confirm);
  await waitFor(() => expect(cancelPosts).toBe(1));
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  expect((mintBtn as HTMLButtonElement).disabled).toBe(true);
  await user.click(confirm);
  await user.click(mintBtn);
  expect(cancelPosts).toBe(1);
  expect(mintPosts).toBe(0);

  // Settle first request as 503 failure -> card stays, user can manually retry.
  resolveCancel(new Response(null, { status: 503 }));
  expect((await view.findByRole("alert")).textContent).toContain(
    "可能仍然有效",
  );
  expect(cancelPosts).toBe(1);

  // Manual retry hits timeout -> still keeps warning, no auto-retry.
  failMode = "timeout";
  await user.click(view.getByRole("button", { name: "确认取消全部待配对码" }));
  expect((await view.findByRole("alert")).textContent).toContain("超时");
  expect(cancelPosts).toBe(2);

  // Manual retry succeeds -> cleared cleanly.
  failMode = "ok";
  await user.click(view.getByRole("button", { name: "确认取消全部待配对码" }));
  await waitFor(() =>
    expect(view.queryByText(/仍有效的未使用配对码/)).toBeNull(),
  );
  expect(await view.findByText("已取消 1 个未使用的待配对码。")).toBeTruthy();
  expect(cancelPosts).toBe(3);
});

test("pending-code read error stays retryable without claiming zero, and 409/account-switch clears stale pending state", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(authKeys.currentUser(), { id: "user-a" });
  client.setQueryData(deviceKeys.list(), []);
  client.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  let mode: "error" | "count" | "conflict" = "error";
  let pendingReads = 0;
  let cancelPosts = 0;
  globalThis.fetch = (async (path) => {
    const url = String(path);
    if (url === "/api/me") {
      if (mode === "conflict") throw new TypeError("offline");
      return Response.json({ user: { id: "user-a" } });
    }
    if (url === "/api/devices/pair/pending") {
      pendingReads++;
      if (mode === "error") return new Response(null, { status: 503 });
      return Response.json({
        count: 2,
        latestExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
    }
    if (url === "/api/devices/pair/cancel-pending") {
      cancelPosts++;
      mode = "conflict";
      return Response.json(
        { code: "session_account_changed", error: "changed" },
        { status: 409 },
      );
    }
    return Response.json({ devices: [] });
  }) as typeof fetch;

  const view = render(
    <QueryClientProvider client={client}>
      <SessionWatch />
      <MyDevices />
    </QueryClientProvider>,
  );
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  expect((await view.findByRole("status")).textContent).toContain(
    "暂时无法确认",
  );
  mode = "count";
  await user.click(view.getByRole("button", { name: "重新核对" }));
  expect(await view.findByText(/你有 2 个仍有效的未使用配对码/)).toBeTruthy();
  expect(pendingReads).toBe(2);

  await user.click(view.getByRole("button", { name: "取消全部待配对码" }));
  await user.click(view.getByRole("button", { name: "确认取消全部待配对码" }));
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("账号可能已切换");
  expect(alert.textContent).toContain("之前生成的配对码");
  expect(view.queryByText(/你有 2 个/)).toBeNull();
  expect(cancelPosts).toBe(1);
});

test("late pending response after session switch is discarded and never shown to the next account", async () => {
  const { SessionWatch } = await import("@/lib/auth/session-watch");
  const { forgetSession } = await import("@/lib/session-memory");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(authKeys.currentUser(), { id: "user-a" });
  client.setQueryData(deviceKeys.list(), []);
  client.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  let resolvePending!: (res: Response) => void;
  globalThis.fetch = (async (path) => {
    const url = String(path);
    if (url === "/api/me") return Response.json({ user: { id: "user-a" } });
    if (url === "/api/devices/pair/pending") {
      return new Promise<Response>((resolve) => {
        resolvePending = resolve;
      });
    }
    return Response.json({ devices: [] });
  }) as typeof fetch;

  const view = render(
    <QueryClientProvider client={client}>
      <SessionWatch />
      <MyDevices />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(resolvePending).toBeDefined());
  await act(async () => {
    forgetSession();
    resolvePending(
      Response.json({
        count: 3,
        latestExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(view.queryByText(/你有 3 个仍有效的未使用配对码/)).toBeNull();
  expect(view.queryByRole("button", { name: "取消全部待配对码" })).toBeNull();
});
