import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/*
 * The dev server (`vite.config.ts`) and the installed app's server (`serve.ts`) never run the API
 * server's entry, so each reads the deployment's address on its own, the way the API server reads it.
 * Each is asked in a process of its own, as the other suites here ask a server, so neither this suite's
 * DOM nor its environment is involved.
 */
const APP = join(import.meta.dir, "..");

function run(script: string, env: Record<string, string> = {}) {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "--no-env-file", "-e", script],
    cwd: APP,
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  const line = result.stdout
    .toString()
    .split("\n")
    .find((text) => text.startsWith("ANSWERS "));
  return {
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    answer: line ? JSON.parse(line.slice("ANSWERS ".length)) : undefined,
  };
}

describe("address settings", () => {
  test("the dev server opens to the network for an address beyond this machine", () => {
    const { answer, stderr } = run(`
      import { answersBeyondThisMachine } from "./vite.config.ts";
      console.log("ANSWERS " + JSON.stringify({
        beyond: answersBeyondThisMachine({ XIONGBAO_PUBLIC_URL: "http://192.168.1.10:3001" }),
        loopback: answersBeyondThisMachine({ XIONGBAO_APP_URL: "http://localhost:3010" }),
        none: answersBeyondThisMachine({}),
      }));
    `);
    expect(answer, stderr).toEqual({
      beyond: true,
      loopback: false,
      none: false,
    });
  }, 60_000);

  test("the installed app's server listens beyond this machine for an address beyond it", () => {
    const hosts = `
      import "./serve.ts";
      import { appListenHosts } from "@xiongbao/shared/this-machine";
      console.log("ANSWERS " + JSON.stringify(appListenHosts(process.env)));
      process.exit(0);
    `;
    expect(
      run(hosts, { XIONGBAO_PUBLIC_URL: "http://192.168.1.10:3001" }).answer,
    ).toEqual(["::"]);
  }, 60_000);
});
