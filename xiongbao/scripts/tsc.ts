// Run `tsc` with a 4 GB V8 heap floor so 8 GB developer machines do not OOM on `server` or `app`
// type-checks (Node defaults to ~2 GB there, while `server` exceeds 2 GB and `app` peaks ~2.7 GB).
// Respects any explicit `--max-old-space-size` already provided in `NODE_OPTIONS`.

export const DEFAULT_TYPECHECK_MAX_OLD_SPACE_MB = 4096;

const HAS_HEAP_FLAG = /(?:^|\s)--max-old-space-size(?:=|\s)/;

export function withTypecheckHeap(
  env: Record<string, string | undefined> = process.env,
  maxOldSpaceMb: number = DEFAULT_TYPECHECK_MAX_OLD_SPACE_MB,
): Record<string, string | undefined> {
  const existing = env.NODE_OPTIONS?.trim() ?? "";
  if (HAS_HEAP_FLAG.test(existing)) return { ...env };
  const flag = `--max-old-space-size=${maxOldSpaceMb}`;
  return {
    ...env,
    NODE_OPTIONS: existing ? `${existing} ${flag}` : flag,
  };
}

if (import.meta.main) {
  const result = Bun.spawnSync({
    cmd: ["bunx", "tsc", ...process.argv.slice(2)],
    cwd: process.cwd(),
    env: withTypecheckHeap(),
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  process.exit(result.exitCode);
}
