/**
 * What the G4 real-model check prints when a WakerFlow run does not end `done`: every step's state,
 * and for a failed step why. The script never prints a provider's or a runtime's error text: the step
 * runner stores a caught exception's message as is, and Chinese text proves nothing about who wrote it.
 * So a reason is printed only when it is one of the pipeline's own fixed sentences
 * (`server/src/pipeline/`). When such a sentence carries outside text after its colon, only the
 * product's half is printed with the length of the rest; anything else is named by its error class
 * and length only.
 */

type Step = { id: string; state: string; error?: string };

/** The pipeline's own sentences with nothing from outside in them (`turn-channel.ts`, `action-step.ts`, `decision.ts`). */
const OWN_SENTENCES = [
  /^\S+ 这一轮没有给出任何内容，流水线停在这里。$/,
  /^参数 \S+ 引用的 \S+ 没有产出（被跳过或已失败），动作没有执行。$/,
  /^参数 \S+ 填入后超过 \d+ 字，动作没有执行。$/,
  /^工具 \S+ 在等待无法在流程里处理的操作，动作没有执行。$/,
  /^条件判断读取的 \S+ 没有产出（步骤 \S+ 被跳过或已失败），无法判断。$/,
  /^分支「[^」]*」的条件（第 \d+ 个）没有得到「是」或「否」的结果。这一步判为失败，没有改走「[^」]*」。$/,
  /^这个条件判断没有「否则」的去向。$/,
];

/** The pipeline's own sentences that end in outside text (a tool's answer, a thrown message). */
const OWN_PREFIXES = [
  /^工具 \S+ 报告失败：/,
  /^工具 \S+ 没有执行：/,
  /^分支「[^」]*」的条件（第 \d+ 个）求值出错：/,
];

function reason(error: string | undefined): string {
  if (!error?.trim()) return "没有记录原因";
  const first = error.split("\n")[0]?.trim() ?? "";
  if (OWN_SENTENCES.some((sentence) => sentence.test(first))) return first;
  for (const prefix of OWN_PREFIXES) {
    const own = prefix.exec(error)?.[0];
    if (own) return `${own}（后面 ${error.length - own.length} 字原文不打印）`;
  }
  const name = /^([A-Za-z_]*Error)\b/.exec(first)?.[1] ?? "错误";
  return `${name}（原文不打印，${error.length} 字）`;
}

export function runFailureLines(run: {
  status: string;
  steps: Step[];
}): string[] {
  return [
    `run status: ${run.status}`,
    ...run.steps.map(
      (step, index) =>
        `step ${index + 1} (${step.id}): ${step.state}${
          step.state === "failed" ? `: ${reason(step.error)}` : ""
        }`,
    ),
  ];
}
