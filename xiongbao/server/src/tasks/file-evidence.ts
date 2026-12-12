import type { ComputerGateway } from "../computer/gateway";
import { checkFileFormat, isCheckedPath } from "./file-format-check";
import {
  MAX_STRUCTURED_FILE_BYTES,
  structuredFileFormatOf,
  validateStructuredFile,
} from "./file-integrity";
import type { DeliverableRef } from "./projector";
import { type RecomputeSpec, recompute } from "./recompute-check";

/** Asks the employee's computer what is at a workspace path (`ComputerGateway.statFile`). */
export type FileProbe = (input: {
  tenantId: string;
  agentId: string;
  path: string;
}) => ReturnType<ComputerGateway["statFile"]>;

/**
 * Reads the bytes of a workspace file for structural integrity validation (`.csv`/`.json`/`.xlsx`/
 * `.docx`/`.pptx`). Returns `null` when the file cannot be read in-memory (paired personal
 * computer, or larger than `maxBytes`), and throws on transient computer/transport failure.
 */
export type FileContentReader = (input: {
  tenantId: string;
  agentId: string;
  path: string;
  maxBytes: number;
}) => Promise<Uint8Array | null>;

export type FileFailure =
  | { path: string; reason: "missing" | "empty" }
  | { path: string; reason: "invalid"; detail: string };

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
 * Reads a `ReadableStream<Uint8Array>` up to `maxBytes`. Cancels the stream immediately if the
 * payload exceeds `maxBytes` so large deliverables never leak sockets or exhaust server memory.
 */
export async function readBoundedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Adapts `ComputerGateway.serveFile` (and `readForCheck` with `allowDevice: true` on paired
 * personal computers) into a bounded {@link FileContentReader} for the evidence gate. Reuses the
 * computer's workspace boundary checks without creating a user download audit row.
 */
export function createGatewayFileReader(
  gateway: Pick<ComputerGateway, "seatFor" | "serveFile"> &
    Partial<Pick<ComputerGateway, "readForCheck">>,
): FileContentReader {
  return async ({ tenantId, agentId, path, maxBytes }) => {
    const seat = await gateway.seatFor(agentId, tenantId);
    const download = await gateway.serveFile(seat, { path });
    if (download) {
      if (download.bytes > maxBytes) {
        await download.body.cancel().catch(() => {});
        return null;
      }
      return readBoundedStream(download.body, maxBytes);
    }
    if (!gateway.readForCheck) return null;
    const checked = await gateway.readForCheck(seat, {
      path,
      maxBytes,
      allowDevice: true,
    });
    return checked instanceof Uint8Array ? checked : null;
  };
}

/**
 * The Office files this structure check reads. A CSV / JSON is the delivery format check's
 * (`checkWorkspaceFiles`), which reads GBK and tells a header-only table from a broken one.
 */
function isOfficeFile(path: string): boolean {
  const format = structuredFileFormatOf(path);
  return format === "xlsx" || format === "docx" || format === "pptx";
}

/**
 * Whether the workspace files a hand-in names are really there and structurally intact, for the
 * evidence gate.
 *
 * A path with nothing at it is `missing`; a file of zero bytes is `empty`; a folder counts as there.
 * When `reader` is supplied, Office files (`.xlsx`, `.docx`, `.pptx`) up to {@link MAX_STRUCTURED_FILE_BYTES} are also parsed for minimal structural integrity
 * (parseable, valid UTF-8 without mojibake, non-empty content) and reported as `invalid` with an
 * actionable Chinese detail when broken. A path the probe or reader cannot answer for (a paired
 * personal computer, or a computer that did not answer) is `unverified`: shown as such on the card,
 * not a reason to bounce the hand-in.
 */
export async function verifyWorkspaceFiles(input: {
  tenantId: string;
  agentId: string;
  paths: readonly string[];
  probe: FileProbe;
  reader?: FileContentReader;
}): Promise<{
  failures: FileFailure[];
  unverified: string[];
}> {
  type PathCheckResult =
    | { kind: "ok" }
    | { kind: "unverified" }
    | { kind: "failure"; failure: FileFailure };

  const results: PathCheckResult[] = new Array(input.paths.length);
  let next = 0;
  const worker = async () => {
    while (next < input.paths.length) {
      const index = next++;
      const path = input.paths[index] as string;
      let answer: Awaited<ReturnType<FileProbe>>;
      try {
        answer = await input.probe({
          tenantId: input.tenantId,
          agentId: input.agentId,
          path,
        });
      } catch (error) {
        console.warn(
          JSON.stringify({
            type: "file-evidence-unverified",
            agentId: input.agentId,
            path,
            error: errorLabel(error),
          }),
        );
        results[index] = { kind: "unverified" };
        continue;
      }

      if (answer === null || answer === undefined) {
        results[index] = { kind: "unverified" };
        continue;
      }
      if (answer === "absent") {
        results[index] = {
          kind: "failure",
          failure: { path, reason: "missing" },
        };
        continue;
      }
      if (answer.kind === "file" && answer.bytes === 0) {
        results[index] = {
          kind: "failure",
          failure: { path, reason: "empty" },
        };
        continue;
      }

      if (answer.kind === "file" && input.reader && isOfficeFile(path)) {
        if (answer.bytes > MAX_STRUCTURED_FILE_BYTES) {
          results[index] = { kind: "unverified" };
          continue;
        }
        let content: Uint8Array | null;
        try {
          content = await input.reader({
            tenantId: input.tenantId,
            agentId: input.agentId,
            path,
            maxBytes: MAX_STRUCTURED_FILE_BYTES,
          });
        } catch (error) {
          console.warn(
            JSON.stringify({
              type: "file-evidence-content-unverified",
              agentId: input.agentId,
              path,
              error: errorLabel(error),
            }),
          );
          results[index] = { kind: "unverified" };
          continue;
        }
        if (content === null) {
          results[index] = { kind: "unverified" };
          continue;
        }
        if (content.byteLength === 0) {
          results[index] = {
            kind: "failure",
            failure: { path, reason: "empty" },
          };
          continue;
        }
        const verdict = validateStructuredFile(path, content);
        if (!verdict.ok) {
          results[index] = {
            kind: "failure",
            failure: { path, reason: "invalid", detail: verdict.detail },
          };
          continue;
        }
        // 没查完（太大，后面的部件没看）：不算坏，也不能算核对过（交付前审计 F06）。
        if (verdict.unchecked) {
          results[index] = { kind: "unverified" };
          continue;
        }
      }

      results[index] = { kind: "ok" };
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(PROBE_CONCURRENCY, input.paths.length) },
      worker,
    ),
  );
  const failures: FileFailure[] = [];
  const unverified: string[] = [];
  input.paths.forEach((path, index) => {
    const result = results[index];
    if (!result || result.kind === "unverified") unverified.push(path);
    else if (result.kind === "failure") failures.push(result.failure);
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
