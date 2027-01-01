/**
 * 有同事的群里，一轮答完了，正在问能不能给大家看，发话的人整个账号停用：他同一刻就不在群里了，回答写不进去。那一行不能一直
 * 停在「进行中」，他的卡上要写作废的原因。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { workItems } from "../src/db/schema";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { groupWorld } from "./support/group-world";
import { database, setUp, tearDown, world } from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

for (const quick of [false, true])
  test(`有同事的群：过分享确认时停用${quick ? "又马上恢复" : "，以后才恢复"}`, async () => {
    const w = await world("mail");
    let asked = 0;
    const group = await groupWorld(w, {
      shared: true,
      more: {
        privateShare: async () => {
          asked += 1;
          await w.ban();
          if (quick) await w.back();
          return { status: "allowed" };
        },
      },
    });
    const colleague = await world("mail");
    await runAsTenant(w.id, () =>
      group.groups.addMember(w.id, group.channel.id, {
        email: `${colleague.id}@example.test`,
      }),
    );
    const key = await group.say("@Ada 把订单提交了");
    await group.drain();
    // What the colleagues see while the sender is out.
    const meanwhile = await group.lines(key, colleague.id);
    const queued = async () =>
      (
        await asPlatform(() =>
          database
            .select()
            .from(workItems)
            .where(
              and(eq(workItems.kind, "group.turn"), eq(workItems.key, key)),
            ),
        )
      )[0];
    if (!quick) await w.back();
    await group.drain();
    expect(asked).toBe(1);
    const lines = await group.lines(key, colleague.id);
    const item = await queued();
    expect(lines).toMatchObject([{ status: "failed" }]);
    // Not left running in front of the others while the sender is out, and the card says why.
    expect(meanwhile.map(({ status }) => status)).toEqual(["failed"]);
    expect(item?.lastError).toBe(VOIDED_REASON);
    expect((await w.cards()).map(({ why }) => why)).toEqual([VOIDED_REASON]);
  }, 30_000);
