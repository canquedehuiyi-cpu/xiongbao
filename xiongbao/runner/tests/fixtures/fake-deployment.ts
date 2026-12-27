/**
 * A deployment as the runner sees one: it takes pairing codes, answers the socket, hears heartbeats
 * and sends actions. Several accounts on it, so a test can move one computer from one to another.
 */
import type { ServerWebSocket } from "bun";

type Link = { token: string; person: string };
export type Beat = {
  person: string;
  roots: { ref: string; name: string; mode?: "write" }[];
  apps: { ref: string; name: string }[];
};
export type Result = {
  ok: boolean;
  output?: unknown;
  error?: string;
  outcomeUnknown?: boolean;
};

export function fakeDeployment(
  /**
   * `names: false` is a server from before it said whose computer it is. `accepted` runs when a code
   * was spent and the computer has not heard so yet; a response it gives is answered instead.
   */
  options: { names?: boolean; accepted?: () => unknown } = {},
) {
  let names = options.names ?? true;
  let minted = 0;
  const codes = new Map<string, string>();
  const owners = new Map<string, string>();
  /** What `/api/runner/register` was sent, latest last. */
  const registered: Record<string, unknown>[] = [];
  const beats: Beat[] = [];
  const links = new Map<string, ServerWebSocket<Link>>();
  const waiting = new Map<string, (result: Result) => void>();
  const account = (person: string) =>
    names ? { account: `id-${person}` } : {};

  const server = Bun.serve<Link>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, self) {
      const url = new URL(request.url);
      if (url.pathname === "/api/runner/register") {
        const body = (await request.json()) as Record<string, unknown>;
        registered.push(body);
        const person = codes.get(String(body.code));
        if (!person)
          return Response.json(
            { error: "该配对码无效或已过期。" },
            { status: 403 },
          );
        if (
          names &&
          body.onlyOpenAccount === true &&
          body.openAccount !== `id-${person}`
        )
          return Response.json(
            { error: "这个配对码是另一个账号的。", otherAccount: true },
            { status: 409 },
          );
        codes.delete(String(body.code));
        // One computer has one token for an account: pairing it again ends the one before.
        for (const [token, of] of owners)
          if (of === person) owners.delete(token);
        minted += 1;
        const token = `obot_dev_${person}_${minted}`;
        owners.set(token, person);
        const instead = await options.accepted?.();
        if (instead instanceof Response) return instead;
        return Response.json({ token, ...account(person) }, { status: 201 });
      }
      const token = url.searchParams.get("token") ?? "";
      const person = owners.get(token);
      if (!person) return new Response("Not a device.", { status: 401 });
      return self.upgrade(request, { data: { token, person } })
        ? undefined
        : new Response("", { status: 400 });
    },
    websocket: {
      open(socket) {
        links.set(socket.data.person, socket);
        socket.send(
          JSON.stringify({ type: "welcome", ...account(socket.data.person) }),
        );
      },
      close(socket) {
        if (links.get(socket.data.person) === socket)
          links.delete(socket.data.person);
      },
      message(socket, raw) {
        const frame = JSON.parse(String(raw));
        if (frame.type === "heartbeat") {
          beats.push({
            person: socket.data.person,
            roots: frame.roots,
            apps: frame.apps,
          });
          socket.send(JSON.stringify({ type: "ack" }));
        }
        if (frame.type === "result") {
          const { type: _type, id, ...result } = frame;
          waiting.get(id)?.(result);
          waiting.delete(id);
        }
      },
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    beats,
    registered,
    /** A pairing code, as this person's page shows one. */
    code(person: string): string {
      const code = `CODE${codes.size + minted + 1}${person.toUpperCase()}`;
      codes.set(code, person);
      return code;
    },
    online: (person: string) => links.has(person),
    /** The device was removed on this person's page: its token is worth nothing from now on. */
    remove(person: string) {
      for (const [token, of] of owners) if (of === person) owners.delete(token);
      links.get(person)?.close(1008, "Device access was revoked.");
    },
    /** The server was updated and now says whose computer it is. */
    learnsNames() {
      names = true;
    },
    /** Sends an action without waiting for its result. */
    send(person: string, key: string, action: string, payload: unknown) {
      const id = crypto.randomUUID();
      const result = new Promise<Result>((resolve) => waiting.set(id, resolve));
      const link = links.get(person);
      if (!link) throw new Error(`${person} has no computer online.`);
      link.send(JSON.stringify({ type: "action", id, key, action, payload }));
      return result;
    },
    stop: () => server.stop(true),
  };
}
