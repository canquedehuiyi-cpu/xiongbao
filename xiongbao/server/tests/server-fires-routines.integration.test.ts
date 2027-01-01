/**
 * 只有服务端一个进程（`src/index.ts`），没有别的程序来催，到点的定时任务也要执行。
 *
 * 单容器和交付 Compose 里就只有它。以前到点要靠容器外面的程序来催，那里没有，所以在对话里设好的定时任务一直存着、
 * 页面上也有下次时间，就是从来不跑；各个模块自己的测试都是绿的，因为没有一个是从真的启动开始的。这里用真数据库、
 * 真进程，不配 `WORKER_SHARED_SECRET`，模型是本机起的假服务。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { LLMock } from "@copilotkit/aimock";
import { eq } from "drizzle-orm";
import { createDatabase, type Database } from "../src/db/client";
import { routines } from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import {
  createDisposableTestDatabase,
  DISPOSABLE_DROP_TIMEOUT_MS,
  type DisposableTestDatabase,
  TEST_POOL,
} from "./support/database";

const START_TIMEOUT_MS = 60_000;
/** 服务端每半分钟看一次有没有到点的，再留些余地给这一轮本身。 */
const FIRED_WITHIN_MS = 60_000;
const SERVER_DIR = new URL("..", import.meta.url).pathname;

let disposable: DisposableTestDatabase;
let database: Database;
let roleWriterUrl: string;
let modelUrl: string;
const model = new LLMock({ host: "127.0.0.1", port: 0 });

beforeAll(async () => {
  model.onMessage(/[\s\S]*/, { content: "早报写好了。" });
  modelUrl = await model.start();
  disposable = await createDisposableTestDatabase();
  database = createDatabase(disposable.url, TEST_POOL);
  const writer = new URL(process.env.TEST_ROLE_WRITER_DATABASE_URL ?? "");
  writer.pathname = `/${disposable.databaseName}`;
  roleWriterUrl = writer.toString();
});

afterAll(async () => {
  await model.stop();
  await database?.$client.close();
  await disposable?.drop();
}, DISPOSABLE_DROP_TIMEOUT_MS);

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port as number;
}

type Call = <Answer>(path: string, body?: unknown) => Promise<Answer>;

/** 起一次，等它答 `/health`，用完停掉。起不来就把日志放进报错里。 */
async function running(
  env: Record<string, string>,
  use: (call: Call) => Promise<void>,
): Promise<void> {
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
      XIONGBAO_SINGLE_USER: "true",
      XIONGBAO_PUBLIC_URL: origin,
      INTELLIGENCE_MODE: "local",
      TENANT_PACKAGE_DIR: "../examples/xiongbao",
      OPENAI_BASE_URL: `${modelUrl}/v1`,
      OPENAI_API_KEY: "fake",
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
    await use(async <Answer>(path: string, body?: unknown) => {
      const answer = await fetch(`${origin}${path}`, {
        ...(body === undefined
          ? {}
          : { method: "POST", body: JSON.stringify(body) }),
        headers: { origin, "content-type": "application/json" },
      });
      if (!answer.ok)
        throw new Error(`${path} ${answer.status}：${await answer.text()}`);
      return (await answer.json()) as Answer;
    });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}

type Page = { sweep: { lastSweptAt: string | null; working: boolean } };
type Runs = { runs: { status: string; source: string }[] };

test(
  "关掉以后它自己不看，也就不说有人在看：集群里由另一个程序来催",
  () =>
    running({ XIONGBAO_ROUTINE_SWEEP: "off" }, async (call) => {
      expect((await call<Page>("/api/routines")).sweep).toEqual({
        lastSweptAt: null,
        working: false,
      });
    }),
  START_TIMEOUT_MS + 10_000,
);

test(
  "在对话里设好的定时任务，到点由服务端自己执行一次",
  () =>
    running({}, async (call) => {
      const { channel } = await call<{ channel: { id: string } }>(
        "/api/channels",
        { agentIds: ["general-assistant"], title: "早报" },
      );
      const { routine } = await call<{ routine: { id: string } }>(
        "/api/routines",
        {
          agentId: "general-assistant",
          channelId: channel.id,
          instruction: "写一份早报",
          cron: "0 9 * * *",
          timezone: "UTC",
        },
      );
      // 一启动就看过一遍，页面不会说没有人在执行。
      expect((await call<Page>("/api/routines")).sweep.working).toBe(true);

      await runAsTenant("platform", () =>
        database
          .update(routines)
          .set({ nextRunAt: new Date(Date.now() - 60_000) })
          .where(eq(routines.id, routine.id)),
      );
      const deadline = Date.now() + FIRED_WITHIN_MS;
      let runs: Runs["runs"] = [];
      while (
        Date.now() < deadline &&
        (runs.length === 0 || runs.some((run) => run.status === "running"))
      ) {
        await Bun.sleep(500);
        ({ runs } = await call<Runs>(`/api/routines/${routine.id}/runs`));
      }

      expect(runs.map(({ status, source }) => ({ status, source }))).toEqual([
        { status: "succeeded", source: "schedule" },
      ]);
    }),
  START_TIMEOUT_MS + FIRED_WITHIN_MS + 10_000,
);
