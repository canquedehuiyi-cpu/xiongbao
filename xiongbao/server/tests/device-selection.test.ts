import { describe, expect, test } from "bun:test";
import { COMPUTER_ALREADY_CONNECTED } from "../../shared/connect-computer";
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
import { connectComputerTools } from "../src/devices/connect-offer-tool";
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
  /** What the person said on a card, by conversation: kept by the store, not by the selector. */
  said: ReadonlyMap<string, string> = new Map(),
  now?: () => number,
) {
  return createDeviceSelector({
    ownerOf: async (botId) => (botId.startsWith("bot-") ? TENANT : null),
    devicesOf: async (tenantId) => (tenantId === TENANT ? devices : []),
    isReachable: reachable,
    movedTo: async (tenantId, place) =>
      tenantId === TENANT ? said.get(place) : undefined,
    ...(now ? { now } : {}),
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

  test("the machine its person picks on a card is the one the conversation goes on with", async () => {
    const devices = [
      { deviceId: "laptop", online: true },
      { deviceId: "desktop", online: true },
    ];
    const said = new Map<string, string>();
    const selector = selectorFor(devices, () => true, said);
    const place = "conversation";
    const first = await selector.forTask("bot-1", "run-a", { place });
    const picked = first.deviceId === "laptop" ? "desktop" : "laptop";
    said.set(place, picked);

    // The task under way, the next one, and an action that names no task.
    expect(
      (await selector.forCall("bot-1", { taskRef: "run-a", place })).deviceId,
    ).toBe(picked);
    expect((await selector.forTask("bot-1", "run-b", { place })).deviceId).toBe(
      picked,
    );
    expect((await selector.forBot("bot-1", place)).deviceId).toBe(picked);
    // What it hands to another Bot of theirs is asked for there as well.
    expect(
      (await selector.forCall("bot-2", { taskRef: "handed-over", place }))
        .deviceId,
    ).toBe(picked);
  });

  test("the earlier of a Bot's two conversations goes on with the machine picked on its card too, and the other stays", async () => {
    const devices = [
      { deviceId: "laptop", online: true },
      { deviceId: "desktop", online: true },
    ];
    const said = new Map<string, string>();
    const selector = selectorFor(devices, () => true, said);

    // Two conversations of one Bot wait for the person at once, each on a machine of its own, and the
    // card answered is the earlier one's: the latest task is not the one the person is talking about.
    const earlier = await selector.forTask("bot-1", "run-a", { place: "a" });
    const later = await selector.forTask("bot-1", "run-b", { place: "b" });
    expect(later.deviceId).not.toBe(earlier.deviceId);
    const on = async (taskRef: string, place: string, allowedOn?: string) =>
      (
        await selector.forCall("bot-1", {
          taskRef,
          place,
          ...(allowedOn ? { allowedOn } : {}),
        })
      ).deviceId;

    said.set("a", later.deviceId);
    // Neither its next step nor the call that was allowed may run on the machine they left.
    expect(await on("run-a", "a", earlier.deviceId)).toBe(later.deviceId);
    expect(await on("run-b", "b")).toBe(later.deviceId);

    // The later one's card: it goes to the other machine, and the earlier one stays where they put it.
    said.set("b", earlier.deviceId);
    expect(await on("run-b", "b")).toBe(earlier.deviceId);
    expect(await on("run-a", "a")).toBe(later.deviceId);
    expect(await on("run-c", "a")).toBe(later.deviceId);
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

  test("peek names the machine the person said for the conversation that is looked at", async () => {
    const devices = [
      { deviceId: "laptop", online: true },
      { deviceId: "desktop", online: true },
    ];
    const selector = selectorFor(devices, () => true);
    await selector.forTask("bot-1", "run");
    const peek = (chosen?: string) =>
      selector.peek("bot-1", TENANT, devices, chosen)?.deviceId;
    expect(peek()).toBe("laptop");
    expect(peek("desktop")).toBe("desktop");
    expect(peek("no longer theirs")).toBe("laptop");
  });

  test("what the person said holds over a restart and however long ago it was, while that machine is theirs", async () => {
    const devices = [
      { deviceId: "laptop", online: true },
      { deviceId: "desktop", online: true },
    ];
    let time = 0;
    const said = new Map([["conversation", "desktop"]]);
    /** A server that has just started, or another one beside it. */
    const first = async (place: string) =>
      (
        await selectorFor(
          devices,
          () => true,
          said,
          () => time,
        ).forTask("bot-1", "run", { place })
      ).deviceId;
    expect(await first("conversation")).toBe("desktop");
    expect(await first("another")).toBe("laptop");
    time = 400 * 24 * 60 * 60 * 1000;
    expect(await first("conversation")).toBe("desktop");
    devices.splice(1, 1);
    expect(await first("conversation")).toBe("laptop");
  });

  test("the one they said is away and another is on: its work waits there, and they are offered to move it", async () => {
    const devices = [
      { deviceId: "laptop", online: true },
      { deviceId: "desktop", online: false },
    ];
    const said = new Map([["conversation", "desktop"]]);
    const selector = selectorFor(
      devices,
      ({ deviceId }) => deviceId === "laptop",
      said,
    );
    const away = () =>
      devices.some(
        (one) => !one.online && [...said.values()].includes(one.deviceId),
      );
    /** What the tool answers in this conversation; undefined where the run does not get it at all. */
    const offered = async (here: string) => {
      const [tool] = await connectComputerTools({
        botId: "bot-1",
        actorId: TENANT,
        ownerOf: async () => TENANT,
        devicesOf: (tenantId, place) =>
          selector.couldGoTo(tenantId, place, devices),
        here: () => here,
        awaySomewhere: async () => away(),
      });
      const answer = await tool?.execute({});
      return answer && answer !== COMPUTER_ALREADY_CONNECTED
        ? "card"
        : answer && "connected";
    };
    const next = async (run: string, place: string) =>
      (await selector.forTask("bot-1", run, { place })).deviceId;
    expect(await next("first", "conversation")).toBe("desktop");
    expect(await offered("conversation")).toBe("card");
    // In another conversation nothing was said: new work takes the one that is on by itself.
    expect(await next("other", "another")).toBe("laptop");
    expect(await offered("another")).toBe("connected");
    // Said to go on with the one that is on: nothing is left to ask.
    said.set("conversation", "laptop");
    expect(await next("second", "conversation")).toBe("laptop");
    expect(await offered("conversation")).toBeUndefined();
  });

  test("work a Bot starts inside its own task is on that task's machine; another Bot's picks its own", async () => {
    const selector = selectorFor(
      [
        { deviceId: "laptop", online: true },
        { deviceId: "desktop", online: true },
      ],
      () => true,
    );
    const on = async (botId: string, taskRef: string, startedIn?: string) =>
      (await selector.forTask(botId, taskRef, { startedIn })).deviceId;
    expect(await on("bot-1", "run")).toBe("laptop");
    expect(await on("bot-1", "part", "run")).toBe("laptop");
    expect(await on("bot-1", "part-of-the-part", "part")).toBe("laptop");
    expect(await on("bot-2", "handed-over", "run")).toBe("desktop");
  });

  test("two steps of one piece of work that start together are on one machine", async () => {
    const selector = selectorFor(
      [
        { deviceId: "laptop", online: true },
        { deviceId: "desktop", online: true },
      ],
      () => true,
    );
    const [card, call] = await Promise.all([
      selector.forTask("bot-1", "run", { place: "conversation" }),
      selector.forCall("bot-1", { taskRef: "run", place: "conversation" }),
    ]);
    expect(call.deviceId).toBe(card.deviceId);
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

describe("a call goes where its own task is", () => {
  const both = () => [
    { deviceId: "laptop", online: true },
    { deviceId: "desktop", online: true },
  ];
  const world = (devices = both()) => {
    const selector = selectorFor(devices, () => true);
    return {
      devices,
      selector,
      call: async (taskRef?: string, allowedOn?: string) =>
        (await selector.forCall("bot-1", { taskRef, allowedOn })).deviceId,
    };
  };

  test("whatever the Bot has started since", async () => {
    const { selector, call } = world();
    await selector.forTask("bot-1", "first");
    await selector.forTask("bot-1", "second");
    expect(await call("first")).toBe("laptop");
    expect(await call("second")).toBe("desktop");
    expect(await call("first")).toBe("laptop");
    // Outside a call it is still the task started last.
    expect((await selector.forBot("bot-1")).deviceId).toBe("desktop");
    expect(await call()).toBe("desktop");
  });

  test("a task nothing was picked for takes the Bot's machine, and keeps it", async () => {
    const { selector, call } = world();
    await selector.forTask("bot-1", "first");
    expect(await call("unfiled")).toBe("laptop");
    await selector.forTask("bot-1", "second");
    expect(await call("unfiled")).toBe("laptop");
  });

  test("two calls of one task at the same moment are on one machine", async () => {
    const { selector, call } = world();
    await selector.forTask("bot-1", "first");
    const calls = [call("unfiled"), call("unfiled")];
    void selector.forTask("bot-1", "second");
    const [one, other] = await Promise.all(calls);
    expect(one).toBe(other);
  });

  test("after a restart a call is where it was allowed, and the rest of its task goes on there", async () => {
    const { selector, call } = world();
    expect(await call("first", "desktop")).toBe("desktop");
    expect((await selector.forTask("bot-1", "first")).deviceId).toBe("desktop");
    expect(await call("first")).toBe("desktop");
  });

  test("a machine that is gone, or was never the person's, is not answered because a call was allowed on it", async () => {
    const { devices, selector, call } = world();
    await selector.forTask("bot-1", "first");
    devices.splice(0, 1);
    expect(await call("first", "laptop")).toBe("desktop");
    expect(await call("second", "somebody-else's")).toBe("desktop");
  });

  test("a task that has left the machine a call was allowed on does not go back to it", async () => {
    const { devices, selector, call } = world();
    await selector.forTask("bot-1", "first");
    const [laptop] = devices.splice(0, 1);
    expect(await call("first")).toBe("desktop");
    devices.push(laptop as DeviceCandidate);
    expect(await call("first", "laptop")).toBe("desktop");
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
    let names = (deviceId: string): string | undefined => `「${deviceId}」`;
    const machineNow = async () => ({ tenantId: TENANT, deviceId: current });
    const gatewayOn = (cloud: boolean) =>
      createComputerGateway({
        provider: createDeviceComputerProvider(),
        auditStore: { insert: async () => undefined } as unknown as AuditStore,
        policy: () => ENFORCE,
        deviceApps: async () => [
          { ref: "app-1", name: "Files", trustReadOnly: false },
        ],
        machineName: async ({ deviceId }) => names(deviceId),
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
    /** The approval asked for last. There has to be one: nothing is claimed about a missing card. */
    const lastAsked = () => {
      const candidate = asked.at(-1);
      if (!candidate) throw new Error("no approval was asked for");
      return candidate;
    };
    const callOn = async (cloud: boolean, deviceId: string) => {
      current = deviceId;
      await gatewayOn(cloud).callApp(
        "bot-1",
        { id: TENANT },
        { app: "Files", tool: "delete" },
      );
      return lastAsked();
    };

    const onLaptop = await callOn(true, "laptop");
    const onDesktop = await callOn(true, "desktop");
    expect(onLaptop.target).toMatchObject({ machine: "laptop", app: "Files" });
    expect(onDesktop.target).toMatchObject({ machine: "desktop" });
    expect(digest(onDesktop)).not.toBe(digest(onLaptop));
    expect(digest(await callOn(true, "laptop"))).toBe(digest(onLaptop));
    // The card names it, and what it is called is no part of the action: called something else by the
    // time the person answers, or not to be read then, it is the same computer.
    expect(onLaptop.display).toEqual({ computer: "「laptop」" });
    expect(onDesktop.display).toEqual({ computer: "「desktop」" });
    names = () => "「书房」";
    const renamed = await callOn(true, "laptop");
    expect(renamed.display).toEqual({ computer: "「书房」" });
    names = () => {
      throw new Error("电脑列表暂时读不到");
    };
    const unread = await callOn(true, "laptop");
    expect(unread.display).toBeUndefined();
    for (const each of [renamed, unread])
      expect(digest(each)).toBe(digest(onLaptop));
    names = (deviceId) => `「${deviceId}」`;
    // So are the listings, which name neither an app nor a window.
    await gatewayOn(true).listApps("bot-1", { id: TENANT }, {});
    expect(asked.at(-1)?.target).toMatchObject({ machine: "laptop" });
    // Device mode names the computer beside the target, whatever the tool (approval-machine.test.ts).
    const deviceLaptop = await callOn(false, "laptop");
    const deviceDesktop = await callOn(false, "desktop");
    expect(deviceLaptop).toMatchObject({
      machine: "laptop",
      display: { computer: "「laptop」" },
    });
    expect(deviceLaptop.target).toEqual({ app: "Files", tool: "delete" });
    expect(digest(deviceDesktop)).not.toBe(digest(deviceLaptop));
    // A teammate asking for the same coworker's work is not told what its owner calls the computer.
    await gatewayOn(false).runCommand(
      personSeat("teammate", "bot-1"),
      { id: "teammate" },
      { command: "ls" },
    );
    const teammates = lastAsked();
    expect(teammates).toMatchObject({
      actorId: "teammate",
      machine: "desktop",
    });
    expect(teammates.display).toBeUndefined();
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
