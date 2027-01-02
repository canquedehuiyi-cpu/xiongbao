/**
 * 群里的一位：批准的动作做了，接着往下做，又请本人登录一个网站；本人登录好了，接着做的一轮还排着队，这时整个账号停用。
 * 停用期间队列照样把这一轮领出来收掉：卡上要说作废了、动作已经做了，不然本人恢复以后照着再交代一遍，信就发了两封。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { WAITING_ACCESS_REVOKED } from "../src/approvals/resume-sweep";
import { signInRequests, tasks, workItems } from "../src/db/schema";
import { createSignInTurns } from "../src/passwords/carry-on";
import {
  createSignInResumer,
  createWaitStanding,
} from "../src/passwords/resume";
import { createPasswordStore } from "../src/passwords/store";
import { createTurnRunner } from "../src/routines/run-turn";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
} from "../src/tenant/voided";
import { oneAtATime } from "../src/threads/one-at-a-time";
import { createWorkQueue } from "../src/work/queue";
import { groupWorld } from "./support/group-world";
import {
  database,
  runner,
  Speaks,
  setUp,
  tearDown,
  until,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

test.each([
  ["自己的群", false],
  ["有同事的群", true],
] as const)(
  "%s：登录好了还没轮到接着做，停用期间领到的，恢复以后卡上说动作已经做了",
  async (_name, shared) => {
    const w = await world("mail");
    const group = await groupWorld(w, { shared, asksFirst: true });
    const queue = createWorkQueue(database);
    if (shared) {
      const colleague = await world("mail");
      await runAsTenant(w.id, () =>
        group.groups.addMember(w.id, group.channel.id, {
          email: `${colleague.id}@example.test`,
        }),
      );
    }
    // 接着做的一轮请他登录一个网站（不是到电脑前）：和 `passwords/service.ts` 一样写下一条登录请求。
    let signInId = "";
    w.store.open = (async (input: {
      botId: string;
      threadId: string;
      toolCallId: string;
      continuation: object;
    }) => {
      signInId = randomUUID();
      await runAsTenant(w.id, () =>
        database.insert(signInRequests).values({
          id: signInId,
          ownerUserId: w.id,
          botId: input.botId,
          origin: "https://shop.example.test",
          threadId: input.threadId,
          toolCallId: input.toolCallId,
          continuation: input.continuation as never,
          expiresAt: new Date(Date.now() + 600_000),
        }),
      );
      return { id: signInId };
    }) as never;
    group.askAgainNext("computer");
    const key = await group.say("@Ada 把信发了，再去商城登记");
    await group.drain();
    await group.allow();
    await group.tick();
    expect(group.sent()).toBe(1);
    expect(await group.lines(key)).toMatchObject([{ status: "waiting" }]);

    // 和 `src/index.ts` 一样接起来。
    const speaks = new Speaks({ agentId: group.bots[0] as string });
    const speaking = createTurnRunner({
      ...w.ports,
      buildAgentFor: async () => speaks,
      toolsForTurn: async () => [],
    });
    const endGroupWait = (id: string) =>
      group.groups.endWaiting(id, GROUP_WAITING_ENDED);
    const turns = createSignInTurns({
      queue,
      owner: `sign-in-${w.id}`,
      request: createPasswordStore(database).request,
      hold: (turn) => runner.hold(turn),
      standing: createWaitStanding(database),
      refused: async ({ id, ownerUserId }) => {
        const reason = (await accessLost(database, ownerUserId))
          ? WAITING_ACCESS_REVOKED
          : undefined;
        if (reason) await endGroupWait(id);
        return reason;
      },
      resume: (request, hold, failedUnheard) =>
        createSignInResumer({
          ...w.resumeDeps,
          failedUnheard,
          endGroupWait,
          continueTurn: ({
            ownerUserId,
            botId,
            snapshot,
            result,
            messageId,
            waitKey,
          }) =>
            group.groups.continueWaiting(
              waitKey,
              (hooks) =>
                oneAtATime(
                  hold,
                  speaking,
                )({
                  ...hooks,
                  ownerUserId,
                  routineId: "sign-in",
                  agentId: botId,
                  threadId: snapshot.threadId,
                  instruction: "",
                  initiator: snapshot.initiator ?? { kind: "person" },
                  continuation: { snapshot, result, messageId },
                }),
              {
                threadId: snapshot.threadId,
                runRef: snapshot.cardRef ?? snapshot.runId,
              },
            ),
        })(request),
    });
    // 本人登录好了：接着做的一轮排进队列。
    const [request] = await runAsTenant(w.id, () =>
      database
        .update(signInRequests)
        .set({ status: "signed_in", resolvedAt: new Date() })
        .where(eq(signInRequests.id, signInId))
        .returning(),
    );
    await runAsTenant(w.id, () => turns.answered(request as never));

    await w.ban();
    await asPlatform(() =>
      database
        .update(workItems)
        .set({ runAt: new Date(0) })
        .where(eq(workItems.key, signInId)),
    );
    await Promise.all(await asPlatform(() => turns.tick()));
    await Bun.sleep(200);
    await w.back();

    expect(speaks.ran).toBe(0);
    const cards = await until(
      () =>
        runAsTenant(w.id, () =>
          database
            .select({ status: tasks.status, why: tasks.lastError })
            .from(tasks)
            .where(eq(tasks.tenantId, w.id)),
        ),
      (all) => all.every(({ why }) => why !== null),
      1_000,
    );
    expect(cards).toEqual([
      { status: "failed", why: VOIDED_ACTION_REASONS.done },
    ]);
  },
  30_000,
);
