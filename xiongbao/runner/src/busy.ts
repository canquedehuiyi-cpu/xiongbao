/**
 * Whether work is under way on this computer, for the device app that started the runner: it holds an
 * automatic update back while there is (desktop-device/src-tauri/src/update.rs, `installs_by_itself`).
 *
 * One line each way on stdout, read by `classify` in desktop-device/src-tauri/src/supervise.rs. Idle is
 * said only once nothing has run for a while: between two steps of a task the model is thinking.
 */
export const BUSY_LINE = "runner: busy";
export const IDLE_LINE = "runner: idle";
const IDLE_AFTER_MS = 2 * 60_000;

/** Call it when a piece of work starts; call what it returns when that piece is over. */
export type BeginWork = () => () => void;

export function createBusyReport(
  say: (line: string) => void = console.log,
  idleAfterMs = IDLE_AFTER_MS,
): BeginWork {
  let running = 0;
  let said = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  return () => {
    running += 1;
    clearTimeout(quiet);
    if (!said) {
      said = true;
      say(BUSY_LINE);
    }
    let over = false;
    return () => {
      if (over) return;
      over = true;
      running -= 1;
      if (running > 0) return;
      quiet = setTimeout(() => {
        said = false;
        say(IDLE_LINE);
      }, idleAfterMs);
      quiet.unref?.();
    };
  };
}
