import { ComputerUnavailableError } from "../computer/client";
import { localAppsAllowed } from "../computer/gateway";
import type { ComputerProvider } from "../computer/provider";
import type { DevicePresence, DispatchTarget } from "./channel";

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
  "这件事要在你的电脑上做，但还没有连接电脑。请到「设置 › 电脑与设备」连接一台，再让员工接着做。";

type Pin = { tenantId: string; deviceId: string; at: number };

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

  return {
    async forTask(botId, taskRef) {
      const { key, target } = await pick(botId, `task:${taskRef}`);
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
      latestTask.delete(botId);
      return (await pick(botId, `bot:${botId}`)).target;
    },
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
  /** The person was just asked to connect a computer, because the one they use is not there. */
  askedToConnect: (tenantId: string) => void;
  /** The person said which machine: this one, and no other while they have not said otherwise. */
  use: (target: DispatchTarget) => void;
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
 * The connected machine last acted on is kept while it is heard from, so neither a short drop, nor
 * another computer waking up, nor pairing one more while it is there moves a task to another desk. One
 * paired since then does when this one was away: at the pairing or after it, or when the person was
 * asked to connect a computer. They were asked because it was away, and connected that one, so this one
 * coming back, before the pairing is done or after, must not take the task. A socket that still looks
 * open is no sign of a machine being there: a closed lid leaves one for minutes.
 *
 * All of that is a guess at what the person wants. When they said it (`use`: the computer they
 * connected from the card, or picked in the settings), it is kept while it is away too: work meant for
 * the new laptop, asleep for a moment, must not turn up on the old desk. They are asked again instead,
 * and one press moves it. That is all this process remembers: after a restart the same rule picks again
 * from what is stored.
 */
export function createPersonDeviceSelector(options: {
  ownerOf: DeviceSelectorOptions["ownerOf"];
  /** The person's registered machines, most recently seen first. */
  devicesOf: (tenantId: string) => Promise<PersonDevice[]>;
  isReachable: DeviceSelectorOptions["isReachable"];
  /** Since when the machine has been there without a gap and when it last said so; null when away. */
  presence: (target: DispatchTarget) => DevicePresence | null;
  now?: () => number;
}): PersonDeviceSelector {
  const now = options.now ?? Date.now;
  /** Person to the machine last acted on while it was there, and when it last was by then. */
  const inUse = new Map<
    string,
    { deviceId: string; at: number; chosen: boolean }
  >();
  /** Person to when they were last asked to connect a computer, with none of theirs there. */
  const asked = new Map<string, number>();

  const among: PersonDeviceSelector["among"] = (tenantId, devices) => {
    const connected = (device: PersonDevice) =>
      options.isReachable({ tenantId, deviceId: device.deviceId });
    const here = (device: PersonDevice) =>
      connected(device) &&
      options.presence({ tenantId, deviceId: device.deviceId }) !== null;
    const pairedLast = (candidates: PersonDevice[]) =>
      candidates.toSorted(
        (a, b) =>
          b.pairedAt.getTime() - a.pairedAt.getTime() ||
          a.deviceId.localeCompare(b.deviceId),
      )[0];
    const last = inUse.get(tenantId);
    const kept = devices.find((device) => device.deviceId === last?.deviceId);
    const since = last
      ? (options.presence({ tenantId, deviceId: last.deviceId })?.since ?? null)
      : null;
    const askedAt = asked.get(tenantId) ?? Number.POSITIVE_INFINITY;
    const replaced =
      last !== undefined &&
      devices.some((device) => {
        const paired = device.pairedAt.getTime();
        return (
          device.deviceId !== last.deviceId &&
          paired > last.at &&
          (since === null ||
            since > paired ||
            (askedAt > last.at && since > askedAt && paired > askedAt)) &&
          here(device)
        );
      });
    const device =
      kept && !replaced && (last?.chosen || kept.online || since !== null)
        ? kept
        : (pairedLast(devices.filter(here)) ??
          pairedLast(devices.filter(connected)) ??
          pairedLast(devices.filter((each) => each.online)) ??
          devices[0]);
    return device ? { tenantId, deviceId: device.deviceId } : null;
  };

  const sameAsBefore = ({ tenantId, deviceId }: DispatchTarget) => {
    const last = inUse.get(tenantId);
    return last?.deviceId === deviceId ? last : undefined;
  };

  return {
    among,
    askedToConnect(tenantId) {
      asked.set(tenantId, now());
    },
    use({ tenantId, deviceId }) {
      inUse.set(tenantId, { deviceId, at: now(), chosen: true });
    },
    async forBot(botId) {
      const tenantId = await options.ownerOf(botId);
      if (!tenantId) throw new ComputerUnavailableError(noTenant(botId));
      const target = among(tenantId, await options.devicesOf(tenantId));
      if (!target) throw new ComputerUnavailableError(NO_PAIRED_MACHINE);
      const there = options.presence(target);
      // Not the moment of asking: a machine gone since it was last heard from has done nothing now.
      if (there && options.isReachable(target))
        inUse.set(tenantId, {
          deviceId: target.deviceId,
          at: Math.max(there.last, sameAsBefore(target)?.at ?? 0),
          chosen: sameAsBefore(target)?.chosen ?? false,
        });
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
