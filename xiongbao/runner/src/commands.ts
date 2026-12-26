/**
 * The commands this runner started and what they left running, so that none of it outlives the runner.
 *
 * On macOS and Linux each command has a process group of its own (`runOnce` in agent-computer), and
 * what it put in the background stays in that group after the command itself is answered. It works in a
 * folder the next account's coworkers will use (`accounts.ts`), so it ends when this runner does, as on
 * Windows, where the device app's job object ends it.
 */
export type CommandGroups = {
  /** A command was started, and leads the group of this number. */
  started: (pid: number) => void;
  /** Lets go of the groups nothing runs in any more: their numbers may be given to other programs. */
  prune: () => void;
  /** Ends every command and what it left running. Does not wait, so it can be the last thing done. */
  endAll: () => void;
};

export function createCommandGroups(
  signal: (pid: number, signal: number | NodeJS.Signals) => unknown = (
    pid,
    name,
  ) => process.kill(pid, name),
  os: NodeJS.Platform = process.platform,
): CommandGroups {
  const groups = new Set<number>();
  return {
    started(pid) {
      if (os !== "win32") groups.add(pid);
    },
    prune() {
      for (const pid of groups)
        try {
          signal(-pid, 0);
        } catch (error) {
          // EPERM: something runs there that this user may not signal.
          if ((error as NodeJS.ErrnoException).code === "ESRCH")
            groups.delete(pid);
        }
    },
    endAll() {
      for (const pid of groups)
        try {
          signal(-pid, "SIGKILL");
        } catch {
          // Over already.
        }
      groups.clear();
    },
  };
}
