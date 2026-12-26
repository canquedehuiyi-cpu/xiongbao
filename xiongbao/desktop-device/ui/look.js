/**
 * What the window asks the shell about the connected account's folders and apps.
 *
 * @typedef {(command: string, args?: Record<string, unknown>) => Promise<unknown>} Invoke
 */

/**
 * Another account may be connected while an answer is on its way. `afresh` says that the lists are read
 * again from here on; an answer to anything asked before that never arrives, neither the lists nor what
 * went wrong, because it may be about the account before.
 *
 * `change` is `ask` for what changes the lists. It was carried out whatever became of its answer, so one
 * that comes too late has the lists read once more instead (`readAgain`).
 *
 * @param {Invoke} invoke
 * @param {() => void} readAgain
 * @returns {{ ask: Invoke, change: Invoke, afresh: () => void }}
 */
export function createLook(invoke, readAgain) {
  let look = 0;
  /** @param {() => void} [late] @returns {Invoke} */
  const asking = (late) => async (command, args) => {
    const mine = look;
    try {
      const reply = await invoke(command, args);
      if (mine === look) return reply;
    } catch (error) {
      if (mine === look) throw error;
    }
    late?.();
    return new Promise(() => {});
  };
  return {
    afresh: () => {
      look += 1;
    },
    ask: asking(),
    change: asking(readAgain),
  };
}
