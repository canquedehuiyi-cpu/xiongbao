import {
  COMMAND_TOOL,
  repeatedCheckNotice,
} from "@xiongbao/shared/run-notices";
import { commandShape, shapeCounted, shapeFingerprint } from "./command-shape";
import type { Prompt } from "./last-step";
import { FOLDED_PREFIX, shapeOfFoldedCommand } from "./turn-folding";

/**
 * 同一类成功的检查跑到第几次，下一次调用就提醒（2026-12-02 设计第 2 条）。
 *
 * 跑飞的运行在「渲染/检查 → 修 → 再检查」里打转，同一条检查命令跑 8 次以上；正常运行对照验收项，一轮全绿就交付。
 */
export const REPEATS_BEFORE_TOLD = 4;

/**
 * 一个 shell 调用第一次被看到时记下的样子，按工具调用 id 存在 `RunSteps.commands` 里。`fingerprint` 为空：
 * 不算一次检查（失败了、只读只写、或者看不出是什么命令）。
 *
 * 第一次看到时，它是最近一步的调用，折叠从不折最近几步，所以命令和结果都是原样的。之后折叠会把长命令改写成
 * `[已折叠：…]`，这时从提示里重新读就不准了，所以读记下的。
 */
export type SeenCommand = { fingerprint?: string };

type Message = Prompt[number];
type Part = Exclude<Message["content"], string>[number];

/** 一个调用参数里的命令；读不出来答空串。 */
function commandIn(input: unknown): string {
  let parsed: unknown = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch {
      return "";
    }
  }
  const command =
    parsed && typeof parsed === "object"
      ? (parsed as { command?: unknown }).command
      : undefined;
  return typeof command === "string" ? command : "";
}

/** 调用的命令形状：折掉的命令读它留下的形状，没留就是 undefined（数不上）。 */
function shapeOfCall(input: unknown): string | undefined {
  const command = commandIn(input);
  if (!command.trim()) return undefined;
  return command.startsWith(FOLDED_PREFIX)
    ? shapeOfFoldedCommand(command)
    : commandShape(command);
}

/** 命令的结果是不是成功跑完：退出码 0，没有超时。折掉的结果读摘要里留下的 `exitCode=`。 */
function succeeded(output: unknown): boolean {
  if (output === null || typeof output !== "object") return false;
  const { type, value } = output as { type?: unknown; value?: unknown };
  if (typeof type === "string" && !["text", "json"].includes(type))
    return false;
  let result: unknown = value;
  if (typeof value === "string") {
    let text = value;
    // 存成带引号的字符串的结果，按工具原本返回的读。
    if (text.startsWith('"')) {
      try {
        const inner: unknown = JSON.parse(text);
        if (typeof inner === "string") text = inner;
      } catch {
        // 不是带引号的字符串，原样读。
      }
    }
    if (text.startsWith(FOLDED_PREFIX))
      return /exitCode=0(?!\d)/.test(text) && !/timedOut=true/.test(text);
    try {
      result = JSON.parse(text);
    } catch {
      return false;
    }
  }
  if (result === null || typeof result !== "object") return false;
  const { exitCode, timedOut, ok } = result as Record<string, unknown>;
  return exitCode === 0 && timedOut !== true && ok !== false;
}

/**
 * 这一步要不要提醒「同一类成功的检查跑了 n 次」，要就答那句提醒。
 *
 * 只数这一轮的调用（`before` 个模型回合之后的），只数 `computer_run_command`：退出码 0、不是只读只列只写的
 * （`countedCommand`），按指纹（`commandFingerprint`）分类。某一类在第 k 个回合里跑到第
 * {@link REPEATS_BEFORE_TOLD} 次（或更多）时，第 k + 1 步提醒一次；那一步在步数一半（`floor(lastStep / 2)`）
 * 之前就不提醒，等它下一次再跑；每一类每轮只提醒一次；最后一步从不提醒。
 *
 * 只由提示和每个调用的第一印象（`seen`）决定，所以同一步重试得到同一句，别的步不会再来：一轮被服务器切成几次运行，
 * 每次都从提示重新数，结果一样。
 */
export function repeatedCheck(
  prompt: Prompt,
  {
    before,
    step,
    lastStep,
    seen,
  }: {
    /** 这一轮之前已有的模型回合数。 */
    before: number;
    step: number;
    lastStep: number;
    seen: Map<string, SeenCommand>;
  },
): string | undefined {
  if (step >= lastStep) return undefined;
  const half = Math.floor(lastStep / 2);
  const outputs = new Map<string, unknown>();
  for (const message of prompt)
    if (message.role === "tool" && Array.isArray(message.content))
      for (const part of message.content as Part[])
        if (part.type === "tool-result")
          outputs.set(part.toolCallId, part.output);

  const fingerprintOf = (id: string, input: unknown) => {
    const known = seen.get(id);
    if (known) return known.fingerprint;
    // 还没有结果（还没跑完）：先不记，等看到结果。
    if (!outputs.has(id)) return undefined;
    const shape = shapeOfCall(input);
    const fingerprint =
      shape !== undefined && succeeded(outputs.get(id)) && shapeCounted(shape)
        ? shapeFingerprint(shape)
        : undefined;
    seen.set(id, { fingerprint });
    return fingerprint;
  };

  const counts = new Map<string, number>();
  const told = new Set<string>();
  let turns = 0;
  let due = 0;
  for (const message of prompt) {
    if (message.role !== "assistant") continue;
    turns += 1;
    if (turns <= before || !Array.isArray(message.content)) continue;
    const ran = new Set<string>();
    for (const part of message.content as Part[]) {
      if (part.type !== "tool-call" || part.toolName !== COMMAND_TOOL) continue;
      const fingerprint = fingerprintOf(part.toolCallId, part.input);
      if (fingerprint === undefined) continue;
      counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1);
      ran.add(fingerprint);
    }
    // 这个回合的结果第一次出现在哪一步的提示里。
    const at = turns - before + 1;
    if (at < half || at >= lastStep) continue;
    for (const fingerprint of ran) {
      const times = counts.get(fingerprint) ?? 0;
      if (times < REPEATS_BEFORE_TOLD || told.has(fingerprint)) continue;
      told.add(fingerprint);
      if (at === step) due = Math.max(due, times);
    }
  }
  return due > 0 ? repeatedCheckNotice(due) : undefined;
}
