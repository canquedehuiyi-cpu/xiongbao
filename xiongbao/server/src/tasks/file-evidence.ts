import type { ComputerGateway } from "../computer/gateway";
import {
  MAX_STRUCTURED_FILE_BYTES,
  structuredFileFormatOf,
  validateStructuredFile,
} from "./file-integrity";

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
 * Adapts `ComputerGateway.serveFile` into a bounded {@link FileContentReader} for the evidence
 * gate. Reuses the computer's workspace boundary checks without creating a user download audit row.
 */
export function createGatewayFileReader(
  gateway: Pick<ComputerGateway, "seatFor" | "serveFile">,
): FileContentReader {
  return async ({ tenantId, agentId, path, maxBytes }) => {
    const seat = await gateway.seatFor(agentId, tenantId);
    const download = await gateway.serveFile(seat, { path });
    if (!download) return null;
    if (download.bytes > maxBytes) {
      await download.body.cancel().catch(() => {});
      return null;
    }
    return readBoundedStream(download.body, maxBytes);
  };
}

/**
 * Whether the workspace files a hand-in names are really there and structurally intact, for the
 * evidence gate.
 *
 * A path with nothing at it is `missing`; a file of zero bytes is `empty`; a folder counts as there.
 * When `reader` is supplied, supported structured formats (`.csv`, `.json`, `.xlsx`, `.docx`,
 * `.pptx`) up to {@link MAX_STRUCTURED_FILE_BYTES} are also parsed for minimal structural integrity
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

      if (
        answer.kind === "file" &&
        input.reader &&
        structuredFileFormatOf(path) !== null
      ) {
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
