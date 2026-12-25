/**
 * The other end for device-upgrade-windows.ps1: a stand-in server on 127.0.0.1 that a paired device connects
 * to, and that says who has connected. No model, no database, and it asks the device for nothing.
 *
 *   bun scripts/ci/device-upgrade-server.ts <port>
 *
 * `GET /seen` answers with one entry per connection that has sent a heartbeat, oldest first: the token it came
 * with (a made-up one, written by the script), the folders its last heartbeat named, when it connected, how
 * many heartbeats it has sent and whether it is still up.
 */

type Seen = {
  token: string | null;
  roots: unknown;
  at: number;
  beats: number;
  up: boolean;
};

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error("usage: bun scripts/ci/device-upgrade-server.ts <port>");
  process.exit(2);
}

const seen: Seen[] = [];

Bun.serve<Seen>({
  hostname: "127.0.0.1",
  port,
  fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === "/seen")
      return Response.json(seen.filter(({ beats }) => beats > 0));
    if (url.pathname === "/api/runner/ws") {
      const data: Seen = {
        token: url.searchParams.get("token"),
        roots: [],
        at: Date.now(),
        beats: 0,
        up: true,
      };
      return server.upgrade(request, { data })
        ? undefined
        : new Response("Expected a WebSocket.", { status: 426 });
    }
    // The app opens its workspace window on the server's address once it is paired.
    return new Response("<!doctype html><title>stand-in</title>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  },
  websocket: {
    open(socket) {
      seen.push(socket.data);
    },
    message(socket, text) {
      const frame = JSON.parse(String(text)) as {
        type?: string;
        roots?: unknown;
      };
      if (frame.type !== "heartbeat") return;
      socket.data.beats += 1;
      socket.data.roots = frame.roots;
      socket.send(JSON.stringify({ type: "ack" }));
    },
    close(socket) {
      socket.data.up = false;
    },
  },
});
console.log(`listening on http://127.0.0.1:${port}`);
