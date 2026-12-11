import type { ComputerGateway } from "../computer/gateway";
import { checkFileFormat, isCheckedPath } from "./file-format-check";
import type { DeliverableRef } from "./projector";
import { type RecomputeSpec, recompute } from "./recompute-check";

/** Asks the employee's computer what is at a workspace path (`ComputerGateway.statFile`). */
export type FileProbe = (input: {
  tenantId: string;
  agentId: string;
  path: string;
}) => ReturnType<ComputerGateway["statFile"]>;

/** How many paths are checked at the same time. */
const PROBE_CONCURRENCY = 4;

/** A short label for a probe failure: the error code or name, at most 60 characters. */
function errorLabel(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const name = (error as { name?: unknown } | null)?.name;
  const label =
    typeof code === "string" || typeof code === "number"
      ? String(code)
      : typeof name === "string"
        ? name
        : "unknown";
  return label.slice(0, 60);
}

/**
 * Whether the workspace files a hand-in names are really there, for the evidence gate.
 *
 * A path with nothing at it is `missing`; a file of zero bytes is `empty`; a folder counts as there.
 * A path the probe cannot answer for (a paired personal computer, or a computer that did not answer)
 * is `unverified`: shown as such on the card, not a reason to bounce the hand-in.
 */
export async function verifyWorkspaceFiles(input: {
  tenantId: string;
  agentId: string;
  paths: readonly string[];
  probe: FileProbe;
}): Promise<{
  failures: { path: string; reason: "missing" | "empty" }[];
  unverified: string[];
}> {
  const answers: Awaited<ReturnType<FileProbe>>[] = new Array(
    input.paths.length,
  ).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < input.paths.length) {
      const index = next++;
      try {
        answers[index] = await input.probe({
          tenantId: input.tenantId,
          agentId: input.agentId,
          path: input.paths[index] as string,
        });
      } catch (error) {
        answers[index] = null;
        console.warn(
          JSON.stringify({
            type: "file-evidence-unverified",
            agentId: input.agentId,
            path: input.paths[index],
            error: errorLabel(error),
          }),
        );
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(PROBE_CONCURRENCY, input.paths.length) },
      worker,
    ),
  );
  const failures: { path: string; reason: "missing" | "empty" }[] = [];
  const unverified: string[] = [];
  input.paths.forEach((path, index) => {
    const answer = answers[index];
    if (answer === null || answer === undefined) unverified.push(path);
    else if (answer === "absent") failures.push({ path, reason: "missing" });
    else if (answer.kind === "file" && answer.bytes === 0)
      failures.push({ path, reason: "empty" });
  });
  return { failures, unverified };
}

/** How many bytes of a workspace file the delivery checks read at most (spec 2026-12-11 §4.1). */
export const CHECK_READ_MAX = 5 * 1024 * 1024;

/**
 * Reads a workspace file's bytes for the delivery checks (`ComputerGateway.readForCheck`):
 * `"too-large"` over {@link CHECK_READ_MAX}, `null` when there is nothing it can read.
 */
export type FileReader = (input: {
  tenantId: string;
  agentId: string;
  path: string;
}) => Promise<Uint8Array | "too-large" | null>;

/** One line of `DeliverableRef.fileChecks`. */
export type FileCheck = NonNullable<DeliverableRef["fileChecks"]>[number];

const TOO_LARGE = "文件超过 5 MB，没有检查";
const UNREADABLE = "读不到文件内容";

/**
 * What a hand-in's workspace files say (spec 2026-12-11-delivery-file-checks §4.2–4.4): each CSV / TSV /
 * JSON / JSONL it names is read and its format checked, and each declared summary (`recompute`) is
 * recomputed from its source. A file whose format is wrong is the `refusal`; everything else is a line
 * for the card. Each path is read once. A path in `skip` (its computer could not be asked) is not read.
 * Never bounces for a file it could not read: that is `unverified`, with why.
 */
export async function checkWorkspaceFiles(input: {
  tenantId: string;
  agentId: string;
  files: readonly string[];
  summaries: readonly { path: string; spec: RecomputeSpec }[];
  skip: ReadonlySet<string>;
  reader: FileReader | undefined;
}): Promise<{
  refusal?: { path: string; reason: string };
  fileChecks: FileCheck[];
}> {
  const reads = new Map<string, Promise<Uint8Array | { why: string }>>();
  const read = (path: string) => {
    const held = reads.get(path);
    if (held) return held;
    const reader = input.reader;
    const reading: Promise<Uint8Array | { why: string }> =
      reader && !input.skip.has(path)
        ? reader({ tenantId: input.tenantId, agentId: input.agentId, path })
            .then((answer) =>
              answer === "too-large"
                ? { why: TOO_LARGE }
                : answer === null
                  ? { why: UNREADABLE }
                  : answer,
            )
            .catch((error: unknown) => {
              console.warn(
                JSON.stringify({
                  type: "file-check-unread",
                  agentId: input.agentId,
                  path,
                  error: errorLabel(error),
                }),
              );
              return { why: UNREADABLE };
            })
        : Promise.resolve({ why: UNREADABLE });
    reads.set(path, reading);
    return reading;
  };

  const fileChecks: FileCheck[] = [];
  for (const path of new Set(input.files)) {
    if (!isCheckedPath(path) || input.skip.has(path) || !input.reader) continue;
    const bytes = await read(path);
    if (!(bytes instanceof Uint8Array)) {
      fileChecks.push({
        path,
        check: "format",
        result: "unverified",
        why: bytes.why,
      });
      continue;
    }
    const verdict = checkFileFormat(path, bytes);
    if (!verdict.ok)
      return { refusal: { path, reason: verdict.reason }, fileChecks };
    if (verdict.hint)
      fileChecks.push({
        path,
        check: "format",
        result: "passed",
        why: verdict.hint,
      });
  }

  for (const { path, spec } of input.summaries) {
    const tabular = /\.(csv|tsv)$/i;
    if (!tabular.test(path) || !tabular.test(spec.source)) {
      fileChecks.push({
        path,
        check: "recompute",
        result: "unverified",
        why: "只能核算 CSV / TSV 表格",
      });
      continue;
    }
    const [result, source] = await Promise.all([read(path), read(spec.source)]);
    if (!(result instanceof Uint8Array) || !(source instanceof Uint8Array)) {
      fileChecks.push({
        path,
        check: "recompute",
        result: "unverified",
        why: !(result instanceof Uint8Array)
          ? result.why
          : `来源文件 ${spec.source}：${(source as { why: string }).why}`,
      });
      continue;
    }
    const verdict = recompute({ spec, resultPath: path, result, source });
    fileChecks.push(
      verdict.result === "passed"
        ? { path, check: "recompute", result: "passed" }
        : { path, check: "recompute", result: "mismatch", why: verdict.why },
    );
  }
  return { fileChecks };
}
