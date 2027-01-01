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

export type DeviceSelector = {
  /** The machine for one task, chosen on first ask and the same one for every later ask. */
  forTask: (botId: string, taskRef: string) => Promise<DispatchTarget>;
  /** The machine for an action of this Bot: the one its latest task picked, else its own default. */
  forBot: (botId: string) => Promise<DispatchTarget>;
  /** Its person said to go on with this one: what the Bot was doing on another moves there. */
  use: (botId: string, target: DispatchTarget) => void;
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
  /**
   * The one it is working on, and since when it certainly was: its latest task's, or its own without one.
   * None where that pick is over or its machine no longer there, and {@link peek} would name another.
   */
  held: (botId: string, tenantId: string) => InUse | undefined;
};

/** `chosen`: because the person said so, and not as its own pick. */
export type InUse = { deviceId: string; at: Date; chosen?: boolean };

const DEFAULT_PIN_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_PINS = 10_000;

const noTenant = (botId: string) =>
  `${botId} does not belong to a tenant with machines of its own.`;
const NO_PAIRED_MACHINE =
  "这件事要在你的电脑上做，但还没有连接电脑。请到「设置 › 电脑与设备」连接一台，再让员工接着做。";
const NO_CHOSEN_MACHINE =
  "这件事要在你的电脑上做，但还没有选员工用哪一台。请到「设置 › 电脑与设备」选一台，再让员工接着做。";

/** `since`: where that is not when it was picked: it came back to it, or the person said to go on with it. */
type Pin = {
  tenantId: string;
  deviceId: string;
  at: number;
  since?: number;
  chosen?: boolean;
};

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

  const pick = async (botId: string, taskRef: string) => {
    const tenantId = await options.ownerOf(botId);
    if (!tenantId) {
      throw new ComputerUnavailableError(noTenant(botId));
    }
    const key = `${tenantId}/${taskRef}`;
    const devices = await options.devicesOf(tenantId);
    const pinned = pins.get(key);
    // A task stays on its machine while that machine is still registered, online or not: work for an
    // absent machine waits for it rather than moving to another one halfway through.
    if (
      pinned &&
      fresh(pinned) &&
      devices.some((device) => device.deviceId === pinned.deviceId)
    ) {
      return { key, target: { tenantId, deviceId: pinned.deviceId } };
    }
    pins.delete(key);
    const deviceId = choose(tenantId, devices);
    if (!deviceId) {
      throw new ComputerUnavailableError(NO_PAIRED_MACHINE);
    }
    pins.set(key, { tenantId, deviceId, at: now() });
    prune();
    return { key, target: { tenantId, deviceId } };
  };

  const held: DeviceSelector["held"] = (botId, tenantId) => {
    const pin = pins.get(latestTask.get(botId) ?? `${tenantId}/bot:${botId}`);
    return pin && fresh(pin) && pin.tenantId === tenantId
      ? {
          deviceId: pin.deviceId,
          at: new Date(pin.since ?? pin.at),
          chosen: pin.chosen ?? false,
        }
      : undefined;
  };
  /** It turns to an earlier pick of its own: what it did meanwhile may have been on another machine. */
  const backTo = (key: string) => {
    const pin = pins.get(key);
    if (pin) pins.set(key, { ...pin, since: now(), chosen: false });
  };

  return {
    async forTask(botId, taskRef) {
      const { key, target } = await pick(botId, `task:${taskRef}`);
      if (latestTask.get(botId) !== key) backTo(key);
      latestTask.set(botId, key);
      return target;
    },
    async forBot(botId) {
      const key = latestTask.get(botId);
      const pinned = key ? pins.get(key) : undefined;
      if (key && fresh(pinned)) {
        const taskRef = key.slice(key.indexOf("/") + 1);
        return (await pick(botId, taskRef)).target;
      }
      const own = await pick(botId, `bot:${botId}`);
      // Over, and not one that began while this was looked up.
      const last = latestTask.get(botId);
      if (last && !fresh(pins.get(last))) {
        latestTask.delete(botId);
        backTo(own.key);
      }
      return own.target;
    },
    use(botId, target) {
      const own = `${target.tenantId}/bot:${botId}`;
      const before = held(botId, target.tenantId);
      const stays = before?.deviceId === target.deviceId;
      const since = stays ? before.at.getTime() : now();
      const chosen = stays ? before.chosen : true;
      for (const key of new Set([own, latestTask.get(botId) ?? own])) {
        pins.delete(key);
        pins.set(key, { ...target, at: now(), since, chosen });
      }
    },
    held,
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
  /** The machine every coworker of this Bot's owner looks at and acts on. */
  forBot: (botId: string) => Promise<DispatchTarget>;
};

/** One of a person's machines, and whether it is the one their coworkers use (`computerInUse`). */
export type PersonDevice = { deviceId: string; inUse: boolean };

/**
 * Which of a person's machines their coworkers look at and act on in cloud mode, where a paired
 * machine is the person's own desktop and local apps and nothing else.
 *
 * Not the task selector above, which spreads work over machines and keeps it with one that is away,
 * because the queue holds it there. "The window on my computer" is the same computer whichever
 * coworker is asked, and nothing here is ever queued. So there is one machine per PERSON, and which
 * one is theirs to say: it is stored with them (`devices/store.ts`), so a restart does not change it.
 *
 * Nothing is picked here. The one they use is named while it is away too, and refused by the transport:
 * work meant for the laptop, asleep for a moment, must not turn up on the desk where nobody expects it.
 * With several and none of them said, it is refused as well. In both cases they are asked
 * (`connect-offer-tool.ts`), and one press moves it.
 */
export function createPersonDeviceSelector(options: {
  ownerOf: DeviceSelectorOptions["ownerOf"];
  devicesOf: (tenantId: string) => Promise<readonly PersonDevice[]>;
}): PersonDeviceSelector {
  return {
    async forBot(botId) {
      const tenantId = await options.ownerOf(botId);
      if (!tenantId) throw new ComputerUnavailableError(noTenant(botId));
      const devices = await options.devicesOf(tenantId);
      const device = devices.find((each) => each.inUse);
      if (!device)
        throw new ComputerUnavailableError(
          devices.length > 0 ? NO_CHOSEN_MACHINE : NO_PAIRED_MACHINE,
        );
      return { tenantId, deviceId: device.deviceId };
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
