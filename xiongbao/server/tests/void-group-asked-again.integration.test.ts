/**
 * 群里第一件批准的动作已经做了，员工接着往下做，又停在第二件的批准上，这时停用又恢复。群里那一行不能叫人「重新说一遍」：
 * 照着再说一遍，第一件就做了两次。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { runAsTenant } from "../src/tenant/context";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
} from "../src/tenant/voided";
import { groupWorld } from "./support/group-world";
import { setUp, tearDown, world } from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

for (const shared of [true, false])
  test(`${shared ? "有同事的群" : "自己的多员工对话"}：前一件做了，又停在下一件的批准上，停用又恢复`, async () => {
    const w = await world("mail");
    const group = await groupWorld(w, { shared, asksFirst: true });
    if (shared) {
      const colleague = await world("mail");
      await runAsTenant(w.id, () =>
        group.groups.addMember(w.id, group.channel.id, {
          email: `${colleague.id}@example.test`,
        }),
      );
    }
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
