import { describe, expect, setSystemTime, test } from "bun:test";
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
  const machine = (
    deviceId: string,
    pairedDay: number,
    online = true,
  ): PersonDevice => ({
    deviceId,
    online,
    pairedAt: new Date(Date.UTC(2026, 11, pairedDay)),
  });
  function person(
    devices: () => PersonDevice[],
    connected: Set<string>,
    now?: () => number,
    /** Since when each machine has been there without a gap; the others, while they are, always. */
    since: Record<string, number | null> = {},
  ) {
    return createPersonDeviceSelector({
      ...(now ? { now } : {}),
      presence: ({ deviceId }) => {
        const there =
          connected.has(deviceId) ||
          devices().some((each) => each.deviceId === deviceId && each.online);
        const from = deviceId in since ? since[deviceId] : there ? 0 : null;
        return typeof from === "number"
          ? { since: from, last: now?.() ?? Date.now() }
          : null;
      },
      ownerOf: async (botId) => (botId.startsWith("bot-") ? TENANT : null),
      devicesOf: async (tenantId) => (tenantId === TENANT ? devices() : []),
      isReachable: ({ deviceId }) => connected.has(deviceId),
    });
  }

  test("two connected machines: the one paired last, for every coworker, whatever heartbeat came last", async () => {
    let devices = [machine("desktop", 1), machine("laptop", 9)];
    const connected = new Set(["laptop", "desktop"]);
    const selector = person(() => devices, connected);
    expect(selector.among(TENANT, devices)?.deviceId).toBe("laptop");
    expect((await selector.forBot("bot-1")).deviceId).toBe("laptop");
    // The store lists the most recently heard from first, so its order changes all the time.
    devices = devices.toReversed();
    expect((await selector.forBot("bot-2")).deviceId).toBe("laptop");
    expect(selector.among(TENANT, devices)?.deviceId).toBe("laptop");
    // Nothing is remembered: a server that just started says the same.
    expect(
      (await person(() => devices, connected).forBot("bot-1")).deviceId,
    ).toBe("laptop");
  });

  test("the machine in use is kept through a short drop and while another wakes up, then gives way", async () => {
    let devices = [machine("desktop", 1), machine("laptop", 9, false)];
    const connected = new Set(["desktop"]);
    const selector = person(() => devices, connected);
    expect((await selector.forBot("bot-1")).deviceId).toBe("desktop");
    // The laptop, paired later, is opened while a coworker works on the desktop computer.
    devices = [machine("laptop", 9), machine("desktop", 1)];
    connected.add("laptop");
    expect((await selector.forBot("bot-2")).deviceId).toBe("desktop");
    // The desktop's socket drops for a moment: still the desktop.
    connected.delete("desktop");
    expect((await selector.forBot("bot-1")).deviceId).toBe("desktop");
    expect(selector.among(TENANT, devices)?.deviceId).toBe("desktop");
    // Not heard from any more: the laptop, and it stays so once the desktop is back.
    devices = [machine("laptop", 9), machine("desktop", 1, false)];
    expect((await selector.forBot("bot-1")).deviceId).toBe("laptop");
    devices = [machine("desktop", 1), machine("laptop", 9)];
    connected.add("desktop");
    expect((await selector.forBot("bot-1")).deviceId).toBe("laptop");
  });

  const at = (day: number, minutes = 0) =>
    Date.UTC(2026, 11, day) + minutes * 60_000;

  test("a computer connected because the old one was away is the one in use, also when the old one is back first", async () => {
    let time = at(20);
    let devices = [machine("old", 1)];
    const connected = new Set(["old"]);
    const since: Record<string, number | null> = { old: at(1) };
    const selector = person(
      () => devices,
      connected,
      () => time,
      since,
    );
    expect((await selector.forBot("bot-1")).deviceId).toBe("old");
    // Days later the person has a new computer and connects it from the card. Before the coworker
    // acts, somebody switches the old one on.
    time = at(26, 2);
    since.old = at(26, 1);
    devices = [machine("old", 1), machine("new", 26)];
    connected.add("new");
    expect(selector.among(TENANT, devices)?.deviceId).toBe("new");
    expect((await selector.forBot("bot-1")).deviceId).toBe("new");
    // And it stays there, through a short drop of its own as well.
    connected.delete("new");
    expect((await selector.forBot("bot-1")).deviceId).toBe("new");
  });

  test("the new computer is used at once while the old one's dead line still looks open", async () => {
    let time = at(25, 24 * 60 - 2);
    let devices = [machine("old", 1)];
    const connected = new Set(["old"]);
    const since: Record<string, number | null> = { old: at(1) };
    const selector = person(
      () => devices,
      connected,
      () => time,
      since,
    );
    expect((await selector.forBot("bot-1")).deviceId).toBe("old");
    // Its lid was closed: not heard from for a minute, though its socket has not been given up yet.
    time = at(26, 1);
    since.old = null;
    devices = [machine("new", 26), machine("old", 1, false)];
    connected.add("new");
    expect((await selector.forBot("bot-1")).deviceId).toBe("new");
  });

  test("pairing another computer does not take work off one that is there, however long it had nothing to do", async () => {
    for (const idleMinutes of [0.3, 5, 3 * 24 * 60]) {
      let time = at(26, -idleMinutes);
      let devices = [machine("desktop", 1)];
      const connected = new Set(["desktop"]);
      const selector = person(
        () => devices,
        connected,
        () => time,
        { desktop: at(1) },
      );
      expect((await selector.forBot("bot-1")).deviceId).toBe("desktop");
      time = at(26, 1);
      devices = [machine("laptop", 26), machine("desktop", 1)];
      connected.add("laptop");
      expect(selector.among(TENANT, devices)?.deviceId).toBe("desktop");
      expect((await selector.forBot("bot-1")).deviceId).toBe("desktop");
      // Its line drops and is back within the minute: it was there all along.
      connected.delete("desktop");
      expect((await selector.forBot("bot-1")).deviceId).toBe("desktop");
      connected.add("desktop");
      expect((await selector.forBot("bot-1")).deviceId).toBe("desktop");
    }
  });

  /**
   * The real channel, on a clock of its own: machines that beat every 20 seconds while they are on,
   * and a socket that stays open when a lid is closed on it.
   */
  const desk = () => {
    let time = at(26);
    setSystemTime(time);
    const channel = createDeviceChannel();
    const paired = new Map<string, number>();
    const on = new Set<string>();
    const target = (deviceId: string) => ({ tenantId: TENANT, deviceId });
    const list = (): PersonDevice[] =>
      [...paired].map(([deviceId, pairedAt]) => ({
        deviceId,
        online: channel.presence(target(deviceId)) !== null,
        pairedAt: new Date(pairedAt),
      }));
    const selector = createPersonDeviceSelector({
      ownerOf: async () => TENANT,
      devicesOf: async () => list(),
      isReachable: (each) => channel.isReachable(each),
      presence: (each) => channel.presence(each),
    });
    return {
      selector,
      switchOn: (deviceId: string) => {
        on.add(deviceId);
        channel.attach(target(deviceId), { send: () => undefined });
      },
      switchOff: (deviceId: string) => {
        on.delete(deviceId);
        channel.detach(channel.connectionOf(target(deviceId)) as string);
      },
      closeLid: (deviceId: string) => on.delete(deviceId),
      pair: (deviceId: string) => paired.set(deviceId, time),
      remove: (deviceId: string) => paired.delete(deviceId),
      wait: (seconds: number) => {
        for (const until = time + seconds * 1000; time < until; ) {
          time = Math.min(until, time + 20_000);
          setSystemTime(time);
          for (const deviceId of on) channel.heard(target(deviceId));
        }
      },
      act: async () => {
        const { deviceId } = await selector.forBot("bot-1");
        // Whoever only reads is told the same.
        expect(selector.among(TENANT, list())?.deviceId).toBe(deviceId);
        return deviceId;
      },
    };
  };

  test("asked to connect a computer because the old one is off, the person connects a new one: it is used in whatever order the two come up", async () => {
    try {
      for (const oldIsBack of ["before", "after", "never"]) {
        const { act, pair, selector, switchOff, switchOn, wait } = desk();
        pair("old");
        switchOn("old");
        expect(await act()).toBe("old");
        switchOff("old");
        wait(24 * 60 * 60);
        // The card is put in front of them, and they go and install the client on the new one.
        selector.askedToConnect(TENANT);
        wait(120);
        if (oldIsBack === "before") switchOn("old");
        wait(300);
        pair("new");
        switchOn("new");
        if (oldIsBack === "after") {
          wait(3);
          switchOn("old");
        }
        wait(5);
        expect(await act()).toBe("new");
        wait(600);
        expect(await act()).toBe("new");
      }
    } finally {
      setSystemTime();
    }
  });

  test("once work has gone on with the old computer, having been asked before does not move it to one paired later", async () => {
    try {
      const { act, pair, selector, switchOff, switchOn, wait } = desk();
      pair("old");
      switchOn("old");
      expect(await act()).toBe("old");
      switchOff("old");
      wait(600);
      selector.askedToConnect(TENANT);
      wait(30);
      // They switched the old one on instead.
      switchOn("old");
      wait(30);
      expect(await act()).toBe("old");
      wait(300);
      pair("laptop");
      switchOn("laptop");
      wait(5);
      expect(await act()).toBe("old");
    } finally {
      setSystemTime();
    }
  });

  test("being asked while the line was only down for a moment is no absence", async () => {
    try {
      const { act, pair, selector, switchOff, switchOn, wait } = desk();
      pair("old");
      switchOn("old");
      expect(await act()).toBe("old");
      wait(300);
      switchOff("old");
      wait(5);
      selector.askedToConnect(TENANT);
      wait(5);
      switchOn("old");
      wait(300);
      pair("laptop");
      switchOn("laptop");
      wait(5);
      expect(await act()).toBe("old");
    } finally {
      setSystemTime();
    }
  });

  test("a call into the old computer's dead line does not hold the work there", async () => {
    try {
      for (const woken of [false, true]) {
        const { act, closeLid, pair, switchOn, wait } = desk();
        pair("old");
        switchOn("old");
        expect(await act()).toBe("old");
        wait(1800);
        closeLid("old");
        wait(20);
        pair("new");
        switchOn("new");
        wait(5);
        // Heard from 25 seconds ago, its socket still open: nothing tells it apart from one that is there.
        expect(await act()).toBe("old");
        wait(woken ? 600 : 45);
        if (woken) switchOn("old");
        expect(await act()).toBe("new");
      }
    } finally {
      setSystemTime();
    }
  });

  test("with several paired, a live one comes before one whose lid was closed; alone, a silent one is still named", async () => {
    try {
      const { act, closeLid, pair, switchOff, switchOn, wait } = desk();
      pair("desktop");
      wait(60);
      pair("laptop");
      switchOn("desktop");
      switchOn("laptop");
      closeLid("laptop");
      wait(80);
      expect(await act()).toBe("desktop");
      switchOff("desktop");
      wait(80);
      expect(await act()).toBe("laptop");
    } finally {
      setSystemTime();
    }
  });

  test("the computer the person chose is used, whoever was used before, and stays chosen while it is away", async () => {
    try {
      const { act, pair, selector, switchOff, switchOn, wait } = desk();
      pair("old");
      switchOn("old");
      expect(await act()).toBe("old");
      switchOff("old");
      wait(600);
      selector.askedToConnect(TENANT);
      wait(60);
      // Back first, and another conversation's coworker has worked on it by the time the new one is paired.
      switchOn("old");
      wait(60);
      expect(await act()).toBe("old");
      wait(60);
      pair("new");
      switchOn("new");
      wait(5);
      selector.use({ tenantId: TENANT, deviceId: "new" });
      expect(await act()).toBe("new");
      // Asleep: the work does not turn up on the old one, which is on all along.
      switchOff("new");
      wait(3600);
      expect(await act()).toBe("new");
      switchOn("new");
      wait(5);
      expect(await act()).toBe("new");
      // Until they say otherwise.
      selector.use({ tenantId: TENANT, deviceId: "old" });
      expect(await act()).toBe("old");
      wait(3600);
      expect(await act()).toBe("old");
    } finally {
      setSystemTime();
    }
  });

  test("a chosen computer that was away gives way to one connected since, and to any once it is removed", async () => {
    try {
      const { act, pair, remove, selector, switchOff, switchOn, wait } = desk();
      pair("first");
      switchOn("first");
      selector.use({ tenantId: TENANT, deviceId: "first" });
      expect(await act()).toBe("first");
      switchOff("first");
      wait(600);
      pair("second");
      switchOn("second");
      wait(5);
      expect(await act()).toBe("second");
      selector.use({ tenantId: TENANT, deviceId: "second" });
      switchOn("first");
      switchOff("second");
      wait(600);
      expect(await act()).toBe("second");
      remove("second");
      expect(await act()).toBe("first");
    } finally {
      setSystemTime();
    }
  });

  test("a computer paired before the one in use was last worked on does not take over when it wakes up", async () => {
    let time = at(26, 10);
    const devices = [machine("old", 1), machine("new", 26)];
    const connected = new Set(["old"]);
    // Back since after the new one was paired; the new one has been shut down meanwhile.
    const selector = person(
      () => devices,
      connected,
      () => time,
      { old: at(26, 5) },
    );
    expect((await selector.forBot("bot-1")).deviceId).toBe("old");
    time = at(26, 20);
    connected.add("new");
    expect((await selector.forBot("bot-1")).deviceId).toBe("old");
  });

  test("a connected machine comes before one only heard from; all away names the one heard from last", async () => {
    let devices = [machine("laptop", 9), machine("desktop", 1)];
    const connected = new Set(["desktop"]);
    const selector = person(() => devices, connected);
    expect(selector.among(TENANT, devices)?.deviceId).toBe("desktop");
    connected.clear();
    // Neither connected: an answer, but not one that is kept once a machine connects.
    expect((await selector.forBot("bot-1")).deviceId).toBe("laptop");
    connected.add("desktop");
    expect((await selector.forBot("bot-1")).deviceId).toBe("desktop");
    connected.clear();
    devices = [machine("desktop", 1, false), machine("laptop", 9, false)];
    expect(selector.among(TENANT, devices)?.deviceId).toBe("desktop");
  });

  test("no machine, or a Bot of nobody's, is a refusal", async () => {
    const selector = person(() => [], new Set());
    expect(selector.among(TENANT, [])).toBeNull();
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
    // Device mode names the computer beside the target, whatever the tool (approval-machine.test.ts).
    const deviceLaptop = await callOn(false, "laptop");
    const deviceDesktop = await callOn(false, "desktop");
    expect(deviceLaptop).toMatchObject({ machine: "laptop" });
    expect(deviceLaptop?.target).toEqual({ app: "Files", tool: "delete" });
    expect(digest(deviceDesktop)).not.toBe(digest(deviceLaptop));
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
