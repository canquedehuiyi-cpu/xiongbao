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
  /** Aborted when the checks run out of time or no longer need the file. */
  signal: AbortSignal;
}) => Promise<Uint8Array | "too-large" | null>;

/** One line of `DeliverableRef.fileChecks`. */
export type FileCheck = NonNullable<DeliverableRef["fileChecks"]>[number];

const TOO_LARGE = "文件超过 5 MB，没有检查";
const UNREADABLE = "读不到文件内容";
const OUT_OF_TIME = "读文件超时，没有检查";

/**
 * How long all of one hand-in's file reads may take together. A computer that answered the existence
 * check but streams slowly would otherwise hold `deliver_task` for the download's own backstop
 * (minutes); past this the files not yet read are left unverified and the hand-in goes on.
 */
const CHECK_BUDGET_MS = 60_000;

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
  /** Overrides `CHECK_BUDGET_MS` (tests). */
  budgetMs?: number;
}): Promise<{
  refusal?: { path: string; reason: string };
  fileChecks: FileCheck[];
}> {
  const reader = input.reader;
  const formatPaths = reader
    ? [...new Set(input.files)].filter(
        (path) => isCheckedPath(path) && !input.skip.has(path),
      )
    : [];
  const tabular = /\.(csv|tsv)$/i;
  const summaries = input.summaries.filter(
    ({ path, spec }) => tabular.test(path) && tabular.test(spec.source),
  );
  // Every path is read once, however many checks use it, and dropped after its last use.
  const uses = new Map<string, number>();
  const use = (path: string) => uses.set(path, (uses.get(path) ?? 0) + 1);
  for (const path of formatPaths) use(path);
  for (const { path, spec } of summaries) {
    use(path);
    use(spec.source);
  }

  const stop = new AbortController();
  let outOfTime = false;
  const timer = setTimeout(() => {
    outOfTime = true;
    stop.abort(new Error("file checks out of time"));
  }, input.budgetMs ?? CHECK_BUDGET_MS);

  // At most PROBE_CONCURRENCY reads at once; the rest wait their turn, in the order asked.
  let running = 0;
  const waiting: (() => void)[] = [];
  const slot = async () => {
    if (running >= PROBE_CONCURRENCY)
      await new Promise<void>((resolve) => waiting.push(resolve));
    running += 1;
  };
  const free = () => {
    running -= 1;
    waiting.shift()?.();
  };

  const reads = new Map<string, Promise<Uint8Array | { why: string }>>();
  const load = async (path: string): Promise<Uint8Array | { why: string }> => {
    if (!reader || input.skip.has(path)) return { why: UNREADABLE };
    await slot();
    try {
      if (stop.signal.aborted)
        return { why: outOfTime ? OUT_OF_TIME : UNREADABLE };
      const answer = await reader({
        tenantId: input.tenantId,
        agentId: input.agentId,
        path,
        signal: stop.signal,
      });
      return answer === "too-large"
        ? { why: TOO_LARGE }
        : answer === null
          ? { why: UNREADABLE }
          : answer;
    } catch (error: unknown) {
      if (outOfTime) return { why: OUT_OF_TIME };
      if (!stop.signal.aborted)
        console.warn(
          JSON.stringify({
            type: "file-check-unread",
            agentId: input.agentId,
            path,
            error: errorLabel(error),
          }),
        );
      return { why: UNREADABLE };
    } finally {
      free();
    }
  };
  const read = (path: string) => {
    let reading = reads.get(path);
    if (!reading) {
      reading = load(path);
      reads.set(path, reading);
    }
    return reading;
  };
  const done = (path: string) => {
    const left = (uses.get(path) ?? 1) - 1;
    uses.set(path, left);
    if (left <= 0) reads.delete(path);
  };
  // Ask for every read up front so they run side by side; each check then waits for its own.
  for (const path of uses.keys()) read(path);

  try {
    return await runChecks();
  } finally {
    clearTimeout(timer);
    // A refusal returns early: the reads nobody will look at are stopped.
    stop.abort(new Error("file checks finished"));
  }

  async function runChecks(): Promise<{
    refusal?: { path: string; reason: string };
    fileChecks: FileCheck[];
  }> {
    const fileChecks: FileCheck[] = [];
    for (const path of formatPaths) {
      const bytes = await read(path);
      done(path);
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
      if (
        !summaries.some(
          (summary) => summary.path === path && summary.spec === spec,
        )
      ) {
        fileChecks.push({
          path,
          check: "recompute",
          result: "unverified",
          why: "只能核算 CSV / TSV 表格",
        });
        continue;
      }
      const [result, source] = await Promise.all([
        read(path),
        read(spec.source),
      ]);
      done(path);
      done(spec.source);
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
}
