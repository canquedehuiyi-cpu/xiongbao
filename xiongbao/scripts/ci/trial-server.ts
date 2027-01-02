/**
 * 在自己的电脑上另起一套试用的服务器，配 Windows 试用包用。只给试用，不合并。
 *
 *   bun scripts/ci/trial-server.ts            起来，按 Ctrl+C 停
 *   bun scripts/ci/trial-server.ts --clean    停了以后收拾：删掉试用的数据库和设置
 *
 * 和正在用的分开：
 * - 只有这台电脑连得上，地址 http://localhost:3775，用 `TRIAL_PORT` 换端口；
 * - 自己建一个数据库 `xiongbao_trial`，别的数据库一个不碰；
 * - 模型是假的，不花钱，你写的话不离开这台电脑。说到「电脑」时，它会请你连接这台电脑。
 *
 * 要三个数据库地址，和跑员工流程浏览器测试（G4）、服务端测试用的是同几个，设过就不用再设：
 *   所有者    E2E_OWNER_DATABASE_URL        或 TEST_DATABASE_ADMIN_URL
 *   应用      E2E_DATABASE_URL              或 TEST_DATABASE_URL
 *   角色写入  E2E_ROLE_WRITER_DATABASE_URL  或 TEST_ROLE_WRITER_DATABASE_URL
 */
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { SQL } from "bun";
import {
  type MockRequest,
  type MockTurn,
  startMockModel,
} from "../e2e/employee-eval/mock-model";

const ROOT = resolve(import.meta.dir, "../..");
const PORT = Number(process.env.TRIAL_PORT ?? 3775);
const DATABASE = "xiongbao_trial";
const HOME = join(homedir(), ".xiongbao-trial");
const SITE = `http://localhost:${PORT}`;

// 全程只连本机，开着代理软件的电脑也一样。
for (const name of Object.keys(process.env))
  if (/^(http|https|all)_proxy$/i.test(name)) delete process.env[name];

const wanted = (what: string, ...names: string[]): string => {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  console.error(`还没设${what}的数据库地址：${names.join(" 或 ")}。`);
  process.exit(2);
};
const owner = wanted(
  "所有者",
  "E2E_OWNER_DATABASE_URL",
  "TEST_DATABASE_ADMIN_URL",
);
const inTrial = (url: string) => {
  const at = new URL(url);
  at.pathname = `/${DATABASE}`;
  return at.toString();
};

async function asOwner(work: (sql: SQL) => Promise<void>) {
  const sql = new SQL(owner, { max: 1 });
  try {
    await work(sql);
  } finally {
    await sql.end();
  }
}

if (process.argv.includes("--clean")) {
  await asOwner(async (sql) => {
    await sql.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  });
  rmSync(HOME, { recursive: true, force: true });
  console.log("试用的数据库和设置都删掉了。");
  process.exit(0);
}

const app = wanted("应用", "E2E_DATABASE_URL", "TEST_DATABASE_URL");
const writer = wanted(
  "角色写入",
  "E2E_ROLE_WRITER_DATABASE_URL",
  "TEST_ROLE_WRITER_DATABASE_URL",
);

/** 同一步里的工具排在检索后面时，先检索一次，和真模型一样。 */
function answer(request: MockRequest): MockTurn {
  const said = request.lastUser;
  const steps = request.toolResultsSinceUser;
  if (said.startsWith("电脑连接好了"))
    return { text: "好的，电脑已经连上，我接着做刚才的事。（试用的假模型）" };
  if (said.includes("电脑") && said.length < 200) {
    const offer = request.offeredTools.find((name) =>
      name.endsWith("offer_connect_computer"),
    );
    const search = request.offeredTools.find((name) =>
      name.endsWith("search_tools"),
    );
    if (offer && steps < 2) return { tools: [{ name: offer, arguments: {} }] };
    if (!offer && search && steps === 0)
      return {
        tools: [
          { name: search, arguments: { query: "offer_connect_computer" } },
        ],
      };
    return {
      text: "这件事要用到你的电脑，连上以后我就接着做。（试用的假模型）",
    };
  }
  return { text: "收到，这是一句试用的回答。（试用的假模型）" };
}

mkdirSync(HOME, { recursive: true });
const kept = join(HOME, "settings.json");
if (!existsSync(kept))
  writeFileSync(
    kept,
    JSON.stringify({
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      KEY_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      WORKER_SHARED_SECRET: randomBytes(32).toString("hex"),
      COMPUTER_TOKEN: randomBytes(32).toString("hex"),
      AGENT_TOOL_TOKEN: randomBytes(32).toString("hex"),
    }),
  );
const secrets = JSON.parse(readFileSync(kept, "utf8")) as Record<
  string,
  string
>;

const step = (what: string, command: string[], cwd: string, more = {}) => {
  console.log(what);
  const done = Bun.spawnSync([process.execPath, ...command], {
    cwd,
    env: { ...process.env, ...more },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (done.exitCode === 0) return;
  console.error(`${done.stdout}\n${done.stderr}`.slice(-3000));
  process.exit(1);
};

await asOwner(async (sql) => {
  const [found] =
    await sql`SELECT 1 FROM pg_database WHERE datname = ${DATABASE}`;
  if (!found) await sql.unsafe(`CREATE DATABASE ${DATABASE}`);
});
step("1/3 建好试用的数据库……", ["scripts/migrate.ts"], join(ROOT, "server"), {
  DATABASE_URL: inTrial(owner),
});
const pages = join(ROOT, "app/dist");
if (!existsSync(join(pages, "index.html")))
  step(
    "2/3 第一次要构建网页，约一两分钟……",
    ["run", "build"],
    join(ROOT, "app"),
  );
else console.log("2/3 网页已经构建过，直接用。（换了提交请先删掉 app/dist）");

const model = startMockModel(answer);
const log = join(HOME, "server.log");
const out = openSync(log, "w");
// 这台电脑上别的部署的设置不带进来。
const plain = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      !/^(XIONGBAO|E2E|TEST|BOT|OPENAI|ANTHROPIC|DEEPSEEK|TENANT|SCIM|SSO|PHONE|SIGN|INITIAL)_/.test(
        name,
      ),
  ),
);
// 服务器平时听所有网卡，注册又开着：试用的只听本机，同一个网络里的别人连不上。
const onlyHere = join(HOME, "only-this-computer.ts");
writeFileSync(
  onlyHere,
  `const serve = Bun.serve;
Bun.serve = ((options) =>
  serve({ ...options, hostname: "127.0.0.1" })) as typeof Bun.serve;
`,
);
const server = Bun.spawn(
  [process.execPath, "--preload", onlyHere, "src/index.ts"],
  {
    cwd: join(ROOT, "server"),
    env: {
      ...plain,
      ...secrets,
      NODE_ENV: "development",
      PORT: String(PORT),
      DATABASE_URL: inTrial(app),
      ROLE_WRITER_DATABASE_URL: inTrial(writer),
      APP_DIST_DIR: pages,
      TENANT_PACKAGE_DIR: join(ROOT, "examples/xiongbao"),
      TENANT_RUNTIME: "cloud",
      XIONGBAO_PUBLIC_URL: SITE,
      BETTER_AUTH_URL: SITE,
      TRUSTED_ORIGINS: SITE,
      SERVER_INTERNAL_URL: SITE,
      AGENT_COMPUTER_URL: "http://127.0.0.1:4100",
      INITIAL_ADMIN_EMAILS: "admin@example.test",
      // 省去发邀请这一步。正式的默认是只许邀请，见部署手册。
      SIGNUP_MODE: "open",
      XIONGBAO_MEMORY_EXTRACT: "off",
      OPENAI_BASE_URL: `${model.url}/v1`,
      OPENAI_API_KEY: "trial",
      BOT_MODEL: "trial-model",
      BOT_PROVIDER: "openai",
      DO_NOT_TRACK: "1",
    },
    stdout: out,
    stderr: out,
  },
);
const stop = (code = 0) => {
  server.kill();
  model.stop();
  process.exit(code);
};
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

console.log("3/3 启动服务器……");
for (let tries = 0; ; tries += 1) {
  const up = await fetch(`${SITE}/health`).then(
    (response) => response.ok,
    () => false,
  );
  if (up) break;
  if (server.exitCode !== null || tries > 180) {
    console.error(`没起来，日志在 ${log}：`);
    console.error(readFileSync(log, "utf8").slice(-3000));
    server.kill();
    process.exit(1);
  }
  await Bun.sleep(1000);
}
// 不只相信上面那句设置：从这台电脑的其他地址试连一次，连得上就停。
for (const { address, family, internal } of Object.values(
  networkInterfaces(),
).flatMap((one) => one ?? [])) {
  if (internal || family !== "IPv4") continue;
  const open = await Promise.race([
    Bun.connect({ hostname: address, port: PORT, socket: { data() {} } }).then(
      () => true,
      () => false,
    ),
    Bun.sleep(3000).then(() => false),
  ]);
  if (!open) continue;
  console.error(`没有只听本机：从 ${address} 也连得上，已经停掉。`);
  stop(1);
}
console.log(`
起来了：${SITE}
- 网页：用浏览器打开上面的地址，点「注册」，邮箱随便写一个，例如 a@example.test。
- 设备端：服务器地址填 ${SITE}
- 发一句「帮我看看电脑桌面上的表格」，员工会请你连接这台电脑。
- 日志：${log}
按 Ctrl+C 停。不用了就再执行一次，后面加 --clean。`);
await server.exited;
