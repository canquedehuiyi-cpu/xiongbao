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
import { join, parse } from "node:path";
import {
  accountFolders,
  folderToAdd,
  guardedFetch,
  guardedWebSocket,
  NO_ACTION,
  NO_FOLDER,
  NO_SEARCH,
  onlyThisComputer,
  refusalOf,
  rootRefusal,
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
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "trial-guard-")));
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

  test("its own data directory is known by another name of it too", () => {
    const other = join(scratch, "other-name");
    symlinkSync(home, other, WINDOWS ? "junction" : "dir");
    expect(
      trialArgs(["--data-dir", join(other, "data", "runner")], home),
    ).toEqual(["--data-dir", join(home, "data", "runner")]);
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
  const refusal = (folder: string) => {
    const found = folderToAdd(folder, home, [roaming]);
    return "refusal" in found ? found.refusal : null;
  };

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

  test("is registered as the folder it leads to, which is the one that was looked at", () => {
    const link = join(scratch, "Documents", "资料");
    symlinkSync(work, link, WINDOWS ? "junction" : "dir");
    expect(folderToAdd(link, home, [roaming])).toEqual({ path: work });
    expect(
      trialArgs(
        [
          ...["--data-dir", join(home, "data", "runner")],
          ...["--add-root", `资=料=${link}`],
        ],
        home,
        [roaming],
      ),
    ).toHaveProperty("reply.ok", false);
    expect(
      trialArgs(
        [
          ...["--data-dir", join(home, "data", "runner")],
          ...["--add-root", `资料=${link}`],
        ],
        home,
        [roaming],
      ),
    ).toContain(`资料=${work}`);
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
      expect(
        trialArgs(
          [
            ...["--data-dir", join(home, "data", "runner")],
            ...["--add-root", `x=${folder}`],
          ],
          home,
          [roaming],
        ),
        folder,
      ).toHaveProperty("reply.error");
  });

  test("is not where the installed app's data was moved to, with a junction left in its place", () => {
    const disk = join(scratch, "D");
    const data = join(disk, "搬家", "com.xiongbao.device");
    mkdirSync(join(data, "runner"), { recursive: true });
    const local = join(scratch, "AppData", "Local");
    mkdirSync(local);
    const own = accountFolders({ LOCALAPPDATA: local }, scratch);
    const folders = [disk, join(disk, "搬家"), data, join(data, "runner")];
    for (const folder of folders)
      expect(folderToAdd(folder, home, own), folder).toHaveProperty("path");
    symlinkSync(
      data,
      join(local, "com.xiongbao.device"),
      WINDOWS ? "junction" : "dir",
    );
    for (const folder of folders) {
      expect(folderToAdd(folder, home, own), folder).toHaveProperty("refusal");
      // Added before the move.
      const use = { root: "r", path: "a" };
      expect(
        rootRefusal("files.read", use, () => folder, home, own),
      ).toBeString();
    }
  });

  test("is not a whole disk", () => {
    expect(refusal(parse(scratch).root)).toBeString();
  });

  test("is not a name Windows reads in two ways", () => {
    for (const folder of [
      "C:\\Users\\x\\AppData.",
      "C:\\Users\\x\\AppData.\\Roaming",
      "C:\\Users\\x\\AppData \\Roaming",
      "C:/Users/x/AppData./Roaming",
      "C:\\Users\\x\\AppData::$INDEX_ALLOCATION",
      "C:\\Users\\x\\AppData...",
    ])
      expect(refusal(folder), folder).toBeString();
    // On Windows by the disk's own answer too: a short name, another case, a substituted drive.
    if (WINDOWS) {
      expect(refusal(installed.toUpperCase())).toBeString();
      expect(refusal(`${work}\\.\\sub\\..`)).toBeNull();
      for (const spelled of [`${roaming}.`, `${roaming}::$INDEX_ALLOCATION`])
        expect(refusal(spelled), spelled).toBeString();
    }
  });

  test("is refused here when this list does not have it", () => {
    const none = () => undefined;
    for (const action of ["files.read", "files.write", "files.list"])
      for (const root of ["fld_of_another_account", "", 7, ["x"]])
        expect(
          rootRefusal(action, { root, path: "a.txt" }, none, home, [roaming]),
          `${action} ${JSON.stringify(root)}`,
        ).toBe(NO_FOLDER);
    // Without one it is the trial's own workspace that is meant.
    expect(
      rootRefusal("files.read", { path: "a.txt" }, none, home, [roaming]),
    ).toBeNull();
  });

  test("is looked at again on every use, and so is what is asked for in it", () => {
    const disk = join(scratch, "Data");
    const deep = join(disk, "软件", "办公");
    const app = join(deep, "熊宝");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(disk, "a.txt"), "a");
    expect(refusal(disk)).toBeNull();
    const links = join(scratch, "Links");
    mkdirSync(links);
    const moved = join(links, "moved");
    symlinkSync(work, moved, WINDOWS ? "junction" : "dir");
    const folders: Record<string, string> = { disk, moved };
    const use = (payload: unknown, action = "files.write") =>
      rootRefusal(action, payload, (ref) => folders[ref], home, [roaming]);
    const inApp = join("软件", "办公", "熊宝", "xiongbao-device.exe");
    expect(use({ root: "disk", path: inApp })).toBeNull();
    expect(use({ root: "moved", path: "sub" })).toBeNull();
    for (const action of ["files.list", "files.glob"])
      expect(use({ root: "disk" }, action), action).toBeNull();
    // A link into the app's folder, to a name that is not there: what is written to it lands there.
    symlinkSync(
      join(app, "new"),
      join(disk, "new"),
      WINDOWS ? "junction" : "dir",
    );

    // Installed after the folder was added, and a link that leads somewhere else since.
    writeFileSync(join(app, `xiongbao-device${WINDOWS ? ".exe" : ""}`), "");
    rmSync(moved);
    symlinkSync(installed, moved, WINDOWS ? "junction" : "dir");
    expect(use({ root: "disk", path: "a.txt" })).toBeNull();
    for (const path of [
      inApp,
      join("软件", "办公", "熊宝"),
      join("软件", "办公", "熊宝", "new", "file.txt"),
      "new",
      join("new", "file.txt"),
      [inApp],
      { toString: "x" },
      // The runner takes these for the same file: spaces around it, and what Windows leaves out of a name.
      ` ${inApp}\t`,
      join("软件.", "办公", "熊宝", "xiongbao-device.exe"),
      `${inApp}::$DATA`,
      `${inApp}.`,
    ])
      expect(use({ root: "disk", path }), JSON.stringify(path)).toBeString();
    for (const path of ["sub/../a.txt", "..", "..\\a.txt", installed])
      expect(use({ root: "disk", path }), path).toContain("相对路径");
    for (const path of ["./a.txt", ".", "", ".env", "v1.2/a b.txt"])
      expect(use({ root: "disk", path }), path).toBeNull();
    // These two go through all there is below, so what is above the app is refused as well.
    for (const action of ["files.list", "files.glob"]) {
      for (const path of [undefined, ".", "软件", join("软件", "办公", "熊宝")])
        expect(use({ root: "disk", path }, action), path).toBeString();
      mkdirSync(join(disk, "别的"), { recursive: true });
      expect(use({ root: "disk", path: "别的" }, action)).toBeNull();
    }
    expect(use({ root: "moved", path: "sub" })).toBeString();
    // The trial's own workspace: the runner's to answer.
    for (const payload of [{ path: "a" }, null, undefined])
      expect(use(payload)).toBeNull();
  });

  test("is not a share, which can be this computer's own disk under another name", () => {
    expect(refusal("\\\\localhost\\C$\\Users\\x\\AppData")).toBeString();
    expect(refusal("//localhost/C$/Users/x")).toBeString();
    expect(refusal("\\\\?\\C:\\Users\\x\\AppData")).toBeString();
  });

  test("is a full path, of something that is there", () => {
    for (const folder of ["", "relative", join(scratch, "missing")])
      expect(refusal(folder), folder).toBeString();
  });

  test("the account's application data is found by variable and by the user's folder", () => {
    expect(
      accountFolders(
        { APPDATA: "D:\\Roaming", LOCALAPPDATA: "D:\\Local" },
        "home",
      ),
    ).toEqual([
      "D:\\Roaming",
      "D:\\Local",
      join("D:\\Roaming", "com.xiongbao.device"),
      join("D:\\Local", "com.xiongbao.device"),
      join("home", "AppData"),
    ]);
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

  test("is answered with a refusal when it asks to search files' text, which starts a program", () => {
    expect(
      answers({ type: "action", id: "7", action: "files.grep" }),
    ).toMatchObject([{ id: "7", ok: false, error: NO_SEARCH }]);
  });

  test("is answered with the refusal of what it names", () => {
    const frame = { type: "action", id: "7", action: "files.read" };
    const deny = (_: string, payload: unknown) =>
      JSON.stringify(payload) === '{"root":"r"}' ? "不行" : null;
    expect(
      refusalOf(JSON.stringify({ ...frame, payload: { root: "r" } }), deny),
    ).toEqual([{ type: "result", id: "7", ok: false, error: "不行" }]);
    expect(refusalOf(JSON.stringify(frame), deny)).toBeNull();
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
