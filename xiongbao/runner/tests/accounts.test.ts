/**
 * How one account's things are put away and brought out (`src/accounts.ts`), where a real switch is
 * hard to stop: a process that ends in the middle, a file that is in use, a clock that was changed.
 * `account-switch.test.ts` has the runner itself do it.
 */
import { afterAll, expect, setSystemTime, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as accounts from "../src/accounts";
import {
  ACCOUNT_FILE,
  ACCOUNTS_DIR,
  AccountsError,
  FilesInUse,
  NoteUnreadable,
  StillRunning,
} from "../src/accounts";
import { createAppRegistry } from "../src/apps";
import { createCommandGroups } from "../src/commands";
import { profilesOf } from "../src/index";
import { createActionJournal } from "../src/journal";
import type { StillHere } from "../src/leftovers";
import { createRootRegistry } from "../src/roots";
import { removeScratch } from "./fixtures/scratch";

/** Nothing runs in these folders. What does is looked for in `account-switch.test.ts`. */
const createAccounts: typeof accounts.createAccounts = (places, deps) =>
  accounts.createAccounts(places, { clearLeftovers: () => null, ...deps });

const scratch = mkdtempSync(join(tmpdir(), "accounts-"));
afterAll(() => removeScratch(scratch));

const SERVER = "https://bot.example.com";

function machine() {
  const base = mkdtempSync(join(scratch, "pc-"));
  const dataDir = join(base, "data");
  mkdirSync(dataDir);
  const places = {
    dataDir,
    stateFile: join(dataDir, "runner-state.json"),
    journalFile: join(dataDir, "runner-state.json.actions.sqlite"),
    workspaceDir: join(dataDir, "runner-workspace"),
    profileRoot: join(dataDir, "runner-browser-profiles"),
  };
  /** The token as the runner writes it down: over the one before, in place. */
  const written = (token: string) =>
    writeFileSync(
      places.stateFile,
      JSON.stringify({ deviceId: "pc", token, server: SERVER }),
    );
  const credentials = (token: string) => ({
    deviceId: "pc",
    token,
    server: SERVER,
  });
  const accounts = createAccounts(places);
  const connect = (
    token: string,
    account?: string,
    using = accounts,
    server = SERVER,
  ) =>
    using.exclusive(() => {
      const next = using.connect({ token, server, account });
      written(token);
      return next;
    });
  const settle = (token: string | null, using = accounts) =>
    using.exclusive(() =>
      using.settle(token === null ? null : credentials(token)),
    );
  /** One thing of each kind, so what is missing later is seen by its kind. */
  const fill = (who: string) => {
    for (const path of [
      join(places.workspaceDir, "file.txt"),
      join(dataDir, "runner-projects", "clone", "file.txt"),
      join(places.profileRoot, "bot", "Cookies"),
      join(dataDir, "acp-adapters", "bunfig.toml"),
    ]) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, who);
    }
    const folder = join(base, `folder-${who}`);
    mkdirSync(folder, { recursive: true });
    createRootRegistry({ dataDir }).add(who, folder);
    createAppRegistry({ dataDir }).add({
      kind: "http",
      name: who,
      url: "http://127.0.0.1:9/mcp",
    });
  };
  const read = (path: string) =>
    existsSync(path) ? readFileSync(path, "utf8") : "";
  /** Whose thing of each kind lies open now. */
  const open = () => ({
    workspace: read(join(places.workspaceDir, "file.txt")),
    projects: read(join(dataDir, "runner-projects", "clone", "file.txt")),
    profiles: read(join(places.profileRoot, "bot", "Cookies")),
    adapters: read(join(dataDir, "acp-adapters", "bunfig.toml")),
    folders: createRootRegistry({ dataDir })
      .list()
      .map((root) => root.name)
      .join(),
    apps: createAppRegistry({ dataDir })
      .list()
      .map((app) => app.name)
      .join(),
  });
  return {
    base,
    dataDir,
    places,
    accounts,
    connect,
    settle,
    fill,
    open,
    written,
  };
}
/** What {@link machine}'s `fill` leaves, as the person is told of it. */
const EVERYTHING = { folders: 1, apps: 1, files: true };
const allOf = (who: string) => ({
  workspace: who,
  projects: who,
  profiles: who,
  adapters: who,
  folders: who,
  apps: who,
});

/** A computer 甲 used, then 乙; connected to 乙 now. */
function shared() {
  const pc = machine();
  pc.connect("token-jia", "jia");
  pc.fill("甲");
  pc.connect("token-yi", "yi");
  pc.fill("乙");
  return pc;
}

test("everything of the one is put away and everything of the other comes out", () => {
  const pc = shared();
  expect(pc.open()).toEqual(allOf("乙"));
  pc.connect("token-jia-2", "jia");
  expect(pc.open()).toEqual(allOf("甲"));
  pc.connect("token-yi-2", "yi");
  expect(pc.open()).toEqual(allOf("乙"));
  const next = pc.connect("token-bing", "bing");
  expect(pc.open()).toEqual(allOf(""));
  // Known to be another account's: how much it was is that one's to know.
  expect(next.held).toBeUndefined();
});

test("browser profiles kept in another place: each account has its own folder there", () => {
  const pc = machine();
  const paths = { ...pc.places, explicitDataDir: true };
  // The usual place is moved with the rest.
  expect(profilesOf(paths, pc.places.profileRoot, "a")).toBe(
    pc.places.profileRoot,
  );
  for (const asked of [join(pc.base, "elsewhere"), join(pc.dataDir, "own")]) {
    expect(profilesOf(paths, asked, "a")).toBe(join(asked, "a"));
    expect(profilesOf(paths, asked, "b")).toBe(join(asked, "b"));
  }
});

test("the same name of an account on another server is another account", () => {
  const pc = machine();
  pc.connect("a", "same");
  pc.fill("甲");
  pc.connect("b", "same", pc.accounts, "https://other.example.com");
  expect(pc.open()).toEqual(allOf(""));
  // One server, however its address is written.
  pc.connect("c", "same", pc.accounts, "HTTPS://Bot.Example.com:443/");
  expect(pc.open()).toEqual(allOf("甲"));
});

test("a server that moved to another address: its account starts empty, and is told so until it chose again", () => {
  const pc = machine();
  pc.connect("a", "jia");
  pc.fill("甲");
  const moved = "https://new.example.com";
  const next = pc.connect("b", "jia", pc.accounts, moved);
  expect(pc.open()).toEqual(allOf(""));
  expect(next.held).toEqual(EVERYTHING);
  // Another account there is told nothing of it.
  expect(pc.connect("c", "yi", pc.accounts, moved).held).toBeUndefined();
  const { id } = pc.connect("d", "jia", pc.accounts, moved);
  pc.accounts.choseAgain(id, "folders");
  pc.accounts.choseAgain(id, "apps");
  expect(pc.connect("e", "jia", pc.accounts, moved).held).toBeUndefined();
  // Back at the address of before, everything is there and nothing is missing.
  expect(pc.connect("f", "jia").held).toBeUndefined();
  expect(pc.open()).toEqual(allOf("甲"));
});

test("a process that ends at any point of a switch: whoever the token is for gets all of theirs and nothing else", () => {
  let steps = 0;
  for (let last = 0; ; last += 1) {
    const pc = shared();
    steps = 0;
    const cut = createAccounts(pc.places, {
      // After this many moves nothing moves any more, not even back: the process is gone.
      rename: (from, to) => {
        if (steps >= last) throw new Error("ended here");
        steps += 1;
        renameSync(from, to);
      },
    });
    let ended = false;
    try {
      cut.exclusive(() =>
        cut.connect({ token: "token-jia-2", server: SERVER, account: "jia" }),
      );
    } catch {
      ended = true;
    }
    // The token on disk is still 乙's.
    pc.settle("token-yi");
    expect(pc.open(), `after ${last} moves`).toEqual(allOf("乙"));
    // And 甲 can still be connected, with everything there.
    pc.connect("token-jia-3", "jia");
    expect(pc.open(), `after ${last} moves`).toEqual(allOf("甲"));
    if (!ended) break;
  }
  // Both sides' six kinds and their two notes, and the note that is written ahead of it all.
  expect(steps).toBe(15);
});

test("a file in use: the switch does not happen, nothing has moved, and it works once the file is free", () => {
  const pc = shared();
  const busy = createAccounts(pc.places, {
    patienceMs: 0,
    rename: (from, to) => {
      if (String(from).endsWith("runner-roots.json"))
        throw Object.assign(new Error("in use"), { code: "EBUSY" });
      renameSync(from, to);
    },
  });
  expect(() => pc.connect("token-jia-2", "jia", busy)).toThrow("正在使用");
  expect(pc.open()).toEqual(allOf("乙"));
  expect(pc.settle("token-yi")).not.toBeNull();
  pc.connect("token-jia-2", "jia");
  expect(pc.open()).toEqual(allOf("甲"));
});

test("a switch that cannot be done is taken back whole, also when a file is in use on the way back", () => {
  const pc = shared();
  const boxes = readdirSync(join(pc.dataDir, ACCOUNTS_DIR));
  const jia =
    boxes.find((box) =>
      existsSync(join(pc.dataDir, ACCOUNTS_DIR, box, ACCOUNT_FILE)),
    ) ?? "";
  let failed = false;
  let refusals = 2;
  const busy = createAccounts(pc.places, {
    patienceMs: 1_000,
    rename: (from, to) => {
      // 甲's list cannot be brought out; by then 乙's things are away and some of 甲's are here.
      if (String(from).endsWith(join(jia, "runner-roots.json"))) {
        failed = true;
        throw Object.assign(new Error("in use"), { code: "EBUSY" });
      }
      // And one of them is looked at by a scanner when it is to go back.
      if (failed && String(to).endsWith("acp-adapters") && refusals-- > 0)
        throw Object.assign(new Error("in use"), { code: "EPERM" });
      renameSync(from, to);
    },
  });
  expect(() => pc.connect("token-jia-2", "jia", busy)).toThrow(FilesInUse);
  expect(refusals).toBeLessThan(0);
  // Before anything is put right by a next start.
  expect(pc.open()).toEqual(allOf("乙"));
});

test("asked beforehand whether a switch can be done: moves nothing, and says so when it cannot", () => {
  const pc = shared();
  pc.accounts.exclusive(() => pc.accounts.rehearse());
  expect(pc.open()).toEqual(allOf("乙"));
  expect(pc.settle("token-yi")).not.toBeNull();
  const busy = createAccounts(pc.places, {
    patienceMs: 0,
    rename: (from, to) => {
      if (String(from).endsWith("runner-workspace"))
        throw Object.assign(new Error("in use"), { code: "EBUSY" });
      renameSync(from, to);
    },
  });
  expect(() => busy.exclusive(() => busy.rehearse())).toThrow(FilesInUse);
  expect(pc.open()).toEqual(allOf("乙"));
  // Also of a computer nobody is known to own, which leaves no box behind.
  const old = machine();
  old.fill("甲");
  old.accounts.exclusive(() => old.accounts.rehearse());
  expect(old.open()).toEqual(allOf("甲"));
  expect(readdirSync(join(old.dataDir, ACCOUNTS_DIR)).sort()).toEqual([
    "lock.sqlite",
    "serving.sqlite",
  ]);
});

test("a note that is there and cannot be read: nothing is moved, and nothing is served", () => {
  const pc = shared();
  const { id } = pc.settle("token-yi") ?? { id: "" };
  const blind = createAccounts(pc.places, {
    patienceMs: 0,
    read: () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    },
  });
  expect(() => pc.connect("token-jia-2", "jia", blind)).toThrow("读不出");
  expect(() =>
    blind.exclusive(() =>
      blind.settle({ deviceId: "pc", token: "token-yi", server: SERVER }),
    ),
  ).toThrow("读不出");
  expect(blind.hold(id).mine()).toBe(false);
  expect(pc.open()).toEqual(allOf("乙"));
  expect(pc.accounts.hold(id).mine()).toBe(true);
});

test("a file in use for a moment is waited for", () => {
  const pc = shared();
  let refusals = 2;
  const patient = createAccounts(pc.places, {
    patienceMs: 5_000,
    rename: (from, to) => {
      if (refusals-- > 0)
        throw Object.assign(new Error("in use"), { code: "EPERM" });
      renameSync(from, to);
    },
  });
  pc.connect("token-jia-2", "jia", patient);
  expect(pc.open()).toEqual(allOf("甲"));
});

test("what still serves the account before reads nothing and changes nothing once the computer moved", () => {
  const pc = machine();
  const jia = pc.connect("token-jia", "jia");
  pc.fill("甲");
  const account = pc.accounts.hold(jia.id);
  const roots = createRootRegistry({ dataDir: pc.dataDir, account });
  const apps = createAppRegistry({ dataDir: pc.dataDir, account });
  expect(roots.reported()).toHaveLength(1);
  pc.connect("token-yi", "yi");
  pc.fill("乙");
  expect(account.mine()).toBe(false);
  expect(roots.reported()).toEqual([]);
  expect(apps.reported()).toEqual([]);
  const theirs = createRootRegistry({ dataDir: pc.dataDir }).list();
  expect(() => roots.open(theirs[0]?.ref ?? "")).toThrow();
  expect(() => roots.registerClone(roots.mintCloneRef(), "x")).toThrow(
    "刚刚换了账号",
  );
  expect(() => roots.remove("乙")).toThrow("刚刚换了账号");
  expect(() => apps.remove("乙")).toThrow("刚刚换了账号");
  expect(pc.open()).toEqual(allOf("乙"));
});

test("the server's word on whose computer it is: taken once, and never against what is known", () => {
  const pc = machine();
  const first = pc.connect("t", undefined);
  expect(pc.accounts.named(first.id, "jia")).toBe(true);
  expect(pc.accounts.named(first.id, "jia")).toBe(true);
  expect(pc.accounts.named(first.id, "yi")).toBe(false);
  pc.fill("甲");
  pc.connect("t2", "jia");
  expect(pc.open()).toEqual(allOf("甲"));
});

test("a note nobody can read makes everything here nobody's, and nothing is deleted", async () => {
  const pc = shared();
  writeFileSync(join(pc.dataDir, ACCOUNT_FILE), "{");
  utimesSync(pc.places.stateFile, new Date(), new Date(Date.now() + 5_000));
  // Before the server says who this is, 甲's box may be this one's as well.
  const next = pc.settle("token-yi");
  expect(next?.held).toEqual({ folders: 2, apps: 2, files: true });
  pc.accounts.named(next?.id ?? "", "yi");
  expect(pc.settle("token-yi")?.held).toEqual(EVERYTHING);
  expect(pc.open()).toEqual(allOf(""));
  const boxes = readdirSync(join(pc.dataDir, ACCOUNTS_DIR));
  expect(boxes.filter((box) => box.startsWith("held-"))).toHaveLength(1);
  // The other account's box is untouched.
  pc.connect("token-jia-2", "jia");
  expect(pc.open()).toEqual(allOf("甲"));
});

/** The version before, paired a while ago: what it holds was made after its token, not with it. */
async function before(token = "old") {
  const pc = machine();
  pc.written(token);
  await Bun.sleep(1_100);
  return pc;
}

test("a computer from the version before that was only ever paired once keeps everything", async () => {
  const once = await before();
  once.fill("甲");
  const journal = createActionJournal(once.places.journalFile);
  const action = { action: "exec", payload: { command: "x" } };
  await journal.execute("s", "k", action, async () => ({
    ok: true,
    output: "done",
  }));
  journal.close();
  const account = once.settle("old");
  expect(once.open()).toEqual(allOf("甲"));
  expect(account?.held).toBeUndefined();
  // What had finished is still answered to its account, and to no other.
  const again = createActionJournal(once.places.journalFile, account?.id);
  const never = async () => {
    throw new Error("ran again");
  };
  expect(await again.execute("s", "k", action, never)).toEqual({
    ok: true,
    output: "done",
  });
  again.close();
  const other = createActionJournal(once.places.journalFile, "another");
  expect(await other.execute("s", "k", action, never)).toMatchObject({
    ok: false,
    outcomeUnknown: true,
  });
  other.close();
});

test.skipIf(process.platform === "win32")(
  "a link in the work folder says when it was made, not what it leads to",
  async () => {
    const pc = await before();
    pc.fill("甲");
    symlinkSync("latest", join(pc.places.workspaceDir, "latest"));
    symlinkSync(import.meta.path, join(pc.places.workspaceDir, "older"));
    expect(pc.settle("old")?.held).toBeUndefined();
    expect(pc.open()).toEqual(allOf("甲"));
  },
);

test("a folder here that this person may not look into keeps nobody out", async () => {
  const pc = await before();
  pc.fill("甲");
  const locked = join(pc.dataDir, "lost+found");
  mkdirSync(locked);
  chmodSync(locked, 0);
  try {
    await pc.accounts.takeOver(true);
    expect(pc.settle("old")?.held).toBeUndefined();
    pc.connect("token-yi", "yi");
    expect(pc.open()).toEqual(allOf(""));
  } finally {
    chmodSync(locked, 0o700);
  }
});

test("a token kept in another folder: nobody can tell how many were used here, so everything is put aside", async () => {
  const pc = await before();
  pc.fill("甲");
  const stateFile = join(pc.base, "state.json");
  renameSync(pc.places.stateFile, stateFile);
  const accounts = createAccounts({ ...pc.places, stateFile });
  expect(pc.settle("old", accounts)?.held).toEqual(EVERYTHING);
  expect(pc.open()).toEqual(allOf(""));
});

test("any sign that it was paired more than once, or that the files come from elsewhere: everything is put aside", async () => {
  // Older than the token, see below.
  const replaced = machine();
  replaced.fill("甲");
  const [twice, second, deeper] = await Promise.all([
    before(),
    before(),
    before(),
  ]);

  // Paired again later: written over, so it is younger than its file. Also a folder added since then
  // is put aside: only the clock says when that was.
  const { birthtimeMs } = statSync(twice.places.stateFile);
  const paired = new Date(birthtimeMs + 500_000);
  utimesSync(twice.places.stateFile, paired, paired);
  twice.fill("甲");

  // Something here is older than the token: the token's file is not the first one there was.
  replaced.written("old");

  // Another token was used here, kept under another name (`--state`), also in a folder of its own.
  second.fill("甲");
  writeFileSync(join(second.dataDir, "other.json.actions.sqlite"), "");
  deeper.fill("甲");
  mkdirSync(join(deeper.dataDir, "states"));
  writeFileSync(join(deeper.dataDir, "states", "yi.json.actions.sqlite"), "");

  // Everything was made in one moment: a copy, which says nothing about when any of it was made.
  const copied = machine();
  copied.written("old");
  copied.fill("甲");

  for (const [name, pc] of Object.entries({
    twice,
    replaced,
    second,
    deeper,
    copied,
  })) {
    expect(pc.settle("old")?.held, name).toEqual(EVERYTHING);
    expect(pc.open(), name).toEqual(allOf(""));
  }
});

test("what cannot be looked at for a moment does not decide whose it is", async () => {
  const pc = await before();
  pc.fill("甲");
  // The data directory of another runner, which happens to lie in this one.
  mkdirSync(join(pc.dataDir, "other", "runner-workspace"), { recursive: true });
  writeFileSync(
    join(pc.dataDir, "other", "runner-state.json.actions.sqlite"),
    "",
  );
  const blind = createAccounts(pc.places, {
    patienceMs: 0,
    read: (file) => {
      if (file.endsWith("runner-roots.json"))
        throw Object.assign(new Error("in use"), { code: "EBUSY" });
      return readFileSync(file, "utf8");
    },
  });
  expect(() =>
    blind.exclusive(() =>
      blind.settle({ deviceId: "pc", token: "old", server: SERVER }),
    ),
  ).toThrow("读不出");
  expect(pc.open()).toEqual(allOf("甲"));
  expect(pc.settle("old")?.held).toBeUndefined();
  expect(pc.open()).toEqual(allOf("甲"));
});

test("what is told to be put aside counts clones and browser sign-ins too", async () => {
  for (const kind of ["runner-projects", "runner-browser-profiles"]) {
    const pc = machine();
    mkdirSync(join(pc.dataDir, kind, "one"), { recursive: true });
    await Bun.sleep(1_100);
    pc.written("old");
    expect(pc.settle("old")?.held, kind).toEqual({
      folders: 0,
      apps: 0,
      files: true,
    });
  }
}, 10_000);

test("putting aside what an older version left, cut off at any point: nothing comes back, and the person is still told", () => {
  for (let last = 0; ; last += 1) {
    const pc = machine();
    pc.written("old");
    pc.fill("甲");
    let steps = 0;
    const cut = createAccounts(pc.places, {
      rename: (from, to) => {
        if (steps >= last) throw new Error("ended here");
        steps += 1;
        renameSync(from, to);
      },
    });
    let ended = false;
    try {
      cut.exclusive(() =>
        cut.settle({ deviceId: "pc", token: "old", server: SERVER }),
      );
    } catch {
      ended = true;
    }
    expect(pc.settle("old")?.held, `after ${last} moves`).toEqual(EVERYTHING);
    expect(pc.open(), `after ${last} moves`).toEqual(allOf(""));
    if (!ended) break;
  }
});

test("the version before paired another account, and the update is cut off at any point: neither is given anything", () => {
  for (let last = 0; ; last += 1) {
    const pc = machine();
    pc.connect("token-jia", "jia");
    // The version before leaves 甲's note as it is.
    pc.written("token-yi");
    pc.fill("乙");
    let steps = 0;
    const cut = createAccounts(pc.places, {
      rename: (from, to) => {
        if (steps >= last) throw new Error("ended here");
        steps += 1;
        renameSync(from, to);
      },
    });
    let ended = false;
    try {
      cut.exclusive(() =>
        cut.settle({ deviceId: "pc", token: "token-yi", server: SERVER }),
      );
    } catch {
      ended = true;
    }
    expect(pc.settle("token-yi")?.held, `after ${last}`).toEqual(EVERYTHING);
    pc.connect("token-jia-2", "jia");
    expect(pc.open(), `after ${last} moves`).toEqual(allOf(""));
    if (!ended) break;
  }
});

test("the same with the power gone at any point: what 乙 added under the version before never becomes 甲's", () => {
  for (let last = 0; ; last += 1) {
    const pc = machine();
    pc.connect("token-jia", "jia");
    pc.written("token-yi");
    pc.fill("乙");
    // What is on the disk at that moment: nothing is tidied up after it, as it is after a move that fails.
    const then = join(pc.base, "then");
    let steps = 0;
    const cut = createAccounts(pc.places, {
      rename: (from, to) => {
        if (steps === last) cpSync(pc.dataDir, then, { recursive: true });
        steps += 1;
        renameSync(from, to);
      },
    });
    pc.settle("token-yi", cut);
    if (!existsSync(then)) break;
    rmSync(pc.dataDir, { recursive: true });
    renameSync(then, pc.dataDir);
    expect(pc.settle("token-yi")?.held, `after ${last}`).toEqual(EVERYTHING);
    expect(pc.open(), `after ${last}`).toEqual(allOf(""));
    // Neither by 甲's own token, nor when 甲 is connected again.
    pc.settle("token-jia");
    expect(pc.open(), `after ${last}`).toEqual(allOf(""));
    pc.connect("token-jia-2", "jia");
    expect(pc.open(), `after ${last}`).toEqual(allOf(""));
  }
});

test("put away without anybody knowing whose it was: the next account is told how much, and never what", () => {
  // Connected through a server that does not say whose computer it is.
  const pc = machine();
  pc.connect("token-1", undefined);
  pc.fill("甲");
  expect(pc.connect("token-2", "jia").held).toEqual(EVERYTHING);
  expect(pc.open()).toEqual(allOf(""));
  // The token of before still opens it: nothing was lost.
  pc.settle("token-1");
  expect(pc.open()).toEqual(allOf("甲"));

  // Nor by a server that still does not say, however often it is connected again.
  const old = machine();
  old.connect("token-1", "jia");
  old.fill("甲");
  expect(old.connect("token-2", undefined).held).toEqual(EVERYTHING);
  expect(old.connect("token-3", undefined).held).toEqual(EVERYTHING);
});

test("everybody whose it may have been is told, until each has chosen again", () => {
  const pc = machine();
  pc.written("old");
  pc.fill("甲");
  expect(pc.settle("old")?.held).toEqual(EVERYTHING);
  const yi = pc.connect("token-yi", "yi");
  expect(yi.held).toEqual(EVERYTHING);
  pc.accounts.choseAgain(yi.id, "folders");
  pc.accounts.choseAgain(yi.id, "apps");
  expect(pc.connect("token-yi-2", "yi").held).toBeUndefined();
  expect(pc.connect("token-jia", "jia").held).toEqual(EVERYTHING);
});

test("asking beforehand is cut off where nobody is known to own anything: the next account is still told", () => {
  for (let last = 0; ; last += 1) {
    const pc = machine();
    pc.fill("甲");
    let steps = 0;
    const cut = createAccounts(pc.places, {
      rename: (from, to) => {
        if (steps >= last) throw new Error("ended here");
        steps += 1;
        renameSync(from, to);
      },
    });
    let ended = false;
    try {
      cut.exclusive(() => cut.rehearse());
    } catch {
      ended = true;
    }
    const next = pc.connect("token-jia", "jia");
    expect(next.held, `after ${last} moves`).toEqual(EVERYTHING);
    expect(pc.open(), `after ${last} moves`).toEqual(allOf(""));
    if (!ended) break;
  }
});

test("a server that did not name the account for a while: once it does, the account has its things again", async () => {
  const pc = shared();
  // The server of before is back, and 乙 connects again there; then the new one says who it is.
  const between = pc.connect("token-yi-2", undefined);
  expect(pc.open()).toEqual(allOf(""));
  expect(pc.accounts.named(between.id, "yi")).toBe(true);
  // Not while a runner serves what lies here: only when one starts.
  expect(pc.settle("token-yi-2")?.held).toEqual(EVERYTHING);
  await pc.accounts.takeOver();
  expect(pc.settle("token-yi-2")?.held).toBeUndefined();
  expect(pc.open()).toEqual(allOf("乙"));
});

test("a server that did not name the account for a while: what was chosen again in between is not replaced", async () => {
  const pc = shared();
  const between = pc.connect("token-yi-2", undefined);
  pc.fill("新");
  pc.accounts.choseAgain(between.id, "folders");
  pc.accounts.named(between.id, "yi");
  await pc.accounts.takeOver();
  pc.settle("token-yi-2");
  expect(pc.open()).toEqual(allOf("新"));
  // Nor once all of that was taken back.
  createRootRegistry({ dataDir: pc.dataDir }).remove("新");
  createAppRegistry({ dataDir: pc.dataDir }).remove("新");
  for (const folder of ["runner-workspace", "runner-projects"])
    rmSync(join(pc.dataDir, folder), { recursive: true });
  rmSync(pc.places.profileRoot, { recursive: true });
  pc.settle("token-yi-2");
  expect(pc.open().folders).toBe("");
  // Nor by way of somebody else.
  pc.connect("token-jia-2", "jia");
  pc.connect("token-yi-3", "yi");
  expect(pc.open().folders).toBe("");
});

test("which of an account's things are the latest does not hang on the clock of the computer", () => {
  const day = 24 * 60 * 60 * 1000;
  // It stands still, or was set back, between one connection and the next.
  for (const step of [0, -day])
    try {
      let now = Date.now();
      const tick = () => {
        now += step;
        setSystemTime(new Date(now));
      };
      tick();
      const pc = shared();
      tick();
      const between = pc.connect("token-yi-2", undefined);
      pc.fill("新");
      pc.accounts.choseAgain(between.id, "folders");
      pc.accounts.named(between.id, "yi");
      createRootRegistry({ dataDir: pc.dataDir }).remove("新");
      tick();
      pc.connect("token-jia-2", "jia");
      tick();
      pc.connect("token-yi-3", "yi");
      // What 乙 had long ago was replaced since, and that was taken back.
      expect(pc.open().folders, String(step)).toBe("");
      expect(pc.open().apps, String(step)).toBe("新");
    } finally {
      setSystemTime();
    }
});

test("a server that did not name the account twice: what was chosen again after the first time stays replaced", async () => {
  // By way of somebody else, or on the next start.
  for (const way of ["connected", "started"]) {
    const pc = shared();
    const first = pc.connect("token-yi-2", undefined);
    pc.fill("新");
    pc.accounts.choseAgain(first.id, "folders");
    pc.accounts.named(first.id, "yi");
    // Taken back, all of it.
    createRootRegistry({ dataDir: pc.dataDir }).remove("新");
    createAppRegistry({ dataDir: pc.dataDir }).remove("新");
    for (const folder of ["runner-workspace", "runner-projects"])
      rmSync(join(pc.dataDir, folder), { recursive: true });
    rmSync(pc.places.profileRoot, { recursive: true });
    const second = pc.connect("token-yi-3", undefined);
    pc.accounts.named(second.id, "yi");
    if (way === "connected") {
      pc.connect("token-jia-2", "jia");
      pc.connect("token-yi-4", "yi");
    } else {
      await pc.accounts.takeOver();
      pc.settle("token-yi-3");
    }
    expect(pc.open().folders, way).toBe("");
  }
});

test("a server that did not name the account for a while: what could not be brought back is not the latest for having been tried", async () => {
  // On the next start, or when it is connected again; and what was chosen instead is kept or taken back.
  for (const way of ["started", "connected"])
    for (const kept of [true, false]) {
      const pc = shared();
      const between = pc.connect("token-yi-2", undefined);
      pc.accounts.named(between.id, "yi");
      let inUse = true;
      const runner = createAccounts(pc.places, {
        patienceMs: 0,
        rename: (from, to) => {
          if (inUse && String(from).endsWith("runner-roots.json"))
            throw Object.assign(new Error("in use"), { code: "EBUSY" });
          renameSync(from, to);
        },
      });
      await runner.takeOver();
      if (way === "started")
        expect(() => pc.settle("token-yi-2", runner)).toThrow(FilesInUse);
      else pc.connect("token-yi-3", "yi", runner);
      expect(pc.open()).toEqual(allOf(""));
      inUse = false;

      pc.fill("新");
      pc.accounts.choseAgain(between.id, "folders");
      pc.accounts.choseAgain(between.id, "apps");
      if (!kept) {
        createRootRegistry({ dataDir: pc.dataDir }).remove("新");
        createAppRegistry({ dataDir: pc.dataDir }).remove("新");
      }
      pc.connect("token-jia-2", "jia", runner);
      pc.connect("token-yi-4", "yi", runner);
      expect(pc.open().folders, `${way} ${kept}`).toBe(kept ? "新" : "");
      expect(pc.open().apps, `${way} ${kept}`).toBe(kept ? "新" : "");
    }
});

test("a connection that is cut off does not make what was replaced the latest", () => {
  for (const kept of [true, false]) {
    const pc = shared();
    const between = pc.connect("token-yi-2", undefined);
    pc.fill("新");
    pc.accounts.choseAgain(between.id, "folders");
    // Named this time, so it goes for the box from before; and ends on the way, with no token written.
    let moves = 0;
    const gone = createAccounts(pc.places, {
      rename: (from, to) => {
        moves += 1;
        if (moves > 9) throw new Error("ended here");
        renameSync(from, to);
      },
    });
    expect(() => pc.connect("token-yi-3", "yi", gone)).toThrow();
    pc.settle("token-yi-2");
    expect(pc.open()).toEqual(allOf("新"));
    pc.accounts.named(between.id, "yi");
    if (!kept) {
      createRootRegistry({ dataDir: pc.dataDir }).remove("新");
      createAppRegistry({ dataDir: pc.dataDir }).remove("新");
      for (const folder of ["runner-workspace", "runner-projects"])
        rmSync(join(pc.dataDir, folder), { recursive: true });
      rmSync(pc.places.profileRoot, { recursive: true });
    }
    pc.connect("token-jia-2", "jia");
    pc.connect("token-yi-4", "yi");
    expect(pc.open().folders, String(kept)).toBe(kept ? "新" : "");
  }
});

test("what was replaced and is then worked in again, by the token it was left with, is not passed over later", () => {
  // Two files with a token (`--state`), one account, and a server that did not name it for a while.
  for (const kept of [true, false]) {
    const pc = shared();
    const between = pc.connect("token-yi-b", undefined);
    pc.fill("新");
    pc.accounts.choseAgain(between.id, "folders");
    pc.accounts.choseAgain(between.id, "apps");
    pc.accounts.named(between.id, "yi");
    if (!kept) {
      createRootRegistry({ dataDir: pc.dataDir }).remove("新");
      createAppRegistry({ dataDir: pc.dataDir }).remove("新");
      for (const folder of ["runner-workspace", "runner-projects"])
        rmSync(join(pc.dataDir, folder), { recursive: true });
      rmSync(pc.places.profileRoot, { recursive: true });
    }
    pc.settle("token-yi");
    expect(pc.open()).toEqual(allOf("乙"));
    pc.connect("token-yi-2", "yi");
    pc.connect("token-jia-2", "jia");
    const back = pc.connect("token-yi-3", "yi");
    expect(pc.open(), String(kept)).toEqual(allOf("乙"));
    // And of what lies in the other one it is told.
    expect(back.held, String(kept)).toEqual(
      kept ? { folders: 1, apps: 1, files: true } : undefined,
    );
  }
});

test("the same account starts and connects again whether or not another one's note can be read", async () => {
  const pc = shared();
  const empty = pc.connect("token-bing", "bing");
  let inUse = true;
  const runner = createAccounts(pc.places, {
    patienceMs: 0,
    read: (file) => {
      if (inUse && file.includes(ACCOUNTS_DIR))
        throw Object.assign(new Error("in use"), { code: "EBUSY" });
      return readFileSync(file, "utf8");
    },
  });
  // As the runner does it: first what lies here, by the token it has, and then the new pairing.
  await runner.takeOver(true);
  expect(pc.settle("token-bing", runner)?.id).toBe(empty.id);
  expect(pc.connect("token-bing-2", "bing", runner).id).toBe(empty.id);
  expect(pc.settle("token-bing-2", runner)?.id).toBe(empty.id);
  expect(pc.open()).toEqual(allOf(""));
  // Another one is not connected on a guess, and nothing of anybody's is lost.
  expect(() => pc.connect("token-yi-2", "yi", runner)).toThrow(AccountsError);
  inUse = false;
  pc.connect("token-yi-3", "yi", runner);
  expect(pc.open()).toEqual(allOf("乙"));
});

test("whose code it is could not be found out: that is said before the code is spent", () => {
  const pc = shared();
  const runner = createAccounts(pc.places, {
    patienceMs: 0,
    read: (file) => {
      if (file.includes(ACCOUNTS_DIR))
        throw Object.assign(new Error("in use"), { code: "EBUSY" });
      return readFileSync(file, "utf8");
    },
  });
  let refused: unknown;
  try {
    runner.exclusive(() => runner.rehearse());
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(NoteUnreadable);
  expect((refused as NoteUnreadable).file).toContain(ACCOUNTS_DIR);
  expect(pc.open()).toEqual(allOf("乙"));
});

test("a box whose note is spoilt is nobody's: its account starts empty, and is told how much lies there", () => {
  const pc = shared();
  const boxes = join(pc.dataDir, ACCOUNTS_DIR);
  const [note = ""] = readdirSync(boxes)
    .map((box) => join(boxes, box, ACCOUNT_FILE))
    .filter(existsSync);
  writeFileSync(note, "");
  expect(pc.connect("token-jia-2", "jia").held).toEqual(EVERYTHING);
  expect(pc.open()).toEqual(allOf(""));
});

test("nothing is moved while a program goes on in it, or while nobody can tell", () => {
  const pc = shared();
  const seen: [string[], ReturnType<typeof pc.open>][] = [];
  let still: StillHere | null = null;
  const runner = createAccounts(pc.places, {
    clearLeftovers: (folders) => {
      seen.push([folders, pc.open()]);
      return still;
    },
  });
  pc.connect("token-jia-2", "jia", runner);
  // Asked before the first move, and about whatever one account has.
  expect(seen.map(([, open]) => open)).toEqual([allOf("乙")]);
  expect(seen[0]?.[0]).toEqual(
    expect.arrayContaining([
      pc.places.workspaceDir,
      join(pc.dataDir, "runner-projects"),
      join(pc.dataDir, ACCOUNTS_DIR),
    ]),
  );
  expect(pc.open()).toEqual(allOf("甲"));

  for (const [why, said] of [
    ["will not end", "没停下来的是：tmux（进程号 7）"],
    ["works here", "正在运行的是：tmux（进程号 7）"],
    ["cannot tell", "查不出原来账号的程序是不是都停了"],
  ] as const) {
    still = { why, programs: ["tmux（进程号 7）"] };
    let refused: unknown;
    try {
      // Asked before the code is spent.
      runner.exclusive(() => runner.rehearse());
    } catch (error) {
      refused = error;
    }
    expect(refused, why).toBeInstanceOf(FilesInUse);
    expect((refused as FilesInUse).whole, why).toBe(true);
    expect((refused as FilesInUse).message, why).toContain(said);
    expect(() => pc.connect("token-yi-2", "yi", runner), why).toThrow(
      FilesInUse,
    );
    expect(pc.open(), why).toEqual(allOf("甲"));
  }
  // The same account goes on: nothing has to be moved for it.
  pc.connect("token-jia-3", "jia", runner);
  expect(pc.open()).toEqual(allOf("甲"));
});

test("a server that did not name the account for a while: what is empty never stands in for what the account has", async () => {
  // The order in which a folder lists the boxes is not ours to choose.
  for (let round = 0; round < 12; round++) {
    const pc = shared();
    await pc.accounts.takeOver();
    const between = pc.connect("token-yi-2", undefined);
    pc.accounts.named(between.id, "yi");
    if (round % 3 === 1) {
      pc.settle("token-yi-2");
      expect(pc.open()).toEqual(allOf("乙"));
    }
    if (round % 3) pc.connect("token-jia-2", "jia");
    // Connected again before the next start, or after somebody else was.
    expect(pc.connect("token-yi-3", "yi").held).toBeUndefined();
    expect(pc.open()).toEqual(allOf("乙"));
    expect(pc.settle("token-yi-3")?.held).toBeUndefined();
  }
});

test("nothing changes hands while a runner still works here, whatever its version", async () => {
  const pc = shared();
  // This version: it is asked to end, and waited for.
  const running = createAccounts(pc.places);
  await running.takeOver();
  const next = createAccounts(pc.places, { letGoMs: 300 });
  expect(() => pc.connect("token-jia-2", "jia", next)).toThrow(StillRunning);
  // The window's look while the runner puts things in place: nobody has to be ended for that.
  pc.written("unknown");
  expect(() => next.command(false)).toThrow("请稍等一会儿再试");
  pc.written("token-yi");
  expect(running.askedToLeave()).toBe(false);
  // Caught here: Bun's `rejects` never comes back on Windows for what had begun before.
  const taken = next.takeOver().catch(String);
  await Bun.sleep(150);
  expect(running.askedToLeave()).toBe(true);
  expect(await taken).toContain("还有另一个设备端在运行");
  // Nothing is left behind that would end a runner started later.
  expect(running.askedToLeave()).toBe(false);

  // One that waited and was killed asks for nothing any more.
  const leave = join(pc.dataDir, ACCOUNTS_DIR, "leave");
  const gone = Bun.spawn([process.execPath, "--version"]);
  await gone.exited;
  writeFileSync(leave, String(gone.pid));
  expect(running.askedToLeave()).toBe(false);
  expect(existsSync(leave)).toBe(false);
  writeFileSync(leave, String(process.pid));
  expect(running.askedToLeave()).toBe(true);
  rmSync(leave);

  // A version before: only its journal shows that it runs.
  const old = shared();
  const journal = createActionJournal(old.places.journalFile);
  const after = createAccounts(old.places, { letGoMs: 300 });
  const yi = { deviceId: "pc", token: "token-yi", server: SERVER };
  await expect(after.takeOver(true)).rejects.toThrow("还有另一个设备端在运行");
  // The same account is served beside it, as ever.
  await after.takeOver();
  expect(after.exclusive(() => after.settle(yi))?.held).toBeUndefined();
  expect(() => old.connect("token-jia-2", "jia", after)).toThrow(StillRunning);
  expect(old.open()).toEqual(allOf("乙"));
  journal.close();
  await after.takeOver(true);
  old.connect("token-jia-2", "jia", after);
  expect(old.open()).toEqual(allOf("甲"));
});

test("whose things lie open, as the server is told", () => {
  const pc = machine();
  expect(pc.accounts.whose(SERVER)).toBeNull();
  const first = pc.connect("t", undefined);
  expect(pc.accounts.whose(SERVER)).toBeUndefined();
  pc.accounts.named(first.id, "jia");
  expect(pc.accounts.whose(`${SERVER}/`)).toBe("jia");
  expect(pc.accounts.whose("https://other.example.com")).toBeNull();
});

test("the reminder of what was put aside goes once the person chose again", () => {
  const pc = machine();
  pc.written("old");
  utimesSync(pc.places.stateFile, new Date(), new Date(Date.now() + 9_000));
  pc.fill("甲");
  const { id } = pc.settle("old") ?? { id: "" };
  const left = { folders: 0, apps: 1, files: false };
  expect(pc.accounts.choseAgain(id, "folders")).toEqual(left);
  expect(pc.settle("old")?.held).toEqual(left);
  expect(pc.accounts.choseAgain(id, "apps")).toBeUndefined();
  expect(pc.settle("old")?.held).toBeUndefined();
});

test("an action the runner's end cut off is not written down as done, however it answers", async () => {
  const pc = machine();
  const journal = createActionJournal(pc.places.journalFile);
  const action = { action: "exec", payload: { command: "make" } };
  let over: (outcome: { ok: true; output: unknown }) => void = () => {};
  const running = journal.execute(
    "s",
    "k",
    action,
    () => new Promise((done) => (over = done)),
  );
  await journal.execute("s", "before", action, async () => ({
    ok: true,
    output: "all of it",
  }));
  journal.cutOff();
  over({ ok: true, output: { exitCode: -1 } });
  const unknown = { ok: false, outcomeUnknown: true };
  expect(await running).toMatchObject(unknown);
  journal.close();
  const later = createActionJournal(pc.places.journalFile);
  const never = async () => {
    throw new Error("run again");
  };
  expect(await later.execute("s", "k", action, never)).toMatchObject(unknown);
  expect(await later.execute("s", "before", action, never)).toMatchObject({
    ok: true,
  });
  later.close();
});

test("what a command left running is ended with the runner; what is over is let go of", () => {
  const alive = new Set([-11, -12, -13]);
  const ended: number[] = [];
  const commands = createCommandGroups((pid, signal) => {
    if (!alive.has(pid)) throw Object.assign(new Error(), { code: "ESRCH" });
    if (pid === -13 && signal === 0)
      throw Object.assign(new Error(), { code: "EPERM" });
    if (signal === "SIGKILL") ended.push(pid);
  }, "linux");
  for (const pid of [11, 12, 13]) commands.started(pid);
  alive.delete(-12);
  commands.prune();
  // That number is another program's now.
  alive.add(-12);
  commands.endAll();
  expect(ended).toEqual([-11, -13]);
  commands.endAll();
  expect(ended).toEqual([-11, -13]);
});
