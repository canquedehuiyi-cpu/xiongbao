/**
 * 收口：一次有人看着的运行用掉四分之三步数、交付物早在 15 步以前写好、这一轮还没交付，之后每一步只留读、改、交付的
 * 工具（toolkit 的 `wrap-up.ts`、`last-step.ts` 里 `answersOnLastStep` 的 `wrapUp`）。验收 D 轮一次调研报告第 46 步
 * 就写好，又核对了 80 多步才交，五次以上的提醒都没让它停下。设计 `docs/specs/2026-12-03-wrap-up-narrows-tools-design.md`。
 *
 * 部署开关 `XIONGBAO_WRAP_UP=off` 回到原样。默认开。
 */

export const WRAP_UP_ENV = "XIONGBAO_WRAP_UP";

/** 开着吗：默认开，只有明确写 `off` 才关。 */
export function wrapUpOn(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[WRAP_UP_ENV]?.trim().toLowerCase() !== "off";
}
