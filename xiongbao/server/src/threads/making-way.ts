import type { BaseEvent } from "@ag-ui/client";
import type { DiffFile } from "../tasks/diff-summary";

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

const KEPT = 200;
/** 让了位的轮次：它的活还在做，后面有一轮接着跟它，它的卡和话由那一轮收尾。 */
const wentOn = new Set<string>();

export const workGoesOn = (runId: string) => wentOn.has(runId);

export function leaveGoingOn(runId: string) {
  wentOn.add(runId);
  for (const oldest of wentOn) {
    if (wentOn.size <= KEPT) break;
    wentOn.delete(oldest);
  }
}

/** 报了改动、还没做完的步骤（在等批准的改动），按员工自己的编号：做完时它不一定再报一遍改了什么。 */
export type Unfinished = ReadonlyMap<string, readonly DiffFile[]>;
/**
 * 一件活到让位、或者到点时电脑不在线，做出来的：交活要看的事件、说过的话、做到一半的改动。接着跟它的那一轮（`runId` 以后的）
 * 从这里往下加，按它答复的卡认。
 */
export type SoFar = {
  runId: string;
  events: BaseEvent[];
  reply: string;
  unfinished: Unfinished;
};
const soFar = new Map<string, SoFar>();
const keyOf = (tenantId: string, cardRef: string) =>
  JSON.stringify([tenantId, cardRef]);

export const soFarOf = (tenantId: string, cardRef: string) =>
  soFar.get(keyOf(tenantId, cardRef));

export function leaveSoFar(tenantId: string, cardRef: string, left: SoFar) {
  const key = keyOf(tenantId, cardRef);
  soFar.delete(key);
  soFar.set(key, left);
  for (const oldest of soFar.keys()) {
    if (soFar.size <= KEPT) break;
    soFar.delete(oldest);
  }
}

/** 这一轮（`runId`）收尾了：前面的轮次留给它的，答一次就不再留。它自己留给后面的不动。 */
export function takeSoFar(tenantId: string, cardRef: string, runId: string) {
  const left = soFarOf(tenantId, cardRef);
  if (!left || left.runId === runId) return undefined;
  soFar.delete(keyOf(tenantId, cardRef));
  return left;
}
