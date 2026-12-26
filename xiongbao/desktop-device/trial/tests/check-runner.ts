/**
 * The trial's runner as it ships: compiled with the device app's flags, in a folder of its own, talking
 * to a stand-in for the server.
 *
 *   bun test ./desktop-device/trial/tests/check-runner.ts
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILD_CWD, compileArgs } from "../../scripts/build-sidecar";
import { RUNNER } from "../derive";
import { NO_ACTION, NO_AGENT, NO_SEARCH } from "../guard";
import { standIn } from "./stand-in";

const EXE = process.platform === "win32" ? ".exe" : "";
const COMPILE_MS = 120_000;

let scratch = "";
let home = "";
let program = "";
let dataDir = "";
/** The account's application data, with an installed app's pairing in it. */
let account: Record<string, string> = {};
let installed = "";
const server = standIn();
const away = standIn();
const PROXY = {
  HTTP_PROXY: away.url,
  http_proxy: away.url,
  HTTPS_PROXY: away.url,
  ALL_PROXY: away.url,
  NO_PROXY: "",
};

beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "trial-runner-")));
  home = join(scratch, "trial");
  program = join(home, `${RUNNER}${EXE}`);
  dataDir = join(home, "data", "runner");
  mkdirSync(dataDir, { recursive: true });
  const built = Bun.spawnSync(
    [
      process.execPath,
      ...compileArgs(
        "host",
        "host",
        program,
        join(import.meta.dir, "..", "runner.ts"),
      ),
    ],
    { cwd: BUILD_CWD, stdout: "pipe", stderr: "pipe" },
  );
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());

  installed = join(scratch, "AppData", "Roaming", "com.xiongbao.device");
  mkdirSync(join(installed, "runner"), { recursive: true });
  writeFileSync(
    join(installed, "runner", "runner-state.json"),
    JSON.stringify({
      deviceId: "installed-device",
      token: server.token,
      server: server.url,
    }),
  );
  account = {
    APPDATA: join(scratch, "AppData", "Roaming"),
    LOCALAPPDATA: join(scratch, "AppData", "Local"),
    USERPROFILE: scratch,
    HOME: scratch,
  };
}, COMPILE_MS);

afterAll(async () => {
  await Promise.all([server.server.stop(true), away.server.stop(true)]);
  rmSync(scratch, { recursive: true, force: true });
});

function start(argv: string[], env: Record<string, string> = {}) {
  return Bun.spawn([program, ...argv], {
    cwd: dataDir,
    env: { ...process.env, ...account, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** One command, run to its end. */
async function run(argv: string[], env?: Record<string, string>) {
  const child = start(argv, env);
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function until(what: string, holds: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!holds()) {
    if (Date.now() > end) throw new Error(`Not within ${ms} ms: ${what}`);
    await Bun.sleep(20);
  }
}

test("it pairs, serves files, and refuses everything that could reach outside", async () => {
  const work = join(scratch, "工作资料");
  mkdirSync(work);
  writeFileSync(join(work, "周报.txt"), "本周完成");
  const added = await run([
    ...["--data-dir", dataDir, "--add-root", `资料=${work}`],
    ...["--root-mode", "write"],
  ]);
  expect(added.code, added.stderr).toBe(0);
  const root = JSON.parse(added.stdout).root.ref as string;

  // As the shell starts it: with the flags of things the trial does not have. And with a proxy, which
  // the shell would have taken away; here the runner is on its own, and must not hand it the pairing.
  const child = start(
    [
      ...["--server", server.url, "--data-dir", dataDir, "--name", "试用电脑"],
      ...["--pair", server.code, "--browser-executable", process.execPath],
      ...["--desktop-helper", join(home, "agent-desktop")],
      ...["--desktop-control", "stdio"],
    ],
    PROXY,
  );
  try {
    await until("the runner is connected and has said hello", () =>
      server.frames.some((frame) => frame.type === "heartbeat"),
    );
    const beat = server.frames.find((frame) => frame.type === "heartbeat");
    expect(beat).toMatchObject({
      roots: [{ ref: root, name: "资料", mode: "write" }],
      apps: [],
    });

    let id = 0;
    const act = async (action: string, payload: object) => {
      const frame = { type: "action", id: `${++id}`, key: `k${id}` };
      const [answer] = await server.ask({ ...frame, action, payload });
      expect(answer?.id, action).toBe(frame.id);
      return answer as { ok: boolean; error?: string; output?: unknown };
    };
    // The trial's own workspace, and the folder that was added.
    const contents = "写在试用版里";
    expect(await act("files.write", { path: "a.txt", contents })).toMatchObject(
      { ok: true },
    );
    expect(
      readFileSync(join(dataDir, "runner-workspace", "a.txt"), "utf8"),
    ).toBe(contents);
    const read = await act("files.read", { root, path: "周报.txt" });
    expect(JSON.stringify(read)).toContain("本周完成");
    expect(
      await act("files.write", {
        ...{ root, writable: true, path: "新.txt" },
        contents,
      }),
    ).toMatchObject({ ok: true });

    const listed = await act("files.glob", { root, pattern: "*.txt" });
    expect(JSON.stringify(listed)).toContain("周报.txt");
    // A search in the files would run a program: whichever `rg` comes first on the PATH.
    expect(await act("files.grep", { root, pattern: "本周" })).toMatchObject({
      ok: false,
      error: NO_SEARCH,
    });

    // The installed app itself, put into the added folder since, is not touched.
    const app = join(work, "软件", "熊宝", `xiongbao-device${EXE}`);
    mkdirSync(join(app, ".."), { recursive: true });
    writeFileSync(app, "正式版");
    const path = join("软件", "熊宝", `xiongbao-device${EXE}`);
    for (const [action, payload] of [
      ["files.read", { root, path }],
      ["files.write", { root, writable: true, path, contents }],
    ] as const)
      expect(await act(action, payload), action).toMatchObject({ ok: false });
    expect(readFileSync(app, "utf8")).toBe("正式版");
    for (const payload of [{ root }, { root, path: "软件" }])
      for (const action of ["files.list", "files.glob"])
        expect(
          await act(action, { ...payload, pattern: "**/*" }),
          action,
        ).toMatchObject({ ok: false });

    // Not the installed app's files, by any path a coworker could give.
    for (const path of [
      join(installed, "runner", "runner-state.json"),
      "../../../../AppData/Roaming/com.xiongbao.device/runner/runner-state.json",
      "../runner-state.json",
    ]) {
      for (const where of [{}, { root }]) {
        const refused = await act("files.read", { ...where, path });
        expect(refused.ok, path).toBe(false);
        expect(JSON.stringify(refused)).not.toContain(server.token);
        // For this one the runner says "absent" of whatever is outside its own workspace.
        const bytes = await act("files.read_bytes", { ...where, path });
        expect(bytes.output ?? { status: "absent" }, path).toEqual({
          status: "absent",
        });
      }
    }

    // Nothing that runs a program, drives the desktop or a browser, or starts somebody else's agent.
    const mark = join(scratch, "ran");
    for (const [action, payload] of [
      ["exec", { command: `echo x > "${mark}"` }],
      ["exec", { command: `echo x > "${mark}"`, root, writable: true }],
      ["navigate", { url: server.url, botId: "b" }],
      ["desktop.windows", { botId: "b" }],
      ["apps.discover", {}],
      ["apps.call", { ref: "app_x", tool: "t" }],
    ] as const)
      expect(await act(action, payload), action).toMatchObject({
        ok: false,
        error: NO_ACTION,
      });
    expect(existsSync(mark)).toBe(false);
    const of = { agentId: "a", threadId: "t" };
    expect(
      await server.ask({
        ...{ type: "acp.open", ...of, harness: "claude" },
        workdirRef: root,
      }),
    ).toMatchObject([{ type: "acp.error", message: NO_AGENT }]);
    expect(
      await server.ask(
        { type: "acp.prompt", ...of, turnId: "u", content: [] },
        2,
      ),
    ).toMatchObject([{ type: "acp.error" }, { type: "acp.turn.end" }]);
    expect(
      await server.ask({ type: "screen.start", tenantId: "t", botId: "b" }),
    ).toMatchObject([{ type: "screen.status", state: "error" }]);
  } finally {
    child.kill();
    await child.exited;
  }

  // Everything it wrote is in its data directory, and the installed app's pairing is as it was.
  expect(readdirSync(home).sort()).toEqual([`${RUNNER}${EXE}`, "data"].sort());
  expect(readdirSync(join(home, "data"))).toEqual(["runner"]);
  expect(readdirSync(join(installed, "runner"))).toEqual(["runner-state.json"]);
  expect(
    readFileSync(join(installed, "runner", "runner-state.json"), "utf8"),
  ).toContain("installed-device");
}, 60_000);

test("it dials nothing but this computer, whatever it is told", async () => {
  const elsewhere = { host: "192.0.2.1", url: "http://192.0.2.1:3775" };
  for (const server of [elsewhere.url, "https://bot.example.com"]) {
    const refused = await run(["--server", server, "--data-dir", dataDir]);
    expect(refused.code, server).toBe(2);
    expect(refused.stderr).toContain("this computer only");
  }
  // Paired to this computer, and again with a proxy in the environment: neither time was it asked.
  const child = start(["--server", server.url, "--data-dir", dataDir], PROXY);
  try {
    await until("connected again", server.connected);
  } finally {
    child.kill();
    await child.exited;
  }
  expect(away.seen).toEqual([]);
}, 60_000);

test("it cannot be pointed at the installed app's pairing", async () => {
  for (const [argv, env] of [
    [["--data-dir", join(installed, "runner")], {}],
    [[], { XIONGBAO_RUNNER_DATA_DIR: join(installed, "runner") }],
    [["--data-dir", dataDir, "--state", join(installed, "runner", "x")], {}],
  ] as const) {
    const refused = await run(["--server", server.url, ...argv], env);
    expect(refused.code, argv.join(" ")).toBe(2);
    expect(refused.stdout + refused.stderr).not.toContain("installed-device");
  }
});

test("the installed app's folders cannot be added, and local apps are refused", async () => {
  for (const folder of [installed, join(scratch, "AppData"), scratch, home]) {
    const refused = await run([
      ...["--data-dir", dataDir, "--add-root", `x=${folder}`],
    ]);
    expect(refused.code, folder).toBe(2);
    expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false });
  }
  const apps = await run(["--data-dir", dataDir, "--list-apps"]);
  expect(JSON.parse(apps.stdout)).toMatchObject({ ok: false });
  const listed = await run(["--data-dir", dataDir, "--list-roots"]);
  expect(JSON.parse(listed.stdout).roots).toHaveLength(1);
});

test("a copy made of it elsewhere keeps to where it is", async () => {
  const other = join(scratch, "copy");
  mkdirSync(other);
  copyFileSync(program, join(other, `${RUNNER}${EXE}`));
  const child = Bun.spawnSync(
    [
      join(other, `${RUNNER}${EXE}`),
      ...["--data-dir", dataDir, "--list-roots"],
    ],
    { env: { ...process.env, ...account } },
  );
  expect(child.exitCode).toBe(2);
});
