/**
 * 停它是因为后来的一轮顶了它在对话里的位置，不是有人叫它停：运行器在开始那一轮的同一步里停它（`postgres-runner.ts`）。外部
 * 员工在电脑上的活不因此停下，后来的排在它后面（`agents/acp/agent.ts`）。
 */
let makingWay = false;

export const isMakingWay = (): boolean => makingWay;

export function makeWayFor<T>(start: () => T): T {
  const before = makingWay;
  makingWay = true;
  try {
    return start();
  } finally {
    makingWay = before;
  }
}
