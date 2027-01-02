import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTROL_LINE_PREFIX,
  createControlChannel,
} from "../src/desktop/control";
import { createDesktopSessions } from "../src/desktop/session";
import { connect as connectRunner, type DesktopBeat } from "../src/index";
import {
  createLinkWatch,
  createRedialWait,
  holdLink,
  type LinkTiming,
  linkTiming,
  STEADY_MS,
} from "../src/link";

/** The end of the promise, or undefined when it takes longer. */
const within = <T>(ms: number, work: Promise<T>) =>
  Promise.race([
    work,
    new Promise<undefined>((resolve) => setTimeout(resolve, ms)),
  ]);

describe("how soon to dial again", () => {
  test("longer each time while the deployment is down, up to half a minute", () => {
    const wait = createRedialWait();
    expect(Array.from({ length: 7 }, () => wait.after(0))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
    ]);
  });

  test("a link that worked starts from the short wait again", () => {
    const wait = createRedialWait();
    for (let i = 0; i < 6; i += 1) wait.after(0);
    expect(wait.after(STEADY_MS)).toBe(1_000);
    expect(wait.after(STEADY_MS)).toBe(1_000);
  });

  test("a device that is let in and closed at once keeps waiting longer", () => {
    const wait = createRedialWait();
    expect([wait.after(200), wait.after(200), wait.after(200)]).toEqual([
      1_000, 2_000, 4_000,
    ]);
  });
});

describe("whether the other end still answers", () => {
  const timing = linkTiming(20_000);
  function watching() {
    let at = 1_000_000;
    const watch = createLinkWatch(timing, () => at);
    return {
      watch,
      /** Looks every `checkMs` for this long; the last verdict. */
      pass(ms: number, buffered: (elapsed: number) => number = () => 0) {
        let verdict = "fine";
        for (let done = timing.checkMs; done <= ms; done += timing.checkMs) {
          at += timing.checkMs;
          verdict = watch.look(buffered(done));
          if (verdict !== "fine") return `${verdict} after ${done}`;
        }
        return verdict;
      },
      skip(ms: number) {
        at += ms;
        return watch.look(0);
      },
    };
  }

  test("a heartbeat nobody answers for two intervals ends the link", () => {
    const { watch, pass } = watching();
    watch.beatSent();
    expect(pass(15_000)).toBe("fine");
    // Later heartbeats do not put the limit off.
    watch.beatSent();
    expect(pass(60_000)).toBe("gone after 25000");
  });

  test("any frame counts as an answer", () => {
    const { watch, pass } = watching();
    for (let i = 0; i < 5; i += 1) {
      watch.beatSent();
      expect(pass(35_000)).toBe("fine");
      watch.heard();
    }
  });

  test("a slow line that is still taking a large screenshot is not a dead one", () => {
    const { watch, pass } = watching();
    watch.beatSent();
    expect(pass(120_000, (elapsed) => 5_000_000 - elapsed * 40)).toBe("fine");
    // It stops going down: now it is dead.
    expect(pass(60_000, () => 200_000)).toBe("gone after 40000");
  });

  test("after a sleep it asks at once and waits only a short time", () => {
    const { watch, pass, skip } = watching();
    watch.beatSent();
    watch.heard();
    expect(skip(3_600_000)).toBe("ask");
    watch.beatSent();
    expect(pass(60_000)).toBe("gone after 10000");
  });

  test("a line that survived the sleep is kept, with the usual limit", () => {
    const { watch, pass, skip } = watching();
    watch.beatSent();
    expect(skip(3_600_000)).toBe("ask");
    watch.beatSent();
    watch.heard();
    watch.beatSent();
    expect(pass(35_000)).toBe("fine");
  });

  test("a clock set back does not hold a dead link for as long as the clock moved", () => {
    const { watch, pass, skip } = watching();
    watch.beatSent();
    expect(skip(-3_600_000)).toBe("fine");
    expect(pass(60_000)).toBe("gone after 40000");
  });
});

/**
 * A server that answers heartbeats as the deployment does, behind a line that can go silent: it stays
 * open and carries nothing, which is what a laptop's old connection looks like after a sleep.
 */
const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function deployment() {
  let connections = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request, self) {
      return self.upgrade(request)
        ? undefined
        : new Response("no", { status: 404 });
    },
    websocket: {
      open(ws) {
        connections += 1;
        ws.send(JSON.stringify({ type: "welcome" }));
      },
      message(ws, message) {
        if (JSON.parse(String(message)).type === "heartbeat")
          ws.send(JSON.stringify({ type: "ack" }));
      },
    },
  });
  const lines = new Set<{ silent: boolean; near: Socket; far: Socket }>();
  const proxy = createServer((near) => {
    const far = connect(server.port as number, "127.0.0.1");
    const line = { silent: false, near, far };
    lines.add(line);
    const carry = (from: Socket, to: Socket) => {
      from.on("data", (data) => {
        if (!line.silent) to.write(data);
      });
      from.on("close", () => {
        if (!line.silent) to.destroy();
      });
      from.on("error", () => undefined);
    };
    carry(near, far);
    carry(far, near);
  });
  await new Promise<void>((ready) => proxy.listen(0, "127.0.0.1", ready));
  closers.push(() => {
    for (const { near, far } of lines) {
      near.destroy();
      far.destroy();
    }
    proxy.close();
    void server.stop(true);
  });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    connections: () => connections,
    goSilent() {
      for (const line of lines) line.silent = true;
    },
    /** The old connections' `close` finally arrives. */
    dropSilent() {
      for (const line of lines) if (line.silent) line.near.destroy();
    },
    hangUp() {
      for (const { near } of lines) near.destroy();
    },
  };
}

const quick: LinkTiming = {
  intervalMs: 50,
  checkMs: 25,
  quietMs: 200,
  wokenMs: 5_000,
  dialMs: 300,
};

function hold(port: number, timing = quick) {
  const said: string[] = [];
  let up: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    up = resolve;
  });
  const done = holdLink(`ws://127.0.0.1:${port}`, timing, {
    opened(_socket, beat) {
      said.push("opened");
      beat();
      up();
    },
    beat: (socket) => socket.send(JSON.stringify({ type: "heartbeat" })),
    frame: () => undefined,
    ended: (wasOpen) => {
      said.push(wasOpen ? "ended" : "failed");
    },
  });
  return { said, opened, done };
}

describe("holding a connection", () => {
  test("a line that goes silent is given up, and its late close says nothing more", async () => {
    const far = await deployment();
    const link = hold(far.port);
    await link.opened;
    // Answered, so kept: well past the limit for an unanswered heartbeat.
    expect(await within(500, link.done)).toBeUndefined();
    far.goSilent();
    const upMs = await within(3_000, link.done);
    expect(upMs).toBeGreaterThan(400);
    expect(link.said).toEqual(["opened", "ended"]);
    far.dropSilent();
    await Bun.sleep(50);
    expect(link.said).toEqual(["opened", "ended"]);
  });

  test("a hang-up is noticed at once", async () => {
    const far = await deployment();
    const link = hold(far.port, linkTiming(20_000));
    await link.opened;
    far.hangUp();
    expect(await within(2_000, link.done)).toBeNumber();
    expect(link.said).toEqual(["opened", "ended"]);
  });

  test("a dial nobody answers is given up", async () => {
    const mute = createServer(() => undefined);
    await new Promise<void>((ready) => mute.listen(0, "127.0.0.1", ready));
    closers.push(() => mute.close());
    const { port } = mute.address() as { port: number };
    const link = hold(port);
    expect(await within(3_000, link.done)).toBe(0);
    expect(link.said).toEqual(["failed"]);
  });

  test("a dial that is refused reports 0", async () => {
    const gone = createServer(() => undefined);
    await new Promise<void>((ready) => gone.listen(0, "127.0.0.1", ready));
    const { port } = gone.address() as { port: number };
    await new Promise<void>((closed) => gone.close(() => closed()));
    const link = hold(port, linkTiming(20_000));
    expect(await within(3_000, link.done)).toBe(0);
    expect(link.said).toEqual(["failed"]);
  });

  test("a heartbeat that cannot be sent ends it", async () => {
    const far = await deployment();
    const ended: boolean[] = [];
    const upMs = await within(
      2_000,
      holdLink(`ws://127.0.0.1:${far.port}`, quick, {
        opened: (_socket, beat) => beat(),
        beat: () => {
          throw new Error("closed");
        },
        frame: () => undefined,
        ended: (wasOpen) => ended.push(wasOpen),
      }),
    );
    expect(upMs).toBeNumber();
    expect(ended).toEqual([true]);
  });
});

test("the desktop session ends when the runner's connection does", async () => {
  const far = await deployment();
  // The device app's end of the control channel: its banner comes up at once.
  const lines: string[] = [];
  let wake: () => void = () => undefined;
  const control = createControlChannel({
    lines: (async function* () {
      for (;;) {
        while (lines.length > 0) yield lines.shift() as string;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    })(),
    write: (line) => {
      const event = JSON.parse(line.slice(CONTROL_LINE_PREFIX.length));
      if (event.event !== "session-started") return;
      lines.push(
        JSON.stringify({ control: "session-ready", label: event.label }),
      );
      wake();
    },
  });
  const sessions = createDesktopSessions({ control });
  const desktop: DesktopBeat = { sessions };
  const over = connectRunner(
    { server: `http://127.0.0.1:${far.port}`, intervalMs: 5_000 },
    "t",
    "d",
    async () => undefined,
    {} as never,
    { reported: () => [] } as never,
    { reported: () => [] } as never,
    desktop,
    {
      attach: () => undefined,
      detach: () => undefined,
      heartbeatSent: () => undefined,
      acked: () => undefined,
      handle: async () => true,
    } as never,
    { mine: () => true, named: () => true, over: () => undefined },
  );
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10);
    expect(check()).toBe(true);
  };
  await until(() => desktop.now !== undefined);
  expect(
    await sessions.start({
      token: "ab".repeat(32),
      botId: "bot-1",
      actorId: "u-1",
    }),
  ).toBe("started");
  far.hangUp();
  await over;
  expect(sessions.status("bot-1", "u-1")).toBeUndefined();
  expect(sessions.ended("bot-1", "u-1")).toEqual({
    reason: "disconnected",
    at: expect.any(Number),
    agoMs: expect.any(Number),
  });
});

test("the runner itself comes back after its line goes silent, and its log says so", async () => {
  const far = await deployment();
  const dataDir = mkdtempSync(join(tmpdir(), "runner-link-"));
  closers.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = `http://127.0.0.1:${far.port}`;
  writeFileSync(
    join(dataDir, "runner-state.json"),
    JSON.stringify({ deviceId: "d", token: "t", server }),
  );
  const runner = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../src/index.ts"),
      "--server",
      server,
      "--data-dir",
      dataDir,
      "--interval",
      "5",
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  closers.push(() => runner.kill("SIGKILL"));
  const until = async (count: number, ms: number) => {
    const limit = Date.now() + ms;
    while (far.connections() < count && Date.now() < limit) await Bun.sleep(50);
    return far.connections();
  };
  expect(await until(1, 10_000)).toBe(1);
  // The first heartbeat is answered; the line dies before the second.
  await Bun.sleep(500);
  far.goSilent();
  // Second beat at 5 s, two intervals without an answer, then the first redial.
  expect(await until(2, 25_000)).toBe(2);
  await Bun.sleep(300);
  runner.kill();
  const log = await new Response(runner.stdout).text();
  expect(log.split("\n").filter((line) => /connect/.test(line))).toEqual([
    "runner: connected as d",
    "runner: disconnected",
    "runner: connected as d",
  ]);
}, 40_000);
