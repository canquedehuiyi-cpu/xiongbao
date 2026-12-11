import { createHash } from "node:crypto";

/** JSON object order does not change the identity of an action. */
export function actionFingerprint(action: string, payload: unknown): string {
  const ordered = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(ordered);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, child]) => [key, ordered(child)]),
      );
    return value;
  };
  return createHash("sha256")
    .update(
      JSON.stringify([
        action,
        ordered(JSON.parse(JSON.stringify(payload ?? null))),
      ]),
    )
    .digest("hex");
}

/**
 * The device actions that change nothing on the machine: they read a file, a folder or the page on
 * screen and hand it back.
 *
 * An action whose answer never came normally pauses the owner's device until they check it, because
 * it may have changed something half-way. One of these cannot have: there is nothing to check, so a
 * lost answer is concluded as a failure the Bot may simply ask again (v0.2.21 验收用例 37、47、52).
 * Only actions the runner answers without touching anything belong here; anything that navigates,
 * clicks, types, writes or runs a command does not (see the runner's `browser.ts`, whose read,
 * snapshot and screenshot come before "Everything below can change the page").
 */
export const READ_ONLY_RUNNER_ACTIONS: readonly string[] = [
  "files.read",
  "files.list",
  "files.glob",
  "files.grep",
  "files.stat",
  "files.read_bytes",
  "read",
  "snapshot",
  "screenshot",
];

/**
 * Single-file byte cap when reading raw bytes off a paired personal computer for delivery
 * verification (`files.read_bytes`). Matches `CHECK_READ_MAX` (5 MiB) so Base64 JSON frames stay
 * well within WebSocket payload limits and never bloat a user's machine.
 */
export const DEVICE_CHECK_READ_MAX_BYTES = 5 * 1024 * 1024;

/** Whether a device action changes nothing on the machine ({@link READ_ONLY_RUNNER_ACTIONS}). */
export function changesNothing(action: string): boolean {
  return READ_ONLY_RUNNER_ACTIONS.includes(action);
}
