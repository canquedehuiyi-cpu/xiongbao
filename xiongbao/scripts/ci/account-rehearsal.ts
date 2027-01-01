/**
 * 熊宝账号、绑定原有账户、手机任务，连同升级和退回，在真镜像里从头走一遍。
 *
 *   bun scripts/ci/account-rehearsal.ts <旧镜像> <新镜像> <证据目录> [程序包目录]
 *
 * 旧镜像是线上在用的已发布版本，用它建库、造老用户。新镜像接手同一份数据。给了第四个参数时，新程序不来自
 * 新镜像，而是把解开的程序包只读盖在它上面，和联调测试站的装法一样（熊宝 AIGC 仓库 deploy/labtest）。
 *
 * 熊宝 AIGC、模型和搜索都是这里起的假服务：不连外网，不发短信，不花钱。设了 E2E_CHROME_PATH 就多走一段真浏览器。
 * 只碰名字以 xb-account- 开头的容器和卷，开始前和结束后都会删掉它们；占用本机 3772 端口。
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { startMockModel } from "../e2e/employee-eval/mock-model";

const [oldImage, newImage, evidenceDir, programDir] = process.argv.slice(2);
if (!oldImage || !newImage || !evidenceDir) {
  console.error(
    "用法：bun scripts/ci/account-rehearsal.ts <旧镜像> <新镜像> <证据目录> [程序包目录]",
  );
  process.exit(2);
}
const evidence = resolve(evidenceDir);
mkdirSync(evidence, { recursive: true });
const resultFile = join(evidence, "result.txt");
writeFileSync(resultFile, "");

const BOX = "xb-account-app";
const VOLUME = "xb-account-db";
const SITE = "http://localhost:3772";
const API = "/api/xiongbao-account";
const PROGRAM_PARTS = [
  "server/dist",
  "server/drizzle",
  "server/scripts",
  "app/dist",
  "shared",
  "toolkit",
  "examples",
];
if (programDir)
  for (const part of PROGRAM_PARTS)
    if (!existsSync(resolve(programDir, part))) {
      console.error(`程序包目录里没有 ${part}：${programDir}`);
      process.exit(2);
    }
const hex = () => randomBytes(32).toString("hex");
const serviceKey = hex();
const phoneKey = hex();
const authSecret = hex();
const encryptionKey = randomBytes(32).toString("base64");
const password = `rehearsal-${randomBytes(12).toString("hex")}`;
/** 不许出现在日志里的东西，票据发一张记一张。 */
const secrets = new Set([
  serviceKey,
  phoneKey,
  authSecret,
  encryptionKey,
  password,
]);

let failures = 0;
function say(line: string) {
  console.log(line);
  appendFileSync(resultFile, `${line}\n`);
}
function same(what: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures += 1;
  say(
    ok
      ? `ok - ${what}`
      : `FAIL: ${what}：得到 ${JSON.stringify(got)}，应为 ${JSON.stringify(want)}`,
  );
}
async function until<T>(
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

// ---- 假的熊宝 AIGC、模型和搜索 ----------------------------------------------------------------------

type Account = {
  id: string;
  userName: string;
  disabled: boolean;
  /** 本人注销了，期限内还能恢复。 */
  deleted?: boolean;
  /** 恢复期限过了，不会再回来。 */
  expired?: boolean;
};
const accounts = new Map<string, Account>();
const tickets = new Map<string, string>();
/** 浏览器那一段里，AIGC 页面上登录着的是谁。 */
let atAigc: Account | undefined;
const SOURCE = "https://news.example.com/rehearsal";
/** 要求里带「慢慢写」的，等放行了才答。 */
let release = () => {};
let held = Promise.resolve();
const hold = () => {
  held = new Promise((done) => {
    release = done;
  });
};

function newAccount(userName: string): Account {
  const account = { id: randomUUID(), userName, disabled: false };
  accounts.set(account.id, account);
  return account;
}
function ticketFor(account: Account): string {
  const ticket = hex();
  tickets.set(ticket, account.id);
  secrets.add(ticket);
  return ticket;
}
const model = startMockModel((request) => {
  const search = request.offeredTools.find((name) =>
    name.endsWith("web_search"),
  );
  if (search && request.toolResultsSinceUser === 0)
    return { tools: [{ name: search, arguments: { query: "演练" } }] };
  return {
    text: `先想一想。\n===答复===\n# 演练文档\n\n写好了，见[演练新闻](${SOURCE})。`,
  };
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
const standIns = Bun.serve({
  hostname: "0.0.0.0",
  port: 0,
  idleTimeout: 255,
  async fetch(request) {
    const url = new URL(request.url);
    const service = /^\/api\/multiTenant\/service\/(\w+)$/.exec(
      url.pathname,
    )?.[1];
    if (service) return aigc(service, request);
    if (url.pathname.startsWith("/v1/")) {
      const body = request.method === "POST" ? await request.text() : undefined;
      if (body?.includes("慢慢写")) await held;
      return fetch(`${model.url}${url.pathname}`, {
        method: request.method,
        ...(body === undefined ? {} : { body }),
      });
    }
    if (url.pathname === "/search")
      return Response.json({
        results: [
          { title: "演练新闻", url: SOURCE, content: "一条假的搜索结果" },
        ],
      });
    if (url.searchParams.get("open") === "employee" && atAigc) {
      const to = new URL(
        `${SITE}${API}/enter?aigc_ticket=${ticketFor(atAigc)}&redirect=/`,
      );
      const state = url.searchParams.get("state");
      if (state) to.searchParams.set("state", state);
      return Response.redirect(to.href, 302);
    }
    return new Response("没有", { status: 404 });
  },
});
const standInUrl = `http://host.docker.internal:${standIns.port}`;

// ---- 容器和数据库 -----------------------------------------------------------------------------------

function docker(
  args: string[],
  options: { input?: string; mayFail?: boolean } = {},
): string {
  const run = Bun.spawnSync(["docker", ...args], {
    stdin: Buffer.from(options.input ?? ""),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode !== 0 && !options.mayFail)
    throw new Error(
      `docker ${args[0]} 失败：${run.stderr.toString().slice(-500)}`,
    );
  return run.stdout.toString().trim();
}
const removeAll = () => {
  docker(["rm", "-f", BOX], { mayFail: true });
  docker(["volume", "rm", "-f", VOLUME], { mayFail: true });
};

const fixed = {
  EMBEDDED_POSTGRES: "on",
  EMBEDDED_COMPUTER: "off",
  DO_NOT_TRACK: "1",
  TENANT_RUNTIME: "device",
  XIONGBAO_SINGLE_USER: "false",
  XIONGBAO_RLS_ENFORCE: "refuse",
  XIONGBAO_PUBLIC_URL: SITE,
  BETTER_AUTH_URL: SITE,
  TRUSTED_ORIGINS: SITE,
  INITIAL_ADMIN_EMAILS: "admin@example.test",
  BETTER_AUTH_SECRET: authSecret,
  KEY_ENCRYPTION_KEY: encryptionKey,
  OPENAI_BASE_URL: `${standInUrl}/v1`,
  OPENAI_API_KEY: "fake",
  BOT_MODEL: "fake-model",
  XIONGBAO_SEARCH_PROVIDER: "searxng",
  XIONGBAO_SEARCH_URL: standInUrl,
};
const accountOn = {
  XIONGBAO_ACCOUNT_URL: standInUrl,
  XIONGBAO_ACCOUNT_LOGIN_URL: `http://localhost:${standIns.port}/?open=employee`,
  XIONGBAO_ACCOUNT_SERVICE_KEY: serviceKey,
  XIONGBAO_ACCOUNT_ONLY: "false",
  // 演练里的人自己注册；0.2.28 不认得它。
  SIGNUP_MODE: "open",
  PHONE_MCP_KEY: phoneKey,
};

let runs = 0;
let running = "";
/** 起一个容器接手同一份数据；上一个先留日志再删。 */
async function start(
  which: "旧" | "新",
  what: string,
  settings: Record<string, string> = {},
) {
  stop();
  runs += 1;
  running = `${String(runs).padStart(2, "0")}-${which === "旧" ? "old" : "new"}`;
  const mounts =
    which === "新" && programDir
      ? PROGRAM_PARTS.flatMap((part) => [
          "-v",
          `${resolve(programDir, part)}:/app/${part}:ro`,
        ])
      : [];
  const env = Object.entries({ ...fixed, ...settings }).flatMap(
    ([name, value]) => ["-e", `${name}=${value}`],
  );
  docker([
    "run",
    "-d",
    "--name",
    BOX,
    "-p",
    "127.0.0.1:3772:3001",
    "--add-host",
    "host.docker.internal:host-gateway",
    "-v",
    `${VOLUME}:/var/lib/postgresql`,
    ...mounts,
    ...env,
    which === "旧" ? oldImage : newImage,
  ]);
  await until(
    what,
    300,
    async () =>
      (
        await fetch(`${SITE}/health`, {
          signal: AbortSignal.timeout(3000),
        }).catch(() => undefined)
      )?.status,
    (status) => status === 200,
  );
  say(`ok - ${what}`);
}
function stop() {
  if (!running) return;
  const logs = Bun.spawnSync(["docker", "logs", BOX], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = logs.stdout.toString() + logs.stderr.toString();
  writeFileSync(join(evidence, `${running}.log`), text);
  if (!text.trim()) {
    failures += 1;
    say(`FAIL: ${running} 的日志是空的，查不了有没有泄露`);
  }
  const leaked = [...secrets].filter((secret) => text.includes(secret)).length;
  if (leaked) {
    failures += 1;
    say(`FAIL: ${running} 的日志里出现了 ${leaked} 个密钥、密码或票据`);
  }
  docker(["rm", "-f", BOX]);
  running = "";
}
/** 用库主或应用的身份跑 SQL。 */
const sql = (
  statements: string,
  as: "MIGRATION_DATABASE_URL" | "DATABASE_URL" = "MIGRATION_DATABASE_URL",
) =>
  docker(
    [
      "exec",
      "-i",
      BOX,
      "sh",
      "-c",
      `u=$(cat /run/s6/container_environment/${as}); exec /usr/lib/postgresql/16/bin/psql "$u" -X -q -A -t -v ON_ERROR_STOP=1`,
    ],
    { input: statements },
  );

/** 到点的定时任务由镜像自己催，半分钟看一次，这里不替它催。等它从现在起又看完一遍，再留几秒给它开工。 */
const lookedAgain = async () => {
  const from = sql("SELECT now();");
  await until(
    "镜像又看过一遍有没有到点的定时任务",
    90,
    async () =>
      sql(`SET app.tenant_id = 'platform';
SELECT swept_at > '${from}' FROM routine_sweeps WHERE id = 'routines';`),
    (later) => later === "t",
  );
  await Bun.sleep(5_000);
};

const tableNames = () =>
  sql(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1;",
  ).split("\n");

/** 每张表有哪些列，写成「表.列」。 */
const columnNames = () =>
  sql(
    "SELECT table_name || '.' || column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1;",
  ).split("\n");

/** 每条检查约束怎么写的。 */
const checkRules = () =>
  sql(
    "SELECT conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype = 'c' ORDER BY 1;",
  );

/** 这几个人在每张表里的行：行数和内容校验值，没有行的不列。不分租户的表整张算。`without` 里的列不算。 */
function rowsOf(
  people: Person[],
  without: string[] = [],
): Record<string, string> {
  const owned = new Set(
    sql(
      "SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id';",
    ).split("\n"),
  );
  const ids = people.map(({ id }) => `'${id}'`).join(", ");
  const query = tableNames()
    .map(
      (name) =>
        `SELECT '${name}', count(*), md5(string_agg(j, '|' ORDER BY j)) FROM (SELECT (to_jsonb(r) - '{${without.join()}}'::text[])::text AS j FROM public."${name}" r${owned.has(name) ? ` WHERE tenant_id IN (${ids})` : ""}) rows HAVING count(*) > 0;`,
    )
    .join("\n");
  return Object.fromEntries(
    sql(query)
      .split("\n")
      .map((line) => {
        const [name = "", rows, sum] = line.split("|");
        return [name, `${rows} ${sum}`];
      }),
  );
}

// ---- 浏览器里的人，和手机服务端 ---------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: 答复长什么样由每条检查自己认，认错了检查就不过。
type Json = any;
type Answer = { status: number; json: Json; to: string | null };
type Browser = {
  (path: string, body?: unknown, method?: string): Promise<Answer>;
  /** 手里的 cookie，开 WebSocket 时用。 */
  cookie: () => string;
};
/** 一个浏览器：自己记 cookie，不自动跳转。 */
function browser(): Browser {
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
/** 开着的页面都有的那条连接：新消息的预览从这里来。 */
async function openPage(open: Browser): Promise<WebSocket> {
  const socket = new WebSocket(
    `${SITE.replace("http", "ws")}/api/channels/events`,
    { headers: { cookie: open.cookie(), origin: SITE } } as unknown as string[],
  );
  await until(
    "页面的连接打开",
    20,
    async () => socket.readyState,
    (state) => state !== WebSocket.CONNECTING,
  );
  return socket;
}
/** 问员工一句，跟着看它写回答；答这个页面收到了什么、断了没有。 */
async function ask(open: Browser, threadId: string, content: string) {
  const agents = (await open("/api/runtime/info")).json?.agents ?? {};
  const response = await fetch(
    `${SITE}/api/runtime/agent/${encodeURIComponent(Object.keys(agents)[0] ?? "")}/run`,
    {
      method: "POST",
      headers: {
        cookie: open.cookie(),
        origin: SITE,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        threadId,
        runId: randomUUID(),
        state: {},
        messages: [{ id: randomUUID(), role: "user", content }],
        tools: [],
        context: [],
        forwardedProps: {},
      }),
    },
  );
  const page = { status: response.status, text: "", ended: false };
  void (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body as ReadableStream<Uint8Array>)
        page.text += decoder.decode(chunk, { stream: true });
    } catch {
      // 连接断了，跟写完一样算停下。
    }
    page.ended = true;
  })();
  return page;
}
const who = async (open: Browser): Promise<string | undefined> =>
  (await open("/api/auth/get-session")).json?.user?.id;
const place = ({ to }: Answer) => {
  const url = new URL(to ?? "/", SITE);
  return url.origin === SITE ? url.pathname + url.search : "去熊宝登录";
};

type Person = { email: string; id: string; open: Browser };
async function signUp(
  name: string,
  email = `${name}@example.test`,
): Promise<Person> {
  const open = browser();
  const made = await open("/api/auth/sign-up/email", { name, email, password });
  if (made.status !== 200)
    throw new Error(`建老用户 ${name} 失败：${made.status}`);
  return { email, id: made.json.user.id, open };
}
/** 换一个新浏览器，用邮箱密码登录，答登录成了谁。 */
async function byEmail(person: Person): Promise<string | undefined> {
  person.open = browser();
  await person.open("/api/auth/sign-in/email", {
    email: person.email,
    password,
  });
  return who(person.open);
}
const instructionsOf = async (open: Browser) =>
  (await open("/api/settings/instructions")).json?.instructions;
const write = (open: Browser, instructions: string) =>
  open("/api/settings/instructions", { instructions }, "PUT");

const enter = (open: Browser, account: Account, state?: string | null) =>
  open(
    `${API}/enter?aigc_ticket=${ticketFor(account)}&redirect=/${state ? `&state=${state}` : ""}`,
  );
const begin = async (open: Browser, link = false) =>
  new URL(
    (await open(`${API}/start${link ? "?link=1" : ""}`)).to ?? SITE,
    SITE,
  ).searchParams.get("state");
/** 换一个新浏览器，用熊宝账号登录。 */
async function byAccount(account: Account) {
  const open = browser();
  const back = await enter(open, account, await begin(open));
  return { at: place(back), user: await who(open), open };
}
const said = ({ status, json }: Answer) => [status, json?.code ?? "ok"];
const linkOf = async (person: Person) =>
  (await person.open(`${API}/link`)).json?.link;
const confirm = (person: Person, account: Account) =>
  person.open(`${API}/link/confirm`, { account: account.id });
/** 输密码、登录熊宝账号、带着票据回来，停在等确认。 */
async function bringBack(person: Person, account: Account) {
  const started = await person.open(`${API}/link/start`, { password });
  if (started.status !== 200) return said(started);
  return place(
    await enter(person.open, account, await begin(person.open, true)),
  );
}

async function phone(
  account: Pick<Account, "id">,
  name: string,
  args: Record<string, unknown> = {},
  key = phoneKey,
) {
  const response = await fetch(`${SITE}/api/phone/mcp`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      authorization: `Bearer ${key}`,
      "x-xiongbao-user-id": account.id,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const json: Json = await response.json().catch(() => ({}));
  const text = json.result?.content?.[0]?.text;
  return { http: response.status, ...(text ? JSON.parse(text) : json) };
}
/** AIGC 说这个账号变了，让这边去回查。 */
async function notice(account: Account, key = serviceKey) {
  const response = await fetch(`${SITE}${API}/service/recheck`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      "x-xiongbao-service-key": key,
      "content-type": "application/json",
    },
    body: JSON.stringify({ userId: account.id }),
  });
  const json: Json = await response.json().catch(() => null);
  return json?.status ?? response.status;
}
const job = (kind: "document" | "research", request: string) => ({
  requestId: randomUUID(),
  kind,
  request,
});
const finished = (account: Account, taskId: string, seconds = 60) =>
  until(
    "手机任务做完",
    seconds,
    () => phone(account, "getTask", { taskId }),
    ({ status }) => !["queued", "running"].includes(status),
  );

/** 他自己和自己的员工开一个对话，在里面设一件定时任务。 */
async function schedule(
  open: Browser,
  ownerId: string,
  instruction = "慢慢写一段日报",
) {
  const agentId = `avatar-${ownerId}`;
  const made = await open("/api/channels", { agentIds: [agentId] });
  const set = await open("/api/routines", {
    agentId,
    channelId: made.json?.channel?.id,
    instruction,
    cron: "0 0 1 1 *",
  });
  const id: string | undefined = set.json?.routine?.id;
  if (!id)
    throw new Error(
      `定时任务没建成：${made.status}、${set.status} ${JSON.stringify(set.json)}`,
    );
  return {
    id,
    /** 改成刚到点。同一分钟只算一次，所以几次要错开。 */
    due: (minutesAgo: number) =>
      sql(`SET app.tenant_id = 'platform';
UPDATE routines SET next_run_at = now() - interval '${minutesAgo} minutes' WHERE id = '${id}';`),
    /** 还开着吗，和每次跑成了什么（没跑完的是 running）。 */
    now: () =>
      sql(`SET app.tenant_id = 'platform';
SELECT enabled FROM routines WHERE id = '${id}';
SELECT coalesce(status::text, 'running') FROM routine_runs WHERE routine_id = '${id}' ORDER BY started_at;`).split(
        "\n",
      ),
  };
}
const taskStatus = (taskId: string) =>
  sql(`SET app.tenant_id = 'platform';
SELECT status FROM phone_tasks WHERE id = '${taskId}';`);

// ---- 开始 -------------------------------------------------------------------------------------------

/** 新程序自己带的迁移，按先后。 */
const journal = (
  JSON.parse(readFileSync("server/drizzle/meta/_journal.json", "utf8")) as {
    entries: { tag: string }[];
  }
).entries;
/** 0.2.28 以后加的迁移，和它们各自文件开头写的撤法。倒着撤。 */
const OURS = [
  "0014_phone_tasks",
  "0015_work_signed_in_with",
  "0016_account_paused_at",
  "0017_standing_work_signed_in_with",
  "0018_board_cards_signed_in_with",
  "0019_invitations_and_consents",
  "0020_former_addresses",
];
const migrationFile = (tag: string) =>
  readFileSync(`server/drizzle/${tag}.sql`, "utf8");
/** 说明里写的、撤列之前要执行的那一段：清掉记在列以外的来源，退出熊宝账号的登录。 */
const DROP_ORIGINS =
  readFileSync("docs/phone-tasks.md", "utf8").match(
    /<!-- drop-origins:start -->\n```sql\n([\s\S]*?)```/,
  )?.[1] ?? "";
const UNDO = `SELECT set_config('app.tenant_id', 'platform', true);
DELETE FROM public.threads WHERE id LIKE 'phone-task-%';
${OURS.toReversed()
  .flatMap((tag) => [
    ...(migrationFile(tag)
      .split("回滚：")[1]
      ?.split("*/")[0]
      ?.match(/(?<=^ \* {3})[A-Z].*;$/gm) ?? []),
    `DELETE FROM drizzle.__drizzle_migrations WHERE hash = '${new Bun.CryptoHasher("sha256").update(migrationFile(tag)).digest("hex")}';`,
  ])
  .join("\n")}`;
const ledger = () =>
  Number(sql("SELECT count(*) FROM drizzle.__drizzle_migrations;"));

async function rehearse() {
  say("# 一、旧版建库，造老用户");
  await start("旧", "旧版在新卷上启动");
  const [zhang, li, wang, zhao] = [
    await signUp("zhang"),
    await signUp("li"),
    await signUp("wang"),
    await signUp("zhao"),
  ];
  // 这个版本还不拦熊宝账号的专用地址，知道账号编号的人能抢先注册。
  const claimed = newAccount("claimed");
  const squatter = await signUp(
    "squatter",
    `xb-${claimed.id}@account.xiongbao.invalid`,
  );
  for (const person of [zhang, wang, zhao])
    await person.open("/api/me/onboarding", { completed: true });
  await write(zhang.open, "老内容：说话简短");
  same(
    "老用户建了群组",
    (await zhang.open("/api/waker-groups", { name: "老群组" })).status,
    201,
  );
  same(
    "老用户建了员工",
    (
      await zhang.open("/api/agents", {
        name: "老员工",
        title: "演练",
        roleDescription: "只用来演练。",
        visibility: "private",
      })
    ).status,
    201,
  );
  same(
    "老用户 li 没做完引导",
    (await li.open("/api/me")).json.user.onboarding.completedAt,
    null,
  );
  const oldDaily = await schedule(li.open, li.id, "慢慢写一段老日报");
  // 每次启动都会补记几样（例如哪些群组整理过），先让旧版自己补完，后面的差别才都是升级带来的。
  await start("旧", "旧版重启一次");
  const oldLedger = ledger();
  const oldTables = tableNames();
  const oldColumns = columnNames();
  const oldRules = checkRules();
  const everyone = [zhang, li, wang, zhao];
  const before = rowsOf(everyone);

  say("# 二、升级，熊宝账号不设（和线上现在一样）");
  await start("新", "新版接手旧版的卷");
  const added = tableNames().filter((name) => !oldTables.includes(name));
  same("迁移都跑了", ledger(), journal.length);
  const newTables = ["phone_tasks", "xiongbao_account_links"];
  /** 给原来的表加的列。 */
  const newColumns = columnNames().filter(
    (name) =>
      !oldColumns.includes(name) &&
      oldTables.includes(name.split(".")[0] ?? ""),
  );
  same(
    "多了 0014 的两张表，0015 到 0018 加的列都是空的",
    [
      OURS.filter((tag) =>
        journal.slice(oldLedger).every((entry) => entry.tag !== tag),
      ),
      newTables.filter((name) => !added.includes(name)),
      newColumns.length > 0,
      newColumns.filter((name) => {
        const [table, column] = name.split(".");
        return (
          sql(
            `SET app.tenant_id = 'platform'; SELECT count(*) FROM public."${table}" WHERE "${column}" IS NOT NULL;`,
          ) !== "0"
        );
      }),
    ],
    [[], [], true, []],
  );
  const after = rowsOf(
    everyone,
    newColumns.map((name) => name.split(".")[1] ?? ""),
  );
  say(`老用户有数据的表：${Object.keys(before).join("、")}`);
  // routine_sweeps 不算老用户的：只有一行，记服务端上次看有没有到点的定时任务是什么时候。v0.2.28 从来不看，
  // 新版一启动就看一遍。
  same(
    "升级前后，老用户在每张表里的行一个字没变（不算新加的空列，和服务端自己记的 routine_sweeps）",
    [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
      (name) => name !== "routine_sweeps" && before[name] !== after[name],
    ),
    [],
  );
  await until(
    "没有人催，新版自己看过有没有到点的定时任务",
    60,
    async () => sql("SELECT count(*) FROM routine_sweeps;"),
    (rows) => rows === "1",
  );
  say("ok - 没有人催，新版自己看过有没有到点的定时任务");
  same(
    "应用身份仍受行级隔离",
    sql(
      "SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;",
      "DATABASE_URL",
    ),
    "xiongbao_app|f|f",
  );
  same("升级前的登录还有效", await who(zhang.open), zhang.id);
  same(
    "没设就没有熊宝登录，也没有手机入口",
    [
      (await zhang.open("/api/capabilities")).json.xiongbaoAccount ?? null,
      (await browser()(`${API}/start`)).status,
      (await phone({ id: randomUUID() }, "getQuota")).http,
    ],
    [null, 404, 404],
  );

  say("# 三、打开熊宝账号，不强制");
  await start("新", "带着熊宝账号的设置重启", accountOn);
  same(
    "登录页有熊宝账号，不强制",
    (await browser()("/api/capabilities")).json.xiongbaoAccount,
    { only: false },
  );
  same(
    "老用户用邮箱密码照常登录",
    [
      await byEmail(zhang),
      await byEmail(li),
      await byEmail(wang),
      await byEmail(zhao),
    ],
    [zhang.id, li.id, wang.id, zhao.id],
  );
  const busy = newAccount("busy");
  const first = await byAccount(busy);
  same(
    "熊宝账号第一次登录，建一个新工作区",
    [first.at, typeof first.user],
    ["/", "string"],
  );
  same("再登录还是同一个", (await byAccount(busy)).user, first.user);
  const stranger = browser();
  same(
    "别人的链接不带 state：不登录，自己去走一趟",
    [place(await enter(stranger, busy)), await who(stranger)],
    ["去熊宝登录", undefined],
  );
  same(
    "别人的链接带编的 state：不登录",
    [place(await enter(stranger, busy, hex())), await who(stranger)],
    ["/sign?account=expired", undefined],
  );
  const mistaken = await byAccount(claimed);
  same(
    "专用地址升级前就被人注册了：本人不会登进他的账户，手机也不会",
    [mistaken.at, mistaken.user, (await phone(claimed, "getQuota")).http],
    ["/sign?account=disabled", undefined, 403],
  );
  same(
    "说明里的查询找得出这种用户",
    sql(
      "SELECT u.id FROM users u JOIN accounts a ON a.user_id = u.id WHERE u.email LIKE 'xb-%@account.xiongbao.invalid';",
    ),
    squatter.id,
  );

  say("# 四、老用户绑定");
  const main = newAccount("zhang");
  same(
    "同名不会自动绑",
    await linkOf(zhang).then((link) => [link?.account, link?.pending]),
    [null, null],
  );
  same(
    "密码不对，不让开始",
    said(await zhang.open(`${API}/link/start`, { password: "wrong-password" })),
    [403, "password"],
  );
  same(
    "去熊宝登录回来，停在设置页等确认",
    await bringBack(zhang, main),
    "/settings",
  );
  same("还没确认，不算绑", (await linkOf(zhang)).account, null);
  same(
    "同时确认八次，都答绑好了",
    (
      await Promise.all(Array.from({ length: 8 }, () => confirm(zhang, main)))
    ).map(({ status }) => status),
    Array(8).fill(200),
  );
  same(
    "只有一条对应",
    sql(
      `SELECT count(*), min(user_id) FROM xiongbao_account_links WHERE account_id = '${main.id}';`,
    ),
    `1|${zhang.id}`,
  );
  const entered = await byAccount(main);
  same(
    "用熊宝账号登录，进的是老工作区",
    [entered.at, entered.user],
    ["/", zhang.id],
  );
  same("老内容还在", await instructionsOf(entered.open), "老内容：说话简短");
  same("邮箱密码也还能登录", await byEmail(zhang), zhang.id);
  same("别的老用户也去绑它", await bringBack(wang, main), "/settings");
  same("熊宝账号已属于别人：拒绝", said(await confirm(wang, main)), [
    409,
    "account_taken",
  ]);
  await write(first.open, "新工作区自己的内容");
  await bringBack(wang, busy);
  same(
    "熊宝账号自己的工作区有内容：拒绝，不合并",
    said(await confirm(wang, busy)),
    [409, "account_in_use"],
  );
  same(
    "它的内容没动",
    await instructionsOf((await byAccount(busy)).open),
    "新工作区自己的内容",
  );
  const wanted = newAccount("wanted");
  same(
    "两个老用户都停在等确认",
    [await bringBack(wang, wanted), await bringBack(zhao, wanted)],
    ["/settings", "/settings"],
  );
  same(
    "同时抢一个熊宝账号：只有一个绑上",
    (await Promise.all([confirm(wang, wanted), confirm(zhao, wanted)]))
      .map((answer) => said(answer).join(" "))
      .sort(),
    ["200 ok", "409 account_taken"],
  );

  say("# 五、没做完引导的老用户");
  const late = newAccount("li");
  same(
    "引导还没做完",
    (await li.open("/api/me")).json.user.onboarding.completedAt,
    null,
  );
  await bindUnfinished(li, late);
  same(
    "绑好了，用熊宝账号登录进的是老工作区",
    (await byAccount(late)).user,
    li.id,
  );

  say("# 六、手机任务");
  same(
    "密钥不对、没有这个账号",
    [
      (await phone(main, "getQuota", {}, hex())).http,
      (await phone({ id: randomUUID() }, "getQuota")).http,
    ],
    [401, 404],
  );
  const paper = job("document", "写一份演练文档");
  const made = await phone(main, "createTask", paper);
  const again = await phone(main, "createTask", paper);
  same(
    "同一编号再派，还是同一件",
    [typeof made.taskId, again.taskId === made.taskId, again.reused],
    ["string", true, true],
  );
  same(
    "同一编号换内容：拒绝",
    (await phone(main, "createTask", { ...paper, request: "别的" })).error
      ?.code,
    "request_conflict",
  );
  const wrote = await finished(main, made.taskId);
  same(
    "写文档做完，边想边说的话不给手机",
    [wrote.status, wrote.title, wrote.result?.content.startsWith("# 演练文档")],
    ["succeeded", "演练文档", true],
  );
  const looked = await phone(
    main,
    "createTask",
    job("research", "查一件演练的事"),
  );
  const found = await finished(main, looked.taskId);
  same(
    "查资料做完，来源是真搜到的网址",
    [found.status, found.sources?.[0]?.title, found.sources?.[0]?.url],
    ["succeeded", "演练新闻", SOURCE],
  );
  same("只算两次", (await phone(main, "getQuota")).month.used, 2);
  same(
    "任务归老用户",
    sql(
      `SELECT DISTINCT owner_user_id FROM phone_tasks WHERE request_id IN ('${paper.requestId}');`,
    ),
    zhang.id,
  );
  same(
    "别的账号看不到",
    (await phone(busy, "getTask", { taskId: made.taskId })).error?.code,
    "not_found",
  );
  same(
    "应用身份只看得到自己租户的行",
    sql(
      `SET app.tenant_id = '${li.id}'; SELECT count(*) FROM phone_tasks; SELECT count(*) FROM xiongbao_account_links;`,
      "DATABASE_URL",
    ),
    "0\n1",
  );
  // 正在写的时候删掉：那一轮停稳时会把对话整段再存一遍，存完也得没有。
  hold();
  const unwanted = await phone(
    busy,
    "createTask",
    job("document", "慢慢写一份不要的"),
  );
  const stored = async () =>
    sql(
      `SET app.tenant_id = 'platform'; SELECT count(*) FROM threads WHERE id LIKE 'phone-task-${unwanted.taskId}-%';`,
    );
  await until("要删的任务写到一半", 60, stored, (count) => count === "1");
  const removed = await phone(busy, "deleteTask", { taskId: unwanted.taskId });
  release();
  await Bun.sleep(8_000);
  same(
    "正在写的任务删掉，对话之后也没有存回来",
    [
      removed.deleted,
      (await phone(busy, "getTask", { taskId: unwanted.taskId })).error?.code,
      await stored(),
    ],
    [true, "not_found", "0"],
  );

  say("# 七、熊宝账号停用、注销");
  const inUse = (await byAccount(late)).open;
  await byEmail(li);
  const olds = [inUse, li.open];
  const pages = [await openPage(inUse), await openPage(li.open)];
  const tab = await openTab(li);
  same(
    "停用前，一处用熊宝账号、一处用邮箱登录着，页面都开着",
    [
      ...(await Promise.all(olds.map(who))),
      ...pages.map(({ readyState }) => readyState),
    ],
    [li.id, li.id, WebSocket.OPEN, WebSocket.OPEN],
  );
  hold();
  const chat = randomUUID();
  const writing = await ask(li.open, chat, "慢慢写一段话");
  await until(
    "员工开始写回答",
    30,
    async () => writing.text,
    (text) => text.includes("RUN_STARTED"),
  );
  same("回答还没写完，页面在等", [writing.status, writing.ended], [200, false]);
  // 另一个只有熊宝账号的人。两个人手上都有一件手机任务和一次定时任务跑到一半。
  const solo = newAccount("solo");
  const alone = await byAccount(solo);
  const daily = [
    await schedule(li.open, li.id),
    await schedule(alone.open, alone.user ?? ""),
    // 同一个老用户，这一次是用熊宝账号登录着安排的。
    await schedule(inUse, li.id, "慢慢写一段周报"),
  ];
  // 还有一位员工的心跳，也是用熊宝账号登录着打开的。一小时后才到点，演练里不会真的醒来。
  const beat = `/api/agents/avatar-${li.id}/heartbeat`;
  const wakes = async () => (await li.open(beat)).json.heartbeat.enabled;
  same(
    "用熊宝账号登录着打开员工心跳",
    (await inUse(beat, { enabled: true, checklist: "看一眼邮件" }, "PUT"))
      .status,
    200,
  );
  // 看板上派给岗位的一张卡，也是用熊宝账号登录着放的；没有到点的心跳，不会有员工来领。
  const posted = await inUse("/api/board-cards", {
    title: "整理发票",
    role: "演练岗位",
  });
  same("用熊宝账号登录着往看板上放一张卡", posted.status, 201);
  const beating = `${sql(
    `SET app.tenant_id = 'platform'; SELECT name FROM agents WHERE id = 'avatar-${li.id}';`,
  )}的心跳`;
  for (const each of daily) each.due(5);
  const errands: string[] = [];
  for (const each of [late, solo])
    errands.push(
      (await phone(each, "createTask", job("document", "慢慢写一份"))).taskId,
    );
  await until(
    "两件手机任务和三次定时任务都跑到一半",
    180,
    async () => [
      ...errands.map(taskStatus),
      ...daily.map((each) => each.now().join(" ")),
    ],
    (states) =>
      states.join() === "running,running,t running,t running,t running",
  );
  say("ok - 两件手机任务和三次定时任务都跑到一半");
  late.disabled = true;
  solo.disabled = true;
  same(
    "通知的密钥不对，不理；对了就去回查，几个一起来答的都一样",
    [
      await notice(late, hex()),
      await Promise.all(
        [late, solo, late, solo, late, solo].map((each) => notice(each)),
      ),
    ],
    [401, Array(6).fill("closed")],
  );
  const shut = await byAccount(late);
  same(
    "登录着的都马上退出，网页和手机都不能再用它进",
    [
      await Promise.all(olds.map(who)).then((ids) => ids.every((id) => !id)),
      shut.at,
      shut.user,
      (await phone(late, "getQuota")).error?.code,
    ],
    [true, "/sign?account=disabled", undefined, "account_disabled"],
  );
  await until(
    "早就开着的页面，连接也断开",
    20,
    async () => pages.map(({ readyState }) => readyState),
    (states) => states.every((state) => state === WebSocket.CLOSED),
  );
  say("ok - 早就开着的页面，连接也断开");
  await tab?.left();
  await until("正在等回答的页面也停下", 20, async () => writing.ended, Boolean);
  release();
  same("原来的邮箱登录照常", await byEmail(li), li.id);
  same(
    "断开前的登录没有跟着活过来",
    await Promise.all(olds.map(who)).then((ids) => ids.some(Boolean)),
    false,
  );
  const kept = await until(
    "回答照样写完、存下",
    60,
    async () =>
      JSON.stringify(
        (await li.open(`/api/runtime/threads/${chat}/messages`)).json,
      ),
    (messages) => messages.includes("演练文档"),
  );
  same(
    "断开时正在写的回答：旧页面没收到，重新登录后看得到",
    [writing.text.includes("演练文档"), kept.includes("演练文档")],
    [false, true],
  );
  await tab?.stayedOut();
  same("两件手机任务都取消了", errands.map(taskStatus), [
    "cancelled",
    "cancelled",
  ]);
  const [mine, theirs, weekly] = daily;
  await until(
    "绑定的老用户，用邮箱安排的定时任务跑到一半，照样做完",
    120,
    async () => mine?.now().join(" "),
    (state) => state === "t succeeded",
  );
  say("ok - 绑定的老用户，用邮箱安排的定时任务跑到一半，照样做完");
  const stopped = async (whose: string, one: typeof theirs) => {
    const state = await until(
      `${whose}，跑到一半的定时任务停下`,
      120,
      async () => one?.now() ?? [],
      (now) => now.length === 2 && !now.includes("running"),
    );
    same(
      `${whose}，跑到一半的定时任务没做完，也关掉了`,
      [state[0], state[1] === "succeeded"],
      ["f", false],
    );
    return state;
  };
  const cut = await stopped("只有熊宝账号的人", theirs);
  const cutWeekly = await stopped("绑定的老用户用熊宝账号安排的", weekly);
  same("升级前就有、看不出是谁安排的，也关掉了", oldDaily.now(), ["f"]);
  for (const each of daily) each.due(0);
  await lookedAgain();
  await until(
    "又到点了，绑定的老用户用邮箱安排的照常跑",
    180,
    async () => mine?.now().join(" "),
    (state) => state === "t succeeded succeeded",
  );
  say("ok - 又到点了，绑定的老用户用邮箱安排的照常跑");
  same(
    "停用的人的、暂停的都没有再跑",
    [theirs?.now(), weekly?.now(), oldDaily.now()],
    [cut, cutWeekly, ["f"]],
  );
  const stillPaused = [
    `${beating} xiongbao`,
    "慢慢写一段老日报 unknown",
    "整理发票 xiongbao",
  ].sort();
  same(
    "暂停了哪些、为什么，本人看得到",
    [await pausedOf(li), await wakes()],
    [[...stillPaused, "慢慢写一段周报 xiongbao"].sort(), false],
  );
  await reviewPaused(li, "慢慢写一段周报", weekly?.id ?? "");
  await lookedAgain();
  same(
    "复核后恢复了，停着时错过的没有补跑；没恢复的还停着",
    [weekly?.now(), oldDaily.now(), await pausedOf(li)],
    [["t", ...cutWeekly.slice(1)], ["f"], stillPaused.sort()],
  );
  weekly?.due(0);
  await until(
    "恢复以后再到点，照常跑完",
    180,
    async () => weekly?.now().at(-1),
    (state) => state === "succeeded",
  );
  say("ok - 恢复以后再到点，照常跑完");
  same(
    "他重新登录以后通知又来，不再把他退出去",
    [await notice(late), await who(li.open)],
    ["closed", li.id],
  );
  const renewed = newAccount("li 新");
  same("只是停用，不能改绑", await bringBack(li, renewed), [
    409,
    "already_linked",
  ]);
  late.deleted = true;
  same("注销了但还能恢复，也不能改绑", await bringBack(li, renewed), [
    409,
    "already_linked",
  ]);
  late.expired = true;
  same(
    "恢复期限过了，去登录新的熊宝账号回来",
    await bringBack(li, renewed),
    "/settings",
  );
  same("确认改绑", said(await confirm(li, renewed)), [200, "ok"]);
  same(
    "用新的熊宝账号登录，进的是老工作区；旧的这边不认了",
    [(await byAccount(renewed)).user, await notice(late)],
    [li.id, "unknown"],
  );
  same(
    "改绑以后，断开前的登录也没有活过来",
    await Promise.all(olds.slice(0, 1).map(who)),
    [undefined],
  );
  const viaNew = (await byAccount(renewed)).open;
  same(
    "改绑了也不会自己恢复，用新的熊宝账号登录也恢复不了、打不开",
    [
      await pausedOf(li),
      (
        await viaNew(`${PAUSED}/resume`, {
          kind: "heartbeat",
          id: `avatar-${li.id}`,
        })
      ).status,
      (await viaNew(beat, { enabled: true }, "PUT")).status,
      await wakes(),
    ],
    [stillPaused, 403, 403, false],
  );
  same(
    "用原来的邮箱登录，能恢复",
    [
      (
        await li.open(`${PAUSED}/resume`, {
          kind: "heartbeat",
          id: `avatar-${li.id}`,
        })
      ).status,
      await wakes(),
      (
        await li.open(`${PAUSED}/resume`, {
          kind: "board_card",
          id: posted.json.card.id,
        })
      ).json,
      await pausedOf(li),
    ],
    [200, true, { nextRunAt: null }, ["慢慢写一段老日报 unknown"]],
  );
  // 这一个不通知，看巡查。
  busy.disabled = true;

  say("# 八、任务做到一半，容器被杀");
  hold();
  const slow = await phone(main, "createTask", job("document", "慢慢写一份"));
  await until(
    "任务开工",
    60,
    () => phone(main, "getTask", { taskId: slow.taskId }),
    ({ status }) => status === "running",
  );
  docker(["kill", "--signal", "KILL", BOX]);
  release();
  await start("新", "被杀之后重新启动", accountOn);
  same(
    "没做完的接着做完",
    (await finished(main, slow.taskId, 420)).status,
    "succeeded",
  );
  same("只算一次", (await phone(main, "getQuota")).month.used, 3);
  same("绑定还在", (await byAccount(main)).user, zhang.id);
  // 说好的是最多约五分钟。只看会话，不替他调别的接口：那会顺带触发回查。
  await until(
    "没有通知的停用，巡查也会让他退出",
    300,
    () => who(first.open),
    (id) => id === undefined,
  );
  say("ok - 没有通知的停用，巡查也会让他退出");

  say("# 九、退回旧版，不动数据库");
  hold();
  const left = await phone(main, "createTask", job("document", "慢慢写两份"));
  await until(
    "退回前又有一件开工",
    60,
    () => phone(main, "getTask", { taskId: left.taskId }),
    ({ status }) => status === "running",
  );
  // 设置照旧留着，旧版不认得它们。
  await start("旧", "旧版直接接手新版用过的卷", accountOn);
  release();
  same(
    "旧版没有熊宝登录，也没有手机入口",
    [
      (await browser()(`${API}/start`)).status,
      (await phone(main, "getQuota")).http,
    ],
    [404, 404],
  );
  same(
    "老用户都能登录，内容还在",
    [await byEmail(zhang), await byEmail(li), await instructionsOf(zhang.open)],
    [zhang.id, li.id, "老内容：说话简短"],
  );
  await write(zhang.open, "退回期间改的内容");
  await start("新", "再升级回来", accountOn);
  same("迁移没有重跑", ledger(), journal.length);
  const back = await byAccount(main);
  same(
    "绑定、任务和退回期间改的内容都在",
    [
      back.user,
      (await phone(main, "getTask", { taskId: made.taskId })).status,
      await instructionsOf(back.open),
    ],
    [zhang.id, "succeeded", "退回期间改的内容"],
  );
  same(
    "退回时没做完的那件，几分钟内回来就接着做完",
    (await finished(main, left.taskId, 420)).status,
    "succeeded",
  );

  say("# 十、退回旧版，连迁移一起撤");
  same(
    "撤的正好是旧版没有的那几条迁移",
    journal.slice(oldLedger).map(({ tag }) => tag),
    OURS,
  );
  const phoneThreads = () =>
    Number(
      sql(
        "SELECT set_config('app.tenant_id', 'platform', false); SELECT count(*) FROM threads WHERE id LIKE 'phone-task-%';",
      )
        .split("\n")
        .at(-1),
    );
  same("撤之前有手机任务的对话", phoneThreads() > 0, true);
  same(
    "说明里有撤列之前要执行的那一段",
    DROP_ORIGINS.includes("sessions"),
    true,
  );
  // 撤的时候还停着的一张卡。
  const parked = () =>
    sql(
      `SET app.tenant_id = 'platform'; SELECT status || coalesce(' ' || (claimed_at > now()), '') FROM board_cards WHERE id = '${posted.json.card.id}';`,
    );
  sql(
    `SET app.tenant_id = 'platform'; UPDATE board_cards SET status = 'paused', account_paused_at = now() WHERE id = '${posted.json.card.id}';`,
  );
  sql(DROP_ORIGINS);
  same(
    "清完以后没有留下记在列以外的来源，也没有熊宝账号的登录",
    sql(
      `SET app.tenant_id = 'platform';
SELECT (SELECT count(*) FROM agents WHERE configuration -> 'heartbeat' ?| array['signedInWith', 'accountPausedAt'])
  + (SELECT count(*) FROM work_items WHERE payload ? 'signedInWith')
  + (SELECT count(*) FROM sessions WHERE signed_in_with IS DISTINCT FROM 'own');`,
    ),
    "0",
  );
  sql(`BEGIN;\n${UNDO}\nCOMMIT;`);
  await start("旧", "撤掉迁移之后，旧版启动");
  same(
    "账本、表、列和检查约束都回到旧版",
    [ledger(), tableNames().join(), columnNames().join(), checkRules()],
    [oldLedger, oldTables.join(), oldColumns.join(), oldRules],
  );
  same("停着的卡在旧版里算已领走，没有人能领", parked(), "claimed true");
  same("手机任务的对话也没留下", phoneThreads(), 0);
  same(
    "老用户都能登录",
    [await byEmail(zhang), await byEmail(li)],
    [zhang.id, li.id],
  );
  await start("新", "再升级，迁移重新跑", accountOn);
  same(
    "账本和表又齐了",
    [ledger(), tableNames().length],
    [journal.length, oldTables.length + added.length],
  );
  same("那张卡照旧停着，等本人复核", parked(), "paused");
  const unbound = await byAccount(main);
  same(
    "撤掉迁移会丢掉绑定：熊宝账号进的是新工作区",
    [unbound.at, unbound.user === zhang.id],
    ["/", false],
  );
  same(
    "原来的内容还在",
    [await byEmail(zhang), await instructionsOf(zhang.open)],
    [zhang.id, "退回期间改的内容"],
  );
  await bringBack(zhang, main);
  same(
    "重新绑一次就回到老工作区",
    [said(await confirm(zhang, main)), (await byAccount(main)).user],
    [[200, "ok"], zhang.id],
  );
  busy.disabled = false;
  same(
    "撤之前停用的账号恢复了，还进得了自己的工作区",
    (await byAccount(busy)).user,
    first.user,
  );
}

/** 真的浏览器。没设 `E2E_CHROME_PATH` 时没有，要用它的那几段各自说明。 */
async function launchChrome() {
  const executablePath = process.env.E2E_CHROME_PATH;
  if (!executablePath) return;
  const { chromium } = await import("playwright-core");
  return chromium.launch({ executablePath, args: ["--no-sandbox"] });
}

/** 新开一个干净的浏览器窗口，用邮箱密码登录。 */
async function signedInPage(
  chrome: NonNullable<Awaited<ReturnType<typeof launchChrome>>>,
  person: Person,
) {
  const page = await (
    await chrome.newContext({
      locale: "zh-CN",
      viewport: { width: 1280, height: 720 },
    })
  ).newPage();
  await page.goto(`${SITE}/sign`);
  const signIn = () =>
    page.evaluate(
      async (body) =>
        (
          await fetch("/api/auth/sign-in/email", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        ).status,
      { email: person.email, password },
    );
  let signedIn = await signIn();
  // 演练里登录得太密，撞上限流就等一等，和 `browser` 一样。
  for (let tries = 0; signedIn === 429 && tries < 4; tries += 1) {
    await Bun.sleep(16_000);
    signedIn = await signIn();
  }
  same("浏览器里用邮箱密码登录", signedIn, 200);
  return page;
}

/** 断开以前就开着的标签页：断开后自己回到登录页，之后不再收到东西。 */
async function openTab(person: Person) {
  const chrome = await launchChrome();
  if (!chrome) {
    say("没设 E2E_CHROME_PATH，不看旧标签页会不会自己离开");
    return undefined;
  }
  const page = await signedInPage(chrome, person);
  const sockets: { open: boolean; received: number }[] = [];
  page.on("websocket", (socket) => {
    if (!socket.url().endsWith("/api/channels/events")) return;
    const seen = { open: true, received: 0 };
    sockets.push(seen);
    socket.on("framereceived", () => {
      seen.received += 1;
    });
    socket.on("close", () => {
      seen.open = false;
    });
  });
  await page.goto(`${SITE}/`);
  await until(
    "旧标签页连上实时消息",
    30,
    async () => sockets.some(({ open }) => open),
    Boolean,
  );
  let before = 0;
  return {
    async left() {
      await page.waitForURL(/\/sign(\?|$)/, { timeout: 15_000 });
      await page.getByText("用熊宝账号登录").waitFor();
      await page.screenshot({ path: join(evidence, "old-tab-left.png") });
      same(
        "浏览器里的旧标签页没人碰，自己回到登录页，连接都断了",
        [
          await page.evaluate(async () => (await fetch("/api/me")).status),
          sockets.filter(({ open }) => open).length,
        ],
        [401, 0],
      );
      before = sockets.reduce((sum, { received }) => sum + received, 0);
    },
    async stayedOut() {
      same(
        "他重新登录、收到新回答时，旧标签页什么都没收到",
        [
          new URL(page.url()).pathname,
          sockets.filter(({ open }) => open).length,
          sockets.reduce((sum, { received }) => sum + received, 0) - before,
        ],
        ["/sign", 0, 0],
      );
      await chrome.close();
    },
  };
}

const PAUSED = "/api/xiongbao-account/paused-work";
/** 断开时替他暂停的任务，和各自的原因。 */
const pausedOf = async (person: Person): Promise<string[]> =>
  (await person.open(PAUSED)).json.items
    .map((item: Json) => `${item.title} ${item.reason}`)
    .sort();

/** 本人看过暂停的任务以后恢复一件。没有浏览器时只走接口。 */
async function reviewPaused(person: Person, title: string, id: string) {
  const chrome = await launchChrome();
  if (!chrome) {
    say("没设 E2E_CHROME_PATH，恢复暂停的任务只走接口");
    const answer = await person.open(`${PAUSED}/resume`, {
      kind: "routine",
      id,
    });
    same("用邮箱登录恢复一件", answer.status, 200);
    return;
  }
  try {
    const page = await signedInPage(chrome, person);
    await page.goto(`${SITE}/autonomous`);
    await page.getByRole("link", { name: "查看原因和恢复" }).click();
    const list = page.getByRole("region", { name: "暂停的任务" });
    await list.getByText(/^定时任务.*用熊宝账号登录安排或改过/).waitFor();
    await list.getByText(/^员工心跳.*每隔 60 分钟.*用熊宝/).waitFor();
    same(
      "从「自主工作」的提示点过去，到了设置",
      new URL(page.url()).pathname,
      "/settings",
    );
    await list.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(evidence, "paused-work.png") });
    await list.getByRole("button", { name: `恢复「${title}」` }).click();
    await list.getByText(`「${title}」已恢复`).waitFor();
    await page.screenshot({ path: join(evidence, "paused-work-resumed.png") });
    same(
      "点了恢复，这一件就不在暂停的里面了",
      await list.getByRole("button", { name: `恢复「${title}」` }).count(),
      0,
    );
  } finally {
    await chrome.close();
  }
}

/** 没做完引导的人打不开设置，从引导页下方出去绑。没有浏览器时只走接口。 */
async function bindUnfinished(person: Person, account: Account) {
  const chrome = await launchChrome();
  if (!chrome) {
    say("没设 E2E_CHROME_PATH，引导页那一段只走接口");
    await person.open("/api/me/onboarding", { completed: true });
    await bringBack(person, account);
    await confirm(person, account);
    return;
  }
  try {
    atAigc = account;
    const page = await signedInPage(chrome, person);
    await page.goto(`${SITE}/settings#xiongbao-account`);
    const wayOut = page.getByRole("button", { name: "跳过引导，去绑定" });
    await wayOut.waitFor();
    same("打开设置，被引导页拦下", new URL(page.url()).pathname, "/onboarding");
    await page.screenshot({ path: join(evidence, "onboarding.png") });
    await wayOut.click();
    await page.getByRole("button", { name: "绑定", exact: true }).click();
    same(
      "点「跳过引导，去绑定」，到了设置里的绑定",
      new URL(page.url()).pathname,
      "/settings",
    );
    await page.getByLabel("这个账户现在的密码").fill(password);
    await page.getByRole("button", { name: "去登录熊宝账号" }).click();
    await page.getByRole("button", { name: "确认绑定" }).click();
    await page.getByText(/已绑定「/).waitFor();
    await page.screenshot({ path: join(evidence, "linked.png") });
    const fresh = await (
      await chrome.newContext({ locale: "zh-CN" })
    ).newPage();
    await fresh.goto(`${SITE}/sign`);
    await fresh.getByText("用熊宝账号登录").click();
    await fresh.waitForURL(`${SITE}/`);
    same(
      "浏览器里用熊宝账号登录，进的是老用户",
      await fresh.evaluate(
        async () => (await (await fetch("/api/me")).json()).user.email,
      ),
      person.email,
    );
  } finally {
    atAigc = undefined;
    await chrome.close();
  }
}

removeAll();
try {
  await rehearse();
} catch (error) {
  failures += 1;
  say(
    `FAIL: 中途停下：${error instanceof Error ? error.message : String(error)}`,
  );
} finally {
  stop();
  removeAll();
  standIns.stop(true);
  model.stop();
}
say(failures === 0 ? "全部通过" : `${failures} 项没通过`);
process.exit(failures === 0 ? 0 : 1);
