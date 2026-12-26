/**
 * 群里第一件批准的动作已经做了，员工接着往下做，又停在第二件的批准上，这时停用又恢复；又停下来请本人到电脑前，他办完了，
 * 员工接着做到一半时停用；外部员工答到一半，允许过的动作已经交给电脑；或者成果已经交了，正收尾时停用。
 * 群里那一行不能叫人「重新说一遍」：照着再说一遍，做过的就做了两次。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { type AnyColumn, sql } from "drizzle-orm";
import { concat, defer, ignoreElements, type Observable, of } from "rxjs";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { createApprovalQuestions } from "../src/approvals/questions";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction } from "../src/approvals/types";
import { runIdFor } from "../src/channels/group-run-id";
import { acpTurns, approvalRequests, tasks, workItems } from "../src/db/schema";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_IN_GROUP,
  VOIDED_REASON,
} from "../src/tenant/voided";
import { groupWorld } from "./support/group-world";
import { HandsIn } from "./support/hands-in";
import {
  board,
  database,
  SaysAll,
  SaysHalf,
  setUp,
  snapshotOf,
  tearDown,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

/** 头一回问本人一句就说完；再轮到它，说到一半停在那里。 */
class AsksFirst extends SaysHalf {
  bot = "";
  constructor(private readonly w: World) {
    super({ agentId: w.bot });
  }
  override run(input: RunAgentInput): Observable<BaseEvent> {
    if (this.ran > 0) return super.run(input);
    this.ran += 1;
    const ask = () =>
      runAsTenant(this.w.id, () =>
        database.insert(workItems).values({
          kind: "person.question",
          key: randomUUID(),
          payload: {
            actorId: this.w.id,
            botId: this.bot,
            sourceBotId: this.bot,
            threadId: input.threadId,
            runId: input.runId,
            question: "记到哪张表？",
            mode: "completed_question",
          },
        }),
      );
    return concat(
      defer(ask).pipe(ignoreElements()),
      new SaysAll({ agentId: this.w.bot }).run(input),
    );
  }
}

/** 头一位接着说完，把剩下的转交给群里另一位。 */
class HandsOn extends SaysAll {
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    const messageId = `reply-${runId}`;
    return of(
      { type: EventType.RUN_STARTED, threadId, runId },
      { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "办好了。\n@Grace 请记到表里",
      },
      { type: EventType.TEXT_MESSAGE_END, messageId },
      { type: EventType.RUN_FINISHED, threadId, runId },
    ) as unknown as Observable<BaseEvent>;
  }
}

type Group = Awaited<ReturnType<typeof groupWorld>>;
const colleagueJoins = async (w: World, group: Group) => {
  const colleague = await world("mail");
  await runAsTenant(w.id, () =>
    group.groups.addMember(w.id, group.channel.id, {
      email: `${colleague.id}@example.test`,
    }),
  );
};

for (const shared of [true, false])
  test(`${shared ? "有同事的群" : "自己的多员工对话"}：前一件做了，又停在下一件的批准上，停用又恢复`, async () => {
    const w = await world("mail");
    const group = await groupWorld(w, { shared, asksFirst: true });
    if (shared) await colleagueJoins(w, group);
    const key = await group.say("@Ada 把报价发给张总，再记到表里");
    await group.drain();
    await group.allow();
    group.askAgainNext();
    await group.tick();
    expect(group.sent()).toBe(1);
    expect((await group.lines(key))[0]?.status).toBe("waiting");
    await w.ban();
    await w.back();
    await group.due();
    await group.tick();
    expect(group.sent()).toBe(1);
    expect(await group.lines(key)).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await w.cards()).toEqual([
      { status: "failed", why: VOIDED_ACTION_REASONS.done },
    ]);
  }, 30_000);

for (const shared of [true, false])
  for (const late of [false, true])
    test(`${shared ? "有同事的群" : "自己的多员工对话"}：前一件做了，又请他到电脑前，他办完了，员工接着做到一半时停用${late ? "，停下以后才" : "又"}恢复`, async () => {
      const w = await world("mail");
      const agent = new SaysHalf({ agentId: w.bot });
      const group = await groupWorld(w, { shared, asksFirst: true, agent });
      if (shared) await colleagueJoins(w, group);
      const key = await group.say("@Ada 把报价发给张总，再记到表里");
      await group.drain();
      await group.allow();
      group.askAgainNext("computer");
      await group.tick();
      expect(group.sent()).toBe(1);
      expect((await group.lines(key))[0]?.status).toBe("waiting");
      w.handoff.status = "completed";
      const carriedOn = w.tick();
      await agent.half;
      await w.ban();
      if (!late) await w.back();
      await checkRunningTurnsForTests();
      await carriedOn;
      if (late) await w.back();
      expect(await group.lines(key)).toMatchObject([
        { status: "failed", text: GROUP_WAITING_ENDED },
      ]);
      expect(await w.cards()).toEqual([
        { status: "failed", why: VOIDED_ACTION_REASONS.done },
      ]);
    }, 30_000);

for (const sent of [true, false])
  for (const when of [
    "又恢复",
    "停下以后才恢复",
    "还没轮到时停用又恢复",
  ] as const)
    test(`群里${sent ? "前一件做了，" : ""}员工问他一句，他答了，员工接着做到一半时停用，${when}：${sent ? "不请人再说一遍" : "什么都没做过，请人重新说一遍"}`, async () => {
      const w = await world("mail");
      const questions = createApprovalQuestions(
        database,
        async () => {},
        board,
      );
      const agent = new AsksFirst(w);
      const group = await groupWorld(w, {
        shared: true,
        asksFirst: sent,
        agent,
      });
      await colleagueJoins(w, group);
      agent.bot = group.bots[0] as string;
      const key = await group.say("@Ada 把报价发给张总，再记到表里");
      await group.drain();
      if (sent) {
        await group.allow();
        await group.tick();
      }
      expect(group.sent()).toBe(sent ? 1 : 0);
      expect((await group.lines(key))[0]?.status).toBe("completed");
      const question = await runAsTenant(w.id, async () => {
        const [one] = await questions.list(w.id);
        await questions.respond(w.id, one?.id as string, "记到一月那张");
        return one?.id as string;
      });
      let answered: Promise<unknown> | undefined;
      if (when !== "还没轮到时停用又恢复") {
        answered = group.drain();
        await agent.half;
      }
      await w.ban();
      if (when !== "停下以后才恢复") await w.back();
      await checkRunningTurnsForTests();
      await answered;
      if (when === "停下以后才恢复") await w.back();
      expect(await group.lines(`person-response:${question}`)).toMatchObject([
        {
          status: "failed",
          text: sent ? GROUP_WAITING_ENDED : VOIDED_IN_GROUP,
        },
      ]);
      const whys = (await w.cards()).map(({ why }) => why);
      if (when !== "还没轮到时停用又恢复")
        expect(whys).toContain(
          sent ? VOIDED_ACTION_REASONS.maybe : VOIDED_REASON,
        );
    }, 30_000);

/** 停着的人看不到群，收尾的那一轮查不出群里做过什么，只写了作废：恢复时再查一遍，不管停了多久。 */
for (const days of [0, 3])
  test(`有同事的群：前一句的动作做了，后一句答到一半时停用，过了 ${days} 天才恢复：卡上叫他先看看`, async () => {
    const w = await world("mail");
    const agent = new SaysHalf({ agentId: w.bot });
    const group = await groupWorld(w, { shared: true, asksFirst: true, agent });
    await colleagueJoins(w, group);
    await group.say("@Ada 把报价发给张总");
    await group.drain();
    await group.allow();
    agent.goOn();
    await group.tick();
    expect(group.sent()).toBe(1);
    const next = new SaysHalf({ agentId: w.bot });
    agent.run = next.run.bind(next);
    await group.say("@Ada 发给老王，再记到表里");
    const going = group.drain();
    await next.half;
    await w.ban();
    await checkRunningTurnsForTests();
    await going;
    const passed = (at: AnyColumn) => sql`${at} - ${`${days} days`}::interval`;
    await runAsTenant(w.id, async () => {
      await database.update(tasks).set({
        createdAt: passed(tasks.createdAt),
        updatedAt: passed(tasks.updatedAt),
      });
      await database.update(approvalRequests).set({
        decidedAt: passed(approvalRequests.decidedAt),
        consumedAt: passed(approvalRequests.consumedAt),
      });
    });
    await w.back();
    expect(await w.cards()).toContainEqual({
      status: "failed",
      why: VOIDED_ACTION_REASONS.maybe,
    });
  }, 30_000);

/** 他只说过一句，两位员工的活都在里面：再说一遍，头一位做过的又做一次。 */
for (const shared of [true, false])
  for (const sent of [true, false])
    test(`${shared ? "有同事的群" : "自己的多员工对话"}：头一位${sent ? "把批准的动作做了" : "什么动作都没做"}，剩下的转交给另一位，还没轮到时停用又恢复：${sent ? "不请人再说一遍" : "请人重新说一遍"}`, async () => {
      const w = await world("mail");
      const group = await groupWorld(w, {
        shared,
        asksFirst: sent,
        agent: new HandsOn({ agentId: w.bot }),
      });
      if (shared) await colleagueJoins(w, group);
      const key = await group.say("@Ada 把报价发给张总，再让 Grace 记到表里");
      if (sent) {
        await group.drain();
        await group.allow();
        await group.tick();
      } else await asPlatform(() => group.groups.sweep());
      expect(group.sent()).toBe(sent ? 1 : 0);
      await w.ban();
      await w.back();
      expect(
        (await group.lines(key)).filter(
          ({ agentId }) => agentId === group.bots[1],
        ),
      ).toMatchObject([
        {
          status: "failed",
          text: sent ? GROUP_WAITING_ENDED : VOIDED_IN_GROUP,
        },
      ]);
    }, 30_000);

for (const sent of [true, false])
  for (const late of [false, true])
    test(`群里外部员工答到一半，他允许的动作${sent ? "已经" : "还没"}交给电脑，停用${late ? "，停下以后才" : "又"}恢复：${sent ? "不请人再说一遍" : "什么都没做，请人重新说一遍"}`, async () => {
      const w = await world("mail");
      const agent = new SaysHalf({ agentId: w.bot });
      const group = await groupWorld(w, { shared: true, agent });
      await colleagueJoins(w, group);
      const key = await group.say("@Ada 把代码推上去");
      const answered = group.drain();
      await agent.half;
      const [bot] = group.bots as [string];
      const approvals = createApprovalStore(database, board);
      const turnId = randomUUID();
      const threadId = randomUUID();
      await runAsTenant(w.id, async () => {
        await database.insert(acpTurns).values({
          turnId,
          agentId: bot,
          deviceId: "电脑",
          threadId,
          status: "running",
          prompt: { content: [], runRef: runIdFor(`${key}:${bot}`) },
        });
        const { id } = await approvals.open(
          approvalAction({
            actorId: w.id,
            botId: bot,
            toolRef: "acp/execute",
            effect: "write",
            scope: "project",
            args: { command: "git push" },
            target: {},
            continuation: {
              ...snapshotOf(w, { runId: `acp:${turnId}` }),
              threadId,
            },
          } as never),
        );
        await approvals.decide(w.id, id, "allow_once", "web");
        if (sent) await approvals.answerSent?.(w.id, id);
      });
      await w.ban();
      if (!late) await w.back();
      await checkRunningTurnsForTests();
      await answered;
      if (late) await w.back();
      expect(await group.lines(key)).toMatchObject([
        {
          status: "failed",
          text: sent ? GROUP_WAITING_ENDED : VOIDED_IN_GROUP,
        },
      ]);
    }, 30_000);

for (const shared of [true, false])
  for (const late of [false, true])
    test(`${shared ? "有同事的群" : "自己的多员工对话"}：一位已经交了成果、正收尾时停用${late ? "，停下以后才" : "又"}恢复：交了的不请人再说一遍，还没轮到的那位才请`, async () => {
      const w = await world("mail");
      const asked = { ...w };
      const agent = new HandsIn(asked);
      const group = await groupWorld(w, { shared, agent });
      asked.bot = group.bots[0] as string;
      if (shared) await colleagueJoins(w, group);
      const key = await group.say("@Ada @Grace 把订单提交了");
      const done = group.drain();
      await agent.handedIn.promise;
      await w.ban();
      if (!late) await w.back();
      await checkRunningTurnsForTests();
      await done;
      if (late) await w.back();
      const lines = await group.lines(key);
      const of = (at: number) =>
        lines.find(({ agentId }) => agentId === group.bots[at]);
      expect(of(0)).toMatchObject(
        shared
          ? { status: "failed", text: GROUP_WAITING_ENDED }
          : { status: "completed", text: "订单都提交了，成果在上面" },
      );
      expect(of(1)).toMatchObject({ status: "failed", text: VOIDED_IN_GROUP });
      expect(agent.ran).toBe(1);
      expect(await w.cards()).toEqual([
        { status: "awaiting_review", why: null },
      ]);
    }, 30_000);
