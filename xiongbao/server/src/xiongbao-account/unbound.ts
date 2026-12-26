import {
  dueToGoThrough,
  noteGoneThrough,
  noteToGoThrough,
} from "../auth/put-out";
import type { Database } from "../db/client";
import { endWikiAtCut } from "../project-wiki/account-cut";
import { actAs } from "../tenant/act-as";
import { endRunsAtCut, linkOf, noteCutAt, pauseAccountWork } from "./sign-in";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * 管理员核实账户不是目录里那个人的（`auth/directory-claims.ts`），对方绑上去的熊宝账号在 `transaction` 里解掉了：凭它
 * 安排的、定了还没做的，和断开时一样停下、退回，由账户的主人用自己的登录看过再说（`service.ts` 的 `closeBound`）。
 *
 * 这一刻已经放进来、还在建的，这一笔看不见，过一会儿再收一遍（{@link goThroughUnbound}）。
 *
 * 答提交以后要做的事；哪一步没做成都不影响别的，结论已经记下了，不会再来一遍。
 */
export const createUnboundCut =
  (deps: {
    /** `approvals/reopen.ts` 的 `takeBackUndone`。 */
    takeBackUndone: (
      transaction: Transaction,
      userId: string,
    ) => Promise<() => void>;
    abortRun: Parameters<typeof pauseAccountWork>[0]["abortRun"];
    /** 停下正在跑的，和熊宝账号停用时一样。 */
    stopRunning: (userId: string) => Promise<unknown>;
  }) =>
  async (
    transaction: Transaction,
    userId: string,
  ): Promise<() => Promise<void>> => {
    const runs: Parameters<typeof deps.abortRun>[0][] = [];
    await actAs(transaction, userId);
    await endWikiAtCut(transaction, userId);
    const after = await deps.takeBackUndone(transaction, userId);
    await noteToGoThrough(transaction, userId);
    await pauseAccountWork(
      {
        database: transaction as unknown as Database,
        // 中止要另开一笔，等这一笔提交了再做，不然自己等自己。
        abortRun: async (run) => {
          runs.push(run);
        },
      },
      userId,
    );
    await actAs(transaction, "platform");
    await noteCutAt(transaction, userId);
    return async () => {
      endRunsAtCut(userId);
      for (const step of [
        async () => after(),
        ...runs.map((run) => () => deps.abortRun(run)),
        () => deps.stopRunning(userId),
      ])
        try {
          await step();
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "account-unbound-not-stopped",
              error: error instanceof Error ? error.name : "UnknownError",
            }),
          );
        }
    };
  };

/**
 * 对应解掉一会儿以后再收一遍：那时候在路上的都到了，断开没看见的在这里停下，等主人看过。收完以前说不清的都不开工
 * （`sign-in.ts` 的 `roadCut`），所以哪一遍没做成、中间重启了都不要紧，下一遍接着收。
 */
export async function goThroughUnbound(
  deps: Parameters<typeof pauseAccountWork>[0],
): Promise<void> {
  for (const each of await dueToGoThrough(deps.database))
    try {
      // 主人已经绑上自己的，绑之前收过了（`link.ts`）；现在凭熊宝登录安排的是他自己的。
      if (!(await linkOf(deps.database, each.userId)))
        await pauseAccountWork(deps, each.userId);
      await noteGoneThrough(deps.database, each);
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "account-unbound-not-gone-through",
          error: error instanceof Error ? error.name : "UnknownError",
        }),
      );
    }
}
