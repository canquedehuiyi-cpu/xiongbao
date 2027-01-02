/**
 * 一位员工停下来问了本人，群里那一行没在等这一件：什么时候一会儿再来，什么时候收掉。等错了会占住这段对话的队，后面的审批都
 * 做不了；收错了本人同意过的活就没人接着做。真的：群存储、审批闸门、看板、运行器、审批队列、内置员工停下来的那一层。
 * 假的：模型、发邮件。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import {
  executeNativeApprovalTool,
  nativeApprovalRun,
  nativeRunScope,
  withinNativeRun,
} from "@xiongbao/toolkit/native-approval";
import { eq } from "drizzle-orm";
import { Observable, of } from "rxjs";
import { createApprovalService } from "../src/approvals/service";
import { approvalAction, currentApprovalContext } from "../src/approvals/types";
import { createGroupStore } from "../src/channels/group";
import { approvalRequests, workItems } from "../src/db/schema";
import {
  createGroupTurnRunner,
  createTurnRunner,
} from "../src/routines/run-turn";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import { oneAtATime } from "../src/threads/one-at-a-time";
import { groupParkedWorld } from "./support/group-parked-world";
import {
  database,
  runner,
  SaysAll,
  setUp,
  snapshotOf,
  tearDown,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(async () => {
  await asPlatform(() => database.delete(workItems));
  await tearDown();
});

const speaks = (input: RunAgentInput, text: string) => {
  const { threadId, runId } = input;
  const messageId = `reply-${runId}`;
  return of(
    { type: EventType.RUN_STARTED, threadId, runId },
    { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: text },
    { type: EventType.TEXT_MESSAGE_END, messageId },
    { type: EventType.RUN_FINISHED, threadId, runId },
  ) as Observable<BaseEvent>;
};

class TwoMails extends SaysAll {
  scope = nativeRunScope();
  wentOn = 0;
  /** 接着做的那一轮看到「给李四的那封没有做」，再发一次。 */
  again = false;
  send: (args: unknown) => Promise<string> = async () => "";
  override run(input: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    if (input.messages.at(-1)?.role === "tool") {
      this.wentOn += 1;
      if (!this.again) return speaks(input, "接着做完了");
      this.again = false;
      return this.asks(input, ["li"]);
    }
    return this.asks(input, ["zhang", "li"]);
  }
  private asks(input: RunAgentInput, people: string[]) {
    const { threadId, runId } = input;
    // 内置员工：模型一步里发出两个调用，AI SDK 把两个工具一起开始。
    return nativeApprovalRun(
      input,
      () =>
        new Observable<BaseEvent>((out) => {
          out.next({ type: EventType.RUN_STARTED, threadId, runId } as never);
          const calls = people.map((to) => ({
            id: `mail-${to}-${runId}`,
            args: { to },
          }));
          for (const { id, args } of calls) {
            out.next({
              type: EventType.TOOL_CALL_START,
              toolCallId: id,
              toolCallName: "mail_send",
            } as never);
            out.next({
              type: EventType.TOOL_CALL_ARGS,
              toolCallId: id,
              delta: JSON.stringify(args),
            } as never);
            out.next({
              type: EventType.TOOL_CALL_END,
              toolCallId: id,
            } as never);
          }
          for (const { id, args } of calls)
            void withinNativeRun(this.scope, () =>
              executeNativeApprovalTool(
                "mail_send",
                args,
                id,
                { kind: "person" } as never,
                () => this.send(args),
              ),
            )().catch(() => undefined);
        }),
      this.scope,
    );
  }
}

async function parked() {
  const agent = new TwoMails({ agentId: "two" });
  let g: Awaited<ReturnType<typeof groupParkedWorld>>;
  const options = () =>
    ({
      ...g.w.ports,
      // 正式的每一轮都新造一个员工：上一轮留下的「还没答的中断」不带过来。
      buildAgentFor: async () =>
        Object.assign(agent, { agentId: g.bots[0], pendingInterrupts: [] }),
      toolsForTurn: async () => [],
    }) as never;
  g = await groupParkedWorld({
    turn: (input) => createGroupTurnRunner(options())(input as never) as never,
    resumed: (input) =>
      oneAtATime(
        (turn) => runner.hold(turn),
        createTurnRunner(options()),
      )(input as never),
  });
  // 真的闸门（approvals/service.ts `gate`）：本人开着「改动前先问我」。
  await runAsTenant(g.w.id, () => g.approvals.setEnabled(g.w.id, true));
  const service = createApprovalService(g.approvals, undefined, undefined, {
    settlement: "database",
  });
  agent.send = async (args) => {
    await service.gate({
      actorId: g.w.id,
      botId: g.bots[0] as string,
      toolRef: "mcp/mail/send",
      effect: "write",
      scope: "project",
      args,
      target: {},
      continuation: currentApprovalContext(),
    } as never);
    throw new Error("这里的每一步都该先问");
  };
  const key = await g.send("@Ada 给张三和李四各发一封邮件");
  await g.sweep();
  const requests = await asPlatform(() =>
    database
      .select({ id: approvalRequests.id, status: approvalRequests.status })
      .from(approvalRequests)
      .where(eq(approvalRequests.ownerUserId, g.w.id)),
  );
  const waiting = await runAsTenant(g.w.id, async () => {
    for (const { id } of requests) {
      const standing = await createGroupStore(database, () => "").waitingFor(
        id,
      );
      if (standing) return id;
    }
  });
  const answer = async (id: string, decision: "allow_once" | "deny") => {
    await withSignInFrame(
      async () => ({ userId: g.w.id, via: "own" as const }),
      () =>
        runAsTenant(g.w.id, () =>
          g.approvals.decide(g.w.id, id, decision, "web"),
        ),
    );
  };
  const passes = async (many: number) => {
    for (let at = 0; at < many; at += 1) {
      await asPlatform(() =>
        database.update(workItems).set({ runAt: new Date(0) }),
      );
      await g.tick();
    }
  };
  const look = async () => ({
    line: (await g.lines(key)).map(({ status, text }) => ({ status, text })),
    requests: (await g.requests()).map(({ id, status }) => ({
      which: id === waiting ? "群里那一行在等的" : "另一张",
      status,
    })),
    queue: (
      await asPlatform(() =>
        database
          .select({
            key: workItems.key,
            attempts: workItems.attempts,
            done: workItems.finishedAt,
            why: workItems.lastError,
          })
          .from(workItems)
          .where(eq(workItems.kind, "approval.resume")),
      )
    ).map(({ key: id, attempts, done, why }) => ({
      which: id === waiting ? "群里那一行在等的" : "另一张",
      attempts,
      done: done !== null,
      why,
    })),
    executed: g.seen.executed,
    wentOn: agent.wentOn,
  });
  return {
    g,
    agent,
    key,
    requests,
    waiting: waiting as string,
    other: requests.find(({ id }) => id !== waiting)?.id as string,
    answer,
    passes,
    look,
  };
}

test("两张审批都开着：先同意另一张，再同意群里那一行在等的那张", async () => {
  const p = await parked();
  expect(p.requests.map(({ status }) => status)).toEqual([
    "pending",
    "pending",
  ]);
  await p.answer(p.other, "allow_once");
  await p.passes(3);
  await p.answer(p.waiting, "allow_once");
  await p.passes(40);
  const end = await p.look();
  expect(end.line[0]?.status).toBe("completed");
  expect(end.executed).toBe(2);
}, 30_000);

test("两张审批都开着：先拒绝另一张，再同意群里那一行在等的那张", async () => {
  const p = await parked();
  await p.answer(p.other, "deny");
  await p.passes(2);
  await p.answer(p.waiting, "allow_once");
  await p.passes(40);
  const end = await p.look();
  expect(end.line[0]?.status).toBe("completed");
  expect(end.executed).toBe(1);
}, 30_000);

test("先同意群里那一行在等的那张，再同意另一张", async () => {
  const p = await parked();
  await p.answer(p.waiting, "allow_once");
  await p.answer(p.other, "allow_once");
  await p.passes(6);
  const end = await p.look();
  expect(end.line[0]?.status).toBe("completed");
}, 30_000);

test("按顺序都同意了；接着做的那一轮又问了一次给李四的那封，本人再同意", async () => {
  const p = await parked();
  p.agent.again = true;
  await p.answer(p.waiting, "allow_once");
  await p.answer(p.other, "allow_once");
  await p.passes(1);
  const third = (await p.g.requests()).find(
    ({ id, status }) =>
      status === "pending" && id !== p.waiting && id !== p.other,
  )?.id as string;
  expect(third).toBeTruthy();
  await p.passes(3);
  await p.answer(third, "allow_once");
  await p.passes(40);
  const end = await p.look();
  expect(end.line[0]?.status).toBe("completed");
}, 30_000);

test("先同意了另一张，同一位员工在这个群里后来的活照样能批", async () => {
  const p = await parked();
  await p.answer(p.other, "allow_once");
  await p.passes(1);
  const before = new Set((await p.g.requests()).map(({ id }) => id));
  const later = await p.g.send("@Ada 再给他们各发一封");
  await p.g.sweep();
  const asked = (await p.g.requests()).filter(({ id }) => !before.has(id));
  const store = createGroupStore(database, () => "");
  let second = "";
  for (const { id } of asked)
    if (await runAsTenant(p.g.w.id, () => store.waitingFor(id))) second = id;
  await p.answer(second, "allow_once");
  await p.passes(20);
  const line = (await p.g.lines(later)).map(({ status, text }) => ({
    status,
    text,
  }));
  expect(line[0]?.status).toBe("completed");
}, 30_000);

test("接着做的那一轮还在收尾时，新问的审批就被同意了", async () => {
  let wentOn = 0;
  let first = { runId: "", threadId: "", agentId: "" };
  const g: Awaited<ReturnType<typeof groupParkedWorld>> =
    await groupParkedWorld({
      turn: async ({ agentId, runId, threadId }) => {
        first = { agentId, runId, threadId };
        const wait = await runAsTenant(g.w.id, () =>
          g.w.store.open({
            ownerUserId: g.w.id,
            botId: agentId,
            kind: "help",
            requestId: g.w.handoff.id,
            label: "请登录",
            toolCallId: "call-1",
            threadId,
            continuation: { ...snapshotOf(g.w, { runId }), threadId },
          } as never),
        );
        throw new HeadlessToolSuspension("等他到电脑前", {
          kind: "computer",
          waitId: wait?.id,
        } as never);
      },
      resumed: async (input) => {
        input.onStarted?.();
        wentOn += 1;
        return { replyText: "邮件发出去了" };
      },
    });
  const key = await g.send("@Ada 发一封邮件");
  await g.sweep();
  expect((await g.lines(key))[0]?.status).toBe("waiting");
  const asked = Promise.withResolvers<string>();
  const over = Promise.withResolvers<void>();
  let carried = 0;
  g.w.resumeDeps.continueTurn = ({ snapshot, waitKey }) =>
    g.groups.continueWaiting(
      waitKey,
      async () => {
        carried += 1;
        const { id } = await g.approvals.open(
          approvalAction({
            actorId: g.w.id,
            botId: first.agentId,
            toolRef: "mcp/mail/send",
            effect: "write",
            scope: "project",
            args: {},
            target: {},
            continuation: {
              ...snapshot,
              runId: "again-1",
              cardRef: first.runId,
              toolCallId: "call-2",
            },
          } as never),
        );
        asked.resolve(id);
        await over.promise;
        throw new HeadlessToolSuspension("等批准", {
          kind: "approval",
          approvalId: id,
        });
      },
      {
        threadId: snapshot.threadId,
        runRef: snapshot.cardRef ?? snapshot.runId,
      },
    );
  g.w.handoff.status = "done";
  const going = g.w.tick();
  const id = await asked.promise;
  await g.decide(id);
  await g.tick();
  expect({
    wentOn,
    executed: g.seen.executed,
    line: (await g.lines(key))[0]?.status,
  }).toEqual({
    wentOn: 0,
    executed: 1,
    line: "waiting",
  });
  over.resolve();
  await going;
  for (let at = 0; at < 3; at += 1) {
    await g.due(id);
    await g.tick();
  }
  expect({
    wentOn,
    carried,
    executed: g.seen.executed,
    line: (await g.lines(key)).map(({ status, text }) => ({ status, text })),
  }).toEqual({
    wentOn: 1,
    carried: 1,
    executed: 1,
    line: [{ status: "completed", text: "邮件发出去了" }],
  });
}, 30_000);

test("群消息两次都没跑完：答了的审批收尾，同一段对话后面的审批照做", async () => {
  let down = true;
  const asked: string[] = [];
  const g: Awaited<ReturnType<typeof groupParkedWorld>> =
    await groupParkedWorld({
      turn: async ({ agentId, runId, threadId }) => {
        // 第一次倒在第一位员工手上，什么也没问。
        if (down && agentId === g.bots[0]) return new Promise<never>(() => {});
        const { id } = await g.approvals.open(
          approvalAction({
            actorId: g.w.id,
            botId: agentId,
            toolRef: "mcp/mail/send",
            effect: "write",
            scope: "project",
            args: {},
            target: {},
            continuation: {
              runId,
              threadId,
              toolCallId: `mail-${runId}`,
              toolName: "mcp/mail/send",
              args: {},
              messages: [{ id: "u", role: "user", content: "发邮件" }],
              state: {},
              context: [],
              forwardedProps: {},
              initiator: { kind: "person" },
            },
          } as never),
        );
        asked.push(id);
        // 第二次倒在问完以后、这一轮收尾以前。
        if (down) return new Promise<never>(() => {});
        throw new HeadlessToolSuspension("等批准", {
          kind: "approval",
          approvalId: id,
        });
      },
      resumed: async (input) => {
        input.onStarted?.();
        return { replyText: "邮件发出去了" };
      },
    });
  const ada = g.bots[0] as string;
  const key = await g.send("@Ada @Grace 各发一封邮件");
  /** 一台服务器领了这条消息，做到一半倒了：它不再续，到期了别人才领得到。 */
  const serverDies = async () => {
    void g.sweep().catch(() => undefined);
    await Bun.sleep(400);
    await asPlatform(() =>
      database
        .update(workItems)
        .set({ leaseUntil: new Date(0), claimedBy: null })
        .where(eq(workItems.key, key)),
    );
  };
  await serverDies();
  await serverDies();
  // 又起来了，巡查了几次：这条消息没有人再领。
  for (let at = 0; at < 3; at += 1) await g.sweep();
  const lines = (await g.lines(key)).map(({ id, status }) => ({
    who: id.endsWith(ada) ? "Ada" : "Grace",
    status,
  }));
  expect(lines).toContainEqual({ who: "Grace", status: "running" });
  const first = asked[0] as string;
  await g.decide(first);
  for (let at = 0; at < 20; at += 1) {
    await g.due(first);
    await g.tick();
  }
  const state = async (id: string) =>
    (await g.requests()).find((request) => request.id === id)?.status;
  const why = (
    await asPlatform(() =>
      database
        .select({ done: workItems.finishedAt, why: workItems.lastError })
        .from(workItems)
        .where(eq(workItems.key, first)),
    )
  )[0];
  down = false;
  const later = await g.send("@Grace 再发一封");
  await g.sweep();
  const second = asked.at(-1) as string;
  expect(second).not.toBe(first);
  expect((await g.lines(later))[0]?.status).toBe("waiting");
  await g.decide(second);
  for (let at = 0; at < 20; at += 1) {
    await g.due(first);
    await g.due(second);
    await g.tick();
  }
  const end = {
    first: await state(first),
    why,
    second: await state(second),
    later: (await g.lines(later)).map(({ status, text }) => ({ status, text })),
    executed: g.seen.executed,
  };
  expect(end.later).toEqual([{ status: "completed", text: "邮件发出去了" }]);
  expect(end.first).toBe("completed");
}, 30_000);

test("放弃重试时那一行还没写完：写完以后不能一直等着", async () => {
  const asked = Promise.withResolvers<string>();
  const over = Promise.withResolvers<void>();
  const g: Awaited<ReturnType<typeof groupParkedWorld>> =
    await groupParkedWorld({
      turn: async ({ agentId, runId, threadId }) => {
        const { id } = await g.approvals.open(
          approvalAction({
            actorId: g.w.id,
            botId: agentId,
            toolRef: "mcp/mail/send",
            effect: "write",
            scope: "project",
            args: {},
            target: {},
            continuation: {
              runId,
              threadId,
              toolCallId: "call-1",
              toolName: "mcp/mail/send",
              args: {},
              messages: [{ id: "u", role: "user", content: "发邮件" }],
              state: {},
              context: [],
              forwardedProps: {},
              initiator: { kind: "person" },
            },
          } as never),
        );
        asked.resolve(id);
        await over.promise;
        throw new HeadlessToolSuspension("等批准", {
          kind: "approval",
          approvalId: id,
        });
      },
      resumed: async (input) => {
        input.onStarted?.();
        return { replyText: "接着说完了" };
      },
    });
  const key = await g.send("@Ada 发一封邮件");
  const going = g.sweep();
  const id = await asked.promise;
  const consume = g.approvals.consume;
  g.approvals.consume = async () => {
    throw new Error("connection lost");
  };
  await g.decide(id);
  for (let at = 0; at < 6; at += 1) {
    await g.due(id);
    await g.tick();
  }
  g.approvals.consume = consume;
  over.resolve();
  await going;
  for (let at = 0; at < 6; at += 1) {
    await g.due(id);
    await g.tick();
  }
  const [item] = await asPlatform(() =>
    database.select().from(workItems).where(eq(workItems.key, id)),
  );
  const end = {
    line: (await g.lines(key)).map(({ status, text }) => ({ status, text })),
    request: (await g.requests())[0]?.status,
    attempts: item?.attempts,
    done: item?.finishedAt,
    why: item?.lastError,
  };
  expect(end.line[0]?.status).not.toBe("waiting");
}, 30_000);
