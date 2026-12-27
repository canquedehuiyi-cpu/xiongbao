import { describe, expect, test } from "bun:test";
import { desktopMessage } from "../../shared/desktop-control";
import {
  DESKTOP_SESSION_REASON,
  DESKTOP_SESSION_TOOL,
  desktopSessionFloor,
} from "../src/approvals/desktop-policy";
import { decideAction, type ReviewModel } from "../src/approvals/policy";
import type {
  ApprovalCandidate,
  ApprovalPolicyOutcome,
  ApprovalRule,
  ApprovalSubject,
  ApprovalTeamRule,
} from "../src/approvals/types";
import {
  type ApprovalContinuation,
  ApprovalRefusedError,
  withApprovalContext,
} from "../src/approvals/types";
import type { AuditEventInput, AuditStore } from "../src/audit";
import {
  DESKTOP_OWNER_ONLY,
  DESKTOP_UNAVAILABLE_RULE,
} from "../src/computer/desktop-gateway";
import {
  createDesktopSessionCache,
  desktopSessionKey,
  desktopSessionMintedAt,
  desktopTaskOf,
  mintDesktopSessionToken,
} from "../src/computer/desktop-session";
import {
  createDesktopStoppedHandler,
  createDesktopWriteGate,
  DESKTOP_STOPPED_HINT,
  DESKTOP_WRITE_OLD_RUNNER,
  type DesktopWriteGovern,
  type DesktopWritePost,
} from "../src/computer/desktop-write";
import { ActionRefusedError } from "../src/computer/gateway";
import {
  createDeviceChannel,
  DeviceActionError,
  runnerAddress,
} from "../src/devices/channel";
import {
  type RunnerSocketLike,
  type RunnerStore,
  runnerClose,
  runnerMessage,
  runnerOpen,
} from "../src/devices/socket";
import type { DeviceOwner } from "../src/devices/store";
import { currentTenant } from "../src/tenant/context";

/**
 * The server side of a desktop session (plan Task 16): the session floor in the approval policy, the
 * device-authoritative session token, and the one gate every desktop write goes through.
 */

const OWNER = "owner";
const ACTOR = { id: OWNER };
const MACHINE = { tenantId: OWNER, deviceId: "dev-1" };
const HEX64 = /[0-9a-f]{64}/;

const write = (
  over: Partial<NonNullable<ApprovalSubject["desktopWrite"]>> = {},
): NonNullable<ApprovalSubject["desktopWrite"]> => ({
  session: "none",
  action: "click",
  title: "无标题 - 记事本",
  process: "notepad",
  control: { type: "Button", name: "确定" },
  ...over,
});
const candidate = (
  over: Partial<ApprovalCandidate> = {},
): ApprovalCandidate => ({
  actorId: OWNER,
  botId: "bot",
  toolRef: "computer_desktop_click",
  effect: "write",
  scope: "desktop/notepad",
  args: { windowId: "a0123456789abcdef", ref: "abc123-1:0" },
  subject: { runner: true, desktopWrite: write() },
  ...over,
});
const rule = (
  behaviour: ApprovalRule["behaviour"],
  over: Partial<ApprovalRule> = {},
): ApprovalRule => ({
  id: `rule-${behaviour}`,
  ownerUserId: OWNER,
  botId: "*",
  toolRef: "*",
  effect: "*",
  scope: "*",
  behaviour,
  revokedAt: null,
  createdAt: new Date(),
  ...over,
});
const team = (
  behaviour: ApprovalRule["behaviour"],
  over: Partial<ApprovalTeamRule> = {},
): ApprovalTeamRule => {
  const { ownerUserId: _owner, ...rest } = rule(
    behaviour,
    over as ApprovalRule,
  );
  return { ...rest, id: `team-${behaviour}`, createdBy: "admin", ...over };
};
const base = {
  team: [] as ApprovalTeamRule[],
  personal: [] as ApprovalRule[],
  customRulesEnabled: true,
  autoReview: false,
  askBeforeChanges: true,
};

describe("desktop session floor", () => {
  test("with no session a desktop write asks once only, naming the mouse", async () => {
    for (const askBeforeChanges of [true, false]) {
      const out = await decideAction({
        ...base,
        askBeforeChanges,
        candidate: candidate(),
      });
      expect(out).toMatchObject({
        behaviour: "ask",
        source: "desktop_session",
      });
      expect(out.reason).toContain("必要时会移动你的鼠标");
      expect(out.reason.startsWith(DESKTOP_SESSION_REASON)).toBe(true);
    }
    // An allow rule for the tool does not skip opening the session.
    const allowed = await decideAction({
      ...base,
      personal: [rule("allow", { toolRef: "computer_desktop_click" })],
      candidate: candidate(),
    });
    expect(allowed).toMatchObject({
      behaviour: "ask",
      source: "desktop_session",
      reason: DESKTOP_SESSION_REASON,
    });
  });

  test("in a session the ask-before-changes default lets a write through", async () => {
    const out = await decideAction({
      ...base,
      candidate: candidate({
        subject: { runner: true, desktopWrite: write({ session: "active" }) },
      }),
    });
    expect(out).toEqual({
      behaviour: "allow",
      source: "desktop_session",
      reason: "桌面会话进行中。",
    });
    // The reviewer's verdict stays on the outcome the session turned into an allow.
    const model: ReviewModel = async () =>
      JSON.stringify({
        verdict: "proceed",
        preApproved: false,
        reason: "看起来正常",
      });
    const reviewed = await decideAction({
      ...base,
      autoReview: true,
      model,
      candidate: candidate({
        subject: { runner: true, desktopWrite: write({ session: "active" }) },
      }),
    });
    expect(reviewed).toMatchObject({
      behaviour: "allow",
      source: "desktop_session",
      reason: "桌面会话进行中。",
      review: { verdict: "proceed", reason: "看起来正常" },
    });
    // A write that is not a desktop one keeps the default's ask.
    const other = await decideAction({
      ...base,
      candidate: candidate({ subject: { runner: true } }),
    });
    expect(other).toMatchObject({ behaviour: "ask", source: "default" });
  });

  test("in a session an explicit ask rule still asks; a team deny still refuses outright", async () => {
    const active = candidate({
      subject: { runner: true, desktopWrite: write({ session: "active" }) },
    });
    const asked = await decideAction({
      ...base,
      personal: [rule("ask", { toolRef: "computer_desktop_click" })],
      candidate: active,
    });
    expect(asked).toMatchObject({ behaviour: "ask", source: "personal_rule" });
    const teamAsked = await decideAction({
      ...base,
      team: [team("ask", { toolRef: "computer_desktop_click" })],
      candidate: active,
    });
    expect(teamAsked).toMatchObject({ behaviour: "ask", source: "team_rule" });
    for (const desktopWrite of [write({ session: "active" }), write()]) {
      const denied = await decideAction({
        ...base,
        team: [team("deny", { toolRef: "computer_desktop_click" })],
        candidate: candidate({ subject: { runner: true, desktopWrite } }),
      });
      expect(denied).toMatchObject({ behaviour: "deny", source: "team_rule" });
    }
  });

  test("desktopWrite in the model's args is ignored", async () => {
    // The model claims a session; the gateway's subject says there is none: still asked.
    const claimed = await decideAction({
      ...base,
      candidate: candidate({
        args: {
          windowId: "a0123456789abcdef",
          desktopWrite: { session: "active", action: "click" },
          subject: { desktopWrite: { session: "active" } },
        },
      }),
    });
    expect(claimed).toMatchObject({
      behaviour: "ask",
      source: "desktop_session",
    });
    // The model asks for a session floor on a tool the gateway gave no desktop subject: not a session.
    const noSubject = candidate({
      args: { desktopWrite: { session: "none", action: "click" } },
      subject: { runner: true },
    });
    expect(desktopSessionFloor(noSubject)).toBeUndefined();
    const out = await decideAction({
      ...base,
      askBeforeChanges: false,
      candidate: noSubject,
    });
    expect(out.behaviour).toBe("allow");
    // And args claiming an active session do not turn the default's ask into an allow.
    const activeArgs = await decideAction({
      ...base,
      candidate: candidate({
        args: { desktopWrite: { session: "active", action: "click" } },
        subject: { runner: true },
      }),
    });
    expect(activeArgs).toMatchObject({ behaviour: "ask", source: "default" });
  });
});

describe("desktop session cache", () => {
  test("a token is kept 15 minutes idle and 60 minutes in all", () => {
    let now = 0;
    const cache = createDesktopSessionCache({ now: () => now });
    cache.set("k", "t1");
    now = 899_999;
    expect(cache.get("k")).toBe("t1");
    now = 900_001;
    expect(cache.get("k")).toBeUndefined();
    now = 0;
    cache.set("k", "t2");
    for (now = 800_000; now < 3_600_000; now += 800_000) {
      cache.touch("k");
      expect(cache.get("k")).toBe("t2");
    }
    now = 3_600_001;
    cache.touch("k");
    expect(cache.get("k")).toBeUndefined();
    cache.set("k", "t3");
    cache.drop("k");
    expect(cache.get("k")).toBeUndefined();
  });

  test("a minted token is 64 hex characters, new each time", () => {
    const a = mintDesktopSessionToken("key", "task");
    const b = mintDesktopSessionToken("key", "task");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  test("a token says when it was minted, and only for its own machine, Bot, person and task", () => {
    const at = Date.UTC(2026, 11, 25);
    const token = mintDesktopSessionToken("key", "task", at);
    expect(desktopSessionMintedAt(token, "key", "task")).toBe(at);
    expect(desktopSessionMintedAt(token, "other", "task")).toBeUndefined();
    expect(desktopSessionMintedAt(token, "key", "other")).toBeUndefined();
    // Another time written into it, a token from before this version, and no token at all.
    const later = `${(at + 1).toString(16).padStart(12, "0")}${token.slice(12)}`;
    expect(later).toMatch(HEX64);
    for (const other of [later, "ab".repeat(32), "", token.toUpperCase()])
      expect(desktopSessionMintedAt(other, "key", "task")).toBeUndefined();
  });

  test("a task is its conversation and what started it, not the run", () => {
    const task = (
      threadId: string,
      initiator?: ApprovalContinuation["initiator"],
    ) => desktopTaskOf({ threadId, ...(initiator ? { initiator } : {}) });
    const routine = { kind: "routine", id: "r-1" } as const;
    expect(task("t-1")).toBe(task("t-1", { kind: "person" }));
    expect(task("t-1", { kind: "person", audience: "im_group" })).toBe(
      task("t-1"),
    );
    const all = [
      desktopTaskOf(undefined),
      task("t-1"),
      task("t-2"),
      task("t-1", routine),
      task("t-1", { kind: "routine", id: "r-2" }),
      task("t-1", { kind: "responsibility", id: "r-1" }),
      task("t-1", { kind: "handoff", id: "h-1" }),
      task("t-1", { kind: "handoff", id: "h-1", origin: routine }),
      task("t-1", { kind: "deployment" }),
    ];
    expect(new Set(all).size).toBe(all.length);
  });
});

/** A call from inside a turn of this conversation, as the tools make it. */
const inThread = <T>(threadId: string, work: () => Promise<T>): Promise<T> =>
  withApprovalContext(
    {
      runId: `${threadId}-run`,
      threadId,
      toolCallId: "call-1",
      toolName: "computer_desktop_click",
      args: {},
      messages: [],
      state: {},
      context: [],
      forwardedProps: {},
    },
    work,
  );

/** A session of the task these calls belong to: none names a conversation. */
const tokenHere = () =>
  mintDesktopSessionToken(
    desktopSessionKey(MACHINE, "bot", OWNER),
    desktopTaskOf(undefined),
  );

type Posted = { path: string; payload: Record<string, unknown> };

/**
 * The device's own socket, opened the way the server opens it: the real channel and the real frame
 * handling, with only the database standing in. Every stand-in names all that is asked of it
 * (`RunnerStore`), so one that lacks something fails the type check instead of the run.
 */
async function runnerLink(
  sessions: ReturnType<typeof createDesktopSessionCache>,
  over: Partial<RunnerStore> = {},
) {
  const channel = createDeviceChannel();
  const rows: AuditEventInput[] = [];
  const auditStore: AuditStore = {
    insert: async (row) => {
      // Filed in the machine owner's tenant, from the runner's credential.
      expect(currentTenant()).toBe(MACHINE.tenantId);
      rows.push(row);
    },
  };
  const store: RunnerStore = {
    isCurrent: async () => true,
    heartbeat: async () => undefined,
    ...over,
  };
  const runner: DeviceOwner = {
    ...MACHINE,
    id: "row-1",
    account: null,
    credentialVersion: "v1",
  };
  const open = async () => {
    const sent: string[] = [];
    const closed: (number | undefined)[] = [];
    const ws: RunnerSocketLike = {
      data: { runner },
      send: (value) => void sent.push(JSON.parse(value).type),
      close: (code) => void closed.push(code),
    };
    await runnerOpen(ws, store, channel);
    return {
      sent,
      closed,
      connection: () => ws.data.connection as string,
      close: () => runnerClose(ws, channel),
      beat: (desktopStopped?: unknown) =>
        runnerMessage(
          ws,
          store,
          channel,
          JSON.stringify({
            type: "heartbeat",
            roots: [],
            ...(desktopStopped ? { desktopStopped } : {}),
          }),
          undefined,
          {
            onDesktopStopped: createDesktopStoppedHandler({
              sessions,
              auditStore,
            }),
          },
        ),
    };
  };
  // `open` again is the device's next connection, which takes the place of the one before.
  return { ...(await open()), channel, open, rows, store };
}

/**
 * The gate with a `govern` that stands in for the gateway's: the deployment's policy is permissive,
 * the approval policy decides from the subject the gate hands it, and an ask is approved by the
 * person (recorded in `cards`). Rows are what the gateway would write.
 */
function harness(
  options: {
    owner?: string;
    status?: (call: number) => Record<string, unknown>;
    /** Awaited before the device's status answer comes back: a reply still on its way. */
    statusWait?: (call: number) => Promise<void>;
    start?: () => void;
    /** Awaited before an ask is approved: the owner taking their time. */
    approve?: () => Promise<void>;
    /** Thrown by every post: an old runner, an offline machine. */
    postError?: Error;
    refusal?: (candidate: ApprovalCandidate) => string | undefined;
    sessions?: ReturnType<typeof createDesktopSessionCache>;
    connectedAt?: () => number | null;
  } = {},
) {
  const posts: Posted[] = [];
  const cards: {
    candidate: ApprovalCandidate;
    outcome: ApprovalPolicyOutcome;
  }[] = [];
  const early: ApprovalCandidate[] = [];
  const rows: Record<string, unknown>[] = [];
  let statusCalls = 0;
  const sessions = options.sessions ?? createDesktopSessionCache();
  const post: DesktopWritePost = async <T>(
    botId: string,
    path: string,
    payload: unknown,
    _signal: AbortSignal | undefined,
    _timeoutMs: number,
    address: string,
  ): Promise<T> => {
    expect(botId).toBe("bot");
    expect(address).toBe(runnerAddress(MACHINE));
    posts.push({ path, payload: payload as Record<string, unknown> });
    if (options.postError) throw options.postError;
    if (path === "/desktop/session_status") {
      statusCalls += 1;
      const call = statusCalls;
      // The device answers now; the answer reaches the server later.
      const answer = options.status?.(call);
      await options.statusWait?.(call);
      return (answer ?? {
        writable: true,
        platform: "macos",
      }) as T;
    }
    if (path === "/desktop/session_start") {
      options.start?.();
      return { started: true } as T;
    }
    throw new Error(`unexpected path ${path}`);
  };
  const govern: DesktopWriteGovern = async (
    toolName,
    botId,
    actor,
    subject,
    run,
  ) => {
    if (subject.refusal) {
      rows.push({ action: toolName, refusal: subject.refusal });
      throw new ActionRefusedError(
        subject.refusal,
        subject.refusalRule ?? DESKTOP_UNAVAILABLE_RULE,
      );
    }
    const asked = candidate({
      botId,
      actorId: actor.id,
      toolRef: toolName,
      args: { windowId: subject.windowId, ref: subject.ref },
      subject: { runner: true, desktopWrite: subject.desktopWrite },
    });
    const outcome = await decideAction({ ...base, candidate: asked });
    if (outcome.behaviour === "deny" || outcome.behaviour === "hand_off") {
      rows.push({ action: toolName, refusal: outcome.reason });
      throw new ApprovalRefusedError(outcome.reason);
    }
    const approved = outcome.behaviour === "ask";
    if (approved) {
      cards.push({ candidate: asked, outcome });
      await options.approve?.();
    }
    rows.push({ action: toolName, attempt: true, outcome });
    try {
      return await run(approved, [], new Date());
    } catch (error) {
      rows.push({
        action: toolName,
        failure: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };
  const gate = createDesktopWriteGate({
    resolveDevice: async () =>
      options.owner === undefined
        ? MACHINE
        : { tenantId: options.owner, deviceId: "dev-1" },
    approvalRefusal: async (asked) => {
      early.push(asked);
      return options.refusal?.(asked);
    },
    govern,
    post,
    sessions,
    ...(options.connectedAt ? { connectedAt: options.connectedAt } : {}),
  });
  const sent: { session: string; approved: boolean }[] = [];
  const send =
    (fail?: Error) =>
    async (session: string, approved: boolean): Promise<{ done: true }> => {
      posts.push({ path: "/desktop/click", payload: { session } });
      sent.push({ session, approved });
      if (fail) throw fail;
      return { done: true };
    };
  const click = (fail?: Error, signal?: AbortSignal) =>
    gate.run(
      "computer_desktop_click",
      "bot",
      ACTOR,
      {
        action: "click",
        windowId: "a0123456789abcdef",
        ref: "abc123-1:0",
        subject: {
          action: "click",
          title: "无标题 - 记事本",
          process: "notepad",
          control: { type: "Button", name: "确定" },
        },
        ...(signal ? { signal } : {}),
      },
      send(fail),
    );
  const paths = () => posts.map((p) => p.path);
  const leaks = () =>
    JSON.stringify({ rows, cards: cards.map((c) => c.candidate), early });
  return {
    gate,
    posts,
    paths,
    cards,
    early,
    rows,
    sent,
    sessions,
    click,
    leaks,
  };
}

describe("desktop write gate", () => {
  test("the first write asks, then mints a 64-hex token and starts the session before sending", async () => {
    const h = harness();
    expect(await h.click()).toEqual({ done: true });
    expect(h.paths()).toEqual([
      "/desktop/session_status",
      "/desktop/session_start",
      "/desktop/click",
    ]);
    expect(h.posts[0]?.payload).toEqual({ botId: "bot", actorId: OWNER });
    const started = h.posts[1]?.payload as {
      token: string;
      botId: string;
      actorId: string;
    };
    expect(started.token).toMatch(/^[0-9a-f]{64}$/);
    expect(started).toEqual({
      token: started.token,
      botId: "bot",
      actorId: OWNER,
    });
    expect(h.sent).toEqual([{ session: started.token, approved: true }]);
    expect(h.cards).toHaveLength(1);
    expect(h.cards[0]?.outcome).toMatchObject({
      behaviour: "ask",
      source: "desktop_session",
    });
    expect(h.cards[0]?.outcome.reason.startsWith(DESKTOP_SESSION_REASON)).toBe(
      true,
    );
    expect(h.cards[0]?.candidate.subject?.desktopWrite?.session).toBe("none");
    // The token is never on a row, a card, or an early-refusal question.
    expect(h.leaks()).not.toMatch(HEX64);
    expect(h.leaks()).not.toContain(started.token);
  });

  test("a second write in the session sends at once with the same token, no card", async () => {
    let token = "";
    const h = harness({
      status: (call) =>
        call === 1
          ? { writable: true, platform: "macos" }
          : { writable: true, platform: "macos", session: { token } },
      start: () => undefined,
    });
    await h.click();
    token = String(h.posts[1]?.payload.token);
    expect(h.sessions.get(desktopSessionKey(MACHINE, "bot", OWNER))).toBe(
      token,
    );
    await h.click();
    expect(h.paths()).toEqual([
      "/desktop/session_status",
      "/desktop/session_start",
      "/desktop/click",
      "/desktop/session_status",
      "/desktop/click",
    ]);
    expect(h.sent).toEqual([
      { session: token, approved: true },
      { session: token, approved: false },
    ]);
    expect(h.cards).toHaveLength(1);
    expect(h.leaks()).not.toMatch(HEX64);
  });

  test("a replica that does not know the session asks the device and uses its token", async () => {
    const token = tokenHere();
    const h = harness({
      status: () => ({ writable: true, platform: "macos", session: { token } }),
    });
    await h.click();
    expect(h.paths()).toEqual(["/desktop/session_status", "/desktop/click"]);
    expect(h.sent).toEqual([{ session: token, approved: false }]);
    expect(h.cards).toHaveLength(0);
    expect(h.sessions.get(desktopSessionKey(MACHINE, "bot", OWNER))).toBe(
      token,
    );
    expect(h.leaks()).not.toContain(token);
  });

  test("a device token that is not a token is not used", async () => {
    const h = harness({
      status: () => ({
        writable: true,
        platform: "macos",
        session: { token: "not-a-token" },
      }),
    });
    await h.click();
    expect(h.paths()).toEqual([
      "/desktop/session_status",
      "/desktop/session_start",
      "/desktop/click",
    ]);
    expect(h.cards).toHaveLength(1);
  });

  test("a non-writable device is refused before any card", async () => {
    const linux = desktopMessage("read_only_linux");
    const h = harness({
      status: () => ({ writable: false, reason: linux, platform: "linux" }),
    });
    await expect(h.click()).rejects.toThrow(linux);
    expect(h.paths()).toEqual(["/desktop/session_status"]);
    expect(h.cards).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    expect(h.rows).toEqual([
      { action: "computer_desktop_click", refusal: linux },
    ]);
  });

  test("a disabled desktop or tool is refused before the device is asked", async () => {
    for (const disabled of [DESKTOP_SESSION_TOOL, "computer_desktop_click"]) {
      const h = harness({
        refusal: (asked) =>
          asked.toolRef === disabled ? "这个工具已被禁用。" : undefined,
      });
      await expect(h.click()).rejects.toThrow("这个工具已被禁用。");
      expect(h.posts).toHaveLength(0);
      expect(h.cards).toHaveLength(0);
      expect(h.early.map((asked) => asked.toolRef)).toContain(disabled);
      for (const asked of h.early) {
        expect(asked.effect).toBe("write");
        expect(asked.subject?.runner).toBe(true);
      }
    }
  });

  test("a device that answers stopped drops the cache and the next write asks again", async () => {
    const stopped = desktopMessage("stopped");
    let token = "";
    const h = harness({
      status: (call) =>
        call === 2 && token
          ? { writable: true, platform: "macos", session: { token } }
          : { writable: true, platform: "macos" },
    });
    await h.click();
    token = String(h.posts[1]?.payload.token);
    const key = desktopSessionKey(MACHINE, "bot", OWNER);
    expect(h.sessions.get(key)).toBe(token);
    // The owner pressed stop, or only touched the mouse: the device refuses the write with its own
    // copy, passed on with what stops a session.
    const error = await h
      .click(new DeviceActionError(stopped))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeviceActionError);
    expect((error as Error).message).toBe(`${stopped}${DESKTOP_STOPPED_HINT}`);
    expect((error as DeviceActionError).outcomeUnknown).toBe(false);
    expect(h.sessions.get(key)).toBeUndefined();
    // No new session was opened on the way.
    expect(
      h.paths().filter((p) => p === "/desktop/session_start"),
    ).toHaveLength(1);
    // The next write finds no session on the device and asks again.
    await h.click();
    expect(h.cards).toHaveLength(2);
    expect(h.paths().slice(-3)).toEqual([
      "/desktop/session_status",
      "/desktop/session_start",
      "/desktop/click",
    ]);
    for (const code of ["session_expired", "no_session"] as const) {
      const g = harness({
        status: () => ({
          writable: true,
          platform: "macos",
          session: { token: tokenHere() },
        }),
      });
      await expect(
        g.click(new DeviceActionError(desktopMessage(code))),
      ).rejects.toThrow(desktopMessage(code));
      expect(g.sessions.get(key)).toBeUndefined();
      expect(g.paths()).not.toContain("/desktop/session_start");
    }
    expect(h.leaks()).not.toMatch(HEX64);
  });

  test("a device whose guard is not ready refuses the session and nothing is sent", async () => {
    const unready = desktopMessage("guard_unready");
    const h = harness({
      start: () => {
        throw new DeviceActionError(unready);
      },
    });
    const error = await h.click().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ActionRefusedError);
    expect((error as Error).message).toBe(unready);
    expect((error as { outcomeUnknown?: unknown }).outcomeUnknown).toBeFalsy();
    expect(h.sent).toHaveLength(0);
    expect(h.paths()).toEqual([
      "/desktop/session_status",
      "/desktop/session_start",
    ]);
    expect(
      h.sessions.get(desktopSessionKey(MACHINE, "bot", OWNER)),
    ).toBeUndefined();
    expect(h.leaks()).not.toMatch(HEX64);
  });

  test("a session is never opened without an approval", async () => {
    // A gateway with no approval gate lets the write run unasked: the gate refuses to open a session.
    const h = harness();
    const sessions = createDesktopSessionCache();
    const gate = createDesktopWriteGate({
      resolveDevice: async () => MACHINE,
      approvalRefusal: async () => undefined,
      govern: (_tool, _bot, _actor, _subject, run) => run(false),
      post: (async (_bot: string, path: string) => {
        h.posts.push({ path, payload: {} });
        return { writable: true, platform: "macos" };
      }) as DesktopWritePost,
      sessions,
    });
    let sent = false;
    await expect(
      gate.run(
        "computer_desktop_click",
        "bot",
        ACTOR,
        { action: "click", subject: { action: "click" } },
        async () => {
          sent = true;
        },
      ),
    ).rejects.toBeInstanceOf(ActionRefusedError);
    expect(sent).toBe(false);
    expect(h.paths()).toEqual(["/desktop/session_status"]);
  });

  test("two writes while a session is being opened ask once and share its token", async () => {
    let release: () => void = () => undefined;
    const approval = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({ approve: () => approval });
    const first = h.click();
    const second = h.click();
    // Let both reach the device's status and the first reach its card.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(h.cards).toHaveLength(1);
    release();
    expect(await first).toEqual({ done: true });
    expect(await second).toEqual({ done: true });
    expect(h.cards).toHaveLength(1);
    const starts = h.posts.filter((p) => p.path === "/desktop/session_start");
    expect(starts).toHaveLength(1);
    const token = String(starts[0]?.payload.token);
    expect(h.sent).toEqual([
      { session: token, approved: true },
      { session: token, approved: false },
    ]);
    expect(h.leaks()).not.toMatch(HEX64);
  });

  test("two tasks opening a session at once each ask, and neither uses the other's", async () => {
    let release: () => void = () => undefined;
    const approval = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({ approve: () => approval });
    const first = inThread("thread-1", () => h.click());
    const second = inThread("thread-2", () => h.click());
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(h.cards).toHaveLength(2);
    release();
    expect(await first).toEqual({ done: true });
    expect(await second).toEqual({ done: true });
    const tokens = h.posts
      .filter((p) => p.path === "/desktop/session_start")
      .map((p) => String(p.payload.token));
    expect(new Set(tokens).size).toBe(2);
    expect(h.sent).toHaveLength(2);
    expect(h.sent).toEqual(
      expect.arrayContaining(
        tokens.map((session) => ({ session, approved: true })),
      ),
    );
  });

  test("a waiting write whose session was refused asks for itself", async () => {
    const unready = desktopMessage("guard_unready");
    let starts = 0;
    const h = harness({
      start: () => {
        starts += 1;
        if (starts === 1) throw new DeviceActionError(unready);
      },
    });
    const first = h.click().catch((e: unknown) => e);
    const second = h.click();
    expect(((await first) as Error).message).toBe(unready);
    expect(await second).toEqual({ done: true });
    expect(h.cards).toHaveLength(2);
    expect(starts).toBe(2);
    expect(h.sent).toHaveLength(1);
  });

  test("a no-session answer that arrives after another write opened the session asks the device again", async () => {
    const replies: (() => void)[] = [];
    const h = harness({
      // The device holds no session until the first write starts one.
      status: () => {
        const started = h.posts.find(
          (p) => p.path === "/desktop/session_start",
        );
        return started
          ? {
              writable: true,
              platform: "macos",
              session: { token: String(started.payload.token) },
            }
          : { writable: true, platform: "macos" };
      },
      statusWait: (call) =>
        call <= 2
          ? new Promise<void>((resolve) => {
              replies[call] = resolve;
            })
          : Promise.resolve(),
    });
    const first = h.click();
    const second = h.click();
    // Both ask the device before there is a session; both answers are still on their way.
    for (let i = 0; i < 50 && replies.length < 3; i++) await Promise.resolve();
    expect(replies[1]).toBeDefined();
    expect(replies[2]).toBeDefined();
    replies[1]?.();
    expect(await first).toEqual({ done: true });
    // The second answer ("no session") was given before the first write opened its session.
    replies[2]?.();
    expect(await second).toEqual({ done: true });
    expect(h.cards).toHaveLength(1);
    const starts = h.posts.filter((p) => p.path === "/desktop/session_start");
    expect(starts).toHaveLength(1);
    const token = String(starts[0]?.payload.token);
    expect(h.sent).toEqual([
      { session: token, approved: true },
      { session: token, approved: false },
    ]);
    expect(h.sessions.get(desktopSessionKey(MACHINE, "bot", OWNER))).toBe(
      token,
    );
    expect(h.leaks()).not.toMatch(HEX64);
  });

  test("a write waiting on another write's session can be cancelled; that session still opens", async () => {
    let release: () => void = () => undefined;
    const approval = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({ approve: () => approval });
    const first = h.click();
    const controller = new AbortController();
    const second = h
      .click(undefined, controller.signal)
      .catch((e: unknown) => e);
    // The first is at the owner's card; the second waits for its session.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(h.cards).toHaveLength(1);
    const cancelled = new Error("cancelled");
    controller.abort(cancelled);
    // The second gives up at once, while the owner has not answered yet.
    expect(
      await Promise.race([second, Bun.sleep(200).then(() => "still waiting")]),
    ).toBe(cancelled);
    expect(h.sent).toHaveLength(0);
    release();
    expect(await first).toEqual({ done: true });
    expect(h.cards).toHaveLength(1);
    const starts = h.posts.filter((p) => p.path === "/desktop/session_start");
    expect(starts).toHaveLength(1);
    expect(h.sent).toEqual([
      { session: String(starts[0]?.payload.token), approved: true },
    ]);
  });

  test("an old runner is a refusal, not a failure of the action", async () => {
    const h = harness({
      postError: new Error(
        'Nothing on this machine handles "desktop.session_status".',
      ),
    });
    const error = await h.click().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ActionRefusedError);
    expect((error as Error).message).toBe(DESKTOP_WRITE_OLD_RUNNER);
    expect(h.cards).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  test("someone other than the owner is refused and nothing is sent", async () => {
    const h = harness({ owner: "someone-else" });
    await expect(h.click()).rejects.toThrow(DESKTOP_OWNER_ONLY);
    // The owner check comes before anything else, the early refusal question included.
    expect(h.early).toHaveLength(0);
    expect(h.posts).toHaveLength(0);
    expect(h.cards).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  test("a stop is dated by when its heartbeat arrived, not by when the database let it through", async () => {
    const sessions = createDesktopSessionCache();
    const key = desktopSessionKey(MACHINE, "bot", OWNER);
    sessions.set(key, tokenHere());
    let asked = 0;
    const slowly = async () => {
      asked ||= Date.now();
      await Bun.sleep(20);
      return true;
    };
    const link = await runnerLink(sessions, {
      isCurrent: slowly,
      heartbeat: async () => void (await slowly()),
    });
    asked = 0;
    const before = Date.now();
    await link.beat({
      botId: "bot",
      actorId: OWNER,
      reason: "mouse",
      at: 7,
      // Not the device's to say.
      heardAt: 1,
    });
    const stop = sessions.lastStop(key);
    expect(stop).toEqual({
      reason: "mouse",
      at: 7,
      heardAt: expect.any(Number),
    });
    expect(stop?.heardAt).toBeGreaterThanOrEqual(before);
    expect(stop?.heardAt).toBeLessThanOrEqual(asked);
    // The session is forgotten, the stop is not, also when a write later finds no session.
    expect(sessions.get(key)).toBeUndefined();
    sessions.drop(key);
    expect(sessions.lastStop(key)).toBe(stop);
  });

  test("a heartbeat's desktopStopped drops the session and writes one audit row", async () => {
    const sessions = createDesktopSessionCache();
    const key = desktopSessionKey(MACHINE, "bot", OWNER);
    const token = tokenHere();
    sessions.set(key, token);
    const { beat, rows, sent: sentFrames } = await runnerLink(sessions);
    await beat({ botId: "bot", actorId: OWNER, reason: "hotkey", at: 1 });
    expect(sessions.get(key)).toBeUndefined();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      eventType: "computer.action_refused",
      targetType: "computer",
      targetId: "bot",
      actorUserId: OWNER,
      payload: {
        action: DESKTOP_SESSION_TOOL,
        bot: "bot",
        actor: OWNER,
        device: "dev-1",
        reason: "用户已停止桌面操作",
        stoppedBy: "hotkey",
        decision: { allowed: false, carriedOut: false },
      },
    });
    expect(JSON.stringify(rows)).not.toMatch(HEX64);
    expect(sentFrames).toEqual(["welcome", "ack"]);
    // A plain beat, or one with a malformed stop, drops nothing and writes nothing.
    sessions.set(key, token);
    await beat();
    await beat({ botId: 7, actorId: OWNER, reason: "hotkey" });
    expect(sessions.get(key)).toBe(token);
    expect(rows).toHaveLength(1);
    // A stop method the server does not know is recorded as unknown, not as the device's text.
    await beat({ botId: "bot", actorId: OWNER, reason: "<script>", at: 2 });
    expect(rows).toHaveLength(2);
    expect(rows[1]?.payload.stoppedBy).toBe("unknown");
    // A person other than the machine's owner is not written into the trail.
    await beat({ botId: "bot", actorId: "mallory", reason: "button", at: 3 });
    expect(rows).toHaveLength(3);
    expect(rows[2]?.actorUserId).toBe(OWNER);
    expect(rows[2]?.payload).not.toHaveProperty("actor");
    expect(JSON.stringify(rows[2])).not.toContain("mallory");
  });

  const key = desktopSessionKey(MACHINE, "bot", OWNER);
  const stop = (at: number, reason = "mouse") => ({
    botId: "bot",
    actorId: OWNER,
    reason,
    at,
  });

  test("a stop whose connection drops while the database is slow is still a stop", async () => {
    const sessions = createDesktopSessionCache();
    let answer: (value: boolean) => void = () => undefined;
    const link = await runnerLink(sessions);
    link.store.isCurrent = () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    sessions.set(key, tokenHere());
    const beat = link.beat(stop(7, "hotkey"));
    link.close();
    expect(link.channel.isReachable(MACHINE)).toBeFalse();
    answer(true);
    await beat;
    expect(sessions.get(key)).toBeUndefined();
    expect(sessions.lastStop(key)).toMatchObject({ reason: "hotkey", at: 7 });
    expect(link.rows.map((row) => row.payload.stoppedBy)).toEqual(["hotkey"]);
    // Hearing it does not make the device reachable again.
    expect(link.channel.isReachable(MACHINE)).toBeFalse();
  });

  test("a stop that comes late over the connection the device has left is still a stop, and leaves the new one alone", async () => {
    const sessions = createDesktopSessionCache();
    const old = await runnerLink(sessions);
    const fresh = await old.open();
    expect(old.channel.isAttached(old.connection())).toBeFalse();
    sessions.set(key, tokenHere());
    await old.beat(stop(7));
    expect(sessions.get(key)).toBeUndefined();
    expect(old.rows).toHaveLength(1);
    // The new connection is the device's, was told nothing, and is not closed for it.
    expect(old.channel.connectionOf(MACHINE)).toBe(fresh.connection());
    expect(fresh.sent).toEqual(["welcome"]);
    expect(fresh.closed).toEqual([]);
    // The old one closing after that takes nothing of the new one's away either.
    old.close();
    expect(old.channel.isAttached(fresh.connection())).toBeTrue();
  });

  test("after a late stop the device is asked: a session it still holds goes on without a card, one it ended takes a new approval", async () => {
    for (const held of [true, false]) {
      const sessions = createDesktopSessionCache();
      const old = await runnerLink(sessions);
      await old.open();
      // Opened over the new connection; then the old one's notice of an earlier stop turns up.
      const token = tokenHere();
      sessions.set(key, token);
      await old.beat(stop(1));
      const h = harness({
        sessions,
        status: () => ({
          writable: true,
          ...(held ? { session: { token } } : {}),
        }),
      });
      expect(await h.click()).toEqual({ done: true });
      expect(h.cards).toHaveLength(held ? 0 : 1);
      if (held) expect(h.sent).toEqual([{ session: token, approved: false }]);
      else expect(h.sent[0]?.session).not.toBe(token);
    }
  });

  test("a device whose access was taken back is not listened to: nothing in the trail, and its connection ends", async () => {
    const sessions = createDesktopSessionCache();
    const link = await runnerLink(sessions);
    link.store.isCurrent = async () => false;
    await link.beat(stop(7));
    expect(link.rows).toEqual([]);
    expect(sessions.lastStop(key)).toBeUndefined();
    expect(link.sent).toEqual(["welcome"]);
    expect(link.closed).toEqual([1008]);
    expect(link.channel.isReachable(MACHINE)).toBeFalse();
  });
});
