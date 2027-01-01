import { ComputerUnavailableError } from "../computer/client";
import { localAppsAllowed } from "../computer/gateway";
import type { ComputerProvider } from "../computer/provider";
import type { DispatchTarget } from "./channel";

/**
 * Which of a tenant's machines a piece of work runs on, in device mode (audit defect #12).
 *
 * The earlier answer was "whichever socket this process happens to hold first", asked afresh on every
 * action and refused outright when there was none. That made one machine the tenant's only machine,
 * let consecutive actions of one task land on different machines, and threw away work the queue
 * (ticket 018) exists to keep for a machine that is away.
 *
 * Here a task picks once and keeps its pick: a reachable machine first, the least busy of those, then
 * one the screen calls online, then the most recently seen registered one. A pick that is offline is
 * still a pick — the channel queues for it and drains when it reconnects. Only a tenant with no
 * registered machine at all is refused, because there is nobody to queue for.
 *
 * A task is a piece of work, not a turn: carried on after the person has answered, it is the same task
 * and stays where it was. And a call goes where ITS task is, whatever else the coworker has started
 * since: with one answer for all its work, two conversations waiting for the person at once each moved
 * the other's computer, so what was allowed never fitted and was asked again, for ever.
 */

export type DeviceCandidate = { deviceId: string; online: boolean };

export type DeviceSelectorOptions = {
  /** The tenant a Bot belongs to, or null. */
  ownerOf: (botId: string) => Promise<string | null>;
  /** The tenant's registered machines, most recently seen first (the device store's own order). */
  devicesOf: (tenantId: string) => Promise<DeviceCandidate[]>;
  /** Whether a frame can be written to this machine from this process right now. */
  isReachable: (target: DispatchTarget) => boolean;
  now?: () => number;
  /** How long a task keeps its machine without being asked about again. */
  pinTtlMs?: number;
  /** A ceiling on remembered picks, so a long-lived process does not grow without bound. */
  maxPins?: number;
};

/** What is known about one call when its machine is chosen (`call-device.ts` reads it). */
export type DeviceCall = {
  /** The task the call belongs to. */
  taskRef?: string;
  /** The machine the person allowed this very call on, while that is being carried out. */
  allowedOn?: string;
};

export type DeviceSelector = {
  /**
   * The machine one call goes to: the one its task is on; for a task this process does not know (the
   * server was started again, or the person took longer than a pick is kept), the one they allowed the
   * call on; else the Bot's ({@link forBot}). The task then keeps it. Only a machine that is registered
   * now is ever answered, and what is answered is still checked against what was allowed: allowed on a
   * machine that was taken away since, or that its task has left, a call is asked again.
   */
  forCall: (botId: string, call: DeviceCall) => Promise<DispatchTarget>;
  /**
   * The machine for one task, chosen on first ask and the same one for every later ask. A task the same
   * Bot started from inside another (`startedIn`: a subagent's) is a part of that work, on its machine.
   */
  forTask: (
    botId: string,
    taskRef: string,
    startedIn?: string,
  ) => Promise<DispatchTarget>;
  /** The machine for an action of this Bot: the one its latest task picked, else its own default. */
  forBot: (botId: string) => Promise<DispatchTarget>;
  /**
   * The machine {@link forBot} would answer now, for a Bot owned by `tenantId` with these registered
   * machines, WITHOUT picking: nothing is remembered and no machine's load changes. For readers (the
   * conversation sidebar) that only show where a Bot works. Null when the tenant has no machine.
   */
  peek: (
    botId: string,
    tenantId: string,
    devices: DeviceCandidate[],
  ) => DispatchTarget | null;
};

const DEFAULT_PIN_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_PINS = 10_000;

const noTenant = (botId: string) =>
  `${botId} does not belong to a tenant with machines of its own.`;
const NO_PAIRED_MACHINE =
  "This workspace has no paired machine to carry out the work on. Pair one from the Devices page.";

type Pin = { botId: string; tenantId: string; deviceId: string; at: number };

export function createDeviceSelector(
  options: DeviceSelectorOptions,
): DeviceSelector {
  const now = options.now ?? Date.now;
  const ttl = options.pinTtlMs ?? DEFAULT_PIN_TTL_MS;
  const maxPins = options.maxPins ?? DEFAULT_MAX_PINS;
  /** `tenant/taskRef` → the machine that task picked. Insertion order is age order. */
  const pins = new Map<string, Pin>();
  /** Bot → the key of the task it most recently started. */
  const latestTask = new Map<string, string>();

  const fresh = (pin: Pin | undefined) =>
    pin !== undefined && now() - pin.at < ttl;

  const prune = () => {
    for (const [key, pin] of pins) {
      if (pins.size <= maxPins && fresh(pin)) break;
      pins.delete(key);
    }
  };

  const load = (tenantId: string, deviceId: string) => {
    let count = 0;
    for (const pin of pins.values()) {
      if (pin.tenantId === tenantId && pin.deviceId === deviceId && fresh(pin))
        count += 1;
    }
    return count;
  };

  const choose = (tenantId: string, devices: DeviceCandidate[]) => {
    const rank = (device: DeviceCandidate) =>
      options.isReachable({ tenantId, deviceId: device.deviceId })
        ? 0
        : device.online
          ? 1
          : 2;
    const ordered = devices
      .map((device, index) => ({
        device,
        index,
        rank: rank(device),
        load: load(tenantId, device.deviceId),
      }))
      .sort((a, b) => a.rank - b.rank || a.load - b.load || a.index - b.index);
    return ordered[0]?.device.deviceId ?? null;
  };

  const machinesOf = async (botId: string) => {
    const tenantId = await options.ownerOf(botId);
    if (!tenantId) {
      throw new ComputerUnavailableError(noTenant(botId));
    }
    return { tenantId, devices: await options.devicesOf(tenantId) };
  };

  /** The machine this task is on, while that is still registered. */
  const pinnedTo = (key: string, devices: DeviceCandidate[]) => {
    const pinned = pins.get(key);
    return pinned &&
      fresh(pinned) &&
      devices.some((device) => device.deviceId === pinned.deviceId)
      ? pinned
      : undefined;
  };

  const pin = (key: string, botId: string, target: DispatchTarget) => {
    pins.delete(key);
    pins.set(key, { botId, ...target, at: now() });
    prune();
  };

  const pick = async (botId: string, taskRef: string, startedIn?: string) => {
    const { tenantId, devices } = await machinesOf(botId);
    const key = `${tenantId}/${taskRef}`;
    const pinned = pinnedTo(key, devices);
    // A task stays on its machine while that machine is still registered, online or not: work for an
    // absent machine waits for it rather than moving to another one halfway through.
    if (pinned) {
      return { key, target: { tenantId, deviceId: pinned.deviceId } };
    }
    pins.delete(key);
    const outer = startedIn
      ? pinnedTo(`${tenantId}/${startedIn}`, devices)
      : undefined;
    const deviceId =
      outer?.botId === botId ? outer.deviceId : choose(tenantId, devices);
    if (!deviceId) {
      throw new ComputerUnavailableError(NO_PAIRED_MACHINE);
    }
    const target = { tenantId, deviceId };
    pin(key, botId, target);
    return { key, target };
  };

  const forBot = async (botId: string) => {
    const key = latestTask.get(botId);
    const pinned = key ? pins.get(key) : undefined;
    if (key && fresh(pinned)) {
      const taskRef = key.slice(key.indexOf("/") + 1);
      return (await pick(botId, taskRef)).target;
    }
    latestTask.delete(botId);
    return (await pick(botId, `bot:${botId}`)).target;
  };

  return {
    async forCall(botId, { taskRef, allowedOn }) {
      if (!taskRef) return forBot(botId);
      const { tenantId, devices } = await machinesOf(botId);
      const key = `${tenantId}/task:${taskRef}`;
      const own = () => pinnedTo(key, devices)?.deviceId;
      let deviceId =
        own() ?? devices.find((one) => one.deviceId === allowedOn)?.deviceId;
      if (!deviceId) {
        const { deviceId: ofBot } = await forBot(botId);
        // Another call of the same task may have settled it meanwhile.
        deviceId = own() ?? ofBot;
      }
      const target = { tenantId, deviceId };
      if (!own()) pin(key, botId, target);
      return target;
    },
    async forTask(botId, taskRef, startedIn) {
      const { key, target } = await pick(
        botId,
        `task:${taskRef}`,
        startedIn ? `task:${startedIn}` : undefined,
      );
      latestTask.set(botId, key);
      return target;
    },
    forBot,
    peek(botId, tenantId, devices) {
      const registered = (pin: Pin | undefined): pin is Pin =>
        pin !== undefined &&
        fresh(pin) &&
        pin.tenantId === tenantId &&
        devices.some((device) => device.deviceId === pin.deviceId);
      const key = latestTask.get(botId);
      const fromTask = key ? pins.get(key) : undefined;
      if (registered(fromTask))
        return { tenantId, deviceId: fromTask.deviceId };
      const own = pins.get(`${tenantId}/bot:${botId}`);
      if (registered(own)) return { tenantId, deviceId: own.deviceId };
      const deviceId = choose(tenantId, devices);
      return deviceId ? { tenantId, deviceId } : null;
    },
  };
}

export type PersonDeviceSelector = {
  /** The machine every coworker of this Bot's owner sees now. */
  forBot: (botId: string) => Promise<DispatchTarget>;
  /** What `forBot` would answer for a person whose machines are already read; null with none. */
  among: (tenantId: string, devices: PersonDevice[]) => DispatchTarget | null;
};

export type PersonDevice = DeviceCandidate & { pairedAt: Date };

/**
 * Which of a person's machines their coworkers look at and act on in cloud mode, where a paired
 * machine is the person's own desktop and local apps and nothing else.
 *
 * Not the task selector above, which spreads work over machines and keeps it with one that is away,
 * because the queue holds it there. "The window on my computer" is the same computer whichever
 * coworker is asked, and nothing here is ever queued. So there is one machine per PERSON: a connected
 * one, the one paired last when several are; with none connected, one heard from just now, then the
 * one heard from last, to be named as away.
 *
 * The connected machine last acted on is kept while it is connected or was heard from just now, so
 * neither a short drop nor another computer waking up moves a task to another desk. That is all this
 * process remembers: after a restart the same rule picks again from what is stored.
 */
export function createPersonDeviceSelector(options: {
  ownerOf: DeviceSelectorOptions["ownerOf"];
  /** The person's registered machines, most recently seen first. */
  devicesOf: (tenantId: string) => Promise<PersonDevice[]>;
  isReachable: DeviceSelectorOptions["isReachable"];
}): PersonDeviceSelector {
  /** Person to the machine last acted on while it was connected here. */
  const inUse = new Map<string, string>();

  const among: PersonDeviceSelector["among"] = (tenantId, devices) => {
    const connected = (device: PersonDevice) =>
      options.isReachable({ tenantId, deviceId: device.deviceId });
    const pairedLast = (candidates: PersonDevice[]) =>
      candidates.toSorted(
        (a, b) =>
          b.pairedAt.getTime() - a.pairedAt.getTime() ||
          a.deviceId.localeCompare(b.deviceId),
      )[0];
    const kept = devices.find(
      (device) => device.deviceId === inUse.get(tenantId),
    );
    const device =
      kept && (kept.online || connected(kept))
        ? kept
        : (pairedLast(devices.filter(connected)) ??
          pairedLast(devices.filter((each) => each.online)) ??
          devices[0]);
    return device ? { tenantId, deviceId: device.deviceId } : null;
  };

  return {
    among,
    async forBot(botId) {
      const tenantId = await options.ownerOf(botId);
      if (!tenantId) throw new ComputerUnavailableError(noTenant(botId));
      const target = among(tenantId, await options.devicesOf(tenantId));
      if (!target) throw new ComputerUnavailableError(NO_PAIRED_MACHINE);
      if (options.isReachable(target)) inUse.set(tenantId, target.deviceId);
      return target;
    },
  };
}

/**
 * Whether a run gets the local-app and desktop tools (device MCP bridge §4.1): it is the Bot owner's
 * own, since the apps and the desktop are on the owner's paired machine. A teammate using a shared
 * Bot, an admin, or a catalogue Bot (no owner) gets none; the gateway refuses them too. A cloud
 * deployment offers them only once the owner has paired a machine: everything else a coworker does
 * there needs none, so without one these tools could only ever be refused.
 *
 * A read that fails is not "no machine". An ordinary turn goes on without the tools and the failure
 * is reported. Carrying out an approved call of one of these tools passes `throw`: the re-check before
 * the action is then tried again, instead of the approval being refused for good because the tool
 * looked withdrawn.
 */
export function createLocalToolsRule(options: {
  /** Device mode: every coworker already works on its owner's machine. */
  onDevice: boolean;
  ownerOf: (botId: string) => Promise<string | null>;
  devicesOf: (tenantId: string) => Promise<readonly unknown[]>;
  onReadFailure: (botId: string, error: unknown) => void;
}) {
  return async (
    botId: string,
    actorId: string,
    readFailure: "none" | "throw" = "none",
  ): Promise<boolean> => {
    try {
      const owner = await options.ownerOf(botId);
      return localAppsAllowed({
        ownersMachine:
          options.onDevice ||
          // Asked only of the owner's own run, so a stranger's never reads the owner's machines.
          (owner === actorId && (await options.devicesOf(owner)).length > 0),
        owner,
        actorId,
      });
    } catch (error) {
      if (readFailure === "throw") throw error;
      options.onReadFailure(botId, error);
      return false;
    }
  };
}

/**
 * The computer provider of a device-mode deployment with no container of its own.
 *
 * Every action is carried to the tenant's machine through the gateway's `resolveDevice`, which is
 * asked before the provider; this only answers the lifecycle questions, truthfully, for a machine the
 * deployment does not host. Without it, device mode built no gateway at all unless a container was
 * also configured, and every coworker lost its computer tools.
 */
export function createDeviceComputerProvider(): ComputerProvider {
  return {
    name: "device",
    // Each person's own machines: every coworker they run acts on them, as on a computer of their own.
    isolation: "per-person",
    locate: async () => {
      throw new ComputerUnavailableError(
        "This deployment runs coworkers on the tenant's own machines and hosts no computer of its own.",
      );
    },
    status: async (seat) => ({ botId: seat.botId, state: "absent" }),
    stop: async () => ({ wasRunning: false }),
    reset: async () => ({ cleared: false }),
    list: async () => [],
  };
}

/** The provider a deployment builds its computer gateway on, or none when the feature is off. */
export function computerProviderFor(
  tenantRuntime: "cloud" | "device",
  container: ComputerProvider | undefined,
): ComputerProvider | undefined {
  if (container) return container;
  return tenantRuntime === "device"
    ? createDeviceComputerProvider()
    : undefined;
}
