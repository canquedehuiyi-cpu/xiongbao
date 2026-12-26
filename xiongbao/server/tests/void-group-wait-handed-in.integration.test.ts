/**
 * 群里的一位停下来请本人到电脑前，本人弄好了，它接着做，交了成果，正收尾时停用。接着做的一轮有自己的编号，交的还是
 * 原来那一行的活：群里那一行不能叫人「重新说一遍」，照着再说一遍，订单就提交了两次。没交成的照旧请人再说一遍。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { createTurnRunner } from "../src/routines/run-turn";
import { runAsTenant } from "../src/tenant/context";
import { GROUP_WAITING_ENDED, VOIDED_IN_GROUP } from "../src/tenant/voided";
import { groupWorld } from "./support/group-world";
import { HandsIn } from "./support/hands-in";
import {
  COMPUTER,
  setUp,
  snapshotOf,
  tearDown,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

test.each([
  ["交了成果，停用又恢复", "说客套话", false, GROUP_WAITING_ENDED],
  ["交了成果，停用，停下以后才恢复", "说客套话", true, GROUP_WAITING_ENDED],
  ["交了没被收下（对照），停用又恢复", "没收下", false, VOIDED_IN_GROUP],
] as const)(
  "有同事的群里，等过本人、接着做的一轮%s",
  async (_when, ends, late, says) => {
    const w = await world("mail");
    const asked = { ...w };
    const agent = new HandsIn(asked, ends);
    const group = await groupWorld(w, {
      shared: true,
      agent,
      more: {
        // 和 `computer/headless-tools.ts` 停下来时一样：记下在等本人，群里那一行等着它。
        runTurn: async (turn: { runId: string; threadId: string }) => {
          const wait = await w.store.open({
            ownerUserId: w.id,
            botId: w.bot,
            kind: "help",
            requestId: w.handoff.id,
            label: "请登录",
            toolCallId: "call-1",
            threadId: turn.threadId,
            continuation: {
              ...snapshotOf(w, { runId: turn.runId, cardRef: turn.runId }),
              threadId: turn.threadId,
            },
          });
          throw new HeadlessToolSuspension("等本人", {
            kind: "computer",
            waitId: wait?.id,
          });
        },
      },
    });
    asked.bot = group.bots[0] as string;
    const colleague = await world("mail");
    await runAsTenant(w.id, () =>
      group.groups.addMember(w.id, group.channel.id, {
        email: `${colleague.id}@example.test`,
      }),
    );
    // 和 `src/index.ts` 的 `continueWaitingTurn` 一样：接着做的话记回等着的那一行。
    const turn = createTurnRunner({
      ...w.ports,
      buildAgentFor: async () => agent,
      toolsForTurn: async () => [COMPUTER],
    });
    w.resumeDeps.continueTurn = ({ waitKey, snapshot, result, messageId }) =>
      group.groups.continueWaiting(waitKey, (hooks) =>
        turn({
          ...hooks,
          ownerUserId: w.id,
          routineId: "computer-wait",
          agentId: asked.bot,
          threadId: snapshot.threadId,
          instruction: "",
          initiator: { kind: "person" },
          continuation: { snapshot, result, messageId },
        }),
      );
    const key = await group.say("@Ada 把订单提交了");
    await group.drain();
    expect(await group.lines(key)).toMatchObject([{ status: "waiting" }]);
    w.handoff.status = "completed";
    const carriedOn = w.tick();
    await agent.handedIn.promise;
    await w.ban();
    if (!late) await w.back();
    await checkRunningTurnsForTests();
    await carriedOn;
    if (late) await w.back();
    expect(agent.ran).toBe(1);
    expect(await group.lines(key)).toMatchObject([
      { status: "failed", text: says },
    ]);
    if (ends === "说客套话")
      expect(await w.cards()).toEqual([
        { status: "awaiting_review", why: null },
      ]);
  },
  30_000,
);
