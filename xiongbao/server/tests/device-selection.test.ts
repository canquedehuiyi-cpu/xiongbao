import { describe, expect, test } from "bun:test";
import {
  isOwnersMachineTool,
  LOCAL_TOOL_NAMES,
} from "../../shared/local-tools";
import { type ApprovalCandidate, approvalAction } from "../src/approvals/types";
import type { AuditStore } from "../src/audit";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import type { ActionPolicy } from "../src/computer/policy";
import type { ComputerProvider } from "../src/computer/provider";
import { createRunnerTransport } from "../src/computer/runner-transport";
import {
  createDeviceChannel,
  type DeviceChannel,
  DeviceOfflineError,
  type DispatchTarget,
  runnerAddress,
} from "../src/devices/channel";
import type { DeviceQueue, QueuedAction } from "../src/devices/queue";
import {
  computerProviderFor,
  createDeviceComputerProvider,
  createDeviceSelector,
  createLocalToolsRule,
  createPersonDeviceSelector,
  type DeviceCandidate,
  type PersonDevice,
} from "../src/devices/selection";

/**
 * Audit defect #12: device mode builds a gateway, picks a machine per task, and keeps work for a
 * machine that is away instead of throwing it.
 *
 * The queue here is an in-memory stand-in with the durable queue's contract; the durable one is
 * proven against Postgres in device-queue.test.ts. What is under test is the path an action takes to
 * it: selector → gateway → runner transport → channel.
 */
const ACTOR = { id: "owner-1" };
const ENFORCE: ActionPolicy = { mode: "enforce", deny: [], allow: ["true"] };
const TENANT = "tenant-1";

function memoryQueue() {
  const items = new Map<string, QueuedAction[]>();
  const keyOf = (target: DispatchTarget) =>
    `${target.tenantId}/${target.deviceId}`;
  const queue: DeviceQueue = {
    async enqueue(target, item) {
      const list = items.get(keyOf(target)) ?? [];
      if (list.some((queued) => queued.key === item.key)) return "already";
      list.push(item);
      items.set(keyOf(target), list);
      return "queued";
    },
    pending: async (target) => items.get(keyOf(target))?.length ?? 0,
    uncertain: async () => 0,
    outlived: async () => false,
    reviews: async () => [],
    review: async () => false,
    receipt: async (target, key) =>
      items.get(keyOf(target))?.some((item) => item.key === key)
        ? { state: "waiting" }
        : null,
    executeOnce: (_target, _item, execute) => execute(),
    async drain(target, _owner, execute) {
      const list = items.get(keyOf(target)) ?? [];
      let ran = 0;
      while (list.length > 0) {
        const item = list[0] as QueuedAction;
        await execute(item);
        list.shift();
        ran += 1;
      }
      return ran;
    },
    claimNotices: async () => [],
    settleNotice: async () => false,
  };
  return { queue, items };
}

/** A runner's socket that answers every action it is sent. */
function answeringSocket(
  channel: () => DeviceChannel,
  target: DispatchTarget,
  frames: Record<string, unknown>[],
) {
  return {
    send(value: string) {
      const frame = JSON.parse(value) as Record<string, unknown>;
      frames.push(frame);
      if (frame.type !== "action" || typeof frame.id !== "string") return;
      const id = frame.id;
      queueMicrotask(() => {
        channel().settle(target, {
          type: "result",
          id,
          ok: true,
          output: { exitCode: 0, stdout: target.deviceId, stderr: "" },
        });
      });
    },
  };
}

function selectorFor(
  devices: DeviceCandidate[],
  reachable: (target: DispatchTarget) => boolean,
) {
  return createDeviceSelector({
    ownerOf: async (botId) => (botId.startsWith("bot-") ? TENANT : null),
    devicesOf: async (tenantId) => (tenantId === TENANT ? devices : []),
    isReachable: reachable,
  });
}

describe("device mode builds a computer gateway", () => {
  test("with no container configured, device mode still gets a provider and a working gateway", async () => {
    expect(computerProviderFor("cloud", undefined)).toBeUndefined();
    const provider = computerProviderFor("device", undefined);
    expect(provider?.name).toBe("device");
    // A configured container is kept: device mode only adds what was missing.
    const container = { name: "docker" } as unknown as ComputerProvider;
    expect(computerProviderFor("device", container)).toBe(container);

    const channel = createDeviceChannel();
    const target = { tenantId: TENANT, deviceId: "studio-1" };
    const frames: Record<string, unknown>[] = [];
    channel.attach(
      target,
      answeringSocket(() => channel, target, frames),
    );
    const selector = selectorFor(
      [{ deviceId: "studio-1", online: true }],
      (t) => channel.isReachable(t),
    );
    const fetched: string[] = [];
    const audit: AuditStore = { insert: async () => undefined };
    const gateway = createComputerGateway({
      provider: provider as ComputerProvider,
      auditStore: audit,
      policy: () => ENFORCE,
      transport: createRunnerTransport(channel),
      resolveDevice: (botId) => selector.forBot(botId),
      fetchImpl: (async (url: string) => {
        fetched.push(String(url));
        return new Response("{}", { status: 500 });
      }) as unknown as typeof fetch,
    });
    const result = await gateway.runCommand(
      personSeat(ACTOR.id, "bot-1"),
      ACTOR,
      {
        command: "pwd",
      },
    );
    expect(result).toMatchObject({ exitCode: 0 });
    expect(frames.map((frame) => frame.action)).toEqual(["exec"]);
    expect(fetched).toEqual([]);
    // The lifecycle answers are truthful for a machine the deployment does not host.
    expect(await gateway.status(personSeat(ACTOR.id, "bot-1"))).toMatchObject({
      state: "absent",
    });
  });
});

describe("each task picks its own machine", () => {
  test("concurrent tasks spread over the reachable machines and each keeps its pick", async () => {
    const devices = [
      { deviceId: "laptop", online: true },
      { deviceId: "desktop", online: true },
    ];
    const selector = selectorFor(devices, () => true);
    const first = await selector.forTask("bot-1", "run-a");
    const second = await selector.forTask("bot-2", "run-b");
    expect(first.deviceId).not.toBe(second.deviceId);
    // Asked again, a task answers with the machine it already picked.
    expect((await selector.forTask("bot-1", "run-a")).deviceId).toBe(
      first.deviceId,
    );
    // The Bot's actions follow the task it most recently started.
    expect((await selector.forBot("bot-2")).deviceId).toBe(second.deviceId);
    expect((await selector.forBot("bot-1")).deviceId).toBe(first.deviceId);
  });

  test("a reachable machine is preferred over one that is away", async () => {
    const selector = selectorFor(
      [
        { deviceId: "away", online: false },
        { deviceId: "here", online: true },
      ],
      (target) => target.deviceId === "here",
    );
    expect((await selector.forTask("bot-1", "run-1")).deviceId).toBe("here");
  });

  test("a task stays on its machine when it goes away, and moves only when it is unpaired", async () => {
    const devices = [{ deviceId: "laptop", online: true }];
    let reachable = true;
    const selector = selectorFor(devices, () => reachable);
    expect((await selector.forTask("bot-1", "run-1")).deviceId).toBe("laptop");
    devices.push({ deviceId: "desktop", online: true });
    reachable = false;
    expect((await selector.forTask("bot-1", "run-1")).deviceId).toBe("laptop");
    devices.splice(0, 1);
    expect((await selector.forTask("bot-1", "run-1")).deviceId).toBe("desktop");
  });

  test("the machine its person picks on a card is the one the task goes on with", async () => {
    const devices = [
      { deviceId: "laptop", online: true },
      { deviceId: "desktop", online: true },
    ];
    const selector = selectorFor(devices, () => true);
    const other = (id: string) => (id === "laptop" ? "desktop" : "laptop");

    // A turn under way, and the next one of the same Bot that names no task.
    const first = await selector.forTask("bot-1", "run-a");
    const picked = other(first.deviceId);
    selector.use("bot-1", { tenantId: TENANT, deviceId: picked });
    expect((await selector.forTask("bot-1", "run-a")).deviceId).toBe(picked);
    expect((await selector.forBot("bot-1")).deviceId).toBe(picked);

    // Another Bot's task stays where it is.
    const second = await selector.forTask("bot-2", "run-b");
    selector.use("bot-1", { tenantId: TENANT, deviceId: second.deviceId });
    selector.use("bot-1", {
      tenantId: TENANT,
      deviceId: other(second.deviceId),
    });
    expect((await selector.forTask("bot-2", "run-b")).deviceId).toBe(
      second.deviceId,
    );

    // Asked before any task: the first one goes there too.
    selector.use("bot-3", { tenantId: TENANT, deviceId: "desktop" });
    expect((await selector.forBot("bot-3")).deviceId).toBe("desktop");
  });

  test("peek answers what forBot would, and picks nothing", async () => {
    const devices = [
      { deviceId: "laptop", online: true },
      { deviceId: "desktop", online: true },
    ];
    const selector = selectorFor(devices, () => true);
    // Nothing picked yet: peek names the machine forBot would choose and leaves no pick behind, so
    // a later task's load-balancing is not moved by somebody reading the sidebar.
    expect(selector.peek("bot-1", TENANT, devices)?.deviceId).toBe("laptop");
    expect(selector.peek("bot-1", TENANT, devices)?.deviceId).toBe("laptop");
    expect((await selector.forTask("bot-2", "run-a")).deviceId).toBe("laptop");
    // A Bot's latest task is where peek points, as forBot does.
    const task = await selector.forTask("bot-1", "run-b");
    expect(task.deviceId).toBe("desktop");
    expect(selector.peek("bot-1", TENANT, devices)?.deviceId).toBe("desktop");
    expect((await selector.forBot("bot-1")).deviceId).toBe("desktop");
    expect(selector.peek("bot-3", TENANT, [])).toBeNull();
  });

  test("held says since when it is on a machine, over every time the person says to go on with that one, and nothing where that pick is over", async () => {
    let time = 1_000;
    const devices = ["laptop", "desktop"].map((deviceId) => ({
      deviceId,
      online: true,
    }));
    const selector = createDeviceSelector({
      ownerOf: async () => TENANT,
      devicesOf: async () => devices,
      isReachable: ({ deviceId }) => deviceId === "laptop",
      now: () => time,
      pinTtlMs: 100,
    });
    const go = (deviceId: string) =>
      selector.use("bot-1", { tenantId: TENANT, deviceId });
    const on = (deviceId: string, at: number, chosen = false) => ({
      deviceId,
      at: new Date(at),
      chosen,
    });
    expect(selector.held("bot-1", TENANT)).toBeUndefined();
    await selector.forBot("bot-1");
    for (time of [1_050, 1_120]) go("laptop");
    expect(selector.held("bot-1", TENANT)).toEqual(on("laptop", 1_000));
    expect(selector.held("bot-1", "another")).toBeUndefined();
    for (time of [1_130, 1_135]) go("desktop");
    expect(selector.held("bot-1", TENANT)).toEqual(on("desktop", 1_130, true));
    time = 1_140;
    await selector.forTask("bot-1", "run-a");
    await selector.forTask("bot-1", "run-a");
    expect(selector.held("bot-1", TENANT)).toEqual(on("laptop", 1_140));
    time = 1_150;
    await selector.forTask("bot-1", "run-b");
    // The first one goes on, on its own pick, but it was on another task's meanwhile.
    time = 1_160;
    await selector.forTask("bot-1", "run-a");
    expect(selector.held("bot-1", TENANT)).toEqual(on("laptop", 1_160));
    time = 1_241;
    expect(selector.held("bot-1", TENANT)).toBeUndefined();
  });

  test("back on its own pick once the task's is over, it counts from then", async () => {
    let time = 1_000;
    const selector = createDeviceSelector({
      ownerOf: async () => TENANT,
      devicesOf: async () => [
        { deviceId: "laptop", online: true },
        { deviceId: "desktop", online: true },
      ],
      isReachable: () => true,
      now: () => time,
      pinTtlMs: 100,
    });
    await selector.forTask("bot-1", "run-a");
    time = 1_050;
    await selector.forTask("bot-1", "run-b");
    selector.use("bot-1", { tenantId: TENANT, deviceId: "desktop" });
    time = 1_060;
    await selector.forTask("bot-1", "run-a");
    time = 1_110;
    expect(await selector.forBot("bot-1")).toEqual({
      tenantId: TENANT,
      deviceId: "desktop",
    });
    expect(selector.held("bot-1", TENANT)).toEqual({
      deviceId: "desktop",
      at: new Date(1_110),
      chosen: false,
    });
  });

  test("a task that begins while its own pick is looked up is kept to", async () => {
    const read = Promise.withResolvers<void>();
    let waits = false;
    const selector = createDeviceSelector({
      ownerOf: async () => TENANT,
      devicesOf: async () => {
        if (waits) {
          waits = false;
          await read.promise;
        }
        return [
          { deviceId: "laptop", online: true },
          { deviceId: "desktop", online: true },
        ];
      },
      isReachable: () => true,
    });
    waits = true;
    const own = selector.forBot("bot-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const task = await selector.forTask("bot-1", "run-a");
    read.resolve();
    await own;
    expect(await selector.forBot("bot-1")).toEqual(task);
    expect(selector.held("bot-1", TENANT)?.deviceId).toBe(task.deviceId);
  });

  test("a tenant with no paired machine is refused, and a Bot with no tenant too", async () => {
    const selector = selectorFor([], () => false);
    await expect(selector.forTask("bot-1", "run-1")).rejects.toThrow(
      "还没有连接电脑",
    );
    await expect(selector.forBot("stray")).rejects.toThrow(
      "does not belong to a tenant",
    );
  });
});

describe("a machine that is away", () => {
  test("a browser action is refused as offline, not queued to run later on a stale page", async () => {
    const { queue, items } = memoryQueue();
    const channel = createDeviceChannel({ queue });
    const target = { tenantId: TENANT, deviceId: "laptop" };
    const transport = createRunnerTransport(channel);
    await expect(
      transport.navigate(
        runnerAddress(target),
        "bot-1",
        "https://example.test",
      ),
    ).rejects.toBeInstanceOf(DeviceOfflineError);
    expect(items.get(`${TENANT}/laptop`) ?? []).toEqual([]);
  });

  test("its work is queued rather than thrown, and runs when it reconnects", async () => {
    const { queue, items } = memoryQueue();
    const channel = createDeviceChannel({ queue });
    const target = { tenantId: TENANT, deviceId: "laptop" };
    const selector = selectorFor([{ deviceId: "laptop", online: false }], (t) =>
      channel.isReachable(t),
    );
    const gateway = createComputerGateway({
      provider: computerProviderFor("device", undefined) as ComputerProvider,
      auditStore: { insert: async () => undefined },
      policy: () => ENFORCE,
      transport: createRunnerTransport(channel),
      resolveDevice: (botId) => selector.forBot(botId),
    });

    const result = await gateway.runCommand(
      personSeat(ACTOR.id, "bot-1"),
      ACTOR,
      {
        command: "make report",
      },
    );
    expect(result).toMatchObject({ queued: true });
    expect(items.get(`${TENANT}/laptop`)?.map((item) => item.action)).toEqual([
      "exec",
    ]);

    // The runner dials back in: what waited is carried to it, and the backlog empties.
    const frames: Record<string, unknown>[] = [];
    // `attach` starts the drain itself; nothing else asks for it here.
    channel.attach(
      target,
      answeringSocket(() => channel, target, frames),
    );
    for (let turn = 0; turn < 50 && (await queue.pending(target)) > 0; turn++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(frames.map((frame) => frame.action)).toEqual(["exec"]);
    expect(
      (frames[0]?.payload as { command?: string } | undefined)?.command,
    ).toBe("make report");
    expect(await queue.pending(target)).toBe(0);
  });
});

describe("cloud mode: one machine per person, whichever coworker is asked", () => {
  function person(devices: () => PersonDevice[]) {
    return createPersonDeviceSelector({
      ownerOf: async (botId) => (botId.startsWith("bot-") ? TENANT : null),
      devicesOf: async (tenantId) => (tenantId === TENANT ? devices() : []),
    });
  }

  test("the one the person's coworkers use, for every coworker, in whatever order the machines are listed", async () => {
    let devices = [
      { deviceId: "desktop", inUse: false },
      { deviceId: "laptop", inUse: true },
    ];
    const selector = person(() => devices);
    for (const botId of ["bot-1", "bot-2"])
      expect(await selector.forBot(botId)).toEqual({
        tenantId: TENANT,
        deviceId: "laptop",
      });
    // The store lists the most recently heard from first, so its order changes all the time.
    devices = devices.toReversed();
    expect((await selector.forBot("bot-1")).deviceId).toBe("laptop");
  });

  test("several and none of them said: refused with what to do, nothing is picked", async () => {
    const selector = person(() => [
      { deviceId: "desktop", inUse: false },
      { deviceId: "laptop", inUse: false },
    ]);
    await expect(selector.forBot("bot-1")).rejects.toThrow(
      "还没有选员工用哪一台",
    );
  });

  test("no machine, or a Bot of nobody's, is a refusal", async () => {
    const selector = person(() => []);
    await expect(selector.forBot("bot-1")).rejects.toThrow("还没有连接电脑");
    await expect(selector.forBot("shipped")).rejects.toThrow(
      "does not belong to a tenant",
    );
  });

  test("nothing waits in the device queue for a machine that is away", async () => {
    const { queue, items } = memoryQueue();
    const channel = createDeviceChannel({ queue });
    const target = { tenantId: TENANT, deviceId: "laptop" };
    const call = (transport: ReturnType<typeof createRunnerTransport>) =>
      transport.post(runnerAddress(target), "bot-1", "/apps/call", {
        app: "app-1",
        tool: "delete",
        args: {},
      });
    await expect(
      call(createRunnerTransport(channel, { connectedOnly: true })),
    ).rejects.toBeInstanceOf(DeviceOfflineError);
    expect([...items.values()].flat()).toEqual([]);
    // Connected, it is sent straight there and takes no place in the queue either.
    let receipts = 0;
    const counting = createDeviceChannel({
      queue: {
        ...queue,
        executeOnce: (_target, _item, execute) => {
          receipts += 1;
          return execute();
        },
      },
    });
    const frames: Record<string, unknown>[] = [];
    counting.attach(
      target,
      answeringSocket(() => counting, target, frames),
    );
    await call(createRunnerTransport(counting, { connectedOnly: true }));
    expect(frames.filter((frame) => frame.type === "action")).toHaveLength(1);
    expect(receipts).toBe(0);
    // Device mode, as it always was: the same call waits for the machine.
    expect(await call(createRunnerTransport(channel))).toMatchObject({
      queued: true,
    });
    expect([...items.values()].flat()).toHaveLength(1);
  });

  test("the same app call on another computer is another action, so an approval for one is not used on the other", async () => {
    const channel = createDeviceChannel();
    for (const deviceId of ["laptop", "desktop"]) {
      const target = { tenantId: TENANT, deviceId };
      channel.attach(target, {
        send(value: string) {
          const frame = JSON.parse(value) as Record<string, unknown>;
          if (frame.type !== "action" || typeof frame.id !== "string") return;
          const id = frame.id;
          queueMicrotask(() =>
            channel.settle(target, {
              type: "result",
              id,
              ok: true,
              output:
                frame.action === "apps.tools"
                  ? { tools: [{ name: "delete" }] }
                  : { content: [{ type: "text", text: deviceId }] },
            }),
          );
        },
      });
    }
    const asked: ApprovalCandidate[] = [];
    let current = "laptop";
    const machineNow = async () => ({ tenantId: TENANT, deviceId: current });
    const gatewayOn = (cloud: boolean) =>
      createComputerGateway({
        provider: createDeviceComputerProvider(),
        auditStore: { insert: async () => undefined } as unknown as AuditStore,
        policy: () => ENFORCE,
        deviceApps: async () => [
          { ref: "app-1", name: "Files", trustReadOnly: false },
        ],
        approvalGate: async (candidate) => {
          asked.push(candidate);
          return undefined;
        },
        ...(cloud
          ? {
              ownersMachine: {
                resolve: machineNow,
                transport: createRunnerTransport(channel, {
                  connectedOnly: true,
                }),
              },
            }
          : {
              resolveDevice: machineNow,
              transport: createRunnerTransport(channel),
            }),
      });
    const digest = (candidate: ApprovalCandidate | undefined) =>
      approvalAction({
        ...(candidate as ApprovalCandidate),
        continuation: {
          runId: "run-1",
          threadId: "thread-1",
          toolCallId: "call-1",
          toolName: "computer_app_call",
          args: {},
          messages: [],
        } as unknown as ApprovalCandidate["continuation"],
      }).actionDigest;
    const callOn = async (cloud: boolean, deviceId: string) => {
      current = deviceId;
      await gatewayOn(cloud).callApp(
        "bot-1",
        { id: TENANT },
        { app: "Files", tool: "delete" },
      );
      return asked.at(-1);
    };

    const onLaptop = await callOn(true, "laptop");
    const onDesktop = await callOn(true, "desktop");
    expect(onLaptop?.target).toMatchObject({ machine: "laptop", app: "Files" });
    expect(onDesktop?.target).toMatchObject({ machine: "desktop" });
    expect(digest(onDesktop)).not.toBe(digest(onLaptop));
    expect(digest(await callOn(true, "laptop"))).toBe(digest(onLaptop));
    // So are the listings, which name neither an app nor a window.
    await gatewayOn(true).listApps("bot-1", { id: TENANT }, {});
    expect(asked.at(-1)?.target).toMatchObject({ machine: "laptop" });
    // Device mode binds what it always did, so approvals waiting there survive the upgrade.
    expect((await callOn(false, "laptop"))?.target).toEqual({
      app: "Files",
      tool: "delete",
    });
  });
});

describe("who is given the local-app and desktop tools", () => {
  const OWNER = "owner-1";
  function rule(
    onDevice: boolean,
    devicesOf: (tenantId: string) => Promise<readonly unknown[]>,
    failures: string[] = [],
  ) {
    return createLocalToolsRule({
      onDevice,
      ownerOf: async (botId) => (botId === "shipped" ? null : OWNER),
      devicesOf,
      onReadFailure: (botId, error) =>
        failures.push(`${botId}: ${(error as Error).message}`),
    });
  }

  test("cloud mode: the owner's own runs, once a machine is paired; nobody else's machines are read", async () => {
    const read: string[] = [];
    const paired = rule(false, async (tenantId) => {
      read.push(tenantId);
      return [{}];
    });
    expect(await paired("bot-1", "teammate")).toBe(false);
    expect(await paired("shipped", OWNER)).toBe(false);
    expect(read).toEqual([]);
    expect(await paired("bot-1", OWNER)).toBe(true);
    expect(await rule(false, async () => [])("bot-1", OWNER)).toBe(false);
  });

  test("device mode asks no machine list", async () => {
    const onDevice = rule(true, () => Promise.reject(new Error("not asked")));
    expect(await onDevice("bot-1", OWNER)).toBe(true);
    expect(await onDevice("bot-1", "teammate")).toBe(false);
  });

  test("a failed read: a turn goes on without the tools and says why; an approved action is tried again", async () => {
    const failures: string[] = [];
    const broken = rule(
      false,
      () => Promise.reject(new Error("connection lost")),
      failures,
    );
    expect(await broken("bot-1", OWNER)).toBe(false);
    expect(failures).toEqual(["bot-1: connection lost"]);
    await expect(broken("bot-1", OWNER, "throw")).rejects.toThrow(
      "connection lost",
    );
    expect(failures).toHaveLength(1);
  });
});

test("which tools are on the owner's own computer", () => {
  for (const name of [...LOCAL_TOOL_NAMES, "computer_desktop_click"])
    expect(isOwnersMachineTool(name)).toBe(true);
  for (const name of ["computer_click", "computer_exec", "send_email"])
    expect(isOwnersMachineTool(name)).toBe(false);
});
