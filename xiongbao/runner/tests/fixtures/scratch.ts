import { rmSync } from "node:fs";

/** Removes what a test file worked in, once all of it is over. */
export function removeScratch(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    // Windows removes nothing that is in use: a lock is held until this process ends, and a command
    // that was left running stays in its folder.
    if (process.platform !== "win32") throw error;
  }
}
