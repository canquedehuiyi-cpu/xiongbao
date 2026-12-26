/**
 * 不开放注册、停用后恢复、旧凭据、管理员、邀请和同意页（#163、#169、#170、公司目录的修复）合在一起，从 0.2.28 升级、
 * 退回、再升级、从备份恢复走一遍。只给组合验证分支用，不合并。
 *
 *   bun scripts/ci/closed-rehearsal.ts <旧版> <新版> <证据目录>
 *
 * 两种跑法和 combo-rehearsal.ts 一样。每条检查写的都是定好的规矩，没做到的就是 FAIL，不为已知问题放宽；只是要让人知道的
 * 写成「记录」。
 */
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentModelTokens } from "../../server/src/agents/model-proxy/token";
import { validCreditCode } from "../../shared/legal-materials";
import {
  type Account,
  type Browser,
  begin,
  bind,
  boot,
  browser,
  byAccount,
  byEmail,
  enter,
  fromSource,
  healthy,
  hex,
  host,
  type Json,
  mounts,
  must,
  newAccount,
  notice,
  type Person,
  password,
  perform,
  platform,
  routineOnly,
  SITE,
  same,
  say,
  settings,
  signUp,
  until,
  who,
  work,
} from "./combo-lib";

// ---- 几个入口 -----------------------------------------------------------------------------------------

const address = (name: string) => `${name}@example.test`;
const count = (from: string) =>
  Number(platform(`SELECT count(*) FROM ${from};`));
/** 会被「开户」写到的几张表现在各几行。 */
const books = () => ({
  人: count("users"),
  熊宝账号: count("xiongbao_account_links"),
  套餐: count("subscriptions"),
  登录方式: count("accounts"),
  会话: count("sessions"),
});
const register = (
  name: string,
  more: Record<string, unknown> = {},
  open: Browser = browser(),
) =>
  open("/api/auth/sign-up/email", {
    name,
    email: address(name),
    password,
    ...more,
  });
const signIn = async (email: string) => {
  const open = browser();
  await open("/api/auth/sign-in/email", { email, password });
  return { open, id: await who(open) };
};
/** 用熊宝账号登录后是谁；进不来就是 undefined。 */
const accountSignIn = async (account: Account) => {
  const open = browser();
  const answer = await enter(open, account, await begin(open));
  return { open, id: await who(open), to: answer.to, status: answer.status };
};
async function phone(
  account: Account,
  name: string,
  args: Record<string, unknown> = {},
) {
  const response = await fetch(`${SITE}/api/phone/mcp`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      authorization: `Bearer ${settings.PHONE_MCP_KEY}`,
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
  const said: string | undefined = json.result?.content?.[0]?.text;
  // 参数不对时答的是一句话，不是 JSON。
  if (said && !said.startsWith("{")) return { http: response.status, said };
  return { http: response.status, ...(said ? JSON.parse(said) : json) };
}
const phoneJob = () => ({
  requestId: randomUUID(),
  kind: "document",
  request: "写一句话",
});
const INVITATIONS = "/api/admin/people/invitations";
/** 邀请链接里的邮箱和随机码。 */
const inLink = (link: string) => {
  const url = new URL(link);
  return {
    email: url.searchParams.get("invited") ?? "",
    invitation: new URLSearchParams(url.hash.slice(1)).get("invitation") ?? "",
  };
};
async function invite(admin: Browser, name: string) {
  const made = must(
    await admin(INVITATIONS, { email: address(name) }),
    `邀请 ${name}`,
    201,
  );
  return { id: made.invitation.id as string, ...inLink(made.link) };
}
async function invited(admin: Browser, name: string): Promise<Person> {
  const { invitation } = await invite(admin, name);
  const open = browser();
  const made = must(
    await register(name, { invitation }, open),
    `${name} 用邀请注册`,
    200,
  );
  await open("/api/me/onboarding", { completed: true });
  return { email: address(name), id: made.user.id, open };
}
const roleOf = async (open: Browser) =>
  (await open(INVITATIONS)).status === 200 ? "管理员" : "普通";

// ---- 公司目录 -----------------------------------------------------------------------------------------

const directoryKey = hex();
async function directory(method: string, path: string, body?: unknown) {
  const response = await fetch(`${SITE}/api/auth/scim/v2${path}`, {
    method,
    signal: AbortSignal.timeout(30_000),
    headers: {
      authorization: `Bearer ${directoryKey}`,
      "content-type": "application/scim+json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json: Json = await response.json().catch(() => null);
  return { status: response.status, json };
}
const change = (id: string, ...Operations: Record<string, unknown>[]) =>
  directory("PATCH", `/Users/${id}`, {
    schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
    Operations: Operations.map((one) => ({ op: "replace", ...one })),
  });
/** 目录里建一个人。他平时从公司的单点登录进来；这里没有，借给他一个密码。 */
async function fromDirectory(name: string, lender: Person) {
  const made = await directory("POST", "/Users", {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    userName: address(name),
    externalId: name,
    name: { givenName: name, familyName: "目录" },
    emails: [{ value: address(name), primary: true, type: "work" }],
    active: true,
  });
  if (made.status !== 201)
    throw new Error(`目录建人：${made.status} ${JSON.stringify(made.json)}`);
  const id = platform(`SELECT id FROM users WHERE email = '${address(name)}';`);
  platform(
    `INSERT INTO accounts (id, account_id, provider_id, user_id, password, issuer)
     SELECT '${randomUUID()}', '${id}', 'credential', '${id}', password, issuer FROM accounts WHERE user_id = '${lender.id}' AND provider_id = 'credential';`,
  );
  const person: Person = { email: address(name), id, open: browser() };
  const tried = await person.open("/api/auth/sign-in/email", {
    email: person.email,
    password,
  });
  if (tried.status !== 200)
    throw new Error(`目录的人登录不了：${JSON.stringify(tried.json)}`);
  await person.open("/api/me/onboarding", { completed: true });
  return { person, scim: made.json.id as string };
}

// ---- 停用以前发出去的东西 ------------------------------------------------------------------------------

const post = async (
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  const response = await fetch(SITE + path, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: { origin: SITE, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const json: Json = await response.json().catch(() => null);
  return { status: response.status, json };
};
const verifier = "a".repeat(43);
const desktopCode = async (open: Browser): Promise<string> => {
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const answer = await open(
    `/api/auth/electron/transfer-user?client_id=xiongbao-desktop&state=rehearsal&code_challenge=${challenge}`,
    {},
  );
  return must(answer, "桌面端一次性登录码", 200).electron_authorization_code;
};
const useDesktopCode = async (token: string) =>
  (
    await post("/api/auth/electron/token", {
      token,
      state: "rehearsal",
      code_verifier: verifier,
    })
  ).status === 200;
const pairCode = async (open: Browser): Promise<string> =>
  must(await open("/api/devices/pair", {}), "配对码", 201).code;
const pair = async (code: string) => {
  const answer = await post("/api/runner/register", {
    code,
    deviceId: `pc-${randomUUID()}`,
    name: "演练电脑",
    // #181 起，没说自己会把各账号分开放的设备端一律不让配对；旧服务端不看这一项。
    keepsAccountsApart: true,
  });
  return answer.status === 201 ? (answer.json.token as string) : undefined;
};
const beats = async (token: string) =>
  (
    await post(
      "/api/runner/heartbeat",
      {},
      { authorization: `Bearer ${token}` },
    )
  ).status === 200;
/** 外部员工的模型通行证。平时员工开工时由服务端发到他的电脑上；这里用同一把密钥、同一段程序签。 */
const passes = createAgentModelTokens({
  encryptionKey: settings.KEY_ENCRYPTION_KEY as string,
});
const passFor = (owner: string) => {
  const agentId = `external-${owner}`;
  platform(`
    INSERT INTO agents (tenant_id, id, name, type, configuration)
    VALUES ('${owner}', '${agentId}', '外部员工', 'device_acp', '{"deviceId":"none","harness":"codex","workdirRef":"none","permissions":{}}')
    ON CONFLICT DO NOTHING;
    INSERT INTO agent_profiles (tenant_id, agent_id, owner_user_id, title, role_description, avatar_seed, visibility)
    VALUES ('${owner}', '${agentId}', '${owner}', '外部员工', '演练', 'x', 'private')
    ON CONFLICT DO NOTHING;`);
  return passes.issue({ tenantId: owner, agentId, threadId: "rehearsal" })
    .token;
};
const passOpens = async (token: string) =>
  (
    await fetch(`${SITE}/api/agent-model/v1/models`, {
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${token}` },
    })
  ).status === 200;

type Held = {
  open: Browser;
  id: string;
  codes: string[];
  pairs: string[];
  computer: string;
  pass: string;
};
/** 趁还没停用，把各样都拿一份在手里。一次性的拿两份：停用期间试一份，恢复以后试一份。 */
async function hold(person: Person): Promise<Held> {
  const { open, id } = person;
  const computer = await pair(await pairCode(open));
  if (!computer) throw new Error(`${person.email} 配对不了电脑`);
  return {
    open,
    id,
    codes: [await desktopCode(open), await desktopCode(open)],
    pairs: [await pairCode(open), await pairCode(open)],
    computer,
    pass: passFor(id),
  };
}
type Works = {
  登录: boolean;
  桌面登录码: boolean;
  配对码: boolean;
  配对过的电脑: boolean;
  模型通行证: boolean;
};
async function tryAll(held: Held): Promise<Works> {
  const code = held.codes.shift();
  const pairing = held.pairs.shift();
  return {
    登录: (await who(held.open)) === held.id,
    桌面登录码: code !== undefined && (await useDesktopCode(code)),
    配对码: pairing !== undefined && (await pair(pairing)) !== undefined,
    配对过的电脑: await beats(held.computer),
    模型通行证: await passOpens(held.pass),
  };
}
const NOTHING: Works = {
  登录: false,
  桌面登录码: false,
  配对码: false,
  配对过的电脑: false,
  模型通行证: false,
};
const EVERYTHING: Works = {
  登录: true,
  桌面登录码: true,
  配对码: true,
  配对过的电脑: true,
  模型通行证: true,
};

/** 这几个人的员工，心跳开着没有。 */
const beating = (ids: string[]) =>
  ids.map(
    (id) =>
      platform(
        `SELECT configuration #>> '{heartbeat,enabled}' FROM agents WHERE id = 'avatar-${id}';`,
      ) === "true",
  );

// ---- 协议 ---------------------------------------------------------------------------------------------

/**
 * 演练用的协议，全是编的，写明了是测试；只放在临时目录里挂给演练的服务器，不进仓库的 `legal/`，也不进镜像。
 */
function publishLegal(version: string, changed = "") {
  const from = "examples/xiongbao";
  const to = join(work, "package");
  cpSync(from, to, { recursive: true });
  mkdirSync(join(to, "legal"), { recursive: true });
  const name = "测试用虚构主体有限公司";
  const mail = "privacy@fictional-operator.cn";
  const body = "9900000099TEQTAAA";
  const code = [..."0123456789ABCDEFGHJKLMNPQRTUWXY"]
    .map((last) => body + last)
    .find(validCreditCode);
  writeFileSync(
    join(to, "legal", "legal.yaml"),
    `version: "${version}"
effective_date: "2026-01-01"
operator:
  name: "${name}"
  credit_code: "${code}"
  address: "测试市测试区测试路 1 号"
  contact_email: "${mail}"
  contact_phone: ""
icp_number: "京ICP备20998877号-1"
police_number: ""
`,
  );
  for (const [file, about] of [
    ["privacy.md", "隐私政策"],
    ["terms.md", "用户协议"],
  ] as const)
    writeFileSync(
      join(to, "legal", file),
      `# ${about}\n\n${name}按本文提供服务，联系邮箱 ${mail}，也可以在设置里注销账号。\n\n${"这一段只是为了演练而写的句子，不是真的协议。".repeat(40)}${changed}`,
    );
  if (fromSource) settings.TENANT_PACKAGE_DIR = to;
  else mounts.splice(0, mounts.length, `${to}:/app/examples/xiongbao:ro`);
}

// ---- 走一遍 -------------------------------------------------------------------------------------------

async function rehearse() {
  settings.SCIM_BEARER_TOKEN = directoryKey;
  settings.BOT_MODEL = "fake-model";

  say("# 一、旧版：一位管理员、两位普通老用户");
  await boot("旧");
  const boss = await signUp("boss");
  host.grantAdmin(boss.email);
  await byEmail(boss);
  const li = await signUp("li");
  const xu = await signUp("xu");
  const stillIn = xu.open;

  say("# 二、先开着注册用过一阵：有一位只有熊宝账号的人");
  settings.SIGNUP_MODE = "open";
  await boot("新");
  const solo = newAccount("solo");
  const soloOpen = await byAccount(solo);
  await soloOpen("/api/me/onboarding", { completed: true });
  const soloId = (await who(soloOpen)) ?? "";
  same("开着注册时，熊宝账号第一次登录就有工作区", soloId !== "", true);

  say("# 三、照默认升级：只许邀请");
  delete settings.SIGNUP_MODE;
  await boot("新");
  same("升级前的登录还在", await who(stillIn), xu.id);
  same("老用户照常用邮箱登录", (await signIn(li.email)).id, li.id);
  same(
    "来过的熊宝账号照常登录，还是原来的人",
    (await accountSignIn(solo)).id,
    soloId,
  );
  const liAccount = newAccount("li");
  await byEmail(li);
  await bind(li, liAccount);
  same(
    "老用户照常能绑熊宝账号，绑好用它登录进原来的工作区",
    (await accountSignIn(liAccount)).id,
    li.id,
  );

  const before = books();
  same(
    "没有邀请的人，直接调注册接口也不行",
    (await register("stranger")).status,
    403,
  );
  same("用已有账号的邮箱注册，答的一样", (await register("li")).status, 403);
  const stranger = newAccount("stranger");
  const refused = await accountSignIn(stranger);
  same("没有邀请的熊宝账号第一次来，没有登录进来", refused.id, undefined);
  same(
    "登录页说的是还没受邀请",
    (refused.to ?? "").endsWith("/sign?account=uninvited"),
    true,
  );
  const job = await phone(stranger, "createTask", phoneJob());
  same(
    "他在手机上也派不了任务",
    [job.taskId ?? null, job.http === 200 && !job.error],
    [null, false],
  );
  same(
    "手机得到的是还没受邀请，不是稍后再试",
    [job.http, job.code ?? job.error?.code ?? null],
    [403, "invitation_required"],
  );
  same("被拒绝的没有留下半个账号", books(), before);
  same(
    "被拒绝过，再来一次答的一样",
    (await accountSignIn(stranger)).to,
    refused.to,
  );

  say("# 四、邀请");
  same(
    "普通用户不能邀请",
    (await xu.open(INVITATIONS, { email: address("x") })).status,
    403,
  );
  const first = await invite(boss.open, "first");
  same(
    "别的邮箱拿着这条链接不行",
    (await register("other", { invitation: first.invitation })).status,
    403,
  );
  same("没带随机码不行", (await register("first")).status, 403);
  const guest = browser();
  const made = await register("first", { invitation: first.invitation }, guest);
  same(
    "本人用链接注册成功，是普通用户",
    [made.status, await roleOf(guest)],
    [200, "普通"],
  );
  same(
    "同一条链接不能再用",
    (await register("first", { invitation: first.invitation })).status !== 200,
    true,
  );
  const withdrawn = await invite(boss.open, "withdrawn");
  await boss.open(`${INVITATIONS}/${withdrawn.id}`, undefined, "DELETE");
  same(
    "撤回的不能用",
    (await register("withdrawn", { invitation: withdrawn.invitation })).status,
    403,
  );
  const late = await invite(boss.open, "late");
  host.sql(
    `UPDATE signup_invitations SET expires_at = now() - interval '1 minute' WHERE id = '${late.id}';`,
  );
  same(
    "过期的不能用",
    (await register("late", { invitation: late.invitation })).status,
    403,
  );
  const twice = await invite(boss.open, "twice");
  const both = await Promise.all(
    [0, 1, 2].map(() => register("twice", { invitation: twice.invitation })),
  );
  same(
    "同时用同一条链接，只成一个",
    [
      both.filter(({ status }) => status === 200).length,
      count(`users WHERE email = '${address("twice")}'`),
    ],
    [1, 1],
  );
  const unused = await invite(boss.open, "unused");

  /** 按熊宝账号的编号邀请：只认这个账号，拿着同一条链接的别人进不来。 */
  const byNumber = (accountId: string) => boss.open(INVITATIONS, { accountId });
  const newcomer = newAccount("newcomer");
  const asked = await byNumber(newcomer.id);
  same(
    "按熊宝账号编号邀请，管理员看得到对方的名字，链接里没有随机码",
    [
      asked.status,
      asked.json?.invitation?.account ?? null,
      new URL(asked.json?.link ?? SITE).pathname +
        new URL(asked.json?.link ?? SITE).hash,
    ],
    [201, { id: newcomer.id, name: "newcomer" }, "/sign"],
  );
  same(
    "没有这个账号、已经是成员的，都不能按编号邀请",
    [
      (await byNumber(randomUUID())).status,
      (await byNumber(solo.id)).status,
      (await byNumber(liAccount.id)).status,
    ],
    [404, 409, 409],
  );
  same(
    "别的熊宝账号还是进不来，手机上也一样",
    [
      (await accountSignIn(stranger)).id ?? null,
      (await phone(stranger, "createTask", phoneJob())).http,
    ],
    [null, 403],
  );
  const newcomerAddress = asked.json?.invitation?.email ?? "";
  same(
    "拿这个账号的专用地址去注册也不行",
    (
      await browser()("/api/auth/sign-up/email", {
        name: "x",
        email: newcomerAddress,
        password,
      })
    ).status,
    403,
  );
  const [arrived, again] = await Promise.all([
    accountSignIn(newcomer),
    accountSignIn(newcomer),
  ]);
  same(
    "本人的熊宝账号进来了，同时来两次也是同一个人，是普通用户",
    [
      typeof arrived.id,
      arrived.id === again.id,
      count(`users WHERE email = '${newcomerAddress}'`),
      await roleOf(arrived.open),
    ],
    ["string", true, 1, "普通"],
  );
  same(
    "进来以后手机上派得了任务",
    typeof (await phone(newcomer, "createTask", phoneJob())).taskId,
    "string",
  );
  const phoneFirst = newAccount("phonefirst");
  must(await byNumber(phoneFirst.id), "邀请只用手机的人", 201);
  same(
    "受邀请的人第一次就从手机上来，也行",
    typeof (await phone(phoneFirst, "createTask", phoneJob())).taskId,
    "string",
  );
  const turnedAway = newAccount("turnedaway");
  const undone = must(await byNumber(turnedAway.id), "邀请又撤回", 201);
  await boss.open(
    `${INVITATIONS}/${undone.invitation.id}`,
    undefined,
    "DELETE",
  );
  same(
    "撤回以后，这个熊宝账号进不来",
    (await accountSignIn(turnedAway)).id,
    undefined,
  );

  say("# 五、管理员");
  const printed = host.grantAdmin(address("chief"));
  const link = /"link":"([^"]+)"/.exec(printed)?.[1] ?? "";
  const chiefOpen = browser();
  const chiefMade = await register("chief", inLink(link || SITE), chiefOpen);
  same(
    "服务器命令给还没有账号的人一条管理员链接，注册后是管理员",
    [chiefMade.status, await roleOf(chiefOpen)],
    [200, "管理员"],
  );
  const chief: Person = {
    email: address("chief"),
    id: chiefMade.json?.user?.id,
    open: chiefOpen,
  };
  await chief.open("/api/me/onboarding", { completed: true });
  const suspend = (id: string) =>
    boss.open(`/api/platform/tenants/${id}/suspend`, {});
  const restore = (id: string) =>
    boss.open(`/api/platform/tenants/${id}/restore`, {});
  const access = (id: string, revoked: boolean) =>
    boss.open(`/api/admin/people/${id}/access`, { revoked });
  const closure = (person: { email: string; open: Browser }) =>
    person.open("/api/me/closure", { email: person.email, password });
  const chiefs = await invite(chief.open, "chiefs");
  same("管理员被停用", (await suspend(chief.id)).status, 200);
  same(
    "停用的管理员以前发的邀请不能用",
    (await register("chiefs", { invitation: chiefs.invitation })).status,
    403,
  );
  same("停用的管理员什么都打不开", await roleOf(chief.open), "普通");
  same(
    "只剩一个能登录的管理员，他不能注销自己",
    (await closure(boss)).status,
    409,
  );
  same("停用的管理员恢复", (await restore(chief.id)).status, 200);
  same("恢复以后，停用前的登录没有活过来", await who(chief.open), undefined);
  await byEmail(chief);
  same("重新登录后还是管理员", await roleOf(chief.open), "管理员");
  const demoted = await invite(chief.open, "demoted");
  must(
    await boss.open(`/api/admin/people/${chief.id}/role`, { role: "user" }),
    "降为普通用户",
    200,
  );
  same("降级以后马上不能邀请", await roleOf(chief.open), "普通");
  same(
    "降级以前发的邀请也不能用",
    (await register("demoted", { invitation: demoted.invitation })).status,
    403,
  );
  must(
    await boss.open(`/api/admin/people/${chief.id}/role`, { role: "admin" }),
    "升回管理员",
    200,
  );

  say("# 六、停用、恢复，和停用以前发出去的东西");
  host.backup();
  await healthy("备份以后接着跑");
  await byEmail(boss);
  const byOperator = await invited(boss.open, "suspended");
  const byPeople = await invited(boss.open, "removed");
  const bySelf = await invited(boss.open, "closed");
  const enlisted = await fromDirectory("enlisted", xu);
  const phoneOnly: Person = {
    email: "",
    id: soloId,
    open: await byAccount(solo),
  };
  await byEmail(li);
  const cases = [
    {
      how: "运营后台停用",
      person: byOperator,
      take: async () => (await suspend(byOperator.id)).status,
      give: async () => (await restore(byOperator.id)).status,
      computerBack: true,
    },
    {
      how: "成员页移除",
      person: byPeople,
      take: async () => (await access(byPeople.id, true)).status,
      give: async () => (await access(byPeople.id, false)).status,
      computerBack: false,
    },
    {
      how: "本人注销",
      person: bySelf,
      take: async () => (await closure(bySelf)).status,
      give: async () => (await access(bySelf.id, false)).status,
      computerBack: false,
    },
    {
      how: "公司目录停用",
      person: enlisted.person,
      take: async () =>
        (await change(enlisted.scim, { path: "active", value: false })).status,
      give: async () =>
        (await change(enlisted.scim, { path: "active", value: true })).status,
      computerBack: false,
    },
    {
      how: "只有熊宝账号的人，账号停用",
      person: phoneOnly,
      take: async () => {
        solo.disabled = true;
        return (await notice(solo)) === "closed" ? 200 : 0;
      },
      give: async () => {
        solo.disabled = false;
        return (await notice(solo)) === "active" ? 200 : 0;
      },
      computerBack: true,
    },
  ];
  const control = await tryAll(await hold(li));
  same("没停用的人，几样都能用", control, EVERYTHING);
  const olds: { how: string; held: Held }[] = [];
  for (const { how, person, take, give, computerBack } of cases) {
    const held = await hold(person);
    same(`${how}：停用成功`, await take(), 200);
    same(`${how}：停用期间，手里的都不能用`, await tryAll(held), NOTHING);
    same(`${how}：恢复成功`, await give(), 200);
    same(`${how}：恢复以后，只有该自己连上的电脑能用`, await tryAll(held), {
      ...NOTHING,
      配对过的电脑: computerBack,
    });
    if (person === phoneOnly) person.open = await byAccount(solo);
    else await byEmail(person);
    same(
      `${how}：本人重新登录，都能重新拿`,
      await tryAll(await hold(person)),
      EVERYTHING,
    );
    same(
      `${how}：重新登录以后，旧的还是不能用`,
      [await who(held.open), await passOpens(held.pass)],
      [undefined, false],
    );
    olds.push({ how, held });
  }

  say("# 七、断开绑定用户的熊宝账号，不算停用");
  await byEmail(li);
  const mine = await hold(li);
  const liPhone = (await accountSignIn(liAccount)).open;
  const phoneCode = await desktopCode(liPhone);
  const phonePair = await pairCode(liPhone);
  liAccount.disabled = true;
  same("断开了", await notice(liAccount), "closed");
  same(
    "电脑和模型通行证照常",
    [await beats(mine.computer), await passOpens(mine.pass)],
    [true, true],
  );
  same("熊宝登录退出了", await who(liPhone), undefined);
  same(
    "断开前从熊宝登录里拿的桌面登录码不能用",
    await useDesktopCode(phoneCode),
    false,
  );
  same(
    "断开前从熊宝登录里开的配对码不能用",
    (await pair(phonePair)) ?? null,
    null,
  );
  same("熊宝账号进不来", (await accountSignIn(liAccount)).id, undefined);
  same("邮箱照常登录", (await signIn(li.email)).id, li.id);
  liAccount.disabled = false;
  same("重新启用", await notice(liAccount), "active");
  same("断开前的熊宝登录没有活过来", await who(liPhone), undefined);

  say("# 八、两边都停了，一边放开不算恢复");
  /** 已经因熊宝账号停用的人，别的一方也停他；熊宝账号恢复以后他还是进不来。 */
  const soloAgain = async () => (await accountSignIn(solo)).id;
  /** 操作记录里写过几次「他回来了」。 */
  const cameBack = () =>
    count(
      `audit_events WHERE target_id = '${soloId}' AND event_type = 'platform.tenant_restored'`,
    );
  for (const [how, take, give] of [
    ["运营后台", () => suspend(soloId), () => restore(soloId)],
    ["成员页", () => access(soloId, true), () => access(soloId, false)],
  ] as const) {
    solo.disabled = true;
    await notice(solo);
    same(`熊宝账号停用后，${how}也停他`, (await take()).status, 200);
    const said = cameBack();
    solo.disabled = false;
    await notice(solo);
    same("人还停着，操作记录里不写「已恢复」", cameBack(), said);
    same(
      `熊宝账号恢复，${how}没放开，还是进不来`,
      await soloAgain(),
      undefined,
    );
    await give();
    same(`${how}放开以后进得来`, await soloAgain(), soloId);
  }
  /** 管理员放开的只是自己停的那一次：熊宝账号还停着，就什么都不能活过来。 */
  for (const [how, take, give] of [
    ["运营后台", () => suspend(soloId), () => restore(soloId)],
    ["成员页", () => access(soloId, true), () => access(soloId, false)],
  ] as const) {
    phoneOnly.open = await byAccount(solo);
    const held = await hold(phoneOnly);
    same(`${how}先停他`, (await take()).status, 200);
    solo.disabled = true;
    await notice(solo);
    await give();
    same(
      `熊宝账号也停了，${how}放开，手里的还是都不能用`,
      await tryAll(held),
      NOTHING,
    );
    await notice(solo);
    same(
      `再查一次熊宝账号，还是都不能用（${how}）`,
      await tryAll(held),
      NOTHING,
    );
    solo.disabled = false;
    await notice(solo);
    same(`熊宝账号也恢复了才进得来（${how}）`, await soloAgain(), soloId);
  }
  const leaver = (await accountSignIn(newcomer)).open;
  same(
    "只有熊宝账号的人自己注销",
    (await leaver("/api/me/closure", { email: newcomerAddress })).status,
    200,
  );
  const leftAgain = await accountSignIn(newcomer);
  same(
    "注销过的人再用好好的熊宝账号登录：进不来，也不说成熊宝账号停用了",
    [
      leftAgain.id ?? null,
      (leftAgain.to ?? "").endsWith("/sign?account=disabled"),
    ],
    [null, false],
  );
  const twiceOut = await fromDirectory("both", xu);
  const active = (value: boolean) =>
    change(twiceOut.scim, { path: "active", value });
  await active(false);
  same(
    "目录停用以后，成员页也移除他",
    (await access(twiceOut.person.id, true)).status,
    200,
  );
  await active(true);
  same(
    "目录重新启用，成员页没放开，还是进不来",
    (await signIn(twiceOut.person.email)).id,
    undefined,
  );

  say("# 九、公司目录同一次更新里又改邮箱又停用");
  const mover = await fromDirectory("mover", xu);
  const moverHeld = await hold(mover.person);
  same(
    "目录接受了",
    (
      await change(
        mover.scim,
        { path: "userName", value: address("moved") },
        { path: 'emails[type eq "work"].value', value: address("moved") },
        { path: "active", value: false },
      )
    ).status,
    200,
  );
  same("停用生效：手里的都不能用", await tryAll(moverHeld), NOTHING);
  same(
    "新旧邮箱都登录不了",
    [(await signIn(address("moved"))).id, (await signIn(address("mover"))).id],
    [undefined, undefined],
  );
  same(
    "目录再启用",
    (await change(mover.scim, { path: "active", value: true })).status,
    200,
  );
  same(
    "用新邮箱重新登录进得来",
    (await signIn(address("moved"))).id,
    mover.person.id,
  );
  same("旧的还是不能用", await tryAll(moverHeld), NOTHING);

  say("# 十、退回旧版，不动数据库");
  await byEmail(boss);
  const gone = await invited(boss.open, "gone");
  const quit = await invited(boss.open, "quit");
  phoneOnly.open = await byAccount(solo);
  await byEmail(li);
  for (const person of [gone, quit, phoneOnly, li])
    must(
      await person.open(
        `/api/agents/avatar-${person.id}/heartbeat`,
        { enabled: true, intervalMinutes: 60, checklist: "看一眼" },
        "PUT",
      ),
      "打开心跳",
      200,
    );
  solo.disabled = true;
  same(
    "退回之前，一位被移除，一位注销，熊宝账号停用",
    [
      (await access(gone.id, true)).status,
      (await closure(quit)).status,
      await notice(solo),
    ],
    [200, 200, "closed"],
  );
  const invitedOnes = count("signup_invitations");
  same(
    "退回之前，停着的人的心跳还开着",
    beating([gone.id, quit.id, soloId, li.id]),
    [true, true, true, true],
  );
  await host.quiet();
  await boot("旧");
  same(
    "照手册执行以后，停着的人的心跳关了，别人的不动",
    beating([gone.id, quit.id, soloId, li.id]),
    [false, false, false, true],
  );
  same(
    "停着的还是进不来",
    [(await signIn(gone.email)).id, (await signIn(quit.email)).id],
    [undefined, undefined],
  );
  same(
    "凭邀请进来的人照常登录",
    (await signIn(byOperator.email)).id,
    byOperator.id,
  );
  same("管理员还是管理员", (await signIn(chief.email)).id, chief.id);
  same(
    "停用以前的登录，旧版里也没有活过来",
    await Promise.all(olds.map(({ held }) => who(held.open))),
    olds.map(() => undefined),
  );
  const revived = [];
  for (const { how, held } of olds)
    if (await passOpens(held.pass)) revived.push(how);
  say(
    `记录 - 退回期间，停用以前的模型通行证重新能用的有 ${revived.length} 个（旧版不认恢复的时刻）`,
  );
  say(`记录 - 旧版谁都能注册：${(await register("walkin")).status}`);

  say("# 十一、再升级");
  await boot("新");
  same("邀请的记录还在", count("signup_invitations"), invitedOnes);
  same("又不许自己注册了", (await register("walkin2")).status, 403);
  same(
    "退回期间自己注册的人照常登录",
    (await signIn(address("walkin"))).id !== undefined,
    true,
  );
  same(
    "停着的还是进不来",
    [
      (await signIn(gone.email)).id,
      (await signIn(quit.email)).id,
      (await accountSignIn(solo)).id,
    ],
    [undefined, undefined, undefined],
  );
  same(
    "停用以前的登录和模型通行证都不能用",
    await Promise.all(
      olds.map(async ({ held }) => [
        (await who(held.open)) ?? null,
        await passOpens(held.pass),
      ]),
    ),
    olds.map(() => [null, false]),
  );
  same(
    "退回之前发的邀请，没用过的还能用",
    (await register("unused", { invitation: unused.invitation })).status,
    200,
  );
  same(
    "用过的还是不能再用",
    (await register("first", { invitation: first.invitation })).status !== 200,
    true,
  );
  solo.disabled = false;
  await notice(solo);

  say("# 十二、公布协议以后");
  await byEmail(xu);
  const routine = await routineOnly("没同意以前安排的", xu.open, xu.id);
  publishLegal("演练第一版");
  await boot("新");
  const legal = await browser()("/api/legal");
  same("协议公布了", legal.json?.published, true);
  revision = legal.json?.revision;
  await byEmail(boss);
  same(
    "老用户要先同意",
    (await boss.open("/api/me")).json?.user?.legalConsentDue ?? null,
    true,
  );
  same(
    "没同意以前，管理员也不能邀请",
    (await boss.open(INVITATIONS, { email: address("early") })).json?.code ??
      null,
    "legal_consent_required",
  );
  must(
    await boss.open("/api/me/legal-consent", { version: revision }),
    "管理员同意",
    200,
  );
  const fresh = await invite(boss.open, "fresh");
  same(
    "注册时没同意的不收",
    (await register("fresh", { invitation: fresh.invitation })).status,
    400,
  );
  same(
    "同意了才收，邀请没有被刚才那次用掉",
    (
      await register("fresh", {
        invitation: fresh.invitation,
        legalVersion: revision,
      })
    ).status,
    200,
  );
  await consentByPhone(li, liAccount);
  await consentOnTheWeb(xu, routine);
  await textChanged(li, liAccount);
  must(
    await boss.open("/api/me/legal-consent", { version: revision }),
    "管理员重新确认",
    200,
  );

  say("# 十三、从停用以前的备份恢复");
  same(
    "备份以后，移除一位备份里还在的人",
    (await access(xu.id, true)).status,
    200,
  );
  const bossBefore = boss.open;
  await host.restore();
  same("备份时有的人照常登录", (await signIn(li.email)).id, li.id);
  same(
    "备份以后移除的人，恢复以后还是进不来",
    [(await signIn(xu.email)).id, await who(xu.open)],
    [undefined, undefined],
  );
  same("备份里的登录都作废了", await who(bossBefore), undefined);
  same(
    "备份里没用过的邀请都作废了",
    (await register("unused", { invitation: unused.invitation })).status,
    403,
  );
  await byEmail(boss);
  same("管理员还是管理员", await roleOf(boss.open), "管理员");
  same("还是只许邀请", (await register("stranger2")).status, 403);
  same(
    "备份以后才有的人不在",
    count(`users WHERE email = '${byOperator.email}'`),
    0,
  );
  await byEmail(li);
  same("备份以后才同意的，要再同意一次", await due(li), true);
}

const due = async (person: Person) =>
  (await person.open("/api/me")).json?.user?.legalConsentDue ?? null;
const VERSION = "演练第一版";
/** 同意时交回去的那一份：版本号加正文的校验值，`/api/legal` 答的。 */
let revision = "";
/** 手机服务端报来的一次同意。 */
const tapped = (version: string) => ({
  version,
  consentRequestId: randomUUID(),
  agreedAt: new Date().toISOString(),
});

/** 没同意时，手机上开不了要花钱的活；给他看过文本、在手机上同意以后就行。 */
async function consentByPhone(person: Person, account: Account) {
  await byEmail(person);
  same("老用户没同意过", await due(person), true);
  const job = phoneJob();
  const refused = await phone(account, "createTask", job);
  const { code, consent } = refused.error ?? {};
  same(
    "没同意时，手机派不了任务，答的是要先同意",
    [
      refused.taskId ?? null,
      code ?? null,
      consent?.version ?? null,
      consent?.label ?? null,
    ],
    [null, "consent_required", revision, VERSION],
  );
  same(
    "没留下任务，不占次数",
    count(`phone_tasks WHERE request_id = '${job.requestId}'`),
    0,
  );
  // 从源码起的服务不带网页，只在真镜像里看。
  if (!fromSource)
    same(
      "手机拿到的两份文本地址打得开",
      await Promise.all(
        [consent?.termsUrl, consent?.privacyUrl].map(
          async (url) => (await fetch(url ?? SITE)).status,
        ),
      ),
      [200, 200],
    );
  same(
    "查次数时也看得出要先同意",
    (await phone(account, "getQuota", {})).consent?.version ?? null,
    revision,
  );
  same(
    "拿别的版本号同意不算",
    [
      (await phone(account, "acceptTerms", tapped("没有这一版"))).error?.code ??
        null,
      await due(person),
    ],
    ["consent_outdated", true],
  );
  same(
    "没带请求编号和点同意的时间，不记",
    [
      (await phone(account, "acceptTerms", { version: revision })).accepted ??
        null,
      await due(person),
    ],
    [null, true],
  );
  const tap = tapped(revision);
  same(
    "在手机上同意",
    (await phone(account, "acceptTerms", tap)).accepted ?? null,
    true,
  );
  same("同意以后，网页也不再问", await due(person), false);
  const kept = (await person.open("/api/me/legal-consent")).json;
  same(
    "本人在网页上查得到手机上同意的那一版、是哪个账号、哪次请求",
    (kept?.records ?? []).map(({ version, via, report, lapsed }: Json) => [
      version,
      via,
      report?.accountId ?? null,
      report?.requestId ?? null,
      lapsed,
    ]),
    [[VERSION, "phone", account.id, tap.consentRequestId, null]],
  );
  same(
    "同意以后，同一件任务派得了",
    typeof (await phone(account, "createTask", job)).taskId,
    "string",
  );
}

/** 没同意时，直接调接口也开不了工，到点的定时任务跳过、不算失败；网页上同意以后照常。 */
async function consentOnTheWeb(person: Person, routine: string) {
  await byEmail(person);
  const runs = () =>
    platform(
      `SELECT coalesce(string_agg(status::text, ',' ORDER BY started_at, id), '') FROM routine_runs WHERE routine_id = '${routine}';`,
    );
  const enabled = () =>
    platform(`SELECT enabled FROM routines WHERE id = '${routine}';`);
  const refused = await person.open("/api/routines", {
    agentId: `avatar-${person.id}`,
    channelId: "x",
    instruction: "写日报",
    cron: "0 0 1 1 *",
  });
  same(
    "没同意时，直接调接口也不行，答的是要先同意",
    [refused.status, refused.json?.code ?? null],
    [403, "legal_consent_required"],
  );
  const before = runs();
  /** 同一分钟只派一次，所以每次到点要隔开几分钟。 */
  const fire = async (minutesAgo: number) => {
    platform(
      `UPDATE routines SET next_run_at = now() - interval '${minutesAgo} minutes' WHERE id = '${routine}';`,
    );
    host.clock();
    await Bun.sleep(8000);
  };
  await fire(6);
  say(`记录 - 没同意时到点：${before || "没跑过"} 之后是 ${runs()}`);
  same(
    "没同意时到点，没有跑，也不算失败，任务还开着",
    [/succeeded|failed/.test(runs().slice(before.length)), enabled()],
    [false, "t"],
  );
  same(
    "同意",
    (await person.open("/api/me/legal-consent", { version: revision })).status,
    200,
  );
  same("同意以后不再问", await due(person), false);
  await fire(1);
  await until(
    "同意以后到点就跑",
    60,
    async () => runs(),
    (state) => state.endsWith("succeeded"),
  ).catch(() => {});
  same("同意以后，下次到点照常跑", runs().endsWith("succeeded"), true);
}

/** 版本号没变、正文改了：以前的同意不算数，要重新确认，旧记录还在。 */
async function textChanged(person: Person, account: Account) {
  const before = revision;
  publishLegal(VERSION, "\n\n演练里改过的一句。");
  await boot("新");
  revision = (await browser()("/api/legal")).json?.revision;
  await byEmail(person);
  same(
    "正文改了，版本号没变，也要重新确认",
    [revision !== before, await due(person)],
    [true, true],
  );
  same(
    "拿看过的旧正文同意不算",
    (await phone(account, "acceptTerms", tapped(before))).error?.code ?? null,
    "consent_outdated",
  );
  same(
    "重新确认以后不再问",
    [
      (await phone(account, "acceptTerms", tapped(revision))).accepted ?? null,
      await due(person),
    ],
    [true, false],
  );
  same(
    "两次同意都查得到，旧的写着正文改过",
    ((await person.open("/api/me/legal-consent")).json?.records ?? []).map(
      ({ lapsed }: Json) => lapsed,
    ),
    [null, "text"],
  );
}

// ---- 只留熊宝账号登录 -----------------------------------------------------------------------------------

/**
 * `XIONGBAO_ACCOUNT_ONLY` 打开以后。线上一直关着；这里另起一个空的部署，只在演练里开。
 */
async function accountOnly() {
  say("# 十四、另起一个空的部署，只留熊宝账号登录");
  await host.stop();
  host.removeAll();
  delete settings.TENANT_PACKAGE_DIR;
  mounts.splice(0, mounts.length);
  settings.SIGNUP_MODE = "open";
  await boot("新");
  const boss = await signUp("boss");
  host.grantAdmin(boss.email);
  await byEmail(boss);
  const li = await signUp("li");
  const [bossAccount, liAccount, bear] = [
    newAccount("boss"),
    newAccount("li"),
    newAccount("bear"),
  ];
  await bind(boss, bossAccount);
  await byEmail(li);
  await bind(li, liAccount);
  await byAccount(bear);
  host.grantAdmin(bear.id);
  // 没绑熊宝账号、已经移除的人，不拦着切换。
  const gone = await signUp("gone");
  await byEmail(boss);
  must(
    await boss.open(`/api/admin/people/${gone.id}/access`, { revoked: true }),
    "移除没绑的人",
    200,
  );

  settings.XIONGBAO_ACCOUNT_ONLY = "true";
  delete settings.SIGNUP_MODE;
  await boot("新");
  same(
    "打开以后，邮箱和密码进不来，熊宝账号进得来",
    [
      (await signIn(li.email)).id ?? null,
      (await accountSignIn(liAccount)).id ?? null,
    ],
    [null, li.id],
  );
  let bearOpen = (await accountSignIn(bear)).open;
  await bearOpen("/api/me/onboarding", { completed: true });
  same("只有熊宝账号的管理员也是管理员", await roleOf(bearOpen), "管理员");

  same(
    "按邮箱邀请会被拒绝，不给一条用不了的链接",
    await bearOpen(INVITATIONS, { email: address("dead") }).then(
      ({ status, json }) => [status >= 400 && status < 500, json?.link ?? null],
    ),
    [true, null],
  );
  let printed = "";
  try {
    printed = host.grantAdmin(address("dead"));
  } catch {}
  same("服务器命令也不给用不了的管理员链接", /"link":"/.test(printed), false);
  const second = newAccount("second");
  same(
    "按熊宝账号编号，服务器命令给得出，本人进来就是管理员",
    [
      /"link":"/.test(host.grantAdmin(second.id)),
      await roleOf((await accountSignIn(second)).open),
    ],
    [true, "管理员"],
  );
  must(
    await bearOpen(
      `/api/admin/people/${(await accountSignIn(second)).id}/role`,
      { role: "user" },
    ),
    "第二位降级",
    200,
  );

  // 绑定过的老用户，熊宝账号停用以后两头都进不来：等于整个停用。
  const pass = passFor(li.id);
  same("停用以前，外部员工的模型通行证能用", await passOpens(pass), true);
  liAccount.disabled = true;
  same("他的熊宝账号停用", await notice(liAccount), "closed");
  const during = await passOpens(pass);
  liAccount.disabled = false;
  same("又启用", await notice(liAccount), "active");
  same(
    "停用期间和恢复以后，停用以前的模型通行证都不能花钱",
    [during, await passOpens(pass)],
    [false, false],
  );
  same("他用熊宝账号进得来", (await accountSignIn(liAccount)).id, li.id);
  await Bun.sleep(1100);
  same("新发的通行证能用", await passOpens(passFor(li.id)), true);

  // 最后一位进得来的管理员。
  const bearAddress = (await bearOpen("/api/me")).json?.user?.email;
  const bearLeaves = () => bearOpen("/api/me/closure", { email: bearAddress });
  bossAccount.disabled = true;
  same("另一位管理员的熊宝账号停用", await notice(bossAccount), "closed");
  same(
    "他两头都进不来，不算管理员了，最后一位不能注销自己",
    [(await signIn(boss.email)).id ?? null, (await bearLeaves()).status],
    [null, 409],
  );
  bossAccount.disabled = false;
  same("他的熊宝账号又启用", await notice(bossAccount), "active");
  bearOpen = (await accountSignIn(bear)).open;
  same(
    "他又进得来，这一位可以注销了",
    [
      await roleOf((await accountSignIn(bossAccount)).open),
      (await bearLeaves()).status,
    ],
    ["管理员", 200],
  );

  const bossByAccount = (await accountSignIn(bossAccount)).open;
  must(
    await bossByAccount(`/api/admin/people/${gone.id}/access`, {
      revoked: false,
    }),
    "恢复没绑的人",
    200,
  );
  await boot("新");
  same(
    "管理员恢复了一位没绑熊宝账号的人，再重启：原来的登录没有放开，熊宝账号照常",
    [
      (await signIn(li.email)).id ?? null,
      (await signIn(gone.email)).id ?? null,
      (await accountSignIn(liAccount)).id ?? null,
    ],
    [null, null, li.id],
  );

  say("# 十五、关掉这个开关");
  settings.XIONGBAO_ACCOUNT_ONLY = "false";
  await boot("新");
  same("邮箱和密码又能用了", (await signIn(li.email)).id, li.id);
  host.grantAdmin(second.id);
  await byEmail(boss);
  same(
    "另一位管理员只有熊宝账号，也算数：这一位可以注销",
    (await boss.open("/api/me/closure", { email: boss.email, password }))
      .status,
    200,
  );

  say("# 十六、目录正在改一个人的邮箱，他同时登录很多次");
  settings.SCIM_BEARER_TOKEN = directoryKey;
  await boot("新");
  const { person: busy, scim } = await fromDirectory("busy", li);
  const places = [busy.email, address("busy-2")];
  const moves = (async () => {
    const codes: number[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const value = places[i % 2];
      codes.push(
        (
          await change(
            scim,
            { path: "userName", value },
            { path: 'emails[type eq "work"].value', value },
          )
        ).status,
      );
    }
    return codes;
  })();
  const logins = Array.from({ length: 96 }, async (_, i) => {
    await Bun.sleep(i * 5);
    return signIn(places[i % 2] ?? busy.email);
  });
  const all = await Promise.all([moves, ...logins]).catch(() => null);
  same(
    "都答完了，没有卡住，邮箱每次都改成了",
    all?.[0].every((status) => status < 300) ?? null,
    true,
  );
  same(
    "别人照样登录",
    await signIn(li.email).then(
      ({ id }) => id,
      () => null,
    ),
    li.id,
  );
}

/** 公司目录接管接入以前就有的管理员以后，停掉他，剩下的那位就是最后一位进得来的。 */
async function directoryStopsAdmin() {
  say("# 十七、公司目录停掉接入以前就有的管理员");
  await host.stop();
  host.removeAll();
  settings.SIGNUP_MODE = "open";
  settings.XIONGBAO_ACCOUNT_ONLY = "false";
  settings.INITIAL_ADMIN_EMAILS = address("nobody");
  settings.SCIM_BEARER_TOKEN = directoryKey;
  settings.SCIM_SIGN_IN_PROVIDER = "acme";
  await boot("新");
  const [stays, goes] = [await signUp("stays"), await signUp("goes")];
  for (const { email } of [stays, goes]) host.grantAdmin(email);
  same(
    "两位都是管理员，都不在部署时写的名单里",
    [await roleOf(stays.open), await roleOf(goes.open)],
    ["管理员", "管理员"],
  );
  // 他从公司的单点登录进来过。这里没有公司登录，把它留下的那一行直接写上。
  const issuer = "https://sso.example.test";
  host.sql(`INSERT INTO sso_providers (id, issuer, provider_id, domain) VALUES ('acme', '${issuer}', 'acme', 'example.test');
INSERT INTO accounts (id, account_id, provider_id, user_id, issuer) VALUES ('${randomUUID()}', 'goes-at-acme', 'acme', '${goes.id}', '${issuer}');`);
  const made = await directory("POST", "/Users", {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    userName: goes.email,
    externalId: "goes-at-acme",
    name: { givenName: "goes", familyName: "目录" },
    emails: [{ value: goes.email, primary: true, type: "work" }],
    active: true,
  });
  const scim: string = made.json?.id;
  same(
    "目录接管了他，还是原来那个人",
    [
      made.status,
      platform(
        `SELECT user_id FROM scim_users WHERE id = '${scim}' OR user_id = '${goes.id}';`,
      ),
    ],
    [201, goes.id],
  );
  await byEmail(goes);
  say(`记录 - 接管以后，他是${await roleOf(goes.open)}`);
  if ((await roleOf(goes.open)) !== "管理员") host.grantAdmin(goes.email);
  const refusal = async (person: Person) =>
    (await person.open("/api/me/closure")).json?.refusal ?? null;
  const leave = async (person: Person) =>
    (await person.open("/api/me/closure", { email: person.email, password }))
      .status;
  same("两位都在，谁都可以注销", await refusal(stays), null);
  const active = async (value: boolean) =>
    (await change(scim, { path: "active", value })).status;
  same("目录停掉他", await active(false), 200);
  same("他进不来了", (await signIn(goes.email)).id, undefined);
  same(
    "剩下的是最后一位进得来的管理员，不能注销自己",
    [
      /唯一还能登录的管理员/.test((await refusal(stays)) ?? ""),
      await leave(stays),
      await who(stays.open),
    ],
    [true, 409, stays.id],
  );
  same("目录再启用", await active(true), 200);
  await byEmail(goes);
  say(`记录 - 目录再启用以后，他是${await roleOf(goes.open)}`);
  if ((await roleOf(goes.open)) !== "管理员") host.grantAdmin(goes.email);
  same("他回来了，这一位可以注销了", await leave(stays), 200);

  // 目录管着的最后一位也离职了：没有管理员了，要有一条回来的路。
  const last = await active(false);
  const left = (await signIn(goes.email)).id;
  say(
    `记录 - 目录停掉最后一位管理员：答 ${last}，他${left ? "还进得来" : "进不来了"}`,
  );
  const heir = await signUp("heir");
  host.grantAdmin(heir.email);
  same("服务器命令还能再定一位管理员", await roleOf(heir.open), "管理员");
}

/** 邮箱一样、又没有别的能证明是同一个人的，目录不接管；管理员当面核实过，目录再来时才接管（#176）。 */
async function directoryClaims() {
  say("# 十八、目录认不出的人，由管理员逐个核实");
  await host.stop();
  host.removeAll();
  settings.SIGNUP_MODE = "open";
  settings.XIONGBAO_ACCOUNT_ONLY = "false";
  settings.INITIAL_ADMIN_EMAILS = address("nobody");
  settings.SCIM_BEARER_TOKEN = directoryKey;
  settings.SCIM_SIGN_IN_PROVIDER = "acme";
  await boot("新");
  const boss = await signUp("admin");
  host.grantAdmin(boss.email);
  await byEmail(boss);
  const [old, second] = [await signUp("old"), await signUp("second")];
  host.sql(
    "INSERT INTO sso_providers (id, issuer, provider_id, domain) VALUES ('acme', 'https://sso.example.test', 'acme', 'example.test');",
  );
  const sent = (externalId: string, email: string) =>
    directory("POST", "/Users", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: email,
      externalId,
      name: { givenName: "老", familyName: "员工" },
      emails: [{ value: email, primary: true, type: "work" }],
      active: true,
    });
  const at = "/api/admin/people/directory-claims";
  const claimOf = async (externalId: string) =>
    (await boss.open(at)).json.claims.find(
      (claim: Json) => claim.directory.externalId === externalId,
    );
  const answer = async (
    by: Person,
    externalId: string,
    said: Record<string, unknown>,
  ) => {
    const claim = await claimOf(externalId);
    return (
      await by.open(
        `${at}/${claim.id}/decision`,
        { version: claim.version, note: "当面看过工牌", ...said },
        "PUT",
      )
    ).status;
  };
  const takenOver = (externalId: string) =>
    platform(
      `SELECT user_id FROM scim_users WHERE external_id = '${externalId}';`,
    );

  same(
    "目录发来一个邮箱相同的人：不接管，原来的账号照常用",
    [
      (await sent("old-at-acme", old.email)).status,
      takenOver("old-at-acme"),
      await who(old.open),
    ],
    [409, "", old.id],
  );
  const listed = await claimOf("old-at-acme");
  same(
    "管理员看得到这一位，还没有结论",
    [listed?.account?.userId, listed?.decision],
    [old.id, null],
  );
  same(
    "他自己看不到名单，也不能替自己确认",
    [
      (await old.open(at)).status,
      await answer(old, "old-at-acme", {
        decision: "same",
        basis: "in_person",
      }),
    ],
    [403, 403],
  );
  same(
    "没说怎么核实的，和只说邮箱一样的，都不收",
    [
      await answer(boss, "old-at-acme", { decision: "same" }),
      await answer(boss, "old-at-acme", {
        decision: "same",
        basis: "same_email",
      }),
      await answer(boss, "old-at-acme", {
        decision: "same",
        basis: "in_person",
        note: " ",
      }),
    ],
    [400, 400, 400],
  );
  const no = { decision: "different", basis: "hr_record" };
  same(
    "答不是同一个人：目录再来也不接管",
    [
      await answer(boss, "old-at-acme", no),
      (await sent("old-at-acme", old.email)).status,
      takenOver("old-at-acme"),
    ],
    [200, 409, ""],
  );
  const wrong = await claimOf("old-at-acme");
  same(
    "撤回结论",
    (
      await boss.open(
        `${at}/${wrong.id}/decision?version=${encodeURIComponent(wrong.version)}`,
        undefined,
        "DELETE",
      )
    ).status,
    200,
  );
  const yes = { decision: "same", basis: "in_person" };
  same(
    "答是同一个人：这一下还没有接管，换一个编号来的也不接管",
    [
      await answer(boss, "old-at-acme", yes),
      takenOver("old-at-acme"),
      (await sent("somebody-else", old.email)).status,
      takenOver("somebody-else"),
    ],
    [200, "", 409, ""],
  );
  const made = await sent("old-at-acme", old.email);
  same(
    "目录用这个编号再来：接管的就是他，他照常用原来的登录",
    [
      made.status,
      takenOver("old-at-acme"),
      (await signIn(old.email)).id,
      await who(old.open),
    ],
    [201, old.id, old.id, old.id],
  );
  const active = async (value: boolean) =>
    (await change(made.json.id, { path: "active", value })).status;
  same(
    "接管以后，目录停得掉他，也恢复得了",
    [
      await active(false),
      (await signIn(old.email)).id,
      await active(true),
      (await signIn(old.email)).id,
    ],
    [200, undefined, 200, old.id],
  );
  const removed = async (revoked: boolean) =>
    (await boss.open(`/api/admin/people/${old.id}/access`, { revoked })).status;
  same(
    "管理员移除过他：目录停用又启用，改了邮箱，还是进不来",
    [
      await removed(true),
      await active(false),
      await active(true),
      (
        await change(made.json.id, {
          path: 'emails[type eq "work"].value',
          value: address("renamed"),
        })
      ).status < 300,
      (await signIn(old.email)).id,
      (await signIn(address("renamed"))).id,
    ],
    [200, 200, 200, true, undefined, undefined],
  );

  await sent("second-at-acme", second.email);
  same("另一位也确认了", await answer(boss, "second-at-acme", yes), 200);
  await boot("新");
  same(
    "重启以后，结论还算数，目录再来就接管",
    [
      (await sent("second-at-acme", second.email)).status,
      takenOver("second-at-acme"),
    ],
    [201, second.id],
  );
}

/** 0.2.28 里就被公司目录停用的人：升级、退回、再升级都进不来，目录放开了才进得来。 */
async function directoryUpgrade() {
  say("# 十九、0.2.28 里就被公司目录停用的人，升级、退回、再升级");
  await host.stop();
  host.removeAll();
  settings.SIGNUP_MODE = "open";
  settings.XIONGBAO_ACCOUNT_ONLY = "false";
  settings.INITIAL_ADMIN_EMAILS = address("nobody");
  settings.SCIM_BEARER_TOKEN = directoryKey;
  settings.SCIM_SIGN_IN_PROVIDER = "acme";
  await boot("旧");
  const lender = await signUp("lender");
  const [left, back] = [
    await fromDirectory("left", lender),
    await fromDirectory("back", lender),
  ];
  const active = async (one: typeof left, value: boolean) =>
    (await change(one.scim, { path: "active", value })).status;
  const comesIn = async () =>
    Promise.all(
      [left, back].map(
        async ({ person }) => (await signIn(person.email)).id === person.id,
      ),
    );
  same(
    "旧版里两位都停用了，都进不来",
    [await active(left, false), await active(back, false), await comesIn()],
    [200, 200, [false, false]],
  );
  await boot("新");
  const known = () =>
    platform(
      "SELECT string_agg(external_id, ',' ORDER BY external_id) FROM directory_stops;",
    );
  same(
    "升级时补上了目录停的是谁，两位还是进不来",
    [known(), await comesIn()],
    ["back,left", [false, false]],
  );
  same(
    "目录放开一位，只有这一位进得来",
    [await active(back, true), await comesIn()],
    [200, [false, true]],
  );
  await boot("旧");
  same(
    "退回旧版：没放开的还是进不来，旧版再停一位也停得掉",
    [await comesIn(), await active(back, false), await comesIn()],
    [[false, true], 200, [false, false]],
  );
  await boot("新");
  same("再升级：两位都进不来", await comesIn(), [false, false]);
  same(
    "目录都放开，两位都进得来，还是原来的人",
    [await active(left, true), await active(back, true), await comesIn()],
    [200, 200, [true, true]],
  );
}

/** 公司目录一次请求里既重新启用、又改邮箱：两件都做成，不会互相等住。 */
async function directoryBothAtOnce() {
  say("# 二十、公司目录一次请求里又启用又改邮箱");
  await host.stop();
  host.removeAll();
  settings.SIGNUP_MODE = "open";
  settings.XIONGBAO_ACCOUNT_ONLY = "false";
  settings.INITIAL_ADMIN_EMAILS = address("nobody");
  settings.SCIM_BEARER_TOKEN = directoryKey;
  await boot("新");
  const lender = await signUp("lender");
  const mail = 'emails[type eq "work"].value';
  // 各家目录写法不同：一次改几样（PATCH，先后不定），或者整个人重写一遍（PUT）。
  const ways: [
    string,
    (
      id: string,
      now: string,
      externalId: string,
    ) => ReturnType<typeof directory>,
  ][] = [
    [
      "先写启用",
      (id, value) =>
        change(id, { path: "active", value: true }, { path: mail, value }),
    ],
    [
      "先写邮箱",
      (id, value) =>
        change(id, { path: mail, value }, { path: "active", value: true }),
    ],
    [
      "改登录名",
      (id, value) =>
        change(
          id,
          { path: "active", value: true },
          { path: "userName", value },
          { path: mail, value },
        ),
    ],
    [
      "整个重写",
      (id, value, externalId) =>
        directory("PUT", `/Users/${id}`, {
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          userName: value,
          // 目录里的编号要带上：少了它，说「在职」的是谁就说不清，新版答 409。
          externalId,
          name: { givenName: "one", familyName: "目录" },
          emails: [{ value, primary: true, type: "work" }],
          active: true,
        }),
    ],
  ];
  for (const [at, [how, send]] of ways.entries()) {
    const { person, scim } = await fromDirectory(`both${at}`, lender);
    await change(scim, { path: "active", value: false });
    const now = address(`both${at}-renamed`);
    const from = Date.now();
    const answered = await send(scim, now, `both${at}`);
    const took = Date.now() - from;
    say(`记录 - ${how}：答 ${answered.status}，用了 ${took} 毫秒`);
    same(
      `${how}：两件都做成，几秒内答，用新邮箱进得来，还是原来的人`,
      [answered.status, took < 5_000, (await signIn(now)).id],
      [200, true, person.id],
    );
  }
}

await perform(async () => {
  // 只调最后几段时用，GitHub 上不设。
  const only = process.env.COMBO_ONLY;
  if (!only) await rehearse();
  if (!only || only === "accountOnly") await accountOnly();
  if (!only || only === "directoryAdmin") await directoryStopsAdmin();
  // 有这一份改动的版本才有的。
  if (
    (!only || only === "directoryClaims") &&
    existsSync("server/src/auth/directory-claims.ts")
  )
    await directoryClaims();
  if (!only || only === "directoryBothAtOnce") await directoryBothAtOnce();
  if (
    (!only || only === "directoryUpgrade") &&
    existsSync("server/src/auth/directory-claims.ts")
  )
    await directoryUpgrade();
});
