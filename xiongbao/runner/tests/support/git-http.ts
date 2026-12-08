import { spawnSync } from "node:child_process";

/*
 * A Git repository for a test, with no network: the test's own `git` for setting it up, and the bare
 * repositories under a directory served over plain HTTP by `git http-backend` (behind `Bun.serve` on
 * 127.0.0.1), reached by a runner through its one test-only switch (`testOnlyLoopbackHttp`).
 */

/** Run the test's own `git` (fixture setup only), failing loudly. */
export function fixtureGit(args: string[], cwd?: string): string {
  const result = spawnSync(
    "git",
    ["-c", "user.name=测试", "-c", "user.email=t@example.test", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
  if (result.status !== 0)
    throw new Error(`fixture git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/**
 * A `fetch` handler serving the bare repositories under `repos`: one CGI request to `git
 * http-backend` each, which speaks the smart protocol a shallow clone needs.
 */
export function gitHttpBackend(
  repos: string,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const body = new Uint8Array(await request.arrayBuffer());
    const child = Bun.spawn(["git", "http-backend"], {
      env: {
        PATH: process.env.PATH ?? "",
        GIT_PROJECT_ROOT: repos,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers.get("content-type") ?? "",
        CONTENT_LENGTH: String(body.byteLength),
        HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
        GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
        REMOTE_ADDR: "127.0.0.1",
      },
      stdin: body,
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = Buffer.from(await new Response(child.stdout).arrayBuffer());
    await child.exited;
    let split = out.indexOf("\r\n\r\n");
    let gap = 4;
    if (split < 0) {
      split = out.indexOf("\n\n");
      gap = 2;
    }
    const headers = new Headers();
    let status = 200;
    for (const line of out.subarray(0, split).toString("utf8").split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else headers.append(name, value);
    }
    return new Response(out.subarray(split + gap), { status, headers });
  };
}
