import { expect, test } from "bun:test";
import type { AuditEventInput, AuditStore } from "../src/audit";
import {
  HandoffRequestError,
  HumanHasControlError,
  StaleSnapshotError,
} from "../src/computer/client";
import { personSeat, seatText } from "../src/computer/computer-key";
import {
  ActionRefusedError,
  createComputerGateway,
  DEVICE_TAKEOVER_RULE,
} from "../src/computer/gateway";
import type { ActionPolicy } from "../src/computer/policy";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createInMemorySnapshotStore } from "../src/computer/snapshot-store";
import { readHandoff } from "../src/computer/waits";
import {
  createDeviceChannel,
  type DeviceChannel,
  type DispatchTarget,
  parseRunnerAddress,
} from "../src/devices/channel";
import { createDeviceScreens, TAKE_CONTROL_FIRST } from "../src/devices/screen";
import { createDeviceComputerProvider } from "../src/devices/selection";
import {
  createDeviceTakeovers,
  DEVICE_HUMAN_HAS_CONTROL,
} from "../src/devices/takeover";

/**
 * Human takeover of a coworker's browser on a tenant's own machine (F2 stage 2, acceptance 2).
 *
 * While a person holds the wheel, or has been asked to take it, the gateway refuses that Bot's actions
 * on that machine before anything is sent: an audit row says so, and the runner socket sees no frame.
 * Handing back, explicitly or by closing the last screen, lets the Bot act again.
 */

const OWNER = "tenant-a";
const ACTOR = { id: OWNER };
/** A Bot on its owner's computer, which is the paired machine here. */
const seat = (botId: string) => personSeat(OWNER, botId);
const PERMISSIVE: ActionPolicy = {
  mode: "enforce",
  deny: [],
  allow: ["true"],
};
const laptop: DispatchTarget = { tenantId: OWNER, deviceId: "laptop-1" };

/** A runner that answers every action, and remembers every frame it was written. */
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
          output: {
            exitCode: 0,
            stdout: "",
            stderr: "",
            url: "https://example.test/",
            title: "Example",
            text: "",
            snapshotId: 1,
            elements: [],
          },
        });
      });
    },
  };
}

function harness(options: { now?: () => number; graceMs?: number } = {}) {
  const channel = createDeviceChannel();
  const frames: Record<string, unknown>[] = [];
  /** The frames of any machine but the laptop, each apart. */
  const others = new Map<string, Record<string, unknown>[]>();
  const framesOf = (deviceId: string) => {
    if (deviceId === laptop.deviceId) return frames;
    const own = others.get(deviceId) ?? [];
    others.set(deviceId, own);
    return own;
  };
  /** Machines that are closed or off the net. */
  const away = new Set<string>();
  channel.attach(
    laptop,
    answeringSocket(() => channel, laptop, frames),
  );
  const rows: AuditEventInput[] = [];
  const audit: AuditStore = { insert: async (row) => void rows.push(row) };
  const released: string[] = [];
  const takeovers = createDeviceTakeovers({
    ...(options.now ? { now: options.now } : {}),
    releaseGraceMs: options.graceMs ?? 10,
    isReachable: (target) =>
      !away.has(target.deviceId) && channel.isReachable(target),
    stillWatching: (target, botId, userId) =>
      screens.watching(target, botId, userId),
    onReleasedOnDisconnect: (release) => released.push(release.requestId),
  });
  const screens = createDeviceScreens({
    notify: (target, frame) => channel.notify(target, frame),
    holderOf: (target, botId) => takeovers.holder(target, botId),
    onViewerGone: (watch) => takeovers.viewerGone(watch),
  });
  let device: DispatchTarget = laptop;
  const gateway = createComputerGateway({
    provider: createDeviceComputerProvider(),
    auditStore: audit,
    policy: () => PERMISSIVE,
    transport: createRunnerTransport(channel),
    resolveDevice: async () => device,
    deviceTakeovers: takeovers,
  });
  const actions = () => frames.filter((frame) => frame.type === "action");
  return {
    channel,
    frames,
    framesOf,
    away,
    actions,
    rows,
    released,
    takeovers,
    screens,
    gateway,
    moveTo: (target: DispatchTarget) => {
      device = target;
    },
  };
}

/** Take the wheel the way the surface does: ask, then take the request that was opened. */
async function take(h: ReturnType<typeof harness>, botId = "bot-1") {
  const asked = await h.gateway.requestHelp(seat(botId), ACTOR, "接管");
  const id = asked.request?.id ?? "";
  const taken = await h.gateway.takeControl(seat(botId), ACTOR, id);
  expect(taken.holder).toBe("human");
  return id;
}

test("while a person holds the wheel, every Bot action is refused with a row and no runner frame", async () => {
  const h = harness();
  await h.gateway.runCommand(seat("bot-1"), ACTOR, { command: "pwd" });
  expect(h.actions()).toHaveLength(1);

  const requestId = await take(h);
  const before = h.actions().length;
  const rowsBefore = h.rows.length;

  const attempts: [string, () => Promise<unknown>][] = [
    [
      "computer_navigate",
      () =>
        h.gateway.navigate(seat("bot-1"), ACTOR, "https://example.test/next"),
    ],
    [
      "computer_run_command",
      () =>
        h.gateway.runCommand(seat("bot-1"), ACTOR, { command: "rm -rf ./out" }),
    ],
    [
      "computer_write_file",
      () =>
        h.gateway.writeFile(seat("bot-1"), ACTOR, {
          path: "notes.txt",
          contents: "x",
        }),
    ],
    [
      "computer_scroll",
      () => h.gateway.scroll(seat("bot-1"), ACTOR, { deltaY: 400 }),
    ],
    [
      "computer_key",
      () => h.gateway.key(seat("bot-1"), ACTOR, { key: "Enter" }),
    ],
  ];
  for (const [, attempt] of attempts) {
    const error = await attempt().catch((caught) => caught);
    expect(error).toBeInstanceOf(HumanHasControlError);
    expect((error as HumanHasControlError).message).toBe(
      DEVICE_HUMAN_HAS_CONTROL,
    );
    // The Bot is told which handback to wait for, which is how its turn suspends and resumes.
    expect((error as HumanHasControlError).requestId).toBe(requestId);
  }

  // Nothing reached the machine.
  expect(h.actions()).toHaveLength(before);
  // One refusal row per attempt, naming the takeover and the device, and no allowed or failed rows.
  const written = h.rows.slice(rowsBefore);
  expect(written.map((row) => row.eventType)).toEqual(
    attempts.map(() => "computer.action_refused"),
  );
  expect(written.map((row) => row.payload.action)).toEqual(
    attempts.map(([tool]) => tool),
  );
  for (const row of written) {
    expect(row.payload.device).toBe("laptop-1");
    expect(row.payload.decision).toMatchObject({
      allowed: false,
      rule: DEVICE_TAKEOVER_RULE,
      carriedOut: false,
    });
  }
  // The command a Bot tried to run is on the row; the file body never is.
  expect(written[1]?.payload.command).toBe("rm -rf ./out");
  expect(JSON.stringify(written[2]?.payload)).not.toContain('"x"');
});

test("handing back lets the Bot act again, and the trail records both ends", async () => {
  const h = harness();
  const requestId = await take(h);
  const released = await h.gateway.releaseControl(
    seat("bot-1"),
    ACTOR,
    requestId,
  );
  expect(released.holder).toBe("bot");
  // The surface is told this is the tenant's own machine, and which one.
  expect(released.device).toEqual({ deviceId: "laptop-1" });
  expect(released.request).toBeUndefined();
  expect(
    (await h.gateway.control(seat("bot-1"), requestId)).request?.status,
  ).toBe("completed");

  await h.gateway.runCommand(seat("bot-1"), ACTOR, { command: "pwd" });
  expect(h.actions().map((frame) => frame.action)).toEqual(["exec"]);
  const kinds = h.rows.map((row) => row.eventType);
  expect(kinds).toContain("computer.help_requested");
  expect(kinds).toContain("computer.control_taken");
  expect(kinds).toContain("computer.control_released");
  expect(kinds.at(-1)).toBe("computer.action_allowed");
});

test("a takeover is one Bot on one machine: another Bot, or the same Bot elsewhere, still acts", async () => {
  const h = harness();
  await take(h, "bot-1");
  await h.gateway.runCommand(seat("bot-2"), ACTOR, { command: "pwd" });
  expect(h.actions()).toHaveLength(1);

  const desktop = { tenantId: OWNER, deviceId: "desktop-2" };
  h.channel.attach(
    desktop,
    answeringSocket(() => h.channel, desktop, h.frames),
  );
  h.moveTo(desktop);
  await h.gateway.runCommand(seat("bot-1"), ACTOR, { command: "pwd" });
  expect(h.actions()).toHaveLength(2);
});

test("a Bot asking for help is refused until the request is taken, cancelled or expires", async () => {
  let clock = Date.parse("2026-11-04T08:00:00Z");
  const h = harness({ now: () => clock });
  const asked = await h.gateway.requestHelp(
    seat("bot-1"),
    ACTOR,
    "请帮我登录",
    "call-1",
  );
  expect(asked).toMatchObject({ holder: "bot", requested: true });
  expect(asked.request?.source).toBe("model");
  await expect(
    h.gateway.runCommand(seat("bot-1"), ACTOR, { command: "pwd" }),
  ).rejects.toBeInstanceOf(HumanHasControlError);

  const id = asked.request?.id ?? "";
  await h.gateway.cancelControl(seat("bot-1"), ACTOR, id);
  await h.gateway.runCommand(seat("bot-1"), ACTOR, { command: "pwd" });
  expect(h.actions()).toHaveLength(1);

  const again = await h.gateway.requestHelp(seat("bot-1"), ACTOR, "再帮一次");
  clock += 11 * 60 * 1000;
  expect(
    (await h.gateway.control(seat("bot-1"), again.request?.id)).request?.status,
  ).toBe("expired");
  await h.gateway.runCommand(seat("bot-1"), ACTOR, { command: "pwd" });
  expect(h.actions()).toHaveLength(2);
});

test("a handback names its own request: an unknown one is 404, a finished one 409", async () => {
  const h = harness();
  await expect(
    h.gateway.takeControl(seat("bot-1"), ACTOR, "nope"),
  ).rejects.toMatchObject({ status: 404 });
  const requestId = await take(h);
  await h.gateway.releaseControl(seat("bot-1"), ACTOR, requestId);
  const error = await h.gateway
    .takeControl(seat("bot-1"), ACTOR, requestId)
    .catch((caught) => caught);
  expect(error).toBeInstanceOf(HandoffRequestError);
  expect((error as HandoffRequestError).status).toBe(409);
  // Releasing twice is the same release.
  expect(
    (await h.gateway.releaseControl(seat("bot-1"), ACTOR, requestId)).holder,
  ).toBe("bot");
});

test("only the person holding the wheel drives through the live screen", async () => {
  const h = harness();
  const holder = { send: () => undefined };
  const sent: Record<string, unknown>[] = [];
  const other = { send: (value: string) => sent.push(JSON.parse(value)) };
  h.screens.subscribe(holder, {
    viewerTenant: OWNER,
    userId: OWNER,
    target: laptop,
    botId: "bot-1",
  });
  h.screens.subscribe(other, {
    viewerTenant: OWNER,
    userId: "a-colleague",
    target: laptop,
    botId: "bot-1",
  });
  const click = JSON.stringify({ type: "mouse", event: "pressed", x: 1, y: 2 });
  const inputs = () => h.frames.filter((f) => f.type === "screen.input");

  h.screens.input(holder, click);
  expect(inputs()).toHaveLength(0);

  await take(h);
  h.screens.input(holder, click);
  expect(inputs()).toHaveLength(1);
  h.screens.input(other, click);
  expect(inputs()).toHaveLength(1);
  expect(sent.at(-1)).toEqual({ type: "error", error: TAKE_CONTROL_FIRST });
});

test("closing the holder's last screen hands the wheel back after the grace, and a quick reconnect keeps it", async () => {
  const h = harness({ graceMs: 20 });
  const watch = {
    viewerTenant: OWNER,
    userId: OWNER,
    target: laptop,
    botId: "bot-1",
  };
  const first = { send: () => undefined };
  h.screens.subscribe(first, watch);
  const requestId = await take(h);

  // A dropped connection that comes back inside the grace keeps the wheel where it was.
  h.screens.unsubscribe(first);
  const second = { send: () => undefined };
  h.screens.subscribe(second, watch);
  await Bun.sleep(60);
  expect(h.takeovers.holder(laptop, "bot-1")).toBe(OWNER);
  expect(h.released).toEqual([]);

  // Closed for good: the Bot gets its browser back and may act.
  h.screens.unsubscribe(second);
  await Bun.sleep(60);
  expect(h.takeovers.holder(laptop, "bot-1")).toBeNull();
  expect(h.released).toEqual([requestId]);
  expect(
    (await h.gateway.control(seat("bot-1"), requestId)).request,
  ).toMatchObject({ status: "completed", leftOpen: true });
  await h.gateway.runCommand(seat("bot-1"), ACTOR, { command: "pwd" });
  expect(h.actions()).toHaveLength(1);
});

test("a gateway without a takeover registry keeps posting handovers to the transport", async () => {
  const channel = createDeviceChannel();
  const frames: Record<string, unknown>[] = [];
  channel.attach(
    laptop,
    answeringSocket(() => channel, laptop, frames),
  );
  const gateway = createComputerGateway({
    provider: createDeviceComputerProvider(),
    auditStore: { insert: async () => undefined },
    policy: () => PERMISSIVE,
    transport: createRunnerTransport(channel),
    resolveDevice: async () => laptop,
  });
  await gateway.control(seat("bot-1"));
  expect(frames.map((frame) => frame.action)).toEqual(["control"]);
});

test("device mode refuses a cited ref when no snapshot is stored for that machine, including legacy unscoped keys", async () => {
  const channel = createDeviceChannel();
  const frames: Record<string, unknown>[] = [];
  const desktop = { tenantId: OWNER, deviceId: "desktop-2" };
  for (const target of [laptop, desktop]) {
    channel.attach(
      target,
      answeringSocket(() => channel, target, frames),
    );
  }
  const snapshots = createInMemorySnapshotStore();
  // A snapshot written before #190 lives under the unscoped seat key, without the device id.
  await snapshots.save(seatText(seat("bot-1")), {
    snapshotId: 1,
    url: "https://mail.example/",
    elements: new Map([
      ["e1", { ref: "e1", role: "button", name: "发送", type: "submit" }],
    ]),
  });
  let current = laptop;
  let failResolve = false;
  const gateway = createComputerGateway({
    provider: createDeviceComputerProvider(),
    auditStore: { insert: async () => undefined },
    policy: () => ({
      mode: "enforce",
      deny: ['contains(element.name, "发送")'],
      allow: ["true"],
    }),
    transport: createRunnerTransport(channel),
    snapshots,
    resolveDevice: async () => {
      if (failResolve) throw new Error("no device");
      return current;
    },
  });
  const actions = () => frames.filter((frame) => frame.type === "action");

  await expect(
    gateway.click(seat("bot-1"), ACTOR, { ref: "e1", snapshotId: 1 }),
  ).rejects.toBeInstanceOf(StaleSnapshotError);
  expect(actions()).toHaveLength(0);

  // Even when a fresh snapshot exists for laptop, desktop has none of its own and cannot borrow laptop's.
  await snapshots.save(`${seatText(seat("bot-1"))}/${laptop.deviceId}`, {
    snapshotId: 2,
    url: "https://mail.example/",
    elements: new Map([
      ["e1", { ref: "e1", role: "button", name: "发送", type: "submit" }],
    ]),
  });
  await expect(
    gateway.click(seat("bot-1"), ACTOR, { ref: "e1", snapshotId: 2 }),
  ).rejects.toBeInstanceOf(ActionRefusedError);
  expect(actions()).toHaveLength(0);

  current = desktop;
  await expect(
    gateway.click(seat("bot-1"), ACTOR, { ref: "e1", snapshotId: 2 }),
  ).rejects.toBeInstanceOf(StaleSnapshotError);
  expect(actions()).toHaveLength(0);

  // When resolving the device fails, linkToFollow must not read the legacy unscoped snapshot either.
  await snapshots.save(seatText(seat("bot-1")), {
    snapshotId: 3,
    url: "https://mail.example/",
    elements: new Map([
      [
        "e2",
        {
          ref: "e2",
          role: "link",
          name: "打开",
          href: "https://mail.example/next",
        },
      ],
    ]),
  });
  failResolve = true;
  await expect(
    gateway.click(seat("bot-1"), ACTOR, { ref: "e2", snapshotId: 3 }),
  ).rejects.toThrow("no device");
  expect(actions()).toHaveLength(0);
});

test("takeover requests on an earlier conversation's computer stay visible and controllable after another conversation moves the Bot", async () => {
  const h = harness();
  const desktop = { tenantId: OWNER, deviceId: "desktop-2" };
  h.channel.attach(
    desktop,
    answeringSocket(() => h.channel, desktop, h.frames),
  );

  // Conversation A asks for handoff on laptop.
  const askedA = await h.gateway.requestHelp(
    seat("bot-1"),
    ACTOR,
    "在笔记本上登录",
    "call-a",
  );
  const requestA = askedA.request?.id ?? "";
  expect(askedA.device?.deviceId).toBe(laptop.deviceId);

  // Conversation B starts on desktop, so resolveDevice(bot-1) now answers desktop.
  h.moveTo(desktop);
  const askedB = await h.gateway.requestHelp(
    seat("bot-1"),
    ACTOR,
    "在台式机上登录",
    "call-b",
  );
  const requestB = askedB.request?.id ?? "";
  expect(askedB.device?.deviceId).toBe(desktop.deviceId);

  // The older handoff request on laptop is still found, taken and released without touching desktop.
  const readA = await h.gateway.control(seat("bot-1"), requestA);
  expect(readA.device?.deviceId).toBe(laptop.deviceId);
  expect(readA.request?.id).toBe(requestA);

  const takenA = await h.gateway.takeControl(seat("bot-1"), ACTOR, requestA);
  expect(takenA.holder).toBe("human");
  expect(takenA.device?.deviceId).toBe(laptop.deviceId);
  expect(h.takeovers.holder(laptop, "bot-1")).toBe(OWNER);
  expect(h.takeovers.holder(desktop, "bot-1")).toBeNull();

  const releasedA = await h.gateway.releaseControl(
    seat("bot-1"),
    ACTOR,
    requestA,
  );
  expect(releasedA.holder).toBe("bot");
  expect(releasedA.device?.deviceId).toBe(laptop.deviceId);

  // Another bot or tenant cannot see or act on desktop's or laptop's request id.
  await expect(
    h.gateway.control(seat("bot-2"), requestB),
  ).rejects.toMatchObject({ status: 404 });
  expect(h.takeovers.targetFor("tenant-b", "bot-1", requestB)).toBeNull();

  // Desktop's own request can still be cancelled cleanly.
  const cancelledB = await h.gateway.cancelControl(
    seat("bot-1"),
    ACTOR,
    requestB,
  );
  expect(cancelledB.requested).toBe(false);
  expect(cancelledB.device?.deviceId).toBe(desktop.deviceId);
  expect(
    (await h.gateway.control(seat("bot-1"), requestB)).request?.status,
  ).toBe("cancelled");
});

/**
 * Two of the person's computers at work for one Bot, as the page sees it: the page asks by the Bot alone,
 * with no request named, and everything it shows has to be of one and the same machine.
 */
async function twoComputers(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options);
  const desktop = { tenantId: OWNER, deviceId: "desktop-2" };
  h.channel.attach(
    desktop,
    answeringSocket(
      () => h.channel,
      desktop,
      // Each machine's frames apart, so the test can say which one was asked for its screen.
      h.framesOf("desktop-2"),
    ),
  );
  /** Which machine each thing the page shows is of. */
  const shown = async (viewer = OWNER) => {
    const before = h.framesOf("desktop-2").length;
    await h.gateway.screenshot(seat("bot-1"), undefined, viewer);
    return {
      control: (await h.gateway.control(seat("bot-1"), undefined, viewer))
        .device?.deviceId,
      stream: parseRunnerAddress(await h.gateway.locate(seat("bot-1"), viewer))
        ?.deviceId,
      picture:
        h.framesOf("desktop-2").length > before ? "desktop-2" : "laptop-1",
    };
  };
  const all = (deviceId: string) => ({
    control: deviceId,
    stream: deviceId,
    picture: deviceId,
  });
  const ask = async (on: DispatchTarget, call: string) => {
    h.moveTo(on);
    const state = await h.gateway.requestHelp(
      seat("bot-1"),
      ACTOR,
      `在${on.deviceId}上登录`,
      call,
    );
    return state.request?.id ?? "";
  };
  return { ...h, desktop, shown, all, ask };
}

test("the page shows the computer the person is wanted on, and after it the one the Bot is at", async () => {
  let clock = Date.parse("2026-11-04T08:00:00Z");
  const h = await twoComputers({ now: () => clock });
  // The earlier conversation stops on the laptop; the later one goes on with the Bot on the desktop.
  const onLaptop = await h.ask(laptop, "call-a");
  h.moveTo(h.desktop);
  expect(await h.shown()).toEqual(h.all("laptop-1"));
  expect(
    (await h.gateway.control(seat("bot-1"), undefined, OWNER)).request?.id,
  ).toBe(onLaptop);
  // The later one stops too: the person stays with the one that has waited longest.
  clock += 1_000;
  const onDesktop = await h.ask(h.desktop, "call-b");
  expect(await h.shown()).toEqual(h.all("laptop-1"));

  // Driving the laptop, they see the laptop, and their hands reach only the laptop.
  await h.gateway.takeControl(seat("bot-1"), ACTOR, onLaptop);
  expect(await h.shown()).toEqual(h.all("laptop-1"));
  expect(h.takeovers.holder(h.desktop, "bot-1")).toBeNull();

  // Handed back, the next one is the desktop's; that done too, whatever machine the Bot is at.
  await h.gateway.releaseControl(seat("bot-1"), ACTOR, onLaptop);
  expect(await h.shown()).toEqual(h.all("desktop-2"));
  await h.gateway.takeControl(seat("bot-1"), ACTOR, onDesktop);
  await h.gateway.releaseControl(seat("bot-1"), ACTOR, onDesktop);
  expect(await h.shown()).toEqual(h.all("desktop-2"));
  h.moveTo(laptop);
  expect(await h.shown()).toEqual(h.all("laptop-1"));
});

test("a request that ran out, or is on a computer that is away, does not hold the page", async () => {
  let clock = Date.parse("2026-11-04T08:00:00Z");
  const h = await twoComputers({ now: () => clock });
  await h.ask(laptop, "call-a");
  clock += 5 * 60_000;
  await h.ask(h.desktop, "call-b");
  expect(await h.shown()).toEqual(h.all("laptop-1"));
  // The laptop is closed: nothing can be done there, and the desktop's request is the one to answer.
  h.away.add("laptop-1");
  expect(await h.shown()).toEqual(h.all("desktop-2"));
  h.away.clear();
  expect(await h.shown()).toEqual(h.all("laptop-1"));
  clock += 6 * 60_000;
  expect(await h.shown()).toEqual(h.all("desktop-2"));
});

test("taking the wheel unasked takes that of the computer on the page; the Bot's own calls stay where its task is", async () => {
  const h = await twoComputers();
  const onLaptop = await h.ask(laptop, "call-a");
  await h.gateway.takeControl(seat("bot-1"), ACTOR, onLaptop);
  h.moveTo(h.desktop);

  // The Bot goes on with the later conversation on the desktop, and asks for help there, not here.
  await h.gateway.runCommand(seat("bot-1"), ACTOR, { command: "pwd" });
  expect(h.framesOf("desktop-2").at(-1)?.action).toBe("exec");
  const help = await h.gateway.requestHelp(
    seat("bot-1"),
    ACTOR,
    "在台式机上登录",
    "call-b",
  );
  expect(help.device?.deviceId).toBe("desktop-2");

  // Another person of the Bot's is not shown the screen this one is driving, but the one still open.
  expect(await h.shown("colleague")).toEqual(h.all("desktop-2"));

  await h.gateway.cancelControl(seat("bot-1"), ACTOR, help.request?.id ?? "");
  const mine = await h.gateway.requestHelp(
    seat("bot-1"),
    ACTOR,
    "我想自己操作浏览器。",
    undefined,
    "manual",
  );
  expect(mine.device?.deviceId).toBe("laptop-1");
  expect(mine.request?.id).toBe(onLaptop);
});

test("the page a person hands back is read on the computer they left it on, wherever the Bot is by then", async () => {
  const h = await twoComputers();
  const onLaptop = await h.ask(laptop, "call-a");
  await h.gateway.takeControl(seat("bot-1"), ACTOR, onLaptop);
  await h.gateway.releaseControl(seat("bot-1"), ACTOR, onLaptop);
  // Nothing remembers any more where the stopped turn works, or the page asks, which says no task.
  h.moveTo(h.desktop);
  const readOn = (deviceId: string) =>
    h.framesOf(deviceId).filter(({ action }) => action === "snapshot").length;
  const handoff = { id: onLaptop, reason: "登录" };
  expect(await readHandoff(h.gateway, seat("bot-1"), handoff)).toMatchObject({
    open: false,
    result: { ok: true },
  });
  expect([readOn("laptop-1"), readOn("desktop-2")]).toEqual([1, 0]);
  // What the Bot itself looks at is the page where it works.
  await h.gateway.snapshot(seat("bot-1"));
  expect([readOn("laptop-1"), readOn("desktop-2")]).toEqual([1, 1]);

  // That computer taken off the list: no other one's page passes for it.
  h.takeovers.removed(laptop);
  const gone = await readHandoff(h.gateway, seat("bot-1"), handoff);
  expect(gone).toMatchObject({
    open: false,
    result: { ok: false, handoffStatus: "interrupted" },
  });
  expect([readOn("laptop-1"), readOn("desktop-2")]).toEqual([1, 1]);
});

test("asked for on both at the same moment, the page stays with one of them", async () => {
  const h = await twoComputers({ now: () => 1_000 });
  await h.ask(laptop, "call-a");
  await h.ask(h.desktop, "call-b");
  const first = await h.shown();
  for (let again = 0; again < 3; again += 1)
    expect(await h.shown()).toEqual(first);
});

test("a computer taken off the list does not keep the page: the next one waited for is shown", async () => {
  let clock = Date.parse("2026-11-04T08:00:00Z");
  const h = await twoComputers({ now: () => clock });
  const onLaptop = await h.ask(laptop, "call-a");
  await h.gateway.takeControl(seat("bot-1"), ACTOR, onLaptop);
  clock += 1_000;
  await h.ask(h.desktop, "call-b");
  expect(await h.shown()).toEqual(h.all("laptop-1"));
  h.takeovers.removed(laptop);
  expect(await h.shown()).toEqual(h.all("desktop-2"));
  expect(h.takeovers.holder(laptop, "bot-1")).toBeNull();
});
