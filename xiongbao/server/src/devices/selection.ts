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
 *
 * What a task picks by itself is kept here, in memory. What the person says about it, on a card in a
 * conversation, is kept in the database for that conversation alone, and goes before every pick.
 */

export type DeviceCandidate = { deviceId: string; online: boolean };

export type DeviceSelectorOptions = {
  /** The tenant a Bot belongs to, or null. */
  ownerOf: (botId: string) => Promise<string | null>;
  /** The tenant's registered machines, most recently seen first (the device store's own order). */
  devicesOf: (tenantId: string) => Promise<DeviceCandidate[]>;
  /** Whether a frame can be written to this machine from this process right now. */
  isReachable: (target: DispatchTarget) => boolean;
  /**
   * The machine the person had this conversation go on with, by its own id or its thread's, or the one it
   * was sent out from (`chosenFor` in `threads/called-off.ts`). It holds until they say otherwise there.
   */
  movedTo?: (tenantId: string, place: string) => Promise<string | undefined>;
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
  /** The conversation it is made in, by its own id or its thread's. */
  place?: string;
};

export type DeviceSelector = {
  /**
   * The machine one call goes to: the one its person had its conversation go on with; the one its task is
   * on; for a task this process does not know (the server was started again, or the person took longer
   * than a pick is kept), the one they allowed the call on; else the Bot's ({@link forBot}). The task then
   * keeps it. Only a machine that is registered now is ever answered, and what is answered is still checked
   * against what was allowed: allowed on a machine that was taken away since, or that its conversation has
   * left, a call is asked again.
   */
  forCall: (botId: string, call: DeviceCall) => Promise<DispatchTarget>;
  /**
   * The machine for one task: the one its conversation (`place`) was told to go on with, else one chosen on
   * first ask and the same for every later ask. A task the same Bot started from inside another
   * (`startedIn`: a subagent's) is a part of that work, on its machine.
   */
  forTask: (
    botId: string,
    taskRef: string,
    from?: { startedIn?: string | undefined; place?: string | undefined },
  ) => Promise<DispatchTarget>;
  /**
   * The machine for an action of this Bot that belongs to no task: the one the conversation it is for was
   * told to go on with, else the one its latest task picked, else its own default.
   */
  forBot: (botId: string, place?: string) => Promise<DispatchTarget>;
  /**
   * The machine {@link forBot} would answer now, for a Bot owned by `tenantId` with these registered
   * machines, WITHOUT picking: nothing is remembered and no machine's load changes. For readers (the
   * conversation sidebar) that only show where a Bot works: `chosen` is what its person said there, if
   * anything. Null when the tenant has no machine.
   */
  peek: (
    botId: string,
    tenantId: string,
    devices: DeviceCandidate[],
    chosen?: string,
  ) => DispatchTarget | null;
  /**
   * Which of these machines of its owner's the next work of this conversation could go to: the one they
   * said to go on with alone, also while it is away, since nothing moves it off that one but they; else
   * any of them.
   */
  couldGoTo: <Device extends DeviceCandidate>(
    tenantId: string,
    place: string | undefined,
    devices: readonly Device[],
  ) => Promise<readonly Device[]>;
};

const DEFAULT_PIN_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_PINS = 10_000;

const noTenant = (botId: string) =>
  `${botId} does not belong to a tenant with machines of its own.`;
const NO_PAIRED_MACHINE =
  "这件事要在你的电脑上做，但还没有连接电脑。请到「设置 › 电脑与设备」连接一台，再让员工接着做。";
const NO_CHOSEN_MACHINE =
  "这件事要在你的电脑上做，但还没有选员工用哪一台。请到「设置 › 电脑与设备」选一台，再让员工接着做。";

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
    if (!tenantId) throw new ComputerUnavailableError(noTenant(botId));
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

  /** The machine its person had this conversation go on with, while that is still theirs. */
  const said = async (
    tenantId: string,
    place: string | undefined,
    devices: readonly DeviceCandidate[],
  ) => {
    const chosen =
      place === undefined
        ? undefined
        : await options.movedTo?.(tenantId, place);
    return devices.find((device) => device.deviceId === chosen)?.deviceId;
  };

  /*
   * Everything that has to be asked for is asked first, and what follows is done in one go: two steps of
   * one piece of work that start together then find the same pick, and not each its own machine.
   */
  const asked = async (botId: string, place: string | undefined) => {
    const { tenantId, devices } = await machinesOf(botId);
    const chosen = await said(tenantId, place, devices);
    const on = (key: string) => pinnedTo(`${tenantId}/${key}`, devices);
    const keep = (key: string, deviceId: string | null | undefined) => {
      if (!deviceId) throw new ComputerUnavailableError(NO_PAIRED_MACHINE);
      const target = { tenantId, deviceId };
      // A task stays on its machine while that machine is still registered, online or not: work for an
      // absent machine waits for it rather than moving to another one halfway through.
      if (on(key)?.deviceId !== deviceId)
        pin(`${tenantId}/${key}`, botId, target);
      return target;
    };
    const ofBot = () => {
      const latest = latestTask.get(botId);
      const task = latest ? pinnedTo(latest, devices) : undefined;
      return task
        ? { tenantId, deviceId: task.deviceId }
        : keep(
            `bot:${botId}`,
            on(`bot:${botId}`)?.deviceId ?? choose(tenantId, devices),
          );
    };
    return { tenantId, devices, chosen, on, keep, ofBot };
  };

  return {
    async forCall(botId, { taskRef, allowedOn, place }) {
      const { tenantId, devices, chosen, on, keep, ofBot } = await asked(
        botId,
        place,
      );
      if (!taskRef) return chosen ? { tenantId, deviceId: chosen } : ofBot();
      const key = `task:${taskRef}`;
      return keep(
        key,
        chosen ??
          on(key)?.deviceId ??
          devices.find((one) => one.deviceId === allowedOn)?.deviceId ??
          ofBot().deviceId,
      );
    },
    async forTask(botId, taskRef, { startedIn, place } = {}) {
      const { tenantId, devices, chosen, on, keep } = await asked(botId, place);
      const key = `task:${taskRef}`;
      const outer = startedIn ? on(`task:${startedIn}`) : undefined;
      const target = keep(
        key,
        chosen ??
          on(key)?.deviceId ??
          (outer?.botId === botId ? outer.deviceId : undefined) ??
          choose(tenantId, devices),
      );
      latestTask.set(botId, `${tenantId}/${key}`);
      return target;
    },
    async forBot(botId, place) {
      const { tenantId, chosen, ofBot } = await asked(botId, place);
      return chosen ? { tenantId, deviceId: chosen } : ofBot();
    },
    peek(botId, tenantId, devices, chosen) {
      if (devices.some((device) => device.deviceId === chosen))
        return { tenantId, deviceId: chosen as string };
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
    async couldGoTo(tenantId, place, devices) {
      const only = await said(tenantId, place, devices);
      return only
        ? devices.filter((device) => device.deviceId === only)
        : devices;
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
