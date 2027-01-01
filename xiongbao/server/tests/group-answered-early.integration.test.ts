/**
 * 本人答完以后，群里停下来的活由哪一轮接着做。两种以前会就此停住、也没有人说一声的：
 * - 「再催」在员工的群对话里跑一轮，不写群消息行；它停下来等批准或者等本人到电脑前，没有哪一行在等。
 * - 审批单已经摆在本人面前，那一轮还在列电脑上留下的文件，它的行还没写成「等待」，本人就同意了。
 * 真的：群存储、审批、看板、催办、运行器、对话占用、轮末列文件、等电脑的巡查。假的：模型、要批准的动作、电脑。
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { eq } from "drizzle-orm";
import { type Observable, of } from "rxjs";
import { approvalAction, currentApprovalContext } from "../src/approvals/types";
import { configureTurnArtifacts } from "../src/computer/turn-artifacts";
import { tasks, workItems } from "../src/db/schema";
import {
  createGroupTurnRunner,
  createTurnRunner,
} from "../src/routines/run-turn";
import { createDelivery } from "../src/tasks/delivery";
import { createNudgeRuns } from "../src/tasks/nudge-run";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { oneAtATime } from "../src/threads/one-at-a-time";
import { groupParkedWorld } from "./support/group-parked-world";
import {
  COMPUTER,
  database,
  listingFiles,
  runner,
  SaysAll,
  setUp,
  snapshotOf,
  tearDown,
} from "./support/parked-world";

beforeAll(setUp);
afterEach(() => configureTurnArtifacts(undefined));
afterAll(async () => {
  await asPlatform(() => database.delete(workItems));
  await tearDown();
});

/** 手上没有动作的结果就去发邮件（要批准）；有了结果就接着说完。`plain`：只说一句。 */
class Mails extends SaysAll {
  plain = false;
  wentOn = 0;
  override run(input: RunAgentInput): Observable<BaseEvent> {
    const { threadId, runId } = input;
    this.ran += 1;
    const answered = input.messages.at(-1)?.role === "tool";
    if (this.plain || answered) {
      if (answered) this.wentOn += 1;
      const messageId = `reply-${runId}`;
      return of(
        { type: EventType.RUN_STARTED, threadId, runId },
        { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId,
          delta: answered ? "邮件发出去了，接着做完了" : "我接下了，在做",
        },
        { type: EventType.TEXT_MESSAGE_END, messageId },
        { type: EventType.RUN_FINISHED, threadId, runId },
      ) as Observable<BaseEvent>;
    }
    const toolCallId = `mail-${runId}`;
    return of(
      { type: EventType.RUN_STARTED, threadId, runId },
      {
        type: EventType.TOOL_CALL_START,
        toolCallId,
        toolCallName: "mail_send",
      },
      { type: EventType.TOOL_CALL_ARGS, toolCallId, delta: "{}" },
      { type: EventType.TOOL_CALL_END, toolCallId },
      { type: EventType.RUN_FINISHED, threadId, runId },
    ) as Observable<BaseEvent>;
  }
}

async function realWorld() {
  const agent = new Mails({ agentId: "mails" });
  let g: Awaited<ReturnType<typeof groupParkedWorld>>;
  const asked: string[] = [];
  const askedIn: string[] = [];
  const mail = (agentId: string) => ({
    definition: { name: "mail_send", description: "", parameters: {} },
    execute: async () => {
      const continuation = currentApprovalContext();
      const opened = await g.approvals.open(
        approvalAction({
          actorId: g.w.id,
          botId: agentId,
          toolRef: "mcp/mail/send",
          effect: "write",
          scope: "project",
          args: {},
          target: {},
          continuation,
        } as never),
      );
      asked.push(opened.id);
      askedIn.push(continuation?.runId ?? "");
      throw new HeadlessToolSuspension("等批准", {
        kind: "approval",
        approvalId: opened.id,
      });
    },
  });
  const options = () =>
    ({
      ...g.w.ports,
      // 运行器按员工号认跟进的卡，和正式的一样给对。
      buildAgentFor: async () => Object.assign(agent, { agentId: g.bots[0] }),
      toolsForTurn: async (turn: { agentId?: string }) => [
        COMPUTER,
        mail(turn?.agentId ?? (g.bots[0] as string)),
      ],
    }) as never;
  g = await groupParkedWorld({
    turn: (input) => createGroupTurnRunner(options())(input as never) as never,
    // index.ts 的 waitingContinuationRunner。
    resumed: (input) =>
      oneAtATime(
        (turn) => runner.hold(turn),
        createTurnRunner(options()),
      )(input as never),
  });
  const state = async (approvalId: string, key?: string) => ({
    executed: g.seen.executed,
    wentOn: agent.wentOn,
    line: key
      ? (await g.lines(key)).map(({ status, text }) => ({ status, text }))
      : undefined,
    request: (await g.requests()).find(({ id }) => id === approvalId)?.status,
    queue: await asPlatform(() =>
      database
        .select({ done: workItems.finishedAt, why: workItems.lastError })
        .from(workItems)
        .where(eq(workItems.key, approvalId)),
    ),
    cards: (await g.cards()).map(
      ({ status, lastError, tracked, source, title }) => ({
        status,
        lastError,
        tracked,
        source,
        title,
      }),
    ),
    said: g.seen.said,
  });
  const again = async (approvalId: string) => {
    await g.due(approvalId);
    await g.tick();
  };
  return { g, agent, asked, askedIn, state, again, options };
}
type Real = Awaited<ReturnType<typeof realWorld>>;

/** 群里派的活，员工接下了、还没交；本人点「再催」。 */
async function nudge({ g, agent, options }: Real) {
  agent.plain = true;
  await g.send("@Ada 整理周报");
  await g.sweep();
  agent.plain = false;
  const ada = g.bots[0] as string;
  const delivery = createDelivery(database);
  const [card] = await g.cards();
  const taskId = card?.id as string;
  // 网页上「开始跟进」走的：对话号由服务端自己从群里查。
  const tracked = await delivery
    .track(g.w.id, taskId, {
      kind: "person",
      userId: g.w.id,
    } as never)
    .catch((error: unknown) => error);
  const [now] = await g.cards();
  await asPlatform(() =>
    database
      .update(tasks)
      .set({ status: "running", acceptedAt: new Date() })
      .where(eq(tasks.id, taskId)),
  );
  const rounds = createNudgeRuns({
    database,
    delivery,
    runner: runner as never,
    runTurn: createTurnRunner(options()),
  } as never);
  const outcome = await rounds.nudgeNow(g.w.id, taskId, {
    actor: { kind: "person", userId: g.w.id } as never,
    now: new Date(),
    timeZone: "Asia/Shanghai",
  });
  return {
    outcome,
    tracked,
    sameThread: now?.threadRef === (await g.thread(ada)),
    thread: await g.thread(ada),
    taskId,
  };
}

test("催办那一轮等批准：本人同意以后员工接着做", async () => {
  const real = await realWorld();
  const { g, asked, state } = real;
  const began = await nudge(real);
  expect(began.outcome.ok).toBe(true);
  expect(began.sameThread).toBe(true);
  for (let at = 0; at < 100 && asked.length === 0; at += 1) await Bun.sleep(20);
  // 那一轮已经收完尾。
  await Bun.sleep(400);
  expect(
    await runAsTenant(g.w.id, () =>
      runner.isRunning({ threadId: began.thread } as never),
    ),
  ).toBe(false);
  const approvalId = asked[0] as string;
  await g.decide(approvalId);
  await g.tick();
  for (let at = 0; at < 3 && real.agent.wentOn === 0; at += 1)
    await real.again(approvalId);
  const end = await state(approvalId);
  expect(end).toMatchObject({ executed: 1, wentOn: 1, request: "completed" });
}, 30_000);

test("催办那一轮请本人到电脑前：本人弄好以后员工接着做", async () => {
  const real = await realWorld();
  const { g, agent, asked } = real;
  const began = await nudge(real);
  expect(began.outcome.ok).toBe(true);
  for (let at = 0; at < 100 && asked.length === 0; at += 1) await Bun.sleep(20);
  await Bun.sleep(300);
  const runId = real.askedIn[0] as string;
  // index.ts 的 continueWaitingTurn。
  g.w.resumeDeps.continueTurn = ({ snapshot, result, messageId, waitKey }) =>
    g.groups.continueWaiting(
      waitKey,
      (hooks) =>
        oneAtATime(
          (turn) => runner.hold(turn),
          createTurnRunner(real.options()),
        )({
          ...hooks,
          ownerUserId: g.w.id,
          routineId: "computer-wait",
          agentId: g.bots[0] as string,
          threadId: snapshot.threadId,
          instruction: "",
          initiator: snapshot.initiator ?? { kind: "person" },
          continuation: { snapshot, result, messageId },
        } as never),
      {
        threadId: snapshot.threadId,
        runRef: snapshot.cardRef ?? snapshot.runId,
      },
    );
  const wait = await runAsTenant(g.w.id, () =>
    g.w.store.open({
      ownerUserId: g.w.id,
      botId: g.bots[0] as string,
      kind: "help",
      requestId: g.w.handoff.id,
      label: "请登录",
      toolCallId: `mail-${runId}`,
      threadId: began.thread,
      // 那一轮停在的那个工具调用，号要对上，运行器才认得是接着它做。
      continuation: JSON.parse(
        JSON.stringify({
          ...snapshotOf(g.w, { runId }),
          threadId: began.thread,
        }).replaceAll("call-1", `mail-${runId}`),
      ),
    } as never),
  );
  expect(wait).toBeTruthy();
  g.w.handoff.status = "done";
  for (let at = 0; at < 3 && agent.wentOn === 0; at += 1) await g.w.tick();
  const end = {
    wentOn: agent.wentOn,
    waits: (await g.w.waits()).map(({ status }) => status),
    recorded: g.w.recorded,
    cards: (await g.cards()).map(
      ({ status, lastError, tracked, source, title }) => ({
        status,
        lastError,
        tracked,
        source,
        title,
      }),
    ),
    logs: g.w.logs,
  };
  expect(end.wentOn).toBe(1);
}, 30_000);

test("群里那一轮还在列文件时本人就同意：收完尾以后员工接着做", async () => {
  const real = await realWorld();
  const { g, asked, state, again } = real;
  const files = listingFiles();
  const key = await g.send("@Ada 发邮件");
  const swept = g.sweep();
  await files.listing;
  const approvalId = asked[0] as string;
  // 这时审批已经摆在本人面前了。
  expect((await g.requests())[0]?.status).toBe("pending");
  await g.decide(approvalId);
  await g.tick();
  expect(await state(approvalId, key)).toMatchObject({
    executed: 1,
    wentOn: 0,
  });
  files.release();
  await swept;
  configureTurnArtifacts(undefined);
  for (let at = 0; at < 3; at += 1) await again(approvalId);
  const end = await state(approvalId, key);
  expect(end).toMatchObject({
    executed: 1,
    wentOn: 1,
    request: "completed",
    line: [{ status: "completed", text: "邮件发出去了，接着做完了" }],
  });
}, 30_000);

test("那一轮的行还在等上一件时，下一件就被同意了：不收掉，等它收完尾再来；已经结束的行照旧收掉", async () => {
  const real = await realWorld();
  const { g, asked, askedIn } = real;
  const key = await g.send("@Ada 发邮件");
  await g.sweep();
  expect((await g.lines(key))[0]?.status).toBe("waiting");
  const threadId = await g.thread(g.bots[0] as string);
  let went = 0;
  const next = (id: string) =>
    runAsTenant(g.w.id, () =>
      g.groups.continueWaiting(
        id,
        async () => {
          went += 1;
          return { replyText: "接着做" };
        },
        // 接着做的那一轮再开的审批，快照里的 cardRef 是群消息那一轮。
        { threadId, runRef: askedIn[0] as string },
      ),
    ).catch((error: Error) => error.name);
  expect(await next("another-approval")).toBe("ThreadBusyError");
  expect(went).toBe(0);
  await g.decide(asked[0] as string);
  await g.tick();
  expect((await g.lines(key))[0]?.status).toBe("completed");
  expect(await next("another-approval")).toEqual({
    replyText: "",
    stopped: true,
  });
  expect(went).toBe(0);
}, 30_000);

test("催办那一轮等本人时，员工被移出群：弄好以后不接着做", async () => {
  const real = await realWorld();
  const { g } = real;
  const began = await nudge(real);
  expect(began.outcome.ok).toBe(true);
  await Bun.sleep(400);
  await runAsTenant(g.w.id, () =>
    g.groups.removeBots(g.w.id, g.channel.id, [g.bots[0] as string]),
  );
  let went = 0;
  const said = await runAsTenant(g.w.id, () =>
    g.groups.continueWaiting(
      "wait-of-nudge",
      async () => {
        went += 1;
        return { replyText: "接着做" };
      },
      { threadId: began.thread, runRef: real.askedIn[0] as string },
    ),
  );
  expect({ went, said }).toEqual({
    went: 0,
    said: { replyText: "", stopped: true },
  });
}, 30_000);
