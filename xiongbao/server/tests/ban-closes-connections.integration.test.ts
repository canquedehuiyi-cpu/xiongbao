/**
 * 整个账号停用，不管是谁停的，这个人开着的页面消息、员工屏幕和终端都马上断开：旧页面再收不到东西，敲的字也到不了电脑。
 * 停用又马上恢复也一样，不等每分钟查一遍登录的那一次。别人的不动；停用没有办成（事务退回）的也不动。
 *
 * 真的：数据库、停用和恢复、通知、服务自己的网络连接。假的：员工的电脑，和这个人是谁。
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { Hono } from "hono";
import { reservePort } from "../../tests/support/reserved-port";
import type { AgentProfileStore } from "../src/agents/profile-store";
import { reconcileDirectoryState } from "../src/auth/scim";
import {
  type ChannelActivityListener,
  createChannelEventHub,
  startChannelActivityListener,
} from "../src/channels/events";
import { type ChannelStore, createChannelRoutes } from "../src/channels/routes";
import type { ComputerGateway } from "../src/computer/gateway";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import { revokedAccess, users } from "../src/db/schema";
import { startHttpServer } from "../src/http-server";
import { createClosureStore } from "../src/people/closure";
import { createPeopleStore } from "../src/people/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { isAccessRevoked } from "../src/tenant/access";
import { banPerson } from "../src/tenant/bans";
import { asPlatform } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const made: string[] = [];
const PLACES = ["消息", "屏幕", "终端"] as const;
type Place = (typeof PLACES)[number];

/** 员工的电脑：记下每一条连接是谁的、收到过什么，断了没有。 */
type Seat = {
  person: string;
  heard: string[];
  over: boolean;
  say(text: string): void;
};
const seats: Seat[] = [];
let computer: ReturnType<typeof Bun.serve> | undefined;
let server: { stop(close?: boolean): Promise<void> } | undefined;
let listener: ChannelActivityListener | undefined;
let port = 0;

beforeAll(async () => {
  computer = Bun.serve<Seat>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, bun) =>
      bun.upgrade(request, {
        data: {
          person: new URL(request.url).searchParams.get("bot") ?? "",
          heard: [],
          over: false,
          say: () => {},
        },
      })
        ? undefined
        : new Response("computer", { status: 400 }),
    websocket: {
      open(ws) {
        ws.data.say = (text) => void ws.send(text);
        seats.push(ws.data);
      },
      message: (ws, text) => void ws.data.heard.push(String(text)),
      close(ws) {
        ws.data.over = true;
      },
    },
  });
  // 和 index.ts 一样问停用没有；这里的登录不是自己发的，只问这一样。
  const hub = createChannelEventHub(
    async (_signIn, userId) => !(await isAccessRevoked(database, userId)),
  );
  listener = await startChannelActivityListener(testDatabaseUrl(), hub);
  const app = new Hono();
  app.route(
    "/api/channels",
    createChannelRoutes(
      {} as ChannelStore,
      async (context, next) => {
        context.set("actor", {
          id: context.req.header("x-test-user"),
        } as never);
        await next();
      },
      hub,
    ),
  );
  port = await reservePort();
  server = startHttpServer({
    port,
    config: { computer: {} } as unknown as DeploymentConfig,
    resolveRequestActor: async (request) => {
      const id = request.headers.get("x-test-user") as string;
      return { id, name: id, role: "user" };
    },
    agentProfileStore: {
      get: async () => ({ visibility: "public", ownerUserId: null }),
    } as unknown as AgentProfileStore,
    computerGateway: {
      seatFor: async (botId: string) => ({ botId }),
      locate: async () => `http://127.0.0.1:${computer?.port}`,
      addressOf: (seat: { botId: string }) => seat,
      tokenFor: () => "computer",
    } as unknown as ComputerGateway,
    signOuts: hub,
    app: app as never,
  });
});
const opened: WebSocket[] = [];
afterEach(() => {
  for (const socket of opened.splice(0)) socket.close();
});
afterAll(async () => {
  await listener?.stop();
  if (server) await Promise.race([server.stop(true), Bun.sleep(2_000)]);
  computer?.stop(true);
  await asPlatform(async () => {
    await database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        made.map((id) => `${id}@example.test`),
      ),
    );
    await database.delete(users).where(inArray(users.id, made));
  });
  await database.$client.close();
});

const until = async (check: () => boolean, ms: number, what: string) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`等不到：${what}`);
    await Bun.sleep(10);
  }
};

/** 一个人，开着消息、员工的屏幕和终端。 */
async function person() {
  const id = `live-${randomUUID()}`;
  made.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
  );
  const open = async (place: Place) => {
    const path = {
      消息: "channels/events",
      屏幕: `computers/${id}/stream`,
      终端: `computers/${id}/terminal`,
    }[place];
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/${path}`, {
      headers: { "x-test-user": id },
    } as never);
    opened.push(socket);
    const state = { socket, got: [] as string[], code: 0 };
    socket.binaryType = "arraybuffer";
    socket.onmessage = ({ data }) => void state.got.push(String(data));
    socket.onclose = ({ code }) => {
      state.code = code;
    };
    await until(
      () => socket.readyState === WebSocket.OPEN,
      5_000,
      `${place}连上`,
    );
    return state;
  };
  const live = [
    await open("消息"),
    await open("屏幕"),
    await open("终端"),
  ] as const;
  const mine = () => seats.filter((seat) => seat.person === id);
  await until(() => mine().length === 2, 5_000, "电脑那头两条都连上");
  return {
    id,
    live,
    mine,
    codes: () => live.map(({ code }) => code),
    /** 两头都还通：敲的到得了电脑，电脑说的到得了页面。 */
    works: async () => {
      const word = randomUUID();
      for (const { socket } of live.slice(1)) socket.send(word);
      for (const seat of mine()) seat.say(word);
      await until(
        () =>
          mine().every(({ heard }) => heard.includes(word)) &&
          live.slice(1).every(({ got }) => got.includes(word)),
        5_000,
        "两头都通",
      );
      return live.every(({ socket }) => socket.readyState === WebSocket.OPEN);
    },
  };
}

const boss = { id: "boss" };
const WAYS: Record<string, (id: string) => Promise<unknown>> = {
  管理员停用: (id) => suspendTenant(database, id, boss),
  管理员停用又马上恢复: async (id) => {
    await suspendTenant(database, id, boss);
    await restoreTenant(database, id);
  },
  管理员移除: (id) =>
    asPlatform(() => createPeopleStore(database, []).revoke(id, boss.id)),
  本人注销: (id) =>
    asPlatform(() =>
      createClosureStore(
        database,
        { find: async () => undefined, retireOwned: async () => {} },
        async () => true,
        {},
      ).close(id),
    ),
  公司目录停用: (id) =>
    asPlatform(() =>
      reconcileDirectoryState({ database } as never, {
        userId: id,
        active: false,
      }),
    ),
};

for (const [how, ban] of Object.entries(WAYS))
  test(`${how}：开着的消息、屏幕和终端马上断开，两头都不再收发，别人的不动`, async () => {
    const [out, other] = [await person(), await person()];
    expect(await out.works()).toBe(true);
    await ban(out.id);
    // 每分钟查一遍登录的那一次远没有到。
    await until(() => out.codes().every(Boolean), 2_000, "三条都断开");
    expect(out.codes()).toEqual([4401, 4401, 4401]);
    await until(
      () => out.mine().every(({ over }) => over),
      2_000,
      "电脑那头也断开",
    );
    const before = JSON.stringify([
      out.mine().map(({ heard }) => heard),
      out.live.map(({ got }) => got),
    ]);
    for (const { socket } of out.live) socket.send("断开以后敲的");
    for (const seat of out.mine()) seat.say("断开以后电脑说的");
    await Bun.sleep(200);
    expect(
      JSON.stringify([
        out.mine().map(({ heard }) => heard),
        out.live.map(({ got }) => got),
      ]),
    ).toBe(before);
    expect(await other.works()).toBe(true);
  }, 20_000);

test("停用着的人，单位给的登录还有效，页面再来连消息：门口就拒绝，不是连上了再断；恢复以后连得上", async () => {
  const { id, codes } = await person();
  await suspendTenant(database, id, boss);
  await until(() => codes().every(Boolean), 2_000, "三条都断开");
  /** 再来连一次：连上过没有。 */
  const again = () =>
    new Promise<boolean>((resolve) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${port}/api/channels/events`,
        { headers: { "x-test-user": id } } as never,
      );
      opened.push(socket);
      socket.onopen = () => resolve(true);
      socket.onclose = () => resolve(false);
    });
  expect(await again()).toBe(false);
  await restoreTenant(database, id);
  expect(await again()).toBe(true);
}, 20_000);

test("停用的那个事务退回了：什么都不断", async () => {
  const one = await person();
  await expect(
    asPlatform(() =>
      database.transaction(async (tx) => {
        await banPerson(tx, one.id, boss.id);
        throw new Error("后面的一步没成");
      }),
    ),
  ).rejects.toThrow("后面的一步没成");
  await Bun.sleep(300);
  expect(await one.works()).toBe(true);
}, 20_000);
