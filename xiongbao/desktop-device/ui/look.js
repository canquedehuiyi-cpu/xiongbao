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
 * @param {Invoke} invoke
 * @returns {{ ask: Invoke, afresh: () => void }}
 */
export function createLook(invoke) {
  let look = 0;
  return {
    afresh: () => {
      look += 1;
    },
    async ask(command, args) {
      const mine = look;
      try {
        const reply = await invoke(command, args);
        if (mine === look) return reply;
      } catch (error) {
        if (mine === look) throw error;
      }
      return new Promise(() => {});
    },
  };
}
