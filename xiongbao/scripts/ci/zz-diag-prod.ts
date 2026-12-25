import { appendFileSync } from "node:fs";
const log = process.argv[2] as string;
Bun.serve({
  hostname: "127.0.0.1",
  port: 4790,
  fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === "/api/runner/ws") {
      appendFileSync(log, `connected with ${url.searchParams.get("token")}\n`);
      return server.upgrade(request) ? undefined : new Response("no", { status: 426 });
    }
    appendFileSync(log, `${request.method} ${url.pathname}\n`);
    return new Response("prod");
  },
  websocket: { message(socket) { socket.send('{"type":"ack"}'); } },
});
