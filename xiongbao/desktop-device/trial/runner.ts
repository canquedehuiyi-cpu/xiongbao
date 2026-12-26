#!/usr/bin/env bun
/**
 * The trial's runner: the runner (`runner/src/index.ts`), unchanged, behind the rules of guard.ts.
 *
 * Compiled into `xiongbao-trial-runner` with the device app's own flags (build.ts). The folder it is
 * in is the trial's.
 */
import { dirname } from "node:path";
import { main } from "../../runner/src/index";
import { guardedFetch, guardedWebSocket, trialArgs } from "./guard";

if (import.meta.main) {
  const args = trialArgs(process.argv.slice(2), dirname(process.execPath));
  if (!Array.isArray(args)) {
    if (args.reply) console.log(JSON.stringify(args.reply));
    else console.error(args.message);
    process.exit(2);
  }
  // The runner looks both up when it uses them, so it gets these.
  globalThis.fetch = guardedFetch(globalThis.fetch);
  globalThis.WebSocket = guardedWebSocket(globalThis.WebSocket);
  process.exit(await main(args));
}
