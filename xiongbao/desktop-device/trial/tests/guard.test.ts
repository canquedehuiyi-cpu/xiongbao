import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountFolders,
  folderRefusal,
  guardedFetch,
  guardedWebSocket,
  NO_ACTION,
  onlyThisComputer,
  refusalOf,
  trialArgs,
} from "../guard";

const RUNNER = join(import.meta.dir, "..", "..", "..", "runner", "src");
const WINDOWS = process.platform === "win32";

let scratch = "";
/** The trial's folder, the account's application data with the installed app's in it, and a work folder. */
let home = "";
let roaming = "";
let installed = "";
let work = "";

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "trial-guard-")));
  home = join(scratch, "Downloads", "trial");
  roaming = join(scratch, "AppData", "Roaming");
  installed = join(roaming, "com.xiongbao.device");
  work = join(scratch, "Documents", "工作资料");
  for (const folder of [
    join(home, "data", "runner"),
    join(home, "data", "webview"),
    join(installed, "runner"),
    join(work, "sub"),
  ])
    mkdirSync(folder, { recursive: true });
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("an address is used only when it is this computer's own", () => {
  for (const [typed, used] of [
    ["http://localhost:3775", "http://localhost:3775/"],
    ["https://127.0.0.1:8443/x", "https://127.0.0.1:8443/x"],
    ["http://[::1]:3775/", "http://[::1]:3775/"],
    ["http://0x7f.1:3775", "http://127.0.0.1:3775/"],
  ] as const)
    expect(onlyThisComputer(typed), typed).toBe(used);
  for (const other of [
    "https://bot.example.com",
    "http://192.168.1.5:3775",
    "http://0.0.0.0:3775",
    "http://localhost.example.com",
    "http://localhost.:3775",
    "http://localhost@bot.example.com",
    "http://bot.example.com\\@localhost",
    "http://someone:secret@localhost:3775",
    "http://[::ffff:10.0.0.1]",
    "ws://localhost:3775",
    "file:///C:/Windows/win.ini",
    "localhost:3775",
    "",
  ])
    expect(onlyThisComputer(other), other).toBeNull();
});

describe("the runner's arguments", () => {
  const args = (...argv: string[]) =>
    trialArgs(["--data-dir", join(home, "data", "runner"), ...argv], home, [
      roaming,
    ]);

  test("a run keeps the server, the name and the code, and loses what the trial has not", () => {
    expect(
      args(
        ...["--server", "http://localhost:3775/", "--name", "电脑"],
        ...["--pair", "ABCD", "--browser-executable", "C:\\chrome.exe"],
        ...["--desktop-helper", "x", "--desktop-control", "stdio"],
        ...["--desktop-engine", "legacy"],
      ),
    ).toEqual([
      ...["--data-dir", join(home, "data", "runner")],
      ...["--server", "http://localhost:3775", "--name", "电脑"],
      ...["--pair", "ABCD"],
    ]);
  });

  test("another server or another data directory is refused, the installed app's above all", () => {
    expect(args("--server", "https://bot.example.com")).toHaveProperty(
      "message",
    );
    for (const dir of [join(installed, "runner"), home, join(home, "data"), ""])
      expect(
        trialArgs(
          ["--data-dir", dir, "--server", "http://localhost:3775"],
          home,
        ),
        dir,
      ).toHaveProperty("message");
    expect(
      trialArgs(["--server", "http://localhost:3775"], home),
    ).toHaveProperty("message");
  });

  test("a flag the trial does not know is refused, and so is one given twice", () => {
    for (const flags of [
      ["--state", join(installed, "runner", "runner-state.json")],
      ["--browser-profile", installed],
      ["--desktop-compare"],
      ["--help", ""],
      ["stray"],
      ["--data-dir", join(installed, "runner")],
      ["--server"],
    ])
      expect(args(...flags), flags.join(" ")).toHaveProperty("message");
  });

  test("the window's app commands are answered in the shape it reads", () => {
    for (const flags of [
      ["--list-apps"],
      ["--discover-apps"],
      ["--add-app", "-"],
      ["--remove-app", "x"],
      ["--test-app", "x"],
      ["--enable-app", "x"],
      ["--disable-app", "x"],
      ["--enable-candidate", "x"],
    ]) {
      const refused = args(...flags);
      expect(refused, flags[0]).toHaveProperty("reply.ok", false);
      expect(refused).toHaveProperty("reply.error");
    }
  });

  test("folders are listed, added and removed", () => {
    const dir = ["--data-dir", join(home, "data", "runner")];
    expect(args("--list-roots")).toEqual([...dir, "--list-roots"]);
    expect(args("--remove-root", "资料")).toEqual([
      ...dir,
      ...["--remove-root", "资料"],
    ]);
    const add = ["--add-root", `资料=${work}`, "--root-mode", "write"];
    expect(args(...add)).toEqual([...dir, ...add]);
    expect(args("--add-root", `正式=${installed}`)).toHaveProperty(
      "reply.ok",
      false,
    );
  });
});

describe("a folder that can be added", () => {
  const refusal = (folder: string) => folderRefusal(folder, home, [roaming]);

  test("is a work folder, not one that is, holds or lies in the installed app's data or the trial's", () => {
    expect(refusal(work)).toBeNull();
    expect(refusal(join(work, "sub"))).toBeNull();
    for (const folder of [
      installed,
      join(installed, "runner"),
      roaming,
      join(scratch, "AppData"),
      scratch,
      home,
      join(home, "data"),
      join(home, "data", "webview"),
      join(scratch, "Downloads"),
      ` ${installed} `,
      `${work}/../../AppData/Roaming/com.xiongbao.device`,
    ])
      expect(refusal(folder), folder).toBeString();
  });

  test("is not a link to one of those", () => {
    const link = join(scratch, "Documents", "link");
    symlinkSync(installed, link, WINDOWS ? "junction" : "dir");
    expect(refusal(link)).toBeString();
    expect(refusal(join(link, "runner"))).toBeString();
  });

  test("is not where the installed app is, wherever that was put", () => {
    const program = join(scratch, "Programs", "熊宝");
    mkdirSync(join(program, "sub"), { recursive: true });
    writeFileSync(join(program, `xiongbao-device${WINDOWS ? ".exe" : ""}`), "");
    for (const folder of [
      program,
      join(program, "sub"),
      join(scratch, "Programs"),
    ])
      expect(refusal(folder), folder).toBeString();
  });

  test("is not a share, which can be this computer's own disk under another name", () => {
    expect(refusal("\\\\localhost\\C$\\Users\\x\\AppData")).toBeString();
    expect(refusal("//localhost/C$/Users/x")).toBeString();
    expect(refusal("\\\\?\\C:\\Users\\x\\AppData")).toBeString();
  });

  test("is refused by the runner itself when it is not a folder's full path", () => {
    for (const folder of ["", "relative", join(scratch, "missing")])
      expect(refusal(folder), folder).toBeNull();
  });

  test("the account's application data is found by variable and by the user's folder", () => {
    expect(
      accountFolders(
        { APPDATA: "D:\\Roaming", LOCALAPPDATA: "D:\\Local" },
        "home",
      ),
    ).toEqual(["D:\\Roaming", "D:\\Local", join("home", "AppData")]);
  });
});

describe("a frame from the server", () => {
  const answers = (frame: unknown) => refusalOf(JSON.stringify(frame));

  test("reaches the runner when it asks for a file or brings news", () => {
    for (const action of ["files.read", "files.write", "roots.forget"])
      expect(answers({ type: "action", id: "1", action }), action).toBeNull();
    for (const type of ["welcome", "ack", "error", "cancel"])
      expect(answers({ type }), type).toBeNull();
  });

  test("is answered with a refusal when it asks for an action the trial has not", () => {
    // Every action the runner has a case for today, the file tools aside, and one it has not.
    const known = readFileSync(join(RUNNER, "execute.ts"), "utf8").matchAll(
      /case "([a-z]+(?:\.[a-z_]+)?)":/g,
    );
    const others = [...known]
      .map((match) => match[1] ?? "")
      .filter((action) => !action.startsWith("files."));
    expect(others).toContain("exec");
    expect(others).toContain("apps.call");
    for (const action of [
      ...others,
      ...["desktop.click", "browser.navigate", "projects.sync", "later.thing"],
      ...["FILES.READ", " files.read", "files.read "],
      ...[undefined, ["files.read"], { toString: "files.read" }],
    ])
      expect(
        answers({ type: "action", id: "7", key: "k", action }),
        JSON.stringify(action),
      ).toEqual([{ type: "result", id: "7", ok: false, error: NO_ACTION }]);
  });

  test("for an external agent or a screen ends that turn or screen", () => {
    const of = { agentId: "a", threadId: "t" };
    expect(answers({ type: "acp.open", ...of })).toMatchObject([
      { type: "acp.error", ...of, code: "start_failed" },
    ]);
    expect(answers({ type: "acp.prompt", ...of, turnId: "u" })).toMatchObject([
      { type: "acp.error", ...of, turnId: "u" },
      { type: "acp.turn.end", ...of, turnId: "u", stopReason: "error" },
    ]);
    expect(answers({ type: "screen.start", botId: "b" })).toMatchObject([
      { type: "screen.status", botId: "b", state: "error" },
    ]);
  });

  test("goes no further when nobody waits for an answer, or it is no frame", () => {
    for (const frame of [
      { type: "acp.cancel" },
      { type: "acp.permission.answer" },
      { type: "screen.input", botId: "b" },
      { type: "action", action: "exec" },
      { type: "later" },
      { action: "exec", id: "1" },
      null,
      [{ type: "action", id: "1", action: "exec" }],
    ])
      expect(answers(frame), JSON.stringify(frame)).toEqual([]);
    expect(refusalOf("not json")).toEqual([]);
  });
});

test("fetch goes to this computer only and follows no redirect", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === "/away"
        ? Response.redirect("http://bot.example.com/")
        : new Response("here"),
  });
  try {
    const guarded = guardedFetch(fetch);
    const at = `http://localhost:${server.port}`;
    expect(await (await guarded(`${at}/`)).text()).toBe("here");
    expect(await (await guarded(new Request(`${at}/`))).text()).toBe("here");
    expect(guarded(`${at}/away`)).rejects.toThrow();
    for (const away of ["http://bot.example.com/", "http://192.0.2.1/"]) {
      expect(guarded(away)).rejects.toThrow("this computer only");
      expect(guarded(new URL(away))).rejects.toThrow("this computer only");
      expect(guarded(new Request(away))).rejects.toThrow("this computer only");
    }
  } finally {
    await server.stop(true);
  }
});

test("a socket goes to this computer only and hands on no refused frame", () => {
  const Guarded = guardedWebSocket(WebSocket);
  expect(() => new Guarded("ws://192.0.2.1:3775/")).toThrow(
    "this computer only",
  );
  const socket = new Guarded("ws://127.0.0.1:9/");
  expect(() => {
    socket.onmessage = () => {};
  }).toThrow("addEventListener");
  socket.close();
});
