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
 * `change` is `ask` for what changes the lists, and its answer has the list as it is then. It was
 * carried out whatever became of its answer, so where that comes too late, or another change was
 * answered meanwhile and may not be in it, the lists are read once more (`readAgain`).
 *
 * `read` is `ask` for a list. One that a change overtook may be from before it, so it is asked for again:
 * what was just added does not go from the window.
 *
 * @param {Invoke} invoke
 * @param {() => void} readAgain
 * @returns {{ ask: Invoke, read: Invoke, change: Invoke, afresh: () => void }}
 */
export function createLook(invoke, readAgain) {
  let look = 0;
  let changes = 0;
  /** @param {boolean} changing @returns {Invoke} */
  const asking = (changing) => async (command, args) => {
    const mine = look;
    const before = changes;
    const arrives = () => {
      if (changing) {
        if (mine !== look || before !== changes) readAgain();
        changes += 1;
      }
      return mine === look;
    };
    try {
      const reply = await invoke(command, args);
      if (arrives()) return reply;
    } catch (error) {
      if (arrives()) throw error;
    }
    return new Promise(() => {});
  };
  const ask = asking(false);
  return {
    afresh: () => {
      look += 1;
    },
    ask,
    read: async (command, args) => {
      for (;;) {
        const before = changes;
        try {
          const reply = await ask(command, args);
          if (before === changes) return reply;
        } catch (error) {
          if (before === changes) throw error;
        }
      }
    },
    change: asking(true),
  };
}

/**
 * One place in the window where two things are said: what became of a change the person made, and that
 * a list could not be read. Each takes back only its own words: a list that arrives late does not wipe
 * out why a folder was refused.
 *
 * @param {(place: string, text: string) => void} write
 */
export function createSaying(write) {
  /** @type {Record<string, { change?: string, read?: string }>} */
  const said = {};
  return {
    /** @param {string} place @param {"change" | "read"} by @param {string} text */
    say(place, by, text) {
      const both = { ...said[place], [by]: text };
      said[place] = both;
      const words = new Set([both.change, both.read]);
      write(place, [...words].filter(Boolean).join(""));
    },
    /** @param {string} place */
    forget(place) {
      delete said[place];
      write(place, "");
    },
  };
}
