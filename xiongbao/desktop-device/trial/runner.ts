#!/usr/bin/env bun
/**
 * The trial's runner: the runner (`runner/src/index.ts`), unchanged, behind the rules of guard.ts.
 *
 * Compiled into `xiongbao-trial-runner` with the device app's own flags (build.ts). The folder it is
 * in is the trial's.
 */
import { dirname, join } from "node:path";
import { main } from "../../runner/src/index";
import { createRootRegistry } from "../../runner/src/roots";
import {
  guardedFetch,
  guardedWebSocket,
  rootRefusal,
  trialArgs,
} from "./guard";

if (import.meta.main) {
  // The shell takes these away as well; a proxy would be handed the pairing on its way to localhost.
  for (const name of Object.keys(process.env))
    if (/^(https?|all|no)_proxy$/i.test(name)) delete process.env[name];
  const home = dirname(process.execPath);
  const args = trialArgs(process.argv.slice(2), home);
  if (!Array.isArray(args)) {
    if (args.reply) console.log(JSON.stringify(args.reply));
    else console.error(args.message);
    process.exit(2);
  }
  // The runner looks both up when it uses them, so it gets these.
  globalThis.fetch = guardedFetch(globalThis.fetch);
  const roots = createRootRegistry({ dataDir: join(home, "data", "runner") });
  const folderOf = (ref: string) =>
    roots.list().find((root) => root.ref === ref)?.path;
  globalThis.WebSocket = guardedWebSocket(
    globalThis.WebSocket,
    (action, payload) => rootRefusal(action, payload, folderOf, home),
  );
  process.exit(await main(args));
}
