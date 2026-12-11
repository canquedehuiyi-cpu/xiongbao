/**
 * What the G4 real-model check prints when a WakerFlow run does not end `done`: every step's state,
 * and for a failed step why. The script prints counts, ids and statuses only, never a provider error
 * body, so a failure's reason is printed as is only when it reads as this product's own sentence
 * (Chinese, no address or JSON in it). Anything else, such as a thrown error that may carry the
 * provider's answer, is named by its error class and length only.
 */

type Step = { id: string; state: string; error?: string };

const OWN_SENTENCE_MAX = 160;

function reason(error: string | undefined): string {
  if (!error?.trim()) return "没有记录原因";
  const first = error.split("\n")[0]?.trim() ?? "";
  if (/[一-鿿]/.test(first) && !/https?:|[{}]|"/.test(first))
    return Array.from(first).slice(0, OWN_SENTENCE_MAX).join("");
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
