/**
 * 群里第一件批准的动作已经做了，员工接着往下做，又停在第二件的批准上，这时停用又恢复；又停下来请本人到电脑前，他办完了，
 * 员工接着做到一半时停用；外部员工答到一半，允许过的动作已经交给电脑；或者成果已经交了，正收尾时停用。
 * 群里那一行不能叫人「重新说一遍」：照着再说一遍，做过的就做了两次。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction } from "../src/approvals/types";
import { runIdFor } from "../src/channels/group-run-id";
import { acpTurns } from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_IN_GROUP,
} from "../src/tenant/voided";
import { groupWorld } from "./support/group-world";
import { HandsIn } from "./support/hands-in";
import {
  board,
  database,
  SaysHalf,
  setUp,
  snapshotOf,
  tearDown,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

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
