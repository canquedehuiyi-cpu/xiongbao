import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MyDevices } from "@/components/settings/my-devices";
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
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(deviceKeys.list(), devices);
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
    if (url.includes("/pair")) {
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
  expect(text).toContain("它会自动连上，不用重新配对");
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
    const { view, queryClient } = draw([...before]);
    await userEvent
      .setup({ document: view.baseElement.ownerDocument })
      .click(await view.findByRole("button", { name: /^配对.*电脑$/ }));
    expect(await view.findByText("K7M2QP4R")).toBeTruthy();
    expect(view.queryByText(/已经连接，可以用了/)).toBeNull();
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
  const sentence = await view.findByText(/在里面填写下面两项/);
  expect(sentence.textContent).toContain("「熊宝数字员工 设备端」");
});

test("removing a device is a delete against that device alone", async () => {
  const { view } = draw([studio, laptop]);

  await userEvent
    .setup({ document: view.baseElement.ownerDocument })
    .click(await view.findByRole("button", { name: "移除 Travel laptop" }));

  await waitFor(() =>
    expect(
      calls.some(
        (c) =>
          c.method === "DELETE" && c.path.endsWith("/api/devices/device-2"),
      ),
    ).toBeTrue(),
  );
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
