/**
 * 配上熊宝账号以后，真的把服务端（`src/index.ts`）起一次。
 *
 * 别的测试都是直接拿各个模块来用，启动时才走的那几步没有人跑过：0019 那一版里，启动时读「强制 SSO」忘了带租户，
 * 配了熊宝账号的部署一起就退出，别的检查却全是绿的。这里用真数据库、真进程，熊宝 AIGC 是本机起的假服务。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEnterpriseStore } from "../src/admin/settings-store";
import { createDatabase, type Database } from "../src/db/client";
import { automations, registeredDevices } from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import {
  createDisposableTestDatabase,
  DISPOSABLE_DROP_TIMEOUT_MS,
  type DisposableTestDatabase,
  TEST_POOL,
} from "./support/database";
import { ENDS_WORK } from "./support/ends-work";
import { FICTIONAL_LEGAL } from "./support/fictional-legal";

const START_TIMEOUT_MS = 60_000;
const SERVER_DIR = new URL("..", import.meta.url).pathname;
const SERVICE_KEY = randomBytes(32).toString("hex");
const PHONE_KEY = randomBytes(32).toString("hex");
const STRANGER = { id: randomUUID(), userName: "没受邀的人", disabled: false };
const TICKET = randomBytes(32).toString("hex");

let disposable: DisposableTestDatabase;
let database: Database;
let roleWriterUrl: string;
/** 熊宝 AIGC：只认得一个人、一张票据。 */
const aigc = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    if (request.headers.get("x-xiongbao-service-key") !== SERVICE_KEY)
      return Response.json({}, { status: 401 });
    const body = (await request.json()) as { ticket?: string; userId?: string };
    if (body.ticket !== TICKET && body.userId !== STRANGER.id)
      return Response.json({}, { status: 404 });
    return Response.json({ data: STRANGER });
  },
});
const accounts = {
  XIONGBAO_ACCOUNT_URL: `http://127.0.0.1:${aigc.port}`,
  XIONGBAO_ACCOUNT_SERVICE_KEY: SERVICE_KEY,
};

beforeAll(async () => {
  disposable = await createDisposableTestDatabase();
  database = createDatabase(disposable.url, TEST_POOL);
  const writer = new URL(process.env.TEST_ROLE_WRITER_DATABASE_URL ?? "");
  writer.pathname = `/${disposable.databaseName}`;
  roleWriterUrl = writer.toString();
});

afterAll(async () => {
  await aigc.stop(true);
  await database?.$client.close();
  await disposable?.drop();
}, DISPOSABLE_DROP_TIMEOUT_MS);

const requireSso = (required: boolean) =>
  runAsTenant("platform", () =>
    createEnterpriseStore(database).setSetting(
      "ssoRequired",
      required,
      "server-start-test",
    ),
  );

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port as number;
}

/** 起一次，等它答 `/health`，用完停掉；答它写过的日志。起不来就把日志放进报错里。 */
async function running(
  env: Record<string, string>,
  use: (origin: string) => Promise<void>,
): Promise<string> {
  const port = freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = Bun.spawn([process.execPath, "--no-env-file", "src/index.ts"], {
    cwd: SERVER_DIR,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      NODE_ENV: "test",
      PORT: String(port),
      DATABASE_URL: disposable.url,
      ROLE_WRITER_DATABASE_URL: roleWriterUrl,
      KEY_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: origin,
      XIONGBAO_PUBLIC_URL: origin,
      INITIAL_ADMIN_EMAILS: "admin@example.test",
      INTELLIGENCE_MODE: "local",
      TENANT_PACKAGE_DIR: "../examples/xiongbao",
      DO_NOT_TRACK: "1",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const logs = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then((both) => both.join(""));
  try {
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      if (child.exitCode !== null || Date.now() > deadline) {
        child.kill("SIGKILL");
        throw new Error(`服务端没有起来：\n${(await logs).slice(-4_000)}`);
      }
      const healthy = await fetch(`${origin}/health`, {
        signal: AbortSignal.timeout(2_000),
      }).then(
        (answer) => answer.ok,
        () => false,
      );
      if (healthy) break;
      await Bun.sleep(200);
    }
    await use(origin);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  return logs;
}

const signInOptions = async (origin: string) =>
  (await (await fetch(`${origin}/api/capabilities`)).json()) as {
    xiongbaoAccount: { only: boolean } | null;
    openSignUp: boolean;
    ssoRequired: boolean;
  };

/** 走一趟「用熊宝账号登录」：答最后被送去哪里、浏览器里留下的 cookie。 */
async function enter(origin: string) {
  const started = await fetch(`${origin}/api/xiongbao-account/start`, {
    redirect: "manual",
  });
  const kept = cookies(started);
  const state = new URL(started.headers.get("location") ?? "").searchParams.get(
    "state",
  );
  const entered = await fetch(
    `${origin}/api/xiongbao-account/enter?aigc_ticket=${TICKET}&state=${state}`,
    { redirect: "manual", headers: { cookie: kept } },
  );
  return {
    at: (entered.headers.get("location") ?? "").replace(origin, ""),
    cookie: cookies(entered),
  };
}
const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");

/** 熊宝手机服务端替这个人叫一个工具。 */
async function phone(origin: string, tool: string, args: object = {}) {
  const response = await fetch(`${origin}/api/phone/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${PHONE_KEY}`,
      "x-xiongbao-user-id": STRANGER.id,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  const body = await response.json();
  return {
    status: response.status,
    body,
    result: body.result?.structuredContent,
  };
}

test(
  "配了熊宝账号和手机任务能正常启动；没受邀的熊宝账号在网页和手机上都进不来",
  async () => {
    await running({ ...accounts, PHONE_MCP_KEY: PHONE_KEY }, async (origin) => {
      expect(await signInOptions(origin)).toMatchObject({
        xiongbaoAccount: { only: false },
        openSignUp: false,
      });
      expect((await enter(origin)).at).toBe("/sign?account=uninvited");
      const refused = await phone(origin, "getQuota");
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.body)).toContain("invitation_required");
    });
  },
  START_TIMEOUT_MS + 30_000,
);

test(
  "公布了协议也能正常启动；同意以前网页接口改不了东西、手机派不了任务，本人同意以后都行",
  async () => {
    const packaged = mkdtempSync(join(tmpdir(), "server-start-legal-"));
    cpSync(join(SERVER_DIR, "../examples/xiongbao"), packaged, {
      recursive: true,
    });
    for (const [name, text] of Object.entries(FICTIONAL_LEGAL))
      writeFileSync(join(packaged, "legal", name), text);
    const env = {
      ...accounts,
      PHONE_MCP_KEY: PHONE_KEY,
      SIGNUP_MODE: "open",
      TENANT_PACKAGE_DIR: packaged,
    };
    try {
      await running(env, async (origin) => {
        const { at, cookie } = await enter(origin);
        expect(at).toBe("/");
        const addGroup = () =>
          fetch(`${origin}/api/waker-groups`, {
            method: "POST",
            headers: { cookie, origin, "content-type": "application/json" },
            body: JSON.stringify({ name: "起服务的检查" }),
          });
        const task = {
          requestId: randomUUID(),
          kind: "research",
          request: "查一下明天北京的天气",
        };
        const refused = await addGroup();
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({
          code: "legal_consent_required",
        });
        expect((await phone(origin, "createTask", task)).result).toMatchObject({
          error: { code: "consent_required" },
        });

        // 同意以前，停下和关掉已有的活不拦，每个入口都真的到得了它自己的处理；打开照旧要先同意。
        const ask = (method: string, path: string, body?: unknown) =>
          fetch(`${origin}${path}`, {
            method,
            headers: { cookie, origin, "content-type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
        for (const [method, path, body] of ENDS_WORK) {
          // 这里没有配员工电脑，这一个入口不在。
          if (path.startsWith("/api/computers/")) continue;
          const answer = await ask(method, path, body);
          // 处理它的那段代码答的是 JSON（多半是「没有这一件」）；没有这个入口时答的是一句纯文本。
          expect([method, path, answer.headers.get("content-type")]).toEqual([
            method,
            path,
            "application/json",
          ]);
          expect([method, path, answer.status]).not.toEqual([
            method,
            path,
            403,
          ]);
        }
        const { user } = await (await ask("GET", "/api/me")).json();
        const [automation, device] = await runAsTenant(user.id, () =>
          Promise.all([
            database
              .insert(automations)
              .values({
                name: "每天的简报",
                target: { kind: "waker", agentId: "a-1" },
              })
              .returning()
              .then(([row]) => row),
            database
              .insert(registeredDevices)
              .values({ deviceId: "d-1", name: "电脑", tokenHash: "x" })
              .returning()
              .then(([row]) => row),
          ]),
        );
        const enabled = `/api/automations/${automation?.id}/enabled`;
        expect((await ask("PUT", enabled, { enabled: true })).status).toBe(403);
        const off = await ask("PUT", enabled, { enabled: false });
        expect(await off.json()).toMatchObject({
          automation: { enabled: false },
        });
        expect((await ask("DELETE", `/api/devices/${device?.id}`)).status).toBe(
          200,
        );

        const { consent } = (await phone(origin, "getQuota")).result;
        expect(consent.label).toBe("1.0");
        // 网页和手机拿到的是同一个编号。
        const shown = await fetch(`${origin}/api/legal`);
        expect(await shown.json()).toMatchObject({ revision: consent.version });
        expect(
          (
            await phone(origin, "acceptTerms", {
              version: consent.version,
              consentRequestId: "boot-1",
              agreedAt: new Date().toISOString(),
            })
          ).result,
        ).toMatchObject({ accepted: true });
        // 同一个人在网页上看得到手机报来的这一条，不用再同意。
        const kept = await fetch(`${origin}/api/me/legal-consent`, {
          headers: { cookie },
        });
        expect(await kept.json()).toMatchObject({
          due: false,
          records: [{ via: "phone", report: { requestId: "boot-1" } }],
        });
        expect((await addGroup()).status).toBe(201);
        expect((await phone(origin, "createTask", task)).result).toMatchObject({
          status: "queued",
        });
      });
    } finally {
      rmSync(packaged, { recursive: true, force: true });
    }
  },
  START_TIMEOUT_MS + 30_000,
);

test(
  "只留熊宝账号登录：能启动，生效；管理员开着强制 SSO 时也能启动，只是不生效",
  async () => {
    const only = { ...accounts, XIONGBAO_ACCOUNT_ONLY: "true" };
    const check = async () =>
      Bun.spawn(
        [process.execPath, "--no-env-file", "scripts/check-account-only.ts"],
        {
          cwd: SERVER_DIR,
          env: {
            PATH: process.env.PATH ?? "",
            DATABASE_URL: disposable.url,
            ...accounts,
          },
          stdout: "ignore",
          stderr: "inherit",
        },
      ).exited;

    expect(await check()).toBe(0);
    const switched = await running(only, async (origin) => {
      expect((await signInOptions(origin)).xiongbaoAccount).toEqual({
        only: true,
      });
    });
    expect(switched).not.toContain("xiongbao-account-only-refused");

    await requireSso(true);
    try {
      expect(await check()).toBe(1);
      const refused = await running(only, async (origin) => {
        expect(await signInOptions(origin)).toMatchObject({
          xiongbaoAccount: { only: false },
          ssoRequired: true,
        });
      });
      expect(refused).toContain("xiongbao-account-only-refused");
    } finally {
      await requireSso(false);
    }
  },
  2 * START_TIMEOUT_MS + 30_000,
);
