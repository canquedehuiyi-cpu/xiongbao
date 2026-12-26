/** How the desktop probe reads an editor that has only just been opened. */
import {
  type DesktopSnapshot,
  desktopMessage,
} from "../../shared/desktop-control";

type Result = { ok: boolean; output?: unknown; error?: string };

/**
 * What agent-desktop answers when a window it lists is still opening: its window list changed under
 * the read, or the read was given up long before its own budget (TextEdit on macos-latest answered
 * `TIMEOUT` within half a second of the ten it had, run 51890815536).
 */
const STILL_OPENING = ["APP_UNRESPONSIVE", "TIMEOUT"].map((code) =>
  desktopMessage("failed", `${code}：`),
);

/**
 * Reads a window that has only just been opened: again every `pauseMs` while the answer is one of
 * `STILL_OPENING` or the read is not `ready` yet, until `waitMs` is over. Any other failure, and
 * whatever the last read said, goes back as it came: nothing here turns a failure into a pass. A read
 * that really used up its budget (ten seconds as well) is therefore not sent again.
 */
export async function readOpening(
  run: (action: string, payload: Record<string, unknown>) => Promise<Result>,
  body: Record<string, unknown>,
  ready: (snapshot: DesktopSnapshot) => boolean = () => true,
  { waitMs = 10_000, pauseMs = 500 } = {},
): Promise<Result> {
  const deadline = Date.now() + waitMs;
  const errors: string[] = [];
  for (;;) {
    const read = await run("desktop.snapshot", body);
    const { error } = read;
    const opening = read.ok
      ? !ready(read.output as DesktopSnapshot)
      : STILL_OPENING.some((words) => error?.startsWith(words));
    if (!read.ok && opening) errors.push(String(error));
    if (!opening || Date.now() >= deadline) {
      // Kept in the log, so a runner that gets slower shows before it fails.
      if (errors.length > 0)
        console.log(JSON.stringify({ stillOpening: errors, ok: read.ok }));
      return read;
    }
    await Bun.sleep(pauseMs);
  }
}
