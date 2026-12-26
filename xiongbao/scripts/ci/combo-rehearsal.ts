/**
 * #159、#163、#166 合在一起，绑定用户的各种任务跟着升级、退回、断开、复核、从备份恢复走一遍。
 * 只给组合验证分支用，不合并。
 *
 *   bun scripts/ci/combo-rehearsal.ts <旧版> <新版> <证据目录>
 *
 * 两种跑法：给镜像名，用 Docker 起真镜像，备份和恢复用部署手册里的原命令；给两个装好依赖的 xiongbao 目录，就从源码
 * 起，用本机 5432 上的 Postgres（只碰库 xb_combo），快，用来调这个脚本。
 *
 * 熊宝 AIGC 和模型都是这里起的假服务，不连外网。每条检查写的都是定好的规矩，没做到的就是 FAIL，不为已知问题放宽。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import {
  API,
  type Browser,
  bind,
  boot,
  byAccount,
  byEmail,
  computerToken,
  fromSource,
  healthy,
  host,
  inward,
  type Json,
  must,
  newAccount,
  notice,
  password,
  perform,
  platform,
  roomy,
  routineOnly,
  SITE,
  same,
  say,
  settings,
  signUp,
  standInUrl,
  typed,
  until,
  who,
} from "./combo-lib";

// ---- 一个人在一次登录里安排的四样活 --------------------------------------------------------------------

type Parked = { flowId: string; runId: string };
type Works = {
  label: string;
  owner: string;
  routine: string;
  automation: string;
  goal: string;
  /** 停在「等本人回答」的两次流程运行。 */
  parked: Parked[];
  /** 到现在该跑过几次。 */
  ran: number;
};
const flowRun = ({ flowId, runId }: Parked) =>
  platform(`SELECT status FROM group_task_runs WHERE id = '${runId}';`) ||
  `没有 ${flowId}`;

/** 看板上放一张派给岗位的卡。退回旧版以前没有员工是这个岗位，一直没人领。 */
const CARD_ROLE = "演练岗位";
const putCard = async (title: string, open: Browser): Promise<string> =>
  must(
    await open("/api/board-cards", { title, role: CARD_ROLE, urgent: true }),
    "放卡",
    201,
  ).card.id;
/** 卡的状态和被领过几次。 */
const cardState = (id: string) =>
  platform(
    `SELECT status || '|' || claim_count FROM board_cards WHERE id = '${id}';`,
  );
const sourceOf = (routine: string) =>
  platform(
    `SELECT coalesce(signed_in_with, '空') FROM routines WHERE id = '${routine}';`,
  );

async function arrange(
  label: string,
  open: Browser,
  owner: string,
): Promise<Works> {
  const agentId = `avatar-${owner}`;
  const channelId = must(
    await open("/api/channels", { agentIds: [agentId] }),
    "开对话",
    201,
  ).channel.id;
  const routine = must(
    await open("/api/routines", {
      agentId,
      channelId,
      instruction: `${label}：写日报`,
      cron: "0 0 1 1 *",
    }),
    "建例行任务",
    201,
  ).routine.id;
  const automation = must(
    await open("/api/automations", {
      name: `${label}：自动任务`,
      target: { kind: "waker", agentId, instruction: `${label}：写周报` },
    }),
    "建自动任务",
    201,
  ).automation.id;
  must(
    await open(`/api/automations/${automation}/triggers`, {
      kind: "schedule",
      cron: "0 0 1 1 *",
      timezone: "Asia/Shanghai",
    }),
    "加触发条件",
    201,
  );
  const goal = must(
    await open("/api/responsibilities", {
      agentId,
      channelId,
      title: `${label}：长期目标`,
      instruction: "盯着",
      successCriteria: "一直盯着",
      recurring: true,
    }),
    "建长期目标",
    201,
  ).responsibility.id;
  const flow = must(
    await open("/api/wakerflows", { idea: `${label}：起草后先问我` }),
    "建流程",
    201,
  ).flow;
  const saved = must(
    await open(
      `/api/wakerflows/${flow.id}`,
      {
        revision: flow.revision,
        plan: {
          name: `${label}：流程`,
          description: "起草、确认、定稿",
          members: [{ agentId, role: "撰稿人" }],
          inputs: [{ key: "topic", label: "选题", required: true }],
          steps: [
            {
              id: "draft",
              agentId,
              instruction: "写草稿",
              inputKeys: ["topic"],
              outputKey: "draft",
            },
            {
              id: "ask",
              kind: "confirm",
              question: "用什么标题？",
              inputKeys: ["draft"],
              outputKey: "title",
            },
            {
              id: "publish",
              agentId,
              instruction: "定稿",
              inputKeys: ["title"],
              outputKey: "final",
            },
          ],
        },
      },
      "PUT",
    ),
    "存流程",
    200,
  );
  const parked: Parked[] = [];
  for (const topic of ["甲", "乙"]) {
    const started = await open(`/api/wakerflows/${flow.id}/runs`, {
      requestId: randomUUID(),
      revision: saved.flow.revision,
      inputs: { topic },
    });
    const { runId } = must(started, "跑流程", 200).request;
    if (!runId) throw new Error(`没有运行：${JSON.stringify(started.json)}`);
    parked.push({ flowId: flow.id, runId });
  }
  for (const each of parked)
    await until(
      `${label} 的流程停下来问人`,
      90,
      async () => flowRun(each),
      (status) => status === "awaiting_action",
    );
  return { label, owner, routine, automation, goal, parked, ran: 0 };
}

/** 四样活现在的样子：例行任务开着没有、自动任务开着没有、目标的状态。 */
const standing = ({ routine, automation, goal }: Works) =>
  platform(
    `SELECT (SELECT enabled FROM routines WHERE id = '${routine}'), (SELECT enabled FROM automations WHERE id = '${automation}'), (SELECT status FROM responsibilities WHERE id = '${goal}');`,
  );
const ON = "t|t|active";
const OFF = "f|f|paused";
/** 做成了几次、一共开了几次（算上跳过和失败的）：例行任务，自动任务。 */
const counts = ({ routine, automation }: Works) =>
  platform(`SELECT
 (SELECT count(*) FILTER (WHERE status = 'succeeded') FROM routine_runs WHERE routine_id = '${routine}'),
 (SELECT count(*) FILTER (WHERE status = 'succeeded') FROM automation_firings WHERE automation_id = '${automation}');`);
const busy = (all: Works[]) =>
  platform(`SELECT
 (SELECT count(*) FROM routine_runs WHERE status IS NULL AND routine_id IN (${all.map(({ routine }) => `'${routine}'`)}))
 + (SELECT count(*) FROM automation_firings WHERE status IN ('queued', 'running') AND automation_id IN (${all.map(({ automation }) => `'${automation}'`)}));`);
let minutes = 9;
/** 让这些活都到点，催一次，等该跑的跑完，再看每一份跑成了几次。同一分钟只算一次，所以每回错开。 */
async function allDue(what: string, all: Works[], running: Works[]) {
  minutes = minutes === 1 ? 8 : minutes - 1;
  platform(`UPDATE routines SET next_run_at = now() - interval '${minutes} minutes' WHERE id IN (${all.map(({ routine }) => `'${routine}'`)});
UPDATE automation_triggers SET next_run_at = now() - interval '${minutes} minutes' WHERE automation_id IN (${all.map(({ automation }) => `'${automation}'`)});`);
  await settled(what, all, running);
}
/** 催一次，等该跑的跑完，核对每一份跑成了几次。 */
async function settled(what: string, all: Works[], running: Works[]) {
  for (const each of running) each.ran += 1;
  host.clock();
  const want = (each: Works) => `${each.ran}|${each.ran}`;
  await until(
    what,
    150,
    async () => running.map(counts),
    (got) => got.every((each, at) => each === want(running[at] as Works)),
  ).catch(() => {});
  // 自动任务半分钟看一次：不该跑的，等它看过一轮才算没跑。
  if (running.length < all.length) await Bun.sleep(35_000);
  await until(
    "没有还在跑的",
    60,
    async () => busy(all),
    (left) => left === "0",
  ).catch(() => {});
  same(
    `${what}（例行任务|自动任务，做成的次数）`,
    Object.fromEntries(all.map((each) => [each.label, counts(each)])),
    Object.fromEntries(all.map((each) => [each.label, want(each)])),
  );
}
const standings = (all: Works[]) =>
  Object.fromEntries(all.map((each) => [each.label, standing(each)]));
const expected = (all: Works[], off: Works[]) =>
  Object.fromEntries(
    all.map((each) => [each.label, off.includes(each) ? OFF : ON]),
  );
/** 回答停着的那一次，等它有结果。 */
async function answer(open: Browser, parked: Parked | undefined) {
  if (!parked) throw new Error("没有停着的流程");
  const at = `/api/wakerflows/${parked.flowId}/runs/${parked.runId}/confirmations`;
  const [asked] = (await open(at)).json?.confirmations ?? [];
  if (!asked) return "没有要回答的";
  const said = await open(`${at}/${asked.id}/answer`, {
    requestId: randomUUID(),
    answer: "就用这个标题",
  });
  if (said.status !== 200) return `${said.status} ${JSON.stringify(said.json)}`;
  return until(
    "回答以后有结果",
    90,
    async () => flowRun(parked),
    (status) => !["awaiting_action", "running", "queued"].includes(status),
  ).catch(() => flowRun(parked));
}
/** 整账号恢复以后，本人自己打开。 */
const reopen = async (open: Browser, works: Works) => [
  (
    await open(
      `/api/routines/${works.routine}/enabled`,
      { enabled: true },
      "PUT",
    )
  ).status,
  (
    await open(
      `/api/automations/${works.automation}/enabled`,
      { enabled: true },
      "PUT",
    )
  ).status,
  (await open(`/api/responsibilities/${works.goal}/resume`, {})).status,
];
/** 断开以后替他停下的，页面上列给本人看的：每份活一行，写着原因；还没关掉的标出来。 */
async function pausedList(open: Browser, all: Works[]) {
  const { json } = await open(`${API}/paused-work`);
  const items: Json[] = json?.items ?? [];
  return Object.fromEntries(
    all.map(({ label, routine, automation, goal }) => [
      label,
      [routine, automation, goal]
        .map((id) => {
          const item = items.find((each) => each.id === id);
          return item
            ? `${item.reason}${item.pausedAt ? "" : "（还开着）"}`
            : "没列";
        })
        .join("|"),
    ]),
  );
}
const REASON_UNKNOWN = "unknown|unknown|unknown";
const REASON_ACCOUNT = "xiongbao|xiongbao|xiongbao";
/** 本人看过以后，一件一件恢复。 */
const review = async (open: Browser, works: Works) => {
  const said: number[] = [];
  for (const [kind, id] of [
    ["routine", works.routine],
    ["automation", works.automation],
    ["goal", works.goal],
  ])
    said.push((await open(`${API}/paused-work/resume`, { kind, id })).status);
  return said;
};
const sources = ({ routine, automation, goal, parked }: Works) =>
  platform(
    [
      ["routines", routine],
      ["automations", automation],
      ["responsibilities", goal],
      ["group_task_runs", parked[0]?.runId],
    ]
      .map(
        ([table, id]) =>
          `SELECT coalesce(signed_in_with, '空') FROM ${table} WHERE id = '${id}';`,
      )
      .join("\n"),
  )
    .split("\n")
    .join("|");
/** 源码跑法里不干等：把上次核对的时间拨早，下一次巡查（一分钟一次）就轮到。真镜像里等它自己到点。 */
const hurryPatrol = () => {
  if (fromSource)
    platform(
      "UPDATE xiongbao_account_links SET checked_at = now() - interval '2 hours' WHERE NOT disabled;",
    );
};
const ledger = () =>
  Number(host.sql("SELECT count(*) FROM drizzle.__drizzle_migrations;"));
/** 每张表、每个函数上谁有什么权限。 */
const rights = () =>
  new Bun.CryptoHasher("sha256")
    .update(
      host.sql(`SELECT c.oid::regclass::text, a.grantee::regrole::text, a.privilege_type
  FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace IN ('public'::regnamespace, 'drizzle'::regnamespace)
UNION ALL
SELECT p.oid::regprocedure::text, a.grantee::regrole::text, a.privilege_type
  FROM pg_proc p, aclexplode(p.proacl) a WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1, 2, 3;`),
    )
    .digest("hex");

// ---- 开始 -------------------------------------------------------------------------------------------

/** 说明里写给人照着执行的那段语句。 */
function documented(marker: string): string {
  const block = new RegExp(
    `<!-- ${marker}:start -->\\n\`\`\`sql\\n([\\s\\S]+?)\`\`\``,
  ).exec(readFileSync("docs/phone-tasks.md", "utf8"))?.[1];
  if (!block) throw new Error(`说明里没有 ${marker} 这一段`);
  return block;
}

/** 旧版没有的迁移，照各自文件开头写的撤法倒着撤。 */
function undoOurs(oldLedger: number): string {
  const { entries } = JSON.parse(
    readFileSync("server/drizzle/meta/_journal.json", "utf8"),
  ) as { entries: { tag: string }[] };
  return entries
    .slice(oldLedger)
    .toReversed()
    .flatMap(({ tag }) => {
      const file = readFileSync(`server/drizzle/${tag}.sql`, "utf8");
      return [
        ...((file.split("回滚：")[1] ?? "")
          .split("*/")[0]
          ?.match(/(?<=^ \* {3})[A-Z].*;$/gm) ?? []),
        `DELETE FROM drizzle.__drizzle_migrations WHERE hash = '${new Bun.CryptoHasher("sha256").update(file).digest("hex")}';`,
      ];
    })
    .join("\n");
}

/** 连迁移一起撤，再升级：留下来的熊宝登录不能变成原来的登录，留下来的来源也不能当真。 */
async function undoAndBack(oldLedger: number) {
  const chen = await signUp("chen");
  const account = newAccount("chen");
  await bind(chen, account);
  const accountOpen = await byAccount(account);
  const agentId = `avatar-${chen.id}`;
  const before = await routineOnly("撤之前邮箱安排", chen.open, chen.id);
  must(
    await chen.open(
      `/api/agents/${agentId}/heartbeat`,
      { enabled: true, intervalMinutes: 60, checklist: "看看有没有要做的" },
      "PUT",
    ),
    "开心跳",
    200,
  );
  const beat = () =>
    platform(
      `SELECT coalesce(configuration #>> '{heartbeat,signedInWith}', '空') || '|' || (configuration #>> '{heartbeat,enabled}') FROM agents WHERE id = '${agentId}';`,
    );
  const enabled = (routine: string) =>
    platform(`SELECT enabled FROM routines WHERE id = '${routine}';`);
  same("撤之前，来源都是邮箱", [sourceOf(before), beat()], ["own", "own|true"]);
  // 另一个人的熊宝账号已经断开，他停着的卡跟着撤。
  const lin = await signUp("lin");
  const cutAccount = newAccount("lin");
  await bind(lin, cutAccount);
  const card = await putCard("撤之前停着的卡", await byAccount(cutAccount));
  cutAccount.disabled = true;
  same(
    "撤之前，有一张停着的卡",
    [await notice(cutAccount), cardState(card)],
    ["closed", "paused|0"],
  );

  host.sql(documented("drop-origins"));
  host.sql(
    `BEGIN;\nSELECT set_config('app.tenant_id', 'platform', true);\n${undoOurs(oldLedger)}\nCOMMIT;`,
  );
  await boot("旧");
  same("迁移都撤了", ledger(), oldLedger);
  same("员工心跳里记着的来源也没了", beat(), "空|true");
  same("停着的卡，旧版当成已经有人领走", cardState(card), "claimed|0");
  same("熊宝账号的登录退出了", await who(accountOpen), undefined);
  await byEmail(chen);
  same("任务照旧开着", enabled(before), "t");

  await boot("新");
  same("再升级，熊宝账号的登录也没有活过来", await who(accountOpen), undefined);
  const linNow = await byEmail(lin);
  const cardListed = (await linNow(`${API}/paused-work`)).json?.items ?? [];
  const cardBack = await linNow(`${API}/paused-work/resume`, {
    kind: "board_card",
    id: card,
  });
  same(
    "停着的卡还停着，列给本人，本人用邮箱登录复核后恢复",
    [
      cardListed.map(({ kind, id, reason }: Json) => `${kind} ${id} ${reason}`),
      cardBack.status,
      cardState(card),
    ],
    [[`board_card ${card} unknown`], 200, "open|0"],
  );
  // 绑定没了，用旧版时的登录重新绑。
  await bind(chen, account);
  const after = await routineOnly("重新绑定后安排", chen.open, chen.id);
  same(
    "撤之前安排的看不出来源，重新绑定后安排的认得出",
    [sourceOf(before), beat(), sourceOf(after)],
    ["空", "空|true", "own"],
  );
  account.disabled = true;
  same("断开", await notice(account), "closed");
  await until(
    "停好",
    30,
    async () => enabled(before),
    (state) => state === "f",
  ).catch(() => {});
  same(
    "看不出的停下，认得出的照旧",
    [enabled(before), beat(), enabled(after)],
    ["f", "空|false", "t"],
  );
  const items: Json[] =
    (await (await byEmail(chen))(`${API}/paused-work`)).json?.items ?? [];
  same(
    "停下的都列给本人，写明原因",
    items.map(({ kind, id, reason }) => [kind, id, reason]).sort(),
    [
      ["heartbeat", agentId, "unknown"],
      ["routine", before, "unknown"],
    ],
  );
}

type Live = {
  sockets: Record<"消息" | "屏幕" | "终端", WebSocket>;
  /** 每条收到过几次。 */
  heard: Record<string, number>;
  /** 什么时候起用不了：已经在关，关闭事件可能还没到。 */
  downAt: Record<string, number>;
  /** 关闭事件什么时候到、带的什么码。 */
  closed: Record<string, { at: number; code: number }>;
};
const LIVE = {
  消息: () => "/api/channels/events",
  屏幕: (botId: string) => `/api/computers/${botId}/stream`,
  终端: (botId: string) => `/api/computers/${botId}/terminal`,
};
/** 一个开着的页面：消息、员工的屏幕、员工的终端，都凭这个浏览器现在的登录。 */
async function watch(open: Browser, botId: string): Promise<Live> {
  const live = { sockets: {}, heard: {}, downAt: {}, closed: {} } as Live;
  for (const [name, path] of Object.entries(LIVE)) {
    const socket = new WebSocket(
      `${SITE.replace("http", "ws")}${path(encodeURIComponent(botId))}`,
      { headers: { cookie: open.cookie(), origin: SITE } } as never,
    );
    live.sockets[name as "消息"] = socket;
    live.heard[name] = 0;
    socket.onmessage = () => {
      live.heard[name] = (live.heard[name] ?? 0) + 1;
    };
    socket.onclose = ({ code }) => {
      live.closed[name] = { at: Date.now(), code };
      live.downAt[name] ??= Date.now();
    };
    // 开始关和关闭事件是两回事，中间隔多久不由这边定，所以两个都记。
    const looking = setInterval(() => {
      if (socket.readyState <= WebSocket.OPEN) return;
      live.downAt[name] ??= Date.now();
      clearInterval(looking);
    }, 50);
  }
  await until(
    "连上或者被拒绝",
    30,
    async () => Object.values(live.sockets).map((each) => each.readyState),
    (states) => !states.includes(WebSocket.CONNECTING),
  );
  // 被拒绝的先开后关，等它落定。
  await Bun.sleep(1500);
  return live;
}
const OPEN = { 消息: true, 屏幕: true, 终端: true };
const SHUT = { 消息: false, 屏幕: false, 终端: false };
const isOpen = ({ sockets }: Live) =>
  Object.fromEntries(
    Object.entries(sockets).map(([name, { readyState }]) => [
      name,
      readyState === WebSocket.OPEN,
    ]),
  );

/**
 * 不理会关闭的旧页面：自己收发 WebSocket 的帧，收到关闭也不走，照样收、照样发。浏览器自己会停手，所以只看浏览器那边
 * 分不出是服务器真断开了，还是只是浏览器不再收发。
 */
type Stubborn = {
  /** 收到几条内容；`late` 是收到关闭以后又来的。 */
  heard: number;
  late: number;
  closed?: { at: number; code: number };
  /** 服务器那头什么时候把连接断掉。 */
  endedAt?: number;
  say: (text: string) => void;
  drop: () => void;
};
async function holdOn(open: Browser, path: string): Promise<Stubborn> {
  const { hostname, port, host: name } = new URL(SITE);
  const socket = connect(Number(port), hostname);
  const frame = (kind: number, body: Buffer) => {
    const mask = randomBytes(4);
    const size =
      body.length < 126
        ? [0x80 | body.length]
        : [0x80 | 126, body.length >> 8, body.length & 0xff];
    const masked = body.map((byte, at) => byte ^ (mask[at % 4] as number));
    if (!socket.destroyed)
      socket.write(
        Buffer.concat([Buffer.from([0x80 | kind, ...size]), mask, masked]),
      );
  };
  const held: Stubborn = {
    heard: 0,
    late: 0,
    say: (text) => frame(1, Buffer.from(text)),
    drop: () => socket.destroy(),
  };
  let rest = Buffer.alloc(0);
  let answered = "";
  const ended = () => {
    held.endedAt ??= Date.now();
  };
  socket.on("end", ended).on("close", ended).on("error", ended);
  socket.on("data", (more) => {
    rest = Buffer.concat([rest, more as Buffer]);
    if (!answered) {
      const at = rest.indexOf("\r\n\r\n");
      if (at < 0) return;
      answered = rest.subarray(0, at).toString().split("\r\n")[0] as string;
      rest = rest.subarray(at + 4);
    }
    for (;;) {
      const [first = 0, second = 0] = rest;
      const long = (second & 127) === 126 ? 2 : (second & 127) === 127 ? 8 : 0;
      if (rest.length < 2 + long) return;
      const size =
        long === 2
          ? rest.readUInt16BE(2)
          : long === 8
            ? Number(rest.readBigUInt64BE(2))
            : second & 127;
      if (rest.length < 2 + long + size) return;
      const body = rest.subarray(2 + long, 2 + long + size);
      rest = rest.subarray(2 + long + size);
      const kind = first & 15;
      if (kind === 8)
        held.closed ??= {
          at: Date.now(),
          code: size >= 2 ? body.readUInt16BE(0) : 1005,
        };
      else if (kind === 9) frame(10, Buffer.from(body));
      else if (kind <= 2) {
        held.heard += 1;
        if (held.closed) held.late += 1;
      }
    }
  });
  socket.write(
    [
      `GET ${path} HTTP/1.1`,
      `Host: ${name}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
      "Sec-WebSocket-Version: 13",
      `Cookie: ${open.cookie()}`,
      `Origin: ${SITE}`,
      "\r\n",
    ].join("\r\n"),
  );
  await until(
    "旧页面连上",
    30,
    async () => answered,
    (line) => line.includes(" 101 "),
  );
  return held;
}

/** 整账号停用时，停用前打开的消息、屏幕和终端一分钟内断开；恢复以后凭旧登录连不回来。 */
async function openPages() {
  // 要有一台员工电脑，才有屏幕和终端。
  settings.TENANT_RUNTIME = "cloud";
  settings.AGENT_COMPUTER_URL = standInUrl;
  settings.COMPUTER_TOKEN = computerToken;
  await boot("新");
  const admin = await signUp("admin");
  host.grantAdmin(admin.email);
  await byEmail(admin);
  const suspend = (id: string) =>
    admin.open(`/api/platform/tenants/${id}/suspend`, {});
  const restore = (id: string) =>
    admin.open(`/api/platform/tenants/${id}/restore`, {});
  const access = (id: string, revoked: boolean) =>
    admin.open(`/api/admin/people/${id}/access`, { revoked });

  const stays = await signUp("stays");
  const byOperator = await signUp("suspended");
  const byPeople = await signUp("removed");
  const quick = await signUp("quick");
  const account = newAccount("closed");
  const accountOpen = await byAccount(account);
  await accountOpen("/api/me/onboarding", { completed: true });
  const phone = {
    email: "",
    id: (await who(accountOpen)) ?? "",
    open: accountOpen,
  };
  const gone = [
    { how: "运营后台停用", person: byOperator },
    { how: "成员页移除", person: byPeople },
    { how: "停用后马上恢复", person: quick },
    { how: "只有熊宝账号的人，账号停用", person: phone },
  ];
  const pages = await Promise.all(
    gone.map(({ person }) => watch(person.open, `avatar-${person.id}`)),
  );
  const kept = await watch(stays.open, `avatar-${stays.id}`);
  // 每人再开三条不理会关闭的，看断开以后服务器还理不理。
  const held = await Promise.all(
    gone.map(async ({ person }) =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(LIVE).map(async ([name, path]) => [
            name,
            await holdOn(
              person.open,
              path(encodeURIComponent(`avatar-${person.id}`)),
            ),
          ]),
        ),
      ),
    ),
  );
  const sayOnOld = (when: string) => {
    for (const [at, { how }] of gone.entries()) {
      for (const [name, one] of Object.entries(held[at] ?? {}))
        (one as Stubborn).say(`${when} ${how} ${name}`);
      for (const [name, one] of Object.entries((pages[at] as Live).sockets))
        if (one.readyState === WebSocket.OPEN)
          one.send(`${when} ${how} ${name}`);
    }
  };
  sayOnOld("停用前");
  same(
    "停用前都连着",
    [...pages, kept].map(isOpen),
    [...pages, kept].map(() => OPEN),
  );
  same(
    "屏幕和终端都有画面过来",
    [...pages, kept].every(
      ({ heard }) => (heard.屏幕 ?? 0) > 0 && (heard.终端 ?? 0) > 0,
    ),
    true,
  );

  await until(
    "停用前发的都到了员工电脑",
    10,
    async () => typed.filter((said) => said.startsWith("停用前 ")).length,
    (arrived) => arrived >= gone.length * 4,
  ).catch(() => {});
  same(
    "停用前，屏幕和终端上发的都到得了员工电脑",
    [...new Set(typed.filter((said) => said.startsWith("停用前 ")))].sort(),
    gone
      .flatMap(({ how }) => [`停用前 ${how} 屏幕`, `停用前 ${how} 终端`])
      .sort(),
  );

  const from = Date.now();
  account.disabled = true;
  same(
    "都停用了",
    [
      (await suspend(byOperator.id)).status,
      (await access(byPeople.id, true)).status,
      (await suspend(quick.id)).status,
      (await restore(quick.id)).status,
      await notice(account),
    ],
    [200, 200, 200, 200, "closed"],
  );
  await until(
    "停用前打开的都断开",
    90,
    async () => pages.flatMap((page) => Object.values(isOpen(page))),
    (states) => !states.includes(true),
  ).catch(() => {});
  same(
    "停用前打开的都断开了",
    Object.fromEntries(
      gone.map(({ how }, at) => [how, isOpen(pages[at] as Live)]),
    ),
    Object.fromEntries(gone.map(({ how }) => [how, SHUT])),
  );
  // 已经在关的，等它的关闭事件；多久算断开仍看上面记的时刻，不因为等就放宽。
  await until(
    "关闭事件都到了",
    10,
    async () => pages.map(({ closed }) => Object.keys(closed).length),
    (counts) => counts.every((count) => count === 3),
  ).catch(() => {});
  const after = (at?: number) =>
    at === undefined ? "没有" : `${Math.round((at - from) / 100) / 10} 秒`;
  for (const [at, { how }] of gone.entries()) {
    const { downAt, closed, sockets } = pages[at] as Live;
    for (const name of Object.keys(LIVE)) {
      const one = held[at]?.[name] as Stubborn;
      say(
        `记录 - ${how}，${name}：不能用 ${after(downAt[name])}，关闭事件 ${after(closed[name]?.at)}（码 ${closed[name]?.code ?? "没有"}，状态 ${sockets[name as "消息"].readyState}）；不理会关闭的那条：收到关闭 ${after(one.closed?.at)}（码 ${one.closed?.code ?? "没有"}），服务器断开 ${after(one.endedAt)}，之后又收到 ${one.late} 条`,
      );
    }
    // 每 60 秒查一遍，一条条查，留 5 秒。
    const times = Object.values(downAt).map((when) => (when - from) / 1000);
    same(
      `${how}：一分钟内断开`,
      times.length === 3 && times.every((took) => took <= 65),
      true,
    );
    same(
      `${how}：三条都收到关闭事件，说的是登录没了`,
      Object.keys(LIVE).map((name) => closed[name]?.code),
      [4401, 4401, 4401],
    );
  }
  // 不理会关闭的：再发、再等，服务器一条也不收，一条也不给。
  const left = from + 65_000 - Date.now();
  if (left > 0) await Bun.sleep(left);
  const count = () =>
    held.map((each) =>
      Object.values(each).map((one) => (one as Stubborn).heard),
    );
  const before = count();
  sayOnOld("断开后");
  await Bun.sleep(5000);
  same("断开以后，旧页面不肯走也再收不到", count(), before);
  same(
    "断开以后，旧页面再发的，员工电脑一条也没收到",
    typed.filter((said) => said.startsWith("断开后 ")),
    [],
  );
  same(
    "断开以后，服务器那头也断了",
    held.map((each) =>
      Object.values(each).every(
        (one) => (one as Stubborn).endedAt !== undefined,
      ),
    ),
    gone.map(() => true),
  );
  const heard = { ...kept.heard };
  const channelId = must(
    await stays.open("/api/channels", { agentIds: [`avatar-${stays.id}`] }),
    "开对话",
    201,
  ).channel.id;
  await stays.open(`/api/channels/${channelId}/busy`, { busy: true });
  await Bun.sleep(3000);
  same("没停用的人不受影响", isOpen(kept), OPEN);
  same(
    "没停用的人，三条都还收得到",
    Object.keys(OPEN).filter(
      (name) => (kept.heard[name] ?? 0) <= (heard[name] ?? 0),
    ),
    [],
  );
  same("员工电脑那头只剩没停用的人的两条", inward.size, 2);

  const again = async () => {
    const answers: Json = {};
    for (const { how, person } of gone) {
      const page = await watch(person.open, `avatar-${person.id}`);
      answers[how] = isOpen(page);
      for (const socket of Object.values(page.sockets)) socket.close();
    }
    return answers;
  };
  const allShut = Object.fromEntries(gone.map(({ how }) => [how, SHUT]));
  same("停着的时候，页面自己重连，都连不上", await again(), allShut);
  account.disabled = false;
  same(
    "都恢复了",
    [
      (await restore(byOperator.id)).status,
      (await access(byPeople.id, false)).status,
      await notice(account),
    ],
    [200, 200, "active"],
  );
  same("恢复以后，凭停用前的登录还是连不上", await again(), allShut);
  same(
    "恢复以后，停用前的登录也没有活过来",
    await Promise.all(gone.map(({ person }) => who(person.open))),
    gone.map(() => undefined),
  );
  for (const { person } of gone)
    if (person === phone) phone.open = await byAccount(account);
    else await byEmail(person);
  const back = await Promise.all(
    gone.map(({ person }) => watch(person.open, `avatar-${person.id}`)),
  );
  same(
    "本人重新登录以后，三样都打得开",
    back.map(isOpen),
    back.map(() => OPEN),
  );
  // 本人回来以后新出的消息，新页面收得到，停用前的旧页面收不到。
  const old = {
    pages: pages.map((page) => ({ ...page.heard })),
    held: count(),
  };
  const news = back.map((page) => page.heard.消息 ?? 0);
  for (const { person } of gone) {
    const talk = must(
      await person.open("/api/channels", { agentIds: [`avatar-${person.id}`] }),
      "开对话",
      201,
    ).channel.id;
    await person.open(`/api/channels/${talk}/busy`, { busy: true });
  }
  await Bun.sleep(3000);
  same(
    "本人回来以后，新页面收得到新消息",
    back.map((page, at) => (page.heard.消息 ?? 0) > (news[at] ?? 0)),
    back.map(() => true),
  );
  same(
    "本人回来以后，停用前的旧页面还是什么都收不到",
    { pages: pages.map((page) => ({ ...page.heard })), held: count() },
    old,
  );
  for (const each of held)
    for (const one of Object.values(each)) (one as Stubborn).drop();
  for (const { sockets } of [...back, kept])
    for (const socket of Object.values(sockets)) socket.close();
}

async function rehearse() {
  say("# 一、旧版：老用户安排的活，流程停在等他回答");
  await boot("旧");
  const zhang = await signUp("zhang");
  const wang = await signUp("wang");
  const old = await arrange("旧版安排", zhang.open, zhang.id);
  const oldLedger = ledger();

  say("# 二、升级到组合版，绑定，三种登录各安排一份");
  await boot("新");
  const added = ledger() - oldLedger;
  say(`记录 - 多了 ${added} 条迁移`);
  same("旧版安排的都还开着", standings([old]), expected([old], []));
  // 旧版时就登录着，升级后没退出过。
  const neverLeft = zhang.open;
  same(
    "旧版停下来问的，升级后回答，接着做完",
    await answer(await byEmail(zhang), old.parked[0]),
    "done",
  );
  const main = newAccount("zhang");
  const other = newAccount("wang");
  zhang.open = neverLeft;
  await bind(zhang, main);
  // 绑定以前他不可能用熊宝账号登录过，这次登录就是邮箱的。
  const sameSignIn = await routineOnly(
    "没退出过，绑定后安排",
    neverLeft,
    zhang.id,
  );
  same(
    "旧版时就登录着、没退出过的，绑定后安排的也认得出是邮箱",
    sourceOf(sameSignIn),
    "own",
  );
  await byEmail(wang);
  await bind(wang, other);
  const mail = await arrange("邮箱安排", await byEmail(zhang), zhang.id);
  const zhangAccountOpen = await byAccount(main);
  const account = await arrange("熊宝安排", zhangAccountOpen, zhang.id);
  const wangs = await arrange("王的熊宝安排", await byAccount(other), wang.id);
  const solo = newAccount("solo");
  const soloOpen = await byAccount(solo);
  await soloOpen("/api/me/onboarding", { completed: true });
  const alone = await arrange(
    "只有熊宝账号的人",
    soloOpen,
    (await who(soloOpen)) ?? "",
  );
  const cards = {
    邮箱: await putCard("邮箱放的卡", zhang.open),
    熊宝: await putCard("熊宝放的卡", zhangAccountOpen),
  };
  same("新的都记了来源", [mail, account, wangs, alone].map(sources), [
    "own|own|own|own",
    "xiongbao|xiongbao|xiongbao|xiongbao",
    "xiongbao|xiongbao|xiongbao|xiongbao",
    "xiongbao|xiongbao|xiongbao|xiongbao",
  ]);
  const first = [old, mail, account, wangs, alone];
  await allDue("都到点，都跑一次", first, first);

  say("# 三、退回旧版，不动数据库");
  await boot("旧");
  same("都还开着", standings(first), expected(first, []));
  await allDue("旧版接着跑，每样一次，不重复", first, first);
  same(
    "组合版停下来问的，退回后回答，接着做完",
    await answer(await byEmail(zhang), mail.parked[0]),
    "done",
  );
  const gap = await arrange("退回期间安排", zhang.open, zhang.id);

  say("# 四、再升级，备份");
  await boot("新");
  const all = [...first, gap];
  same("迁移没有重跑", ledger() - oldLedger, added);
  same("都还开着", standings(all), expected(all, []));
  await settled("没有到点的，再升级不会补跑", all, []);
  same(
    "退回期间停下来问的，再升级后回答，接着做完",
    await answer(await byEmail(zhang), gap.parked[0]),
    "done",
  );
  const rightsBefore = rights();
  host.backup();
  await healthy("备份以后接着跑");
  const ranAtBackup = all.map(({ ran }) => ran);

  say("# 五、断开熊宝账号");
  main.disabled = true;
  solo.disabled = true;
  same(
    "通知到了",
    [await notice(main), await notice(solo)],
    ["closed", "closed"],
  );
  // 旧版安排的没有邮箱登录为证，按定好的规矩也暂停。
  const kept = [mail, wangs];
  const paused = [old, account, gap];
  const people = [...kept, ...paused];
  await until(
    "停好",
    60,
    async () => paused.map(standing),
    (got) => got.every((each) => each === OFF),
  ).catch(() => {});
  same(
    "能证明是邮箱安排的照旧，别的暂停",
    standings(people),
    expected(people, paused),
  );
  same(
    "旧版时就登录着、没退出过的，绑定后安排的照旧",
    platform(`SELECT enabled FROM routines WHERE id = '${sameSignIn}';`),
    "t",
  );
  say(`记录 - 整账号停用的人，三样活的开关：${standing(alone)}`);
  same(
    "断开前用熊宝账号登录着的都退出了",
    [await who(zhangAccountOpen), await who(soloOpen)],
    [undefined, undefined],
  );
  await allDue("都到点：只有没停的跑，整账号停用的一样都不跑", all, kept);
  await byEmail(zhang);
  same(
    "暂停的都列给本人，写明原因；没停的不列",
    await pausedList(zhang.open, [old, account, gap, mail]),
    {
      [old.label]: REASON_UNKNOWN,
      [account.label]: REASON_ACCOUNT,
      [gap.label]: REASON_UNKNOWN,
      [mail.label]: "没列|没列|没列",
    },
  );
  const heldCards = async () =>
    ((await zhang.open(`${API}/paused-work`)).json?.items ?? [])
      .filter(({ kind }: Json) => kind === "board_card")
      .map(({ id, reason }: Json) => `${id} ${reason}`);
  same("看板上没人领的卡：熊宝放的停下，邮箱放的不停", await heldCards(), [
    `${cards.熊宝} xiongbao`,
  ]);
  same(
    "停着等回答的，本人用邮箱登录回答：邮箱安排的",
    await answer(zhang.open, mail.parked[1]),
    "done",
  );
  same(
    "停着等回答的，本人用邮箱登录复核：旧版留下的",
    await answer(zhang.open, old.parked[1]),
    "done",
  );
  same(
    "停着等回答的，本人用邮箱登录复核：熊宝安排的",
    await answer(zhang.open, account.parked[0]),
    "done",
  );
  same(
    "停着等回答的，本人用邮箱登录复核：看不出来源的",
    await answer(zhang.open, gap.parked[1]),
    "done",
  );

  say("# 六、断开以后退回旧版，这期间王的熊宝账号也停用了");
  await boot("旧");
  same("停着的还停着", standings(people), expected(people, paused));
  await allDue("旧版只跑没停的", all, kept);
  other.disabled = true;
  const later = await arrange("断开后退回安排", await byEmail(zhang), zhang.id);
  const zhangOld = zhang.open;
  /*
   * 给卡上的岗位安排一位开着心跳的员工，再放一张新卡：旧版当场叫他来领，一次最多两张，先放的先领。停着的那张比新卡放得早，
   * 旧版要是还认得它，领走的就是它。
   */
  const claimer = `avatar-${zhang.id}`;
  platform(
    `UPDATE agent_profiles SET title = '${CARD_ROLE}' WHERE agent_id = '${claimer}';`,
  );
  must(
    await zhang.open(
      `/api/agents/${claimer}/heartbeat`,
      { enabled: true, intervalMinutes: 60, checklist: "看看有没有要做的" },
      "PUT",
    ),
    "开心跳",
    200,
  );
  const lateCard = await putCard("退回期间放的卡", zhang.open);
  await until(
    "旧版的员工领卡",
    60,
    async () => cardState(lateCard),
    (state) => state === "claimed|1",
  ).catch(() => {});
  same(
    "旧版的员工来领卡：没停的领走，停着的领不走",
    [cards.邮箱, cards.熊宝, lateCard].map(cardState),
    ["claimed|1", "paused|0", "claimed|1"],
  );
  same(
    "停着的卡在，旧版的看板照常打开",
    (await zhang.open("/api/board-cards")).status,
    200,
  );

  say("# 七、再升级");
  const upAt = Date.now();
  await boot("新");
  same("停着的还停着", standings(paused), expected(paused, paused));
  hurryPatrol();
  await until(
    "王的停用由巡查发现",
    360,
    async () => standing(wangs),
    (state) => state === OFF,
  ).catch(() => {});
  say(
    `记录 - 从再升级到王的任务停好：${Math.round((Date.now() - upAt) / 1000)} 秒`,
  );
  same("王的熊宝安排停了", standing(wangs), OFF);
  say(`记录 - 断开以后、退回期间安排的，三样活的开关：${standing(later)}`);
  await allDue("都到点：只有能证明是邮箱安排的跑", [...all, later], [mail]);
  same("到过一次点，退回期间安排的也停下了", standing(later), OFF);
  const listed = await pausedList(zhang.open, [old, account, gap, later]);
  same(
    "退回期间安排的也列给本人，写明原因",
    listed[later.label]?.replaceAll("（还开着）", ""),
    REASON_UNKNOWN,
  );
  same(
    "先前停的还列着，原因没变",
    { ...listed, [later.label]: "" },
    {
      [old.label]: REASON_UNKNOWN,
      [account.label]: REASON_ACCOUNT,
      [gap.label]: REASON_UNKNOWN,
      [later.label]: "",
    },
  );
  same(
    "退回期间的登录看不出是哪种：还登录着，但不能恢复，请他重新登录",
    [await who(zhangOld), await review(zhangOld, account)],
    [zhang.id, [403, 403, 403]],
  );

  same("停着的卡还列给本人", await heldCards(), [`${cards.熊宝} xiongbao`]);

  say("# 八、本人用邮箱登录复核后恢复");
  await byEmail(zhang);
  const cardResumed = await zhang.open(`${API}/paused-work/resume`, {
    kind: "board_card",
    id: cards.熊宝,
  });
  same(
    "停下的卡，本人用邮箱登录复核后恢复，等人来领",
    [cardResumed.status, await heldCards(), cardState(cards.熊宝)],
    [200, [], "open|0"],
  );
  const reviewed = [old, account, later];
  for (const each of reviewed)
    same(
      `恢复：${each.label}`,
      await review(zhang.open, each),
      [200, 200, 200],
    );
  same(
    "再点一次：已经不在列表里",
    await review(zhang.open, account),
    [404, 404, 404],
  );
  same(
    "都开着了，来源记成邮箱，没恢复的还停着",
    [
      standings([...reviewed, gap]),
      reviewed.map((each) => sources(each).split("|").slice(0, 3).join("|")),
    ],
    [
      expected([...reviewed, gap], [gap]),
      ["own|own|own", "own|own|own", "own|own|own"],
    ],
  );
  await settled("停着时错过的不补跑", [...reviewed, gap], []);
  await allDue(
    "下次到点照常跑，没恢复的不跑",
    [mail, ...reviewed, gap],
    [mail, ...reviewed],
  );
  solo.disabled = false;
  same("只有熊宝账号的人恢复了", await notice(solo), "active");
  same("他停用前的登录不会自己复活", await who(soloOpen), undefined);
  say(`记录 - 他恢复以后，还没动手，三样活的开关：${standing(alone)}`);
  same(
    "他重新登录，自己打开",
    [await reopen(await byAccount(solo), alone), standing(alone)],
    [[200, 200, 200], ON],
  );
  await settled("他错过的也不补跑", [alone], []);

  say("# 九、旧账号注销满期，换绑另一个熊宝账号");
  const next = newAccount("zhang-next");
  const startLink = async () => {
    const said = await zhang.open(`${API}/link/start`, { password });
    return [said.status, said.json?.code];
  };
  same("还能恢复的，不让换绑", await startLink(), [409, "already_linked"]);
  main.expired = true;
  await bind(zhang, next);
  const mine = [mail, ...reviewed, gap];
  same(
    "换绑以后：没复核的还停着，邮箱安排的和复核过的照旧",
    standings(mine),
    expected(mine, [gap]),
  );
  same(
    "旧账号进不来，它以前的登录也没有复活",
    [await who(await byAccount(main)), await who(zhangAccountOpen)],
    [undefined, undefined],
  );
  const nextOpen = await byAccount(next);
  same("新账号进的是原来的工作区", await who(nextOpen), zhang.id);
  same(
    "新账号登录的不能替本人恢复",
    [await review(nextOpen, gap), standing(gap)],
    [[403, 403, 403], OFF],
  );
  same(
    "新账号登录的用普通开关也打不开",
    [
      (await reopen(nextOpen, gap)).filter((status) => status < 400),
      standing(gap),
    ],
    [[], OFF],
  );
  for (const [what, parked] of [
    ["熊宝安排的", account.parked[1]],
    ["断开后退回期间安排的", later.parked[0]],
  ] as const) {
    if (!parked) throw new Error("没有停着的流程");
    same(
      `停着等回答的，新账号登录的回答不算，还停着：${what}`,
      [(await answer(nextOpen, parked)).slice(0, 3), flowRun(parked)],
      ["403", "awaiting_action"],
    );
    same(
      `换绑以后，本人用邮箱登录回答，接着做完：${what}`,
      await answer(await byEmail(zhang), parked),
      "done",
    );
  }
  same(
    "换绑以后，本人用邮箱登录恢复剩下的",
    [await review(zhang.open, gap), standing(gap)],
    [[200, 200, 200], ON],
  );
  const renewed = await arrange("新账号安排", nextOpen, zhang.id);
  same(
    "旧账号的通知迟到了，不影响",
    [await notice(main), standings([...mine, renewed])],
    ["unknown", expected([...mine, renewed], [])],
  );
  next.disabled = true;
  same("新账号也断开", await notice(next), "closed");
  await until(
    "新账号安排的停好",
    60,
    async () => standing(renewed),
    (state) => state === OFF,
  ).catch(() => {});
  same(
    "只停新账号安排的，复核过的不再停",
    standings([...mine, renewed]),
    expected([...mine, renewed], [renewed]),
  );
  same("新账号的登录退出了", await who(nextOpen), undefined);
  await allDue("换绑又断开以后，都到点", [...mine, renewed], mine);

  say("# 十、用断开以前的备份恢复，AIGC 那边张和王仍是停用");
  const restoredAt = Date.now();
  await host.restore();
  roomy();
  for (const [at, each] of all.entries()) each.ran = ranAtBackup[at] ?? 0;
  same("谁有什么权限，和备份前一样", rights(), rightsBefore);
  same("迁移一条不少", ledger() - oldLedger, added);
  hurryPatrol();
  await until(
    "巡查把备份里还开着的停掉",
    360,
    async () => [...paused, wangs].map(standing),
    (got) => got.every((state) => state === OFF),
  ).catch(() => {});
  say(
    `记录 - 从开始恢复到停好：${Math.round((Date.now() - restoredAt) / 1000)} 秒`,
  );
  same(
    "恢复以后，断开的又停了，邮箱安排的还开着",
    standings(people),
    expected(people, [...paused, wangs]),
  );
  same(
    "备份里熊宝账号的登录，巡查以后也退出了",
    await who(zhangAccountOpen),
    undefined,
  );
  await allDue("都到点：只有邮箱安排的跑", people, [mail]);
  same(
    "备份里停着等回答的，恢复后回答，接着做完",
    await answer(await byEmail(zhang), mail.parked[1]),
    "done",
  );

  say("# 十一、再退回，照说明先清空来源，再升级");
  await boot("旧");
  host.sql(documented("clear-origins"));
  await boot("新");
  same("来源都清空了", sources(mail), "空|空|空|空");
  await allDue("都到点：没有登录为证的，一个都不跑", [mail], []);
  same("停下了", standing(mail), OFF);
  await byEmail(zhang);
  same("列给本人，写明原因", await pausedList(zhang.open, [mail]), {
    [mail.label]: REASON_UNKNOWN,
  });
  same(
    "本人用邮箱登录恢复",
    [await review(zhang.open, mail), standing(mail), sources(mail)],
    [[200, 200, 200], ON, "own|own|own|空"],
  );
  await allDue("恢复以后照常跑", [mail], [mail]);

  say("# 十二、连迁移一起撤，再升级");
  await undoAndBack(oldLedger);

  say("# 十三、整账号停用：停用前打开的消息、员工屏幕和终端");
  await openPages();
}

await perform(async () => {
  // 这里演练的是任务的来源，不是邀请：升级后照样让人自己进来。
  settings.SIGNUP_MODE = "open";
  // 只调最后两段时用，GitHub 上不设。
  if (process.env.COMBO_ONLY === "pages") await openPages();
  else if (process.env.COMBO_ONLY === "undo") {
    await boot("旧");
    const oldLedger = ledger();
    await boot("新");
    await undoAndBack(oldLedger);
  } else await rehearse();
});
