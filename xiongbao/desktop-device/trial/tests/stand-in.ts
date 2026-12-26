#!/usr/bin/env bun
/**
 * A stand-in for the trial's server: as much of it as signing in, connecting this computer and handing
 * the runner work takes. The runner's test uses it here, and the isolation check on Windows, where there
 * is no PostgreSQL to run the real one (`isolation-windows.ps1`).
 *
 *   bun desktop-device/trial/tests/stand-in.ts [--port 3775] [--host 127.0.0.1]
 *
 * It writes down every request, so a check can say what reached it and what did not. `POST /__ask` sends
 * the connected runner one frame and answers with the runner's frames for it; `GET /__seen` is the list.
 * `POST /__as/<id>` has another account signed in from then on. As on the real server, every pairing gets
 * a token nobody had before and ends the account's earlier one, another account's stays when this one
 * pairs the same computer, and the runner is told whose computer it is. A computer that can only go on as
 * the account it has is refused to another one, without a pairing. `POST /__lose` has the next pairing
 * done and its answer lost on the way, as something between here and the computer can.
 */
import type { Server, ServerWebSocket } from "bun";

export type Seen = { method: string; path: string; agent: string };
type Frame = Record<string, unknown>;
/** Whose token it came with, and which connection this is, counted from 1. */
type Link = { of: string; link: number };
type Socket = ServerWebSocket<Link>;

const CODE = "TRIAL-CODE";
const TOKEN = "stand-in-token";
const COOKIE = "trial_session=signed-in";
const ACCOUNT = { id: "u1", name: "试用者", email: "trial@example.com" };
const OTHER = { id: "u2", name: "另一个人", email: "other@example.com" };

const PAGE = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>试用服务</title>
<h1>试用服务</h1><p id="note"></p><a id="connect" href="/__xiongbao-device/connect" target="_blank">连接这台电脑</a>
<script>
const show = () => { document.getElementById("note").textContent = JSON.stringify(window.xiongbaoDevice ?? null); };
addEventListener("xiongbao-device", show); show();
</script></html>`;

export function standIn(options: { port?: number; hostname?: string } = {}) {
  const seen: Seen[] = [];
  const frames: Frame[] = [];
  let runner: Socket | undefined;
  let account = ACCOUNT;
  /** Each account's token. The first one is there from the start, for a runner that was paired before. */
  const tokens = new Map([[ACCOUNT.id, TOKEN]]);
  /** The pairings so far. */
  let minted = 0;
  let losesAnswer = false;
  let links = 0;
  /** By account, the computer it paired. */
  const paired = new Map<string, string | undefined>();
  let waiting: { of: (frame: Frame) => boolean; tell: () => void } | undefined;

  /** Sends one frame and waits for the runner's answers: `count` frames that are not heartbeats. */
  const ask = async (frame: Frame, count = 1, ms = 10_000) => {
    if (!runner) throw new Error("No runner is connected.");
    const answers: Frame[] = [];
    const answered = new Promise<void>((resolve) => {
      waiting = {
        of: (got) => {
          if (got.type === "heartbeat" || got.type === "acp.inventory")
            return false;
          answers.push(got);
          return answers.length >= count;
        },
        tell: resolve,
      };
    });
    runner.send(JSON.stringify(frame));
    await Promise.race([answered, Bun.sleep(ms)]);
    waiting = undefined;
    return answers;
  };

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const server: Server<Link> = Bun.serve({
    port: options.port ?? 0,
    hostname: options.hostname ?? "127.0.0.1",
    async fetch(request, server) {
      const url = new URL(request.url);
      const signedIn = (request.headers.get("cookie") ?? "").includes(COOKIE);
      if (!url.pathname.startsWith("/__"))
        seen.push({
          method: request.method,
          path: url.pathname,
          agent: request.headers.get("user-agent") ?? "",
        });
      switch (`${request.method} ${url.pathname}`) {
        case "GET /health":
          return json({ status: "ok" });
        case "GET /":
          return new Response(PAGE, {
            headers: {
              "content-type": "text/html; charset=utf-8",
              // Kept between runs, as a real sign-in is: it lands in the web view's profile.
              "set-cookie": `${COOKIE}; Path=/; HttpOnly; Max-Age=86400`,
            },
          });
        case "GET /api/me":
          return signedIn
            ? json({ user: account })
            : json({ error: "Unauthorized" }, 401);
        case "GET /api/capabilities":
          return json({ employeesRunOn: "device" });
        case "GET /api/devices":
          return signedIn
            ? json({
                devices: paired.has(account.id)
                  ? [
                      {
                        deviceId: paired.get(account.id),
                        online: runner?.data.of === account.id,
                      },
                    ]
                  : [],
              })
            : json({ error: "Unauthorized" }, 401);
        case "POST /api/devices/pair":
          return signedIn
            ? json({ code: CODE })
            : json({ error: "Unauthorized" }, 401);
        case "POST /api/runner/register": {
          const body = (await request.json()) as {
            code?: string;
            deviceId?: string;
            keepsAccountsApart?: boolean;
            openAccount?: string | null;
            onlyOpenAccount?: boolean;
          };
          if (body.keepsAccountsApart !== true)
            return json({ error: "It would mix two accounts' files." }, 409);
          if (body.code !== CODE)
            return json({ error: "The code is wrong." }, 400);
          if (body.onlyOpenAccount && body.openAccount !== account.id)
            return json({ error: "Another one's.", otherAccount: true }, 409);
          paired.set(account.id, body.deviceId);
          minted += 1;
          const token = `${TOKEN}-${minted}`;
          tokens.set(account.id, token);
          if (losesAnswer) {
            losesAnswer = false;
            return new Response("Bad gateway", { status: 502 });
          }
          return json({ token, account: account.id });
        }
        case "GET /api/runner/ws": {
          const given = url.searchParams.get("token");
          const [of] = [...tokens].find(([, one]) => one === given) ?? [];
          if (!of) return json({ error: "Unauthorized" }, 401);
          return server.upgrade(request, { data: { of, link: ++links } })
            ? undefined
            : json({ error: "A websocket was expected." }, 400);
        }
        // The check's own side of it.
        case "GET /__seen":
          return json({
            ...{ seen, frames, connected: runner !== undefined },
            ...{ as: runner?.data.of, link: runner?.data.link },
            pairings: minted,
          });
        case "POST /__ask": {
          const { frame, count } = (await request.json()) as {
            frame: Frame;
            count?: number;
          };
          return json(await ask(frame, count));
        }
        case "POST /__lose":
          losesAnswer = true;
          return json({});
        case "POST /__as/u1":
        case "POST /__as/u2":
          account = url.pathname === "/__as/u1" ? ACCOUNT : OTHER;
          return json({});
        default:
          return json({ error: "Not found" }, 404);
      }
    },
    websocket: {
      open(socket) {
        runner = socket;
        const account = socket.data.of;
        socket.send(JSON.stringify({ type: "welcome", account }));
      },
      message(socket, text) {
        const frame = JSON.parse(String(text)) as Frame;
        frames.push({ ...frame, ...socket.data });
        if (frame.type === "heartbeat")
          socket.send(JSON.stringify({ type: "ack" }));
        if (waiting?.of(frame)) waiting.tell();
      },
      close(socket) {
        if (runner === socket) runner = undefined;
      },
    },
  });
  return {
    server,
    seen,
    frames,
    ask,
    url: `http://localhost:${server.port}`,
    connected: () => runner !== undefined,
    code: CODE,
    token: TOKEN,
  };
}

if (import.meta.main) {
  const option = (name: string) => {
    const at = process.argv.indexOf(`--${name}`);
    return at === -1 ? undefined : process.argv[at + 1];
  };
  const { server } = standIn({
    port: Number(option("port") ?? 3775),
    hostname: option("host"),
  });
  console.log(`stand-in: http://${server.hostname}:${server.port}`);
}
