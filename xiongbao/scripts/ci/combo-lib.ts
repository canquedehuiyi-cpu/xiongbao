/**
 * 组合演练公用的部分：假的熊宝 AIGC、模型和员工电脑，真镜像或源码两种跑法，浏览器里的人。
 * 只给组合验证分支用，不合并。跑法见 combo-rehearsal.ts。
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startMockModel } from "../e2e/employee-eval/mock-model";

const [oldVersion, newVersion, evidenceDir] = process.argv.slice(2);
if (!oldVersion || !newVersion || !evidenceDir) {
  console.error("用法：bun <脚本> <旧版> <新版> <证据目录>");
  process.exit(2);
}
export const fromSource = existsSync(join(newVersion, "server/src/index.ts"));
export const evidence = resolve(evidenceDir);
mkdirSync(evidence, { recursive: true });
const resultFile = join(evidence, "result.txt");
writeFileSync(resultFile, "");
export const work = mkdtempSync(join(tmpdir(), "xb-combo-"));

/** 几个演练在同一台机器上同时跑时，各给一个端口。 */
const PORT = Number(process.env.COMBO_PORT ?? 3772);
const NAME = PORT === 3772 ? "xb-combo" : `xb-combo-${PORT}`;
const DATABASE = NAME.replaceAll("-", "_");
export const SITE = `http://localhost:${PORT}`;
export const API = "/api/xiongbao-account";
export const hex = () => randomBytes(32).toString("hex");
export const serviceKey = hex();
export const password = `rehearsal-${randomBytes(12).toString("hex")}`;

let failures = 0;
export function say(line: string) {
  console.log(line);
  appendFileSync(resultFile, `${line}\n`);
}
export function same(what: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures += 1;
  say(
    ok
      ? `ok - ${what}`
      : `FAIL: ${what}：得到 ${JSON.stringify(got)}，应为 ${JSON.stringify(want)}`,
  );
}
export async function until<T>(
  what: string,
  seconds: number,
  read: () => Promise<T>,
  done: (value: T) => boolean,
): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline)
      throw new Error(
        `${what}：${seconds} 秒内没等到，最后是 ${JSON.stringify(value)}`,
      );
    await Bun.sleep(1000);
  }
}

// ---- 假的熊宝 AIGC 和模型 ----------------------------------------------------------------------------

export type Account = {
  id: string;
  userName: string;
  disabled: boolean;
  /** 注销满期，再也恢复不了：只有这样才能换绑另一个。 */
  expired?: boolean;
};
export const accounts = new Map<string, Account>();
const tickets = new Map<string, string>();
export function newAccount(userName: string): Account {
  const account: Account = { id: randomUUID(), userName, disabled: false };
  accounts.set(account.id, account);
  return account;
}
export function ticketFor(account: Account): string {
  const ticket = hex();
  tickets.set(ticket, account.id);
  return ticket;
}
/** 模型收到的每一次请求；`answer` 可以换成别的回答。 */
export const asked: string[] = [];
export const reply = {
  answer: (_last: string): string | undefined => undefined,
};
const model = startMockModel((request) => {
  asked.push(request.lastUser);
  return { text: reply.answer(request.lastUser) ?? "写好了。" };
});
async function aigc(path: string, request: Request): Promise<Response> {
  if (request.headers.get("x-xiongbao-service-key") !== serviceKey)
    return Response.json({}, { status: 401 });
  const body = (await request.json()) as { ticket?: string; userId?: string };
  let id = body.userId ?? "";
  if (path === "exchange") {
    id = tickets.get(body.ticket ?? "") ?? "";
    tickets.delete(body.ticket ?? "");
    if (!id) return Response.json({}, { status: 401 });
  }
  const account = accounts.get(id);
  if (!account) return Response.json({}, { status: 404 });
  if (account.disabled && path !== "user")
    return Response.json({}, { status: 403 });
  return Response.json({
    data: path === "entitlement" ? { plan: "free", expiresAt: null } : account,
  });
}
/** 假的员工电脑：屏幕和终端两种连接，隔一秒发一条，记着现在连着几条、收到过什么。 */
export const computerToken = hex();
type Inward = { path: string; timer?: Timer };
export const inward = new Set<Inward>();
export const typed: string[] = [];
export const standIns = Bun.serve<Inward>({
  hostname: "0.0.0.0",
  port: 0,
  idleTimeout: 255,
  websocket: {
    open(ws) {
      inward.add(ws.data);
      const tell = () =>
        ws.send(JSON.stringify({ type: "output", from: ws.data.path }));
      tell();
      ws.data.timer = setInterval(tell, 1000);
    },
    message: (_ws, said) => void typed.push(String(said)),
    close(ws) {
      clearInterval(ws.data.timer);
      inward.delete(ws.data);
    },
  },
  async fetch(request, server) {
    const url = new URL(request.url);
    if (
      /^\/(stream|terminal)$/.test(url.pathname) &&
      url.searchParams.get("token") === computerToken &&
      server.upgrade(request, { data: { path: url.pathname } })
    )
      return;
    const service = /^\/api\/multiTenant\/service\/(\w+)$/.exec(
      url.pathname,
    )?.[1];
    if (service) return aigc(service, request);
    if (url.pathname.startsWith("/v1/"))
      return fetch(`${model.url}${url.pathname}`, {
        method: request.method,
        ...(request.method === "POST" ? { body: await request.text() } : {}),
      });
    return new Response("没有", { status: 404 });
  },
});
export const standInUrl = `http://${fromSource ? "127.0.0.1" : "host.docker.internal"}:${standIns.port}`;

// ---- 服务和数据库：真镜像，或者源码 ------------------------------------------------------------------

export const settings: Record<string, string> = {
  DO_NOT_TRACK: "1",
  TENANT_RUNTIME: "device",
  XIONGBAO_SINGLE_USER: "false",
  XIONGBAO_RLS_ENFORCE: "refuse",
  XIONGBAO_MEMORY_EXTRACT: "off",
  XIONGBAO_PUBLIC_URL: SITE,
  BETTER_AUTH_URL: SITE,
  TRUSTED_ORIGINS: SITE,
  INITIAL_ADMIN_EMAILS: "admin@example.test",
  BETTER_AUTH_SECRET: hex(),
  KEY_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  WORKER_SHARED_SECRET: hex(),
  OPENAI_BASE_URL: `${standInUrl}/v1`,
  OPENAI_API_KEY: "fake",
  BOT_MODEL: "fake-model",
  // 退回时照旧留着，旧版不认得它们。
  XIONGBAO_ACCOUNT_URL: standInUrl,
  XIONGBAO_ACCOUNT_LOGIN_URL: `http://localhost:${standIns.port}/?open=employee`,
  XIONGBAO_ACCOUNT_SERVICE_KEY: serviceKey,
  XIONGBAO_ACCOUNT_ONLY: "false",
  PHONE_MCP_KEY: hex(),
};

export function run(
  command: string[],
  options: { input?: string | Uint8Array; env?: Record<string, string> } = {},
): Uint8Array {
  const done = Bun.spawnSync(command, {
    stdin: Buffer.from(options.input ?? ""),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...options.env },
  });
  if (done.exitCode !== 0)
    throw new Error(
      `${command.slice(0, 3).join(" ")} 失败：${done.stderr.toString().slice(-600)}`,
    );
  return done.stdout;
}
export const text = (output: Uint8Array) =>
  Buffer.from(output).toString().trim();
export const healthy = (what: string, port = PORT) =>
  until(
    what,
    300,
    async () =>
      (
        await fetch(`http://localhost:${port}/health`, {
          signal: AbortSignal.timeout(3000),
        }).catch(() => undefined)
      )?.status,
    (status) => status === 200,
  );
let runs = 0;
/** 起真镜像时另外挂进去的目录，写法和 `docker run -v` 一样。 */
export const mounts: string[] = [];

export type Host = {
  start: (which: "旧" | "新") => Promise<void>;
  /** 像手册那样停：先让它收尾。 */
  stop: () => Promise<void>;
  sql: (statements: string) => string;
  /** 到点的定时任务由外面定时来催，服务自己不会跑。这里催一次。 */
  clock: () => unknown;
  /** 服务器自己的命令行里，把一个已有的人升成管理员；还没有这个人时给注册链接。答命令打印的话。 */
  grantAdmin: (email: string) => string;
  backup: () => void;
  /** 从备份另起一份，切过来；答它从切换到健康这段时间里起的是哪个版本。 */
  restore: () => Promise<void>;
  /** 退回 0.2.28 之前手册要做的：停下新版，关掉停着的人的心跳、巡检和跟进。之后再起旧版。 */
  quiet: () => Promise<void>;
  removeAll: () => void;
};

function sourceHost(): Host {
  const at = `127.0.0.1:5432/${DATABASE}`;
  const owner = `postgres://xiongbao:ci-owner@${at}`;
  const env = () => ({
    ...settings,
    NODE_ENV: "test",
    PORT: String(PORT),
    AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS: "true",
    DATABASE_URL: `postgres://xiongbao_app:ci-app@${at}`,
    ROLE_WRITER_DATABASE_URL: `postgres://xiongbao_role_writer:ci-role-writer@${at}`,
    SERVER_INTERNAL_URL: SITE,
  });
  let dir = "";
  let server: Bun.Subprocess | undefined;
  const psql = (statements: string, url = owner) =>
    text(
      run(["psql", url, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"], {
        input: statements,
      }),
    );
  const admin = (statements: string) =>
    psql(statements, "postgres://xiongbao:ci-owner@127.0.0.1:5432/postgres");
  const script = (...command: string[]) => {
    const done = Bun.spawnSync(["bun", ...command], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: "/tmp", ...env() },
      stderr: "pipe",
      stdout: "pipe",
    });
    if (done.exitCode !== 0)
      throw new Error(done.stderr.toString().slice(-600));
    return done.stdout.toString();
  };
  const host: Host = {
    async start(which) {
      await host.stop();
      runs += 1;
      dir = resolve(which === "旧" ? oldVersion : newVersion, "server");
      Bun.spawnSync(["true"]);
      const migrated = Bun.spawnSync(["bun", "scripts/migrate.ts"], {
        cwd: dir,
        env: { ...process.env, DATABASE_URL: owner },
        stderr: "pipe",
        stdout: "pipe",
      });
      if (migrated.exitCode !== 0)
        throw new Error(migrated.stderr.toString().slice(-600));
      const log = openSync(join(evidence, `${runs}-${which}.log`), "w");
      server = Bun.spawn(["bun", "src/index.ts"], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? "", HOME: "/tmp", ...env() },
        stdout: log,
        stderr: log,
      });
      await healthy(`${which}版起来`);
    },
    async stop() {
      server?.kill("SIGTERM");
      await server?.exited;
      server = undefined;
    },
    sql: (statements) => psql(statements),
    clock: () => script("scripts/fire-routines.ts"),
    grantAdmin: (email) => script("scripts/grant-admin.ts", email),
    backup() {
      writeFileSync(
        join(work, "database.dump"),
        run(["pg_dump", owner, "-Fc"]),
      );
    },
    async restore() {
      await host.stop();
      // 手册的次序：停掉原来的，取出停用名单，装回备份，补上名单，作废备份里的登录和邀请。
      const keepsList = inManual("restore-revoked");
      if (keepsList) {
        const stopped = psql(manualSql("restore-revoked"));
        writeFileSync("/tmp/revoked.tsv", stopped && `${stopped}\n`);
      }
      admin(`DROP DATABASE ${DATABASE};`);
      admin(`CREATE DATABASE ${DATABASE};`);
      run([
        "pg_restore",
        "--exit-on-error",
        "--single-transaction",
        "-d",
        owner,
        join(work, "database.dump"),
      ]);
      if (keepsList) psql(manualSql("restore"));
      await host.start("新");
    },
    async quiet() {
      server?.kill("SIGTERM");
      await server?.exited;
      psql(manualBlock("stop-revoked"));
    },
    removeAll: () => {
      admin(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE);`);
      admin(`CREATE DATABASE ${DATABASE};`);
    },
  };
  return host;
}

/** 手册里有没有这一段：恢复要先取停用名单、最后单独启动，是 #170 加的；只合了 #163 的手册里没有。 */
const inManual = (marker: string) =>
  readFileSync("docs/deployment-xiongbao.md", "utf8").includes(
    `<!-- ${marker}:start -->`,
  );
/** 部署手册里标着这个名字的那一段，去掉代码框。 */
function manualBlock(marker: string): string {
  const lines = readFileSync("docs/deployment-xiongbao.md", "utf8").split("\n");
  const block = lines
    .slice(
      lines.indexOf(`<!-- ${marker}:start -->`) + 1,
      lines.indexOf(`<!-- ${marker}:end -->`),
    )
    .filter((line) => !line.startsWith("```"))
    .join("\n");
  if (!block.trim()) throw new Error(`手册里没有 ${marker} 这一段`);
  return block;
}
/** 那一段里交给 psql 的 SQL。 */
function manualSql(marker: string): string {
  const sql = /<<"SQL"\n([\s\S]*?)\nSQL\n/.exec(manualBlock(marker))?.[1];
  if (!sql) throw new Error(`手册的 ${marker} 里没有交给 psql 的那一段`);
  return sql;
}
/** 手册里在停掉的容器上执行一段 SQL 的命令，紧跟在 `stop-revoked` 后面。 */
const manualSqlCommand = () =>
  /<!-- stop-revoked:end -->[\s\S]*?```bash\n([\s\S]*?)```/.exec(
    readFileSync("docs/deployment-xiongbao.md", "utf8"),
  )?.[1] ?? "";

function dockerHost(): Host {
  const docker = (args: string[], input?: string) =>
    text(run(["docker", ...args], { input }));
  /** 数据在哪三个卷上；恢复以后换成带日期的那三个。 */
  let volumes = NAME;
  let up = false;
  const writeSettings = () =>
    writeFileSync(
      join(work, ".env.delivery"),
      Object.entries({
        ...settings,
        EMBEDDED_POSTGRES: "on",
        EMBEDDED_COMPUTER: "off",
      })
        .map(([name, value]) => `${name}=${value}\n`)
        .join(""),
    );
  const extra = "--add-host host.docker.internal:host-gateway";
  /** 手册里的一段原命令，只换名字、镜像，加上本来就要带的参数。 */
  let restored = "";
  const manual = (marker: string) => {
    const block = manualBlock(marker)
      .replaceAll("xiongbao-local", NAME)
      .replaceAll("xiongbao-restore-", `${NAME}-restored-`)
      .replaceAll(
        "ghcr.io/canquedehuiyi-cpu/xiongbao@sha256:<备份时那个版本的 digest>",
        newVersion as string,
      )
      .replaceAll(
        "docker run -d ",
        `docker run -d ${[extra, ...mounts.map((mount) => `-v "${mount}"`)].join(" ")} `,
      );
    const file = join(work, `${marker}.sh`);
    writeFileSync(
      file,
      `cd "${work}"\n${block}\nstatus=$?\nprintf %s "$r" >r\nexit $status\n`,
    );
    run(["bash", file], { env: { r: restored } });
    restored = readFileSync(join(work, "r"), "utf8");
  };
  const keepLogs = (name: string) => {
    const logs = Bun.spawnSync(["docker", "logs", NAME], {
      stdout: "pipe",
      stderr: "pipe",
    });
    writeFileSync(
      join(evidence, `${name}.log`),
      logs.stdout.toString() + logs.stderr.toString(),
    );
  };
  const script = (command: string) =>
    docker([
      "exec",
      NAME,
      "sh",
      "-c",
      `export PATH="/command:$PATH"; cd /app/server; exec with-contenv sh -c 'unset MIGRATION_DATABASE_URL; HOME=/home/apiuser SERVER_INTERNAL_URL=http://127.0.0.1:3001 exec s6-setuidgid apiuser bun ${command}'`,
    ]);
  const host: Host = {
    async start(which) {
      await host.stop();
      writeSettings();
      runs += 1;
      docker([
        ..."run -d --name".split(" "),
        NAME,
        "-p",
        `127.0.0.1:${PORT}:3001`,
        ...extra.split(" "),
        "-v",
        `${volumes}-db:/var/lib/postgresql`,
        "-v",
        `${volumes}-workspace:/workspace`,
        "-v",
        `${volumes}-profiles:/profiles`,
        ...mounts.flatMap((mount) => ["-v", mount]),
        "--env-file",
        join(work, ".env.delivery"),
        which === "旧" ? oldVersion : newVersion,
      ] as string[]);
      up = true;
      await healthy(`${which}版起来`);
    },
    async stop() {
      if (!up) return;
      docker(["stop", "--time", "30", NAME]);
      keepLogs(String(runs).padStart(2, "0"));
      docker(["rm", NAME]);
      up = false;
    },
    sql: (statements) =>
      docker(
        [
          "exec",
          "-i",
          NAME,
          "sh",
          "-c",
          'u=$(cat /run/s6/container_environment/MIGRATION_DATABASE_URL); exec /usr/lib/postgresql/16/bin/psql "$u" -X -q -A -t -v ON_ERROR_STOP=1',
        ],
        statements,
      ),
    clock: () => script("scripts/fire-routines.ts"),
    grantAdmin: (email) => script(`scripts/grant-admin.ts ${email}`),
    backup() {
      manual("backup");
      manual("backup-files");
      docker(["start", NAME]);
    },
    async restore() {
      manual("restore-new");
      await healthy("在旁边起一个新的", 3780);
      docker(["stop", "--time", "30", NAME]);
      keepLogs(`${String(runs).padStart(2, "0")}-before-restore`);
      if (inManual("restore-revoked")) manual("restore-revoked");
      manual("restore");
      if (inManual("restore-start")) manual("restore-start");
      await healthy("装回备份以后起来", 3780);
      manual("restore-switch");
      volumes = restored;
      await healthy("切到平时的名字和端口");
    },
    async quiet() {
      docker(["stop", "--time", "30", NAME]);
      const sql = join(work, "stop-revoked.sql");
      writeFileSync(sql, manualBlock("stop-revoked"));
      const command = manualSqlCommand().replaceAll("xiongbao-local", NAME);
      if (!command.includes("stop-revoked.sql"))
        throw new Error("手册里没有执行这段 SQL 的命令");
      const file = join(work, "stop-revoked.sh");
      writeFileSync(file, `cd "${work}"\n${command}`);
      run(["bash", file]);
    },
    removeAll() {
      const names = text(
        run(["docker", "ps", "-aq", "--filter", `name=^${NAME}`]),
      );
      if (names) docker(["rm", "-f", ...names.split("\n")]);
      const kept = docker(["volume", "ls", "-q", "--filter", `name=${NAME}-`]);
      if (kept) docker(["volume", "rm", "-f", ...kept.split("\n")]);
    },
  };
  return host;
}
export const host = fromSource ? sourceHost() : dockerHost();
/** 演练里跑得多，免费版一个月 50 次、一台电脑不够用。 */
export const roomy = () =>
  host.sql(
    `UPDATE plans SET limits = limits || '{"tasksPerMonth":100000,"devices":20}' WHERE id = 'free';`,
  );
export const boot = async (which: "旧" | "新") => {
  await host.start(which);
  roomy();
};
export const platform = (statements: string) =>
  host.sql(`SET app.tenant_id = 'platform';\n${statements}`);

// ---- 浏览器里的人 -------------------------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: 答复长什么样由每条检查自己认，认错了检查就不过。
export type Json = any;
export type Answer = { status: number; json: Json; to: string | null };
export type Browser = {
  (path: string, body?: unknown, method?: string): Promise<Answer>;
  /** 手里的 cookie，开 WebSocket 时用。 */
  cookie: () => string;
};
/** 一个浏览器：自己记 cookie，不自动跳转。 */
export function browser(): Browser {
  const jar = new Map<string, string>();
  const cookie = () => [...jar].map((pair) => pair.join("=")).join("; ");
  const open = async (
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) => {
    for (let tries = 0; ; tries += 1) {
      const response = await fetch(SITE + path, {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
        headers: {
          origin: SITE,
          cookie: cookie(),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status === 429 && tries < 4) {
        await Bun.sleep(16_000);
        continue;
      }
      for (const line of response.headers.getSetCookie()) {
        const [pair = ""] = line.split(";");
        const at = pair.indexOf("=");
        if (/max-age=0(;|$)/i.test(line)) jar.delete(pair.slice(0, at));
        else jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
      return {
        status: response.status,
        to: response.headers.get("location"),
        json: await response.json().catch(() => null),
      };
    }
  };
  return Object.assign(open, { cookie });
}
export type Person = { email: string; id: string; open: Browser };
export const who = async (open: Browser): Promise<string | undefined> =>
  (await open("/api/auth/get-session")).json?.user?.id;
export async function signUp(name: string): Promise<Person> {
  const open = browser();
  const email = `${name}@example.test`;
  const made = await open("/api/auth/sign-up/email", { name, email, password });
  if (made.status !== 200)
    throw new Error(`建用户 ${name} 失败：${made.status}`);
  await open("/api/me/onboarding", { completed: true });
  return { email, id: made.json.user.id, open };
}
/** 换一个新浏览器，用邮箱密码登录。 */
export async function byEmail(person: Person): Promise<Browser> {
  person.open = browser();
  await person.open("/api/auth/sign-in/email", {
    email: person.email,
    password,
  });
  if ((await who(person.open)) !== person.id)
    throw new Error(`${person.email} 用邮箱登录不了`);
  return person.open;
}
export const begin = async (open: Browser, link = false) =>
  new URL(
    (await open(`${API}/start${link ? "?link=1" : ""}`)).to ?? SITE,
    SITE,
  ).searchParams.get("state");
export const enter = (open: Browser, account: Account, state: string | null) =>
  open(
    `${API}/enter?aigc_ticket=${ticketFor(account)}&redirect=/${state ? `&state=${state}` : ""}`,
  );
/** 换一个新浏览器，用熊宝账号登录。 */
export async function byAccount(account: Account): Promise<Browser> {
  const open = browser();
  await enter(open, account, await begin(open));
  return open;
}
export async function bind(person: Person, account: Account) {
  await person.open(`${API}/link/start`, { password });
  await enter(person.open, account, await begin(person.open, true));
  const done = await person.open(`${API}/link/confirm`, {
    account: account.id,
  });
  if (done.status !== 200) throw new Error(`绑定失败：${done.status}`);
}
/** AIGC 说这个账号变了，让这边去回查。 */
export async function notice(account: Account) {
  const response = await fetch(`${SITE}${API}/service/recheck`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      "x-xiongbao-service-key": serviceKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({ userId: account.id }),
  });
  const json: Json = await response.json().catch(() => null);
  return json?.status ?? response.status;
}

// ---- 检查 -----------------------------------------------------------------------------------------------

export const must = (answer: Answer, what: string, status: number) => {
  if (answer.status !== status)
    throw new Error(
      `${what}：${answer.status} ${JSON.stringify(answer.json)?.slice(0, 300)}`,
    );
  return answer.json;
};

/** 只安排一份例行任务。 */
export async function routineOnly(label: string, open: Browser, owner: string) {
  const agentId = `avatar-${owner}`;
  const channelId = must(
    await open("/api/channels", { agentIds: [agentId] }),
    "开对话",
    201,
  ).channel.id;
  return must(
    await open("/api/routines", {
      agentId,
      channelId,
      instruction: `${label}：写日报`,
      cron: "0 0 1 1 *",
    }),
    "建例行任务",
    201,
  ).routine.id as string;
}

/** 从空库起跑一遍，停下、收拾干净，按有没有没通过的退出。 */
export async function perform(rehearse: () => Promise<void>): Promise<never> {
  host.removeAll();
  try {
    await rehearse();
  } catch (error) {
    failures += 1;
    say(
      `FAIL: 中途停下：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    await host.stop().catch(() => {});
    host.removeAll();
    standIns.stop(true);
    model.stop();
  }
  say(failures === 0 ? "全部通过" : `${failures} 项没通过`);
  process.exit(failures === 0 ? 0 : 1);
}
