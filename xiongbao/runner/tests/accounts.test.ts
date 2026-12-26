/**
 * How one account's things are put away and brought out (`src/accounts.ts`), where a real switch is
 * hard to stop: a process that ends in the middle, a file that is in use, a clock that was changed.
 * `account-switch.test.ts` has the runner itself do it.
 */
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCOUNT_FILE,
  ACCOUNTS_DIR,
  AccountsError,
  createAccounts,
} from "../src/accounts";
import { createAppRegistry } from "../src/apps";
import { createActionJournal } from "../src/journal";
import { createRootRegistry } from "../src/roots";

const scratch = mkdtempSync(join(tmpdir(), "accounts-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const SERVER = "https://bot.example.com";

function machine(profiles?: string) {
  const base = mkdtempSync(join(scratch, "pc-"));
  const dataDir = join(base, "data");
  mkdirSync(dataDir);
  const places = {
    dataDir,
    stateFile: join(dataDir, "runner-state.json"),
    journalFile: join(dataDir, "runner-state.json.actions.sqlite"),
    workspaceDir: join(dataDir, "runner-workspace"),
    profileRoot: profiles
      ? join(base, profiles)
      : join(dataDir, "runner-browser-profiles"),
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
  const settle = (token: string | null) =>
    accounts.exclusive(() =>
      accounts.settle(token === null ? null : credentials(token)),
    );
  /** One thing of each kind, so what is missing later is seen by its kind. */
  const fill = (who: string) => {
    for (const path of [
      join(places.workspaceDir, "file.txt"),
      join(dataDir, "runner-projects", "clone", "file.txt"),
      join(places.profileRoot, "bot", "Cookies"),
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
const allOf = (who: string) => ({
  workspace: who,
  projects: who,
  profiles: who,
  folders: who,
  apps: who,
});

/** A computer 甲 used, then 乙; connected to 乙 now. */
function shared(profiles?: string) {
  const pc = machine(profiles);
  pc.connect("token-jia", "jia");
  pc.fill("甲");
  pc.connect("token-yi", "yi");
  pc.fill("乙");
  return pc;
}

test("everything of the one is put away and everything of the other comes out, also where profiles are kept elsewhere", () => {
  for (const profiles of [undefined, "elsewhere"]) {
    const pc = shared(profiles);
    expect(pc.open()).toEqual(allOf("乙"));
    pc.connect("token-jia-2", "jia");
    expect(pc.open()).toEqual(allOf("甲"));
    pc.connect("token-yi-2", "yi");
    expect(pc.open()).toEqual(allOf("乙"));
    pc.connect("token-bing", "bing");
    expect(pc.open()).toEqual(allOf(""));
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
    } catch (error) {
      expect(error).toBeInstanceOf(AccountsError);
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
  // Both sides' five kinds and their two notes.
  expect(steps).toBe(12);
});

test("a file in use: the switch does not happen, nothing has moved, and it works once the file is free", () => {
  const pc = shared();
  const busy = createAccounts(pc.places, {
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
  const next = pc.settle("token-yi");
  expect(next?.held).toEqual({ folders: 1, apps: 1, files: true });
  expect(pc.open()).toEqual(allOf(""));
  const boxes = readdirSync(join(pc.dataDir, ACCOUNTS_DIR));
  expect(boxes.filter((box) => box.startsWith("held-"))).toHaveLength(1);
  // The other account's box is untouched.
  pc.connect("token-jia-2", "jia");
  expect(pc.open()).toEqual(allOf("甲"));
});

test("a computer from the version before: only a token that was never written over proves one owner", async () => {
  const once = machine();
  once.written("old");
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

  // Paired again later: written over, so it is younger than its file.
  const twice = machine();
  twice.written("old");
  const { birthtimeMs } = statSync(twice.places.stateFile);
  utimesSync(
    twice.places.stateFile,
    new Date(),
    new Date(birthtimeMs + 60_000),
  );
  twice.fill("甲");
  expect(twice.settle("old")?.held).toEqual({
    folders: 1,
    apps: 1,
    files: true,
  });
  expect(twice.open()).toEqual(allOf(""));

  // Something here is older than the token: the token's file is not the first one there was.
  const replaced = machine();
  replaced.fill("甲");
  await Bun.sleep(1_100);
  replaced.written("new");
  expect(replaced.settle("new")?.held).toBeDefined();
  expect(replaced.open()).toEqual(allOf(""));
});

test("of an older list, the folders added since the last pairing are kept, unless the clock was changed", () => {
  const paired = Date.now() - 60 * 60_000;
  const at = (minutes: number) =>
    new Date(paired + minutes * 60_000).toISOString();
  const kept = (dates: string[]) => {
    const pc = machine();
    pc.written("old");
    utimesSync(pc.places.stateFile, new Date(paired), new Date(paired));
    writeFileSync(
      join(pc.dataDir, "runner-roots.json"),
      JSON.stringify({
        roots: dates.map((addedAt, index) => ({
          ref: `fld_${String(index).padStart(22, "A")}`,
          name: String(index),
          path: pc.base,
          addedAt,
        })),
      }),
    );
    const held = pc.settle("old")?.held;
    return { open: pc.open().folders, held: held?.folders ?? 0 };
  };
  expect(kept([at(-20), at(-10), at(5), at(9)])).toEqual({
    open: "2,3",
    held: 2,
  });
  expect(kept([at(-20)])).toEqual({ open: "", held: 1 });
  // Dated ahead of now, or before the one that follows: the clock was set back in between.
  expect(kept([at(600)])).toEqual({ open: "", held: 1 });
  expect(kept([at(20), at(5)])).toEqual({ open: "1", held: 1 });
});

test("the reminder of what was put aside goes once the person chose again", () => {
  const pc = machine();
  pc.written("old");
  utimesSync(pc.places.stateFile, new Date(), new Date(Date.now() + 9_000));
  pc.fill("甲");
  const { id } = pc.settle("old") ?? { id: "" };
  pc.accounts.choseAgain(id, "folders");
  expect(pc.settle("old")?.held).toEqual({
    folders: 0,
    apps: 1,
    files: false,
  });
  pc.accounts.choseAgain(id, "apps");
  expect(pc.settle("old")?.held).toBeUndefined();
});
