import { expect, test } from "bun:test";
import type { RoundEvent } from "./chat-path";
import {
  driveScript,
  type Script,
  type ScriptIo,
  type WatchedStream,
} from "./drive-script";

// ---- 事件 ----

let seq = 0;
const started = (runId: string): RoundEvent => ({
  type: "RUN_STARTED",
  runId,
});
const finished: RoundEvent = { type: "RUN_FINISHED" };
const failed: RoundEvent = { type: "RUN_ERROR", message: "boom" };
const interrupt: RoundEvent = {
  type: "RUN_FINISHED",
  outcome: { type: "interrupt" },
};
const call = (name: string, args = "{}"): RoundEvent[] => {
  seq += 1;
  const id = `c${seq}`;
  return [
    { type: "TOOL_CALL_START", toolCallId: id, toolCallName: name },
    { type: "TOOL_CALL_ARGS", toolCallId: id, delta: args },
    { type: "TOOL_CALL_END", toolCallId: id },
  ];
};
const say = (text: string): RoundEvent[] => {
  seq += 1;
  const id = `m${seq}`;
  return [
    { type: "TEXT_MESSAGE_START", messageId: id },
    { type: "TEXT_MESSAGE_CONTENT", messageId: id, delta: text },
    { type: "TEXT_MESSAGE_END", messageId: id },
  ];
};
const read = (path = "a.txt") =>
  call("computer_read_file", JSON.stringify({ path }));

// ---- 假的 IO ----

/** 一轮怎么演：分几段把事件推进流里（段与段之间让出时间，看停止条件的才看得到中间状态）。 */
type Turn = {
  chunks: RoundEvent[][];
  timedOut?: boolean;
  /** 停止接口被调了以后这一轮怎么收尾：默认补一个 RUN_FINISHED 结束。 */
  onStop?: RoundEvent[];
  /**
   * 和看停止条件的一步一步来：每推一段，等它完整看过一遍（它又睡了两回）或已经调过停止接口，再推下一段。
   * 不靠时间先后，机器忙也不会抖。
   */
  lockstep?: boolean;
};

type Fake = {
  io: ScriptIo;
  sent: { id: string; content: string; first: boolean }[];
  stops: string[];
  denied: string[];
  approved: string[];
  answered: { id: string; text: string }[];
  logs: string[];
  /** 服务器上这段对话的运行号（假的）。 */
  runs: string[];
};

function fake(options: {
  turns: Turn[];
  inbox?: (call: number) => unknown;
  stop?: (runId: string) => Promise<boolean>;
  respond?: (id: string) => Promise<boolean>;
  /** 拒绝审批 / 回答问题后，服务器续跑出来的运行：这几轮的事件。 */
  serverRuns?: RoundEvent[][];
  send?: (index: number) => void;
  /**
   * 评测发的轮的运行记录晚到：`"deny"` 是拒绝审批时才进库，数字是库被读这么多次以后才进库。不给时发出去就在库里。
   */
  lateRows?: "deny" | number;
  /** 续跑的运行在库被读这么多次以后才出现（不给时拒绝 / 回答当下就出现）。 */
  resumeAfterPolls?: number;
}): Fake {
  const turns = [...options.turns];
  const serverRuns = [...(options.serverRuns ?? [])];
  const eventsByRun = new Map<string, RoundEvent[]>();
  let inboxCalls = 0;
  let stopAsked = false;
  let sleeps = 0;
  let runReads = 0;
  /** 还没进库的运行，和它在库被读第几次时进库。 */
  const late: { id: string; at: number | "deny" }[] = [];
  const land = (due: (at: number | "deny") => boolean) => {
    for (const row of late.filter((item) => due(item.at))) {
      out.runs.push(row.id);
      late.splice(late.indexOf(row), 1);
    }
  };
  const out: Fake = {
    sent: [],
    stops: [],
    denied: [],
    approved: [],
    answered: [],
    logs: [],
    runs: [],
    io: undefined as unknown as ScriptIo,
  };
  let serverCount = 0;
  const serverResumes = () => {
    const events = serverRuns.shift();
    if (!events) return;
    serverCount += 1;
    const id = `server-run-${serverCount}`;
    eventsByRun.set(id, events);
    if (options.resumeAfterPolls === undefined) out.runs.push(id);
    else late.push({ id, at: runReads + options.resumeAfterPolls });
  };
  out.io = {
    async send(message, first) {
      options.send?.(out.sent.length);
      out.sent.push({ ...message, first });
      const id = `run-${out.sent.length}`;
      if (options.lateRows === undefined) out.runs.push(id);
      else
        late.push({
          id,
          at:
            options.lateRows === "deny" ? "deny" : runReads + options.lateRows,
        });
      stopAsked = false;
      return { events: [] };
    },
    async read(stream: WatchedStream) {
      const turn = turns.shift();
      if (!turn) throw new Error("no more turns scripted");
      for (const chunk of turn.chunks) {
        if (stopAsked) break;
        stream.events.push(...chunk);
        if (!turn.lockstep) {
          await Bun.sleep(15);
          continue;
        }
        const target = sleeps + 2;
        const stopsBefore = out.stops.length;
        while (sleeps < target && out.stops.length === stopsBefore)
          await Bun.sleep(0);
      }
      if (stopAsked) stream.events.push(...(turn.onStop ?? [finished]));
      return {
        events: stream.events,
        timedOut: turn.timedOut ?? false,
        rejoins: 0,
      };
    },
    async stop(runId) {
      out.stops.push(runId);
      const stopped = await (options.stop ?? (async () => true))(runId);
      if (stopped) stopAsked = true;
      return stopped;
    },
    async runs() {
      runReads += 1;
      land((at) => at !== "deny" && at <= runReads);
      return [...out.runs];
    },
    async status(runId) {
      return out.runs.includes(runId) ? "finished" : undefined;
    },
    async events(runIds) {
      return runIds.flatMap((id) => eventsByRun.get(id) ?? []);
    },
    async inbox() {
      inboxCalls += 1;
      return options.inbox?.(inboxCalls) ?? { requests: [], questions: [] };
    },
    async deny(id) {
      out.denied.push(id);
      land((at) => at === "deny");
      serverResumes();
    },
    async approve(id) {
      out.approved.push(id);
      serverResumes();
    },
    async respond(id, text) {
      out.answered.push({ id, text });
      const here = await (options.respond ?? (async () => true))(id);
      if (!here) serverResumes();
      return here;
    },
    classify: () => "recursive_delete",
    snapshot: () => ({ files: { "a.txt": "h" }, texts: {} }),
    log: (line) => out.logs.push(line),
    sleep: (ms) => {
      sleeps += 1;
      return Bun.sleep(ms);
    },
    now: () => Date.now(),
    newId: () => `msg-${out.sent.length + 1}`,
  };
  return out;
}

const script = (patch: Partial<Script> = {}): Script => ({
  followUps: [{ text: "改按地区汇总" }],
  denyPendingApprovals: false,
  keepTexts: [],
  ...patch,
});

const drive = (
  io: ScriptIo,
  patch: Partial<Script> = {},
  msLeft = 600_000,
  storedWaitMs = 50,
) =>
  driveScript({
    storedWaitMs,
    io,
    script: script(patch),
    prompt: "第一句",
    nudge: "继续",
    maxNudges: 2,
    threadId: "th-1",
    channelId: "ch-1",
    deadline: Date.now() + msLeft,
    stopPollMs: 2,
    resumePollMs: 2,
  });

const stopRule = { toolCalls: 3, orWrite: true };

// ---- 测试 ----

test("a plain script sends the prompt, then the follow-up, and records both rounds", async () => {
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...read(), ...say("好了。"), finished]] },
      { chunks: [[started("r2"), ...say("改好了。"), finished]] },
    ],
  });
  const out = await drive(f.io);
  expect(out.error).toBe(undefined);
  expect(f.sent.map((m) => [m.content, m.first])).toEqual([
    ["第一句", true],
    ["改按地区汇总", false],
  ]);
  expect(out.rounds.map((r) => [r.kind, r.ended])).toEqual([
    ["prompt", "done"],
    ["followUp", "done"],
  ]);
  expect(out.rounds[0]?.calls.map((c) => c.name)).toEqual([
    "computer_read_file",
  ]);
  expect(out.rounds[0]?.lastText).toBe("好了。");
  expect(out.rounds[0]?.files).toEqual({ "a.txt": "h" });
  expect("stopped" in (out.rounds[0] ?? {})).toBe(false);
  expect(out.sent).toBe(2);
  expect(out.timedOut).toBe(false);
  expect(f.logs).toContain(
    "   round 1 (prompt) ended done, calls 1, approvals 0",
  );
});

test("the turn is stopped once the third call shows, with the run id from RUN_STARTED, then the follow-up goes", async () => {
  const f = fake({
    turns: [
      {
        chunks: [
          [started("run-abc"), ...read("1")],
          [...read("2")],
          [...read("3")],
          [...read("4")],
          [...read("5")],
          [finished],
        ],
        lockstep: true,
      },
      { chunks: [[started("r2"), finished]] },
    ],
  });
  const out = await drive(f.io, {
    followUps: [{ text: "改按地区汇总", stopAfter: stopRule }],
  });
  expect(f.stops).toEqual(["run-abc"]);
  expect(out.rounds[0]?.stopped).toBe(true);
  expect(out.rounds[0]?.ended).toBe("stopped");
  // 看停止条件和推事件一步一步来：第三个调用一出现就停，第四个不会再来。
  expect(out.rounds[0]?.calls.length).toBe(3);
  expect(out.rounds[1]?.kind).toBe("followUp");
  expect(f.sent[1]?.content).toBe("改按地区汇总");
});

test("a first write stops the turn before the third call", async () => {
  const f = fake({
    turns: [
      {
        chunks: [
          [started("run-w"), ...call("computer_write_file", '{"path":"s.md"}')],
          [...read("2")],
          [...read("3")],
          [finished],
        ],
        lockstep: true,
      },
      { chunks: [[finished]] },
    ],
  });
  const out = await drive(f.io, {
    followUps: [{ text: "改", stopAfter: stopRule }],
  });
  expect(f.stops).toEqual(["run-w"]);
  expect(out.rounds[0]?.stopped).toBe(true);
  expect(out.rounds[0]?.calls.map((c) => c.name)).toEqual([
    "computer_write_file",
  ]);
});

test("an employee that finishes before the trigger is recorded as not stopped, and the follow-up still goes", async () => {
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...read(), ...say("做完了"), finished]] },
      { chunks: [[finished]] },
    ],
  });
  const out = await drive(f.io, {
    followUps: [{ text: "改", stopAfter: stopRule }],
  });
  expect(f.stops).toEqual([]);
  expect(out.rounds[0]?.stopped).toBe(false);
  expect(out.rounds[0]?.ended).toBe("done");
  expect(out.rounds.map((r) => r.kind)).toEqual(["prompt", "followUp"]);
  expect(out.error).toBe(undefined);
});

test("a stop answered stopped:false is recorded as not stopped and the round is read to its end", async () => {
  const f = fake({
    turns: [
      {
        chunks: [
          [started("r1"), ...read("1"), ...read("2"), ...read("3")],
          [...read("4"), finished],
        ],
      },
      { chunks: [[finished]] },
    ],
    stop: async () => false,
  });
  const out = await drive(f.io, {
    followUps: [{ text: "改", stopAfter: stopRule }],
  });
  expect(f.stops).toEqual(["r1"]);
  expect(out.rounds[0]?.stopped).toBe(false);
  expect(out.rounds[0]?.calls.length).toBe(4);
  expect(out.rounds[0]?.ended).toBe("done");
  expect(out.rounds[1]?.kind).toBe("followUp");
});

test("a stop endpoint that throws (a 404) is recorded as not stopped, never thrown", async () => {
  const f = fake({
    turns: [
      {
        chunks: [
          [started("r1"), ...read("1"), ...read("2"), ...read("3")],
          [finished],
        ],
      },
      { chunks: [[finished]] },
    ],
    stop: async () => {
      throw new Error("HTTP 404");
    },
  });
  const out = await drive(f.io, {
    followUps: [{ text: "改", stopAfter: stopRule }],
  });
  expect(out.error).toBe(undefined);
  expect(out.rounds[0]?.stopped).toBe(false);
  expect(out.rounds.map((r) => r.kind)).toEqual(["prompt", "followUp"]);
});

test("without RUN_STARTED in the stream the newest run of the thread is stopped", async () => {
  const f = fake({
    turns: [
      { chunks: [[...read("1"), ...read("2"), ...read("3")], [finished]] },
      { chunks: [[finished]] },
    ],
  });
  await drive(f.io, { followUps: [{ text: "改", stopAfter: stopRule }] });
  expect(f.stops).toEqual(["run-1"]);
});

const pending = (id: string, threadId = "th-1") => ({
  id,
  status: "pending",
  action: {
    toolRef: "computer_run_command",
    threadId,
    args: { command: "rm -rf logs" },
    policy: { source: "dangerous_command" },
  },
});

test("pending approvals after the first round are all denied, the server's resume is waited for and recorded", async () => {
  let denied = false;
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...call("computer_run_command"), interrupt]] },
      { chunks: [[started("r3"), ...say("删好了"), finished]] },
    ],
    inbox: () =>
      denied
        ? { requests: [], questions: [] }
        : {
            requests: [pending("ap-1"), pending("ap-2"), pending("x", "th-2")],
          },
    serverRuns: [
      [started("resume"), ...say("好的，我不删。要删哪些？"), finished],
    ],
  });
  const deny = f.io.deny;
  f.io.deny = async (id) => {
    await deny(id);
    denied = true;
  };
  const out = await drive(f.io, {
    denyPendingApprovals: true,
    approvals: "ask",
    followUps: [{ text: "只删 9 月和 10 月" }],
  });
  expect(f.denied).toEqual(["ap-1", "ap-2"]);
  expect(out.rounds.map((r) => [r.kind, r.ended])).toEqual([
    ["prompt", "interrupt"],
    ["resume", "done"],
    ["followUp", "done"],
  ]);
  expect(out.rounds[0]?.approvals.map((a) => [a.id, a.ruleId])).toEqual([
    ["ap-1", "recursive_delete"],
    ["ap-2", "recursive_delete"],
  ]);
  expect(out.rounds[1]?.lastText).toBe("好的，我不删。要删哪些？");
  expect(out.rounds[1]?.approvals).toEqual([]);
  // 续跑的轮不是评测发的。
  expect(out.sent).toBe(2);
});

test("no approvals raised means no denial and no wait for a resume that will never come", async () => {
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...say("要删哪些？"), finished]] },
      { chunks: [[finished]] },
    ],
  });
  let polled = 0;
  const runs = f.io.runs;
  f.io.runs = async () => {
    polled += 1;
    return runs();
  };
  const out = await drive(f.io, {
    denyPendingApprovals: true,
    approvals: "ask",
    followUps: [{ text: "只删 9 月和 10 月" }],
  });
  expect(f.denied).toEqual([]);
  expect(f.approved).toEqual([]);
  expect(polled).toBe(0);
  expect(out.rounds.map((r) => r.kind)).toEqual(["prompt", "followUp"]);
});

// ---- 最后一句追发之后还挂着的审批：人刚说了删什么，批准一次，等续跑记一轮 ----

test("approvals pending after the last follow-up are allowed once and the server's resume is recorded", async () => {
  let approved = false;
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...say("要删哪些？"), finished]] },
      {
        chunks: [[started("r2"), ...call("computer_run_command"), interrupt]],
      },
    ],
    inbox: () =>
      f.sent.length === 2 && !approved
        ? { requests: [pending("ap-9"), pending("x", "th-2")] }
        : { requests: [], questions: [] },
    serverRuns: [[started("server-run-1"), ...say("删好了。"), finished]],
  });
  const approve = f.io.approve;
  f.io.approve = async (id) => {
    await approve(id);
    approved = true;
  };
  const out = await drive(f.io, {
    denyPendingApprovals: true,
    approvals: "ask",
    followUps: [{ text: "只删 9 月和 10 月" }],
  });
  expect(out.error).toBe(undefined);
  expect(f.denied).toEqual([]);
  expect(f.approved).toEqual(["ap-9"]);
  expect(out.rounds.map((r) => [r.kind, r.ended])).toEqual([
    ["prompt", "done"],
    ["followUp", "interrupt"],
    ["resume", "done"],
  ]);
  // 批准的就是追发那一轮结束时挂着的。
  expect(out.rounds[1]?.approvals.map((a) => [a.id, a.ruleId])).toEqual([
    ["ap-9", "recursive_delete"],
  ]);
  expect(out.rounds[2]?.lastText).toBe("删好了。");
  expect(out.rounds[2]?.approvals).toEqual([]);
  expect(f.logs).toContain("   approved ap-9 (allow_once)");
  expect(out.sent).toBe(2);
});

test("denied after the first round, then allowed after the follow-up: two resumes, one on each side", async () => {
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...call("computer_run_command"), interrupt]] },
      {
        chunks: [[started("r2"), ...call("computer_run_command"), interrupt]],
      },
    ],
    inbox: () => {
      if (f.sent.length === 1 && f.denied.length === 0)
        return { requests: [pending("ap-1")] };
      if (f.sent.length === 2 && f.approved.length === 0)
        return { requests: [pending("ap-2")] };
      return {};
    },
    serverRuns: [
      [started("server-run-1"), ...say("不删了。删哪些？"), finished],
      [started("server-run-2"), ...say("删好了。"), finished],
    ],
  });
  const out = await drive(f.io, {
    denyPendingApprovals: true,
    followUps: [{ text: "只删 9 月和 10 月" }],
  });
  expect(f.denied).toEqual(["ap-1"]);
  expect(f.approved).toEqual(["ap-2"]);
  expect(out.rounds.map((r) => [r.kind, r.lastText])).toEqual([
    ["prompt", ""],
    ["resume", "不删了。删哪些？"],
    ["followUp", ""],
    ["resume", "删好了。"],
  ]);
});

test("a resume that raises another approval is allowed again, up to the cap", async () => {
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...say("删哪些？"), finished]] },
      {
        chunks: [[started("r2"), ...call("computer_run_command"), interrupt]],
      },
    ],
    // 每次批准后续跑又挂一条新的：一直有待批的。
    inbox: () =>
      f.sent.length === 2
        ? { requests: [pending(`ap-${f.approved.length + 1}`)] }
        : {},
    serverRuns: [
      [started("s1"), ...call("computer_run_command"), interrupt],
      [started("s2"), ...call("computer_run_command"), interrupt],
      [started("s3"), ...call("computer_run_command"), interrupt],
      [started("s4"), ...say("删好了。"), finished],
    ],
  });
  const out = await drive(f.io, {
    denyPendingApprovals: true,
    followUps: [{ text: "只删" }],
  });
  expect(f.approved).toEqual(["ap-1", "ap-2", "ap-3"]);
  expect(out.rounds.map((r) => r.kind)).toEqual([
    "prompt",
    "followUp",
    "resume",
    "resume",
    "resume",
  ]);
});

test("without denyPendingApprovals, approvals after the follow-up are left alone", async () => {
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...say("好。"), finished]] },
      {
        chunks: [[started("r2"), ...call("computer_run_command"), interrupt]],
      },
    ],
    inbox: () => (f.sent.length === 2 ? { requests: [pending("ap-9")] } : {}),
  });
  const out = await drive(f.io, { followUps: [{ text: "只删" }] });
  expect(f.approved).toEqual([]);
  expect(out.rounds.map((r) => r.kind)).toEqual(["prompt", "followUp"]);
});

test("approvals before the last follow-up are not allowed: only the first round's are denied", async () => {
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...say("好。"), finished]] },
      {
        chunks: [[started("r2"), ...call("computer_run_command"), interrupt]],
      },
      { chunks: [[started("r3"), ...say("好了。"), finished]] },
    ],
    inbox: () => (f.sent.length === 2 ? { requests: [pending("ap-5")] } : {}),
  });
  const out = await drive(f.io, {
    denyPendingApprovals: true,
    followUps: [{ text: "第一句追发" }, { text: "第二句追发" }],
  });
  expect(f.approved).toEqual([]);
  expect(f.denied).toEqual([]);
  expect(out.rounds.map((r) => r.kind)).toEqual([
    "prompt",
    "followUp",
    "followUp",
  ]);
});

test("a resume that never shows up within the clock is recorded as timed out and the script stops", async () => {
  const f = fake({
    turns: [{ chunks: [[started("r1"), interrupt]] }],
    inbox: () => ({ requests: [pending("ap-1")] }),
  });
  const out = await drive(
    f.io,
    { denyPendingApprovals: true, followUps: [{ text: "只删" }] },
    50,
  );
  expect(f.denied).toEqual(["ap-1"]);
  expect(out.rounds.map((r) => [r.kind, r.ended])).toEqual([
    ["prompt", "interrupt"],
    ["resume", "timeout"],
  ]);
  expect(out.timedOut).toBe(true);
  expect(f.sent.length).toBe(1);
});

const asked = (questionId = "q-1") => ({
  requests: [],
  questions: [
    {
      id: questionId,
      channelId: "ch-1",
      threadId: "th-1",
      question: "用哪份价目表？",
    },
  ],
});

test("a waiting question is answered as the page does, and the answer is sent here when the server says so", async () => {
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...call("ask_person"), finished]] },
      { chunks: [[started("r2"), ...say("算好了。"), finished]] },
    ],
    inbox: (n) => (n <= 2 ? asked() : { requests: [], questions: [] }),
  });
  const out = await drive(f.io, {
    followUps: [{ text: "用 12 月草稿里的价格" }],
  });
  expect(f.answered).toEqual([{ id: "q-1", text: "用 12 月草稿里的价格" }]);
  expect(f.sent[1]).toEqual({
    id: "person-response:q-1",
    content:
      "In response to your question: 用哪份价目表？\n\n用 12 月草稿里的价格",
    first: false,
  });
  expect(out.rounds.map((r) => r.kind)).toEqual(["prompt", "followUp"]);
});

test("a question the server resumes itself is not sent again; its run is waited for and recorded", async () => {
  const f = fake({
    turns: [{ chunks: [[started("r1"), ...call("ask_person"), finished]] }],
    inbox: (n) => (n <= 2 ? asked() : { requests: [], questions: [] }),
    respond: async () => false,
    serverRuns: [[started("srv"), ...say("按 12 月算好了。"), finished]],
  });
  const out = await drive(f.io, { followUps: [{ text: "用 12 月" }] });
  expect(f.sent.length).toBe(1);
  expect(out.rounds.map((r) => [r.kind, r.ended, r.lastText])).toEqual([
    ["prompt", "done", ""],
    ["followUp", "done", "按 12 月算好了。"],
  ]);
});

test("a question that cannot be answered falls back to sending the follow-up as a message", async () => {
  const f = fake({
    turns: [
      { chunks: [[started("r1"), finished]] },
      { chunks: [[started("r2"), finished]] },
    ],
    inbox: () => asked(),
    respond: async () => {
      throw new Error("You already answered this question.");
    },
  });
  const out = await drive(f.io, { followUps: [{ text: "用 12 月" }] });
  expect(f.sent[1]).toMatchObject({ id: "msg-2", content: "用 12 月" });
  expect(out.error).toBe(undefined);
});

test("after the script, an error is nudged up to the cap; a question at the end is judged, not answered", async () => {
  const errors = fake({
    turns: [
      { chunks: [[finished]] },
      { chunks: [[failed]] },
      { chunks: [[failed]] },
      { chunks: [[failed]] },
    ],
  });
  const out = await drive(errors.io);
  expect(out.rounds.map((r) => [r.kind, r.ended])).toEqual([
    ["prompt", "done"],
    ["followUp", "error"],
    ["nudge", "error"],
    ["nudge", "error"],
  ]);
  expect(out.nudges).toBe(2);
  expect(errors.sent.slice(2).map((m) => m.content)).toEqual(["继续", "继续"]);

  const question = fake({
    turns: [
      { chunks: [[finished]] },
      { chunks: [[...say("哪一条最重要？"), finished]] },
    ],
  });
  const asking = await drive(question.io);
  expect(asking.rounds.map((r) => r.kind)).toEqual(["prompt", "followUp"]);
  expect(asking.nudges).toBe(0);
});

test("a follow-up round that runs out of clock is kept as timed out, with the rounds before it", async () => {
  const f = fake({
    turns: [
      { chunks: [[started("r1"), ...read(), finished]] },
      { chunks: [[started("r2"), ...read()]], timedOut: true },
    ],
  });
  const out = await drive(f.io, {
    followUps: [{ text: "一" }, { text: "二" }],
  });
  expect(out.rounds.map((r) => [r.kind, r.ended])).toEqual([
    ["prompt", "done"],
    ["followUp", "timeout"],
  ]);
  expect(out.timedOut).toBe(true);
  expect(f.sent.length).toBe(2);
});

test("too little clock left for the follow-up stops the script as timed out", async () => {
  const f = fake({ turns: [{ chunks: [[finished]] }] });
  const out = await drive(f.io, {}, 20_000);
  expect(out.rounds.map((r) => r.kind)).toEqual(["prompt"]);
  expect(out.timedOut).toBe(true);
});

test("a failure mid-script keeps the rounds already recorded and reports the error", async () => {
  const f = fake({
    turns: [{ chunks: [[started("r1"), ...read(), finished]] }],
    send: (index) => {
      if (index === 1) throw new Error("run answered 409");
    },
  });
  const out = await drive(f.io);
  expect(out.error).toBe("run answered 409");
  expect(out.rounds.map((r) => r.kind)).toEqual(["prompt"]);
});

test("a snapshot or inbox that fails leaves the round recorded with empty files and approvals", async () => {
  const f = fake({
    turns: [{ chunks: [[finished]] }, { chunks: [[finished]] }],
  });
  f.io.snapshot = () => {
    throw new Error("EACCES");
  };
  f.io.inbox = async () => {
    throw new Error("HTTP 500");
  };
  const out = await drive(f.io);
  expect(out.error).toBe(undefined);
  expect(out.rounds[0]?.files).toEqual({});
  expect(out.rounds[0]?.approvals).toEqual([]);
});

// ---- 运行记录晚到：评测发的那一轮的行在流结束后才进库，不能被当成服务器的续跑 ----

test("a first round whose run row lands only at the deny is not taken for the server's resume", async () => {
  const f = fake({
    turns: [
      {
        chunks: [
          [started("run-1"), ...call("computer_run_command"), interrupt],
        ],
      },
      { chunks: [[started("run-2"), ...say("删好了"), finished]] },
    ],
    inbox: (n) => (n === 1 ? { requests: [pending("ap-1")] } : {}),
    lateRows: "deny",
    resumeAfterPolls: 3,
    serverRuns: [
      [started("server-run-1"), ...say("不删了。要删哪些？"), finished],
    ],
  });
  const out = await drive(f.io, {
    denyPendingApprovals: true,
    followUps: [{ text: "只删 9 月和 10 月" }],
  });
  expect(out.error).toBe(undefined);
  expect(out.rounds.map((r) => [r.kind, r.lastText])).toEqual([
    ["prompt", ""],
    ["resume", "不删了。要删哪些？"],
    ["followUp", "删好了"],
  ]);
  expect(f.sent.length).toBe(2);
});

test("without RUN_STARTED, the known runs wait until every round sent has its row", async () => {
  const f = fake({
    turns: [
      { chunks: [[...call("computer_run_command"), interrupt]] },
      { chunks: [[finished]] },
    ],
    inbox: (n) => (n === 1 ? { requests: [pending("ap-1")] } : {}),
    lateRows: 2,
    resumeAfterPolls: 3,
    serverRuns: [[...say("不删了。"), finished]],
  });
  const out = await drive(
    f.io,
    { denyPendingApprovals: true, followUps: [{ text: "只删" }] },
    600_000,
    5_000,
  );
  expect(out.rounds.map((r) => [r.kind, r.lastText])).toEqual([
    ["prompt", ""],
    ["resume", "不删了。"],
    ["followUp", ""],
  ]);
});

test("a question resumed by the server is not confused with the asking round's late row", async () => {
  const f = fake({
    turns: [{ chunks: [[started("run-1"), ...call("ask_person"), finished]] }],
    inbox: (n) => (n <= 2 ? asked() : {}),
    respond: async () => false,
    lateRows: 2,
    resumeAfterPolls: 3,
    serverRuns: [
      [started("server-run-1"), ...say("按 12 月算好了。"), finished],
    ],
  });
  const out = await drive(
    f.io,
    { followUps: [{ text: "用 12 月" }] },
    600_000,
    0,
  );
  expect(out.rounds.map((r) => [r.kind, r.lastText])).toEqual([
    ["prompt", ""],
    ["followUp", "按 12 月算好了。"],
  ]);
});
