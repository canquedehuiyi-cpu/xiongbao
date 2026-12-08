import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 一轮里把一位员工固定在一个项目上（项目说明书，Task 4）。
 *
 * 平常员工的项目是它的绑定（`project_context_bindings`）：人在「项目」里给它选哪个，它的文件动作就去哪个，
 * 选的随时能改。说明书的一轮是给一个项目写的，跑到一半人给员工换了项目，这一轮也还得读原来那个项目：
 * 固定的项目不看绑定，网关和提示词都先问这里（`computer/gateway.ts` 的 `projectOf`、
 * `projects/context.ts` 的 `currentProjectForPrompt`）。
 *
 * 只对同一位员工生效：轮里别的员工的动作（比如它转手的、同一进程里并发的）照旧走它们自己的绑定。
 * 用 `AsyncLocalStorage`，只有服务器代码能设，模型的参数和浏览器发来的东西都碰不到它。
 */
type Pin = { projectId: string; botId: string };

const pinned = new AsyncLocalStorage<Pin>();

/** 在 `work` 里，`pin.botId` 这位员工的项目固定为 `pin.projectId`。 */
export function withPinnedProject<T>(
  pin: Pin,
  work: () => Promise<T>,
): Promise<T> {
  return pinned.run({ projectId: pin.projectId, botId: pin.botId }, work);
}

/** 这位员工此刻被固定在哪个项目上；没被固定（或固定的是别的员工）答 undefined。 */
export function pinnedProjectFor(botId: string): string | undefined {
  const pin = pinned.getStore();
  return pin?.botId === botId ? pin.projectId : undefined;
}
