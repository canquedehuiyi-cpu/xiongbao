/**
 * 新手第一次登录、授权和换电脑（#175），和账号、停用、协议、邀请（#163、#169、#170）合在一起跑一遍。
 * 只给组合验证用，不推送、不合并。
 *
 *   bun scripts/ci/newcomer-rehearsal.ts <旧版> <新版> <证据目录>
 *
 * 两种跑法和 combo-rehearsal.ts 一样，`COMBO_PORT` 换端口。源码跑法要先在新树里构建网页（`bun run build`）。
 * 真实服务端、真实网页（无头浏览器）、假模型。模型收到几次请求，由假模型自己数。
 */
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { validCreditCode } from "../../shared/legal-materials";
import {
  asked,
  type Browser,
  boot,
  browser,
  byEmail,
  evidence,
  fromSource,
  host,
  mounts,
  must,
  type Person,
  password,
  perform,
  platform,
  reply,
  SITE,
  same,
  say,
  settings,
  signUp,
  until,
  who,
  work,
} from "./combo-lib";

const CHROME =
  process.env.E2E_CHROME_PATH?.trim() ||
  [
    "/opt/pw-browsers/chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find((path) => existsSync(path));
if (!CHROME) throw new Error("没找到浏览器，请设 E2E_CHROME_PATH。");
const address = (name: string) => `${name}@example.test`;
/** 管理员正看着的一段英文说明。 */
const LIVE = "Send a message to a channel and read the replies.";
const INVITATIONS = "/api/admin/people/invitations";
settings.TENANT_RUNTIME = "cloud";
if (fromSource) {
  settings.AGENT_COMPUTER_URL = "http://127.0.0.1:4100";
  settings.COMPUTER_TOKEN = "rehearsal-computer";
  // 源码跑法要先在新树里 `bun run build` 出网页；镜像里本来就有。
  settings.APP_DIST_DIR = resolve(process.argv[3] ?? "", "app/dist");
}

/** 模型不该收到什么的时候收到了，要看得出是哪一句。 */
const brief = (words: string) => words.slice(0, 120);

/** 演练用的协议，全是编的；做法和 closed-rehearsal 一样。 */
function publishLegal(version: string) {
  const to = join(work, "package");
  cpSync("examples/xiongbao", to, { recursive: true });
  mkdirSync(join(to, "legal"), { recursive: true });
  const name = "测试用虚构主体有限公司";
  const mail = "privacy@fictional-operator.cn";
  const body = "9900000099TEQTAAA";
  const code = [..."0123456789ABCDEFGHJKLMNPQRTUWXY"]
    .map((last) => body + last)
    .find(validCreditCode);
  writeFileSync(
    join(to, "legal", "legal.yaml"),
    `version: "${version}"\neffective_date: "2026-01-01"\noperator:\n  name: "${name}"\n  credit_code: "${code}"\n  address: "测试市测试区测试路 1 号"\n  contact_email: "${mail}"\n  contact_phone: ""\nicp_number: "京ICP备20998877号-1"\npolice_number: ""\n`,
  );
  for (const [file, about] of [
    ["privacy.md", "隐私政策"],
    ["terms.md", "用户协议"],
  ] as const)
    writeFileSync(
      join(to, "legal", file),
      `# ${about}\n\n${name}按本文提供服务，联系邮箱 ${mail}，也可以在设置里注销账号。\n\n${"这一段只是为了演练而写的句子，不是真的协议。".repeat(40)}`,
    );
  if (fromSource) settings.TENANT_PACKAGE_DIR = to;
  else mounts.splice(0, mounts.length, `${to}:/app/examples/xiongbao:ro`);
}

const register = async (code: string, name: string) => {
  const response = await fetch(`${SITE}/api/runner/register`, {
    method: "POST",
    headers: { origin: SITE, "content-type": "application/json" },
    // #181 起，没说自己会把各账号分开放的设备端一律不让配对；旧服务端不看这一项。
    body: JSON.stringify({
      code,
      deviceId: `pc-${randomUUID()}`,
      name,
      keepsAccountsApart: true,
    }),
  });
  return { status: response.status, json: await response.json() };
};
const beats = async (token: string) =>
  (
    await fetch(`${SITE}/api/runner/heartbeat`, {
      method: "POST",
      headers: { origin: SITE, authorization: `Bearer ${token}` },
    })
  ).status;
const code = async (open: Browser): Promise<string> =>
  must(await open("/api/devices/pair", {}), "配对码", 201).code;

/** 老用户眼里的设置：能丢的都读一遍。 */
async function settled(open: Browser, bot: string) {
  const read: Record<string, unknown> = {};
  for (const path of [
    "/api/approvals",
    `/api/approvals/employees/${bot}`,
    "/api/settings/preferences",
    "/api/settings/instructions",
  ]) {
    const answer = await open(path);
    read[path] = answer.status === 200 ? answer.json : answer.status;
  }
  // 0.2.28 还没有读授权清单的接口，直接看存下来的。
  const id = await who(open);
  read.授权 = platform(
    `SELECT 'one ' || to_jsonb(c)::text FROM team_bot_consents c WHERE to_jsonb(c)::text LIKE '%${id}%' UNION ALL SELECT 'all ' || to_jsonb(d)::text FROM team_bot_consent_defaults d WHERE to_jsonb(d)::text LIKE '%${id}%' ORDER BY 1;`,
  )
    .split("\n")
    .filter(Boolean);
  read.电脑 = (await open("/api/devices")).json.devices.map(
    (one: { deviceId: string; name: string }) => [one.deviceId, one.name],
  );
  return read;
}
/** 旧答复里有的，新答复里都还在、一个字不差；新版多出来的字段不算。 */
function lost(before: unknown, after: unknown, at = ""): string[] {
  if (Array.isArray(before))
    return Array.isArray(after) && after.length >= before.length
      ? before.flatMap((one, index) =>
          lost(one, after[index], `${at}[${index}]`),
        )
      : [at];
  if (before && typeof before === "object")
    return Object.entries(before).flatMap(([key, value]) =>
      lost(
        value,
        (after as Record<string, unknown> | null)?.[key],
        `${at}.${key}`,
      ),
    );
  return before === after ? [] : [`${at}：${before} → ${after}`];
}

/** 用这个人现在的登录开一个真的网页。 */
async function page(person: Person) {
  const context = await chrome.newContext({
    viewport: { width: 1280, height: 820 },
    locale: "zh-CN",
    // 浏览器在别的时区：老用户自己存过的作息不该被改掉。
    timezoneId: "Europe/Paris",
  });
  await context.addCookies(
    person.open
      .cookie()
      .split("; ")
      .filter(Boolean)
      .map((pair) => {
        const at = pair.indexOf("=");
        return {
          name: pair.slice(0, at),
          value: pair.slice(at + 1),
          url: SITE,
        };
      }),
  );
  return context.newPage();
}
const chrome = await chromium.launch({
  executablePath: CHROME,
  args: ["--no-sandbox"],
});
const shot = (at: Page, name: string) =>
  at.screenshot({ path: join(evidence, `${name}.png`) });
const send = async (at: Page, words: string) => {
  await at
    .locator("main textarea, main [contenteditable=true]")
    .first()
    .fill(words);
  await at.keyboard.press("Enter");
};

await perform(async () => {
  say("# 一、0.2.28：老用户把会丢的都配上");
  await boot("旧");
  const boss = await signUp("boss");
  host.grantAdmin(boss.email);
  await byEmail(boss);
  const lao = await signUp("lao");
  const shared = must(
    await boss.open("/api/agents", {
      name: "共享小王",
      role: "custom",
      title: "共享助理",
      roleDescription: "大家都能用",
      visibility: "private",
    }),
    "建共享员工",
    201,
  ).agent.id;
  await boss.open(
    `/api/team-bots/${shared}/publication`,
    { audience: "team" },
    "PUT",
  );
  const laptop = await register(await code(lao.open), "老电脑");
  same("老电脑配上了", laptop.status, 201);
  const bot = must(
    await lao.open("/api/agents", {
      name: "小林",
      role: "custom",
      title: "财务助理",
      roleDescription: "帮我对账",
      visibility: "private",
    }),
    "建员工",
    201,
  ).agent.id;
  const put = async (path: string, body: unknown, method = "POST") => {
    const answer = await lao.open(path, body, method);
    if (answer.status >= 300)
      throw new Error(
        `${path} ${answer.status} ${JSON.stringify(answer.json)}`,
      );
  };
  await put(
    "/api/approvals/preferences",
    { enabled: true, autoReview: true, hostCommands: "never" },
    "PATCH",
  );
  await put("/api/approvals/rules", {
    toolRef: "computer/write_file",
    scope: "/work/reports/**",
    behaviour: "allow",
  });
  await put(
    `/api/approvals/employees/${bot}/tools`,
    { toolRef: "computer/write_file", mode: "ask" },
    "PUT",
  );
  await put(
    "/api/settings/instructions",
    { instructions: "回答简短一点。" },
    "PUT",
  );
  await put(
    "/api/settings/preferences",
    { messageListEmphasis: "agent" },
    "PATCH",
  );
  await put(
    "/api/settings/preferences",
    { workHours: { start: "09:30", end: "18:00", timeZone: "Asia/Shanghai" } },
    "PATCH",
  );
  await put(`/api/team-bots/${shared}/consents`, {
    serverId: "google-drive",
    decision: "allow_always",
  });
  await put(`/api/team-bots/${shared}/consents`, {
    serverId: "google-drive",
    decision: "allow_all_team_bots",
  });
  await put(`/api/team-bots/${shared}/consents`, {
    serverId: "notion",
    decision: "allow_once",
  });
  const before = await settled(lao.open, bot);
  same("记下来的授权有三份", (before.授权 as string[]).length, 3);

  say("# 二、升到合在一起的新版");
  await boot("新");
  same("不用重新登录", await who(lao.open), lao.id);
  same(
    "配对的电脑、授权、审批规则、说明、界面设置一样不少",
    lost(before, await settled(lao.open, bot)),
    [],
  );
  same("配对过的电脑不用重新配对", await beats(laptop.json.token), 200);
  asked.length = 0;
  const home = await page(lao);
  await home.goto(`${SITE}/`);
  await home.waitForTimeout(3000);
  same("老用户直接到首页，不走引导", new URL(home.url()).pathname, "/");
  await home.close();
  same(
    "一次撤销整个应用：两份都没了，别的应用还在",
    [
      (
        await lao.open("/api/team-bots/consents/revoke-app", {
          serverIds: ["google-drive"],
        })
      ).status,
      JSON.stringify((await lao.open("/api/team-bots/consents")).json).includes(
        "google-drive",
      ),
      JSON.stringify((await lao.open("/api/team-bots/consents")).json).includes(
        "notion",
      ),
    ],
    [204, false, true],
  );

  say("# 三、公布协议：没同意以前，什么都不花模型的钱");
  publishLegal("演练第一版");
  await boot("新");
  const revision = (await browser()("/api/legal")).json.revision;
  same(
    "老用户要先同意",
    (await lao.open("/api/me")).json.user.legalConsentDue,
    true,
  );
  asked.length = 0;
  const due = await page(lao);
  await due.goto(`${SITE}/`);
  await due.waitForTimeout(20_000);
  same("打开首页，停在同意页", new URL(due.url()).pathname, "/legal-consent");
  await shot(due, "没同意的老用户");
  await due.close();
  const refused = async (path: string, body: unknown) => {
    const answer = await lao.open(path, body);
    return [answer.status, answer.json?.code ?? null];
  };
  must(
    await boss.open("/api/me/legal-consent", { version: revision }),
    "管理员同意",
    200,
  );
  same(
    "没同意，点翻译也不行",
    await refused("/api/translations/translate", { texts: [LIVE] }),
    [403, "legal_consent_required"],
  );
  same(
    "没同意，给不了授权",
    await refused(`/api/team-bots/${shared}/consents`, {
      serverId: "notion",
      decision: "allow_always",
    }),
    [403, "legal_consent_required"],
  );
  same("没同意，拿不到新的配对码", await refused("/api/devices/pair", {}), [
    403,
    "legal_consent_required",
  ]);
  same("这一段模型一次都没被问", asked.map(brief), []);
  must(
    await lao.open("/api/me/legal-consent", { version: revision }),
    "老用户同意",
    200,
  );
  same(
    "同意以后设置都还在",
    lost(
      Object.fromEntries(
        Object.entries(before).filter(([key]) => key !== "授权"),
      ),
      await settled(lao.open, bot),
    ),
    [],
  );

  say("# 四、受邀的新人：注册一次，不配对电脑就能聊");
  const made = must(
    await boss.open(INVITATIONS, { email: address("xin") }),
    "邀请",
    201,
  );
  const link = new URL(made.link);
  const fresh = await (
    await chrome.newContext({
      viewport: { width: 1280, height: 820 },
      deviceScaleFactor: 2,
      locale: "zh-CN",
    })
  ).newPage();
  asked.length = 0;
  await fresh.goto(SITE + link.pathname + link.search + link.hash);
  await fresh.waitForTimeout(1500);
  await shot(fresh, "新人打开邀请链接");
  await fresh
    .locator("input[autocomplete=name], input[name=name]")
    .first()
    .fill("小新");
  await fresh.locator("input[type=password]").first().fill(password);
  for (const box of await fresh.locator("[role=checkbox]").all())
    if ((await box.getAttribute("aria-checked")) !== "true") await box.click();
  await fresh.locator("button[type=submit]").first().click();
  await fresh.waitForURL((url: URL) => !url.pathname.startsWith("/sign"), {
    timeout: 20_000,
  });
  await fresh.waitForTimeout(2500);
  same("注册完直接到首页", new URL(fresh.url()).pathname, "/");
  await shot(fresh, "新人的首页");
  await fresh.waitForTimeout(35_000);
  same("什么都没点，空着 35 秒，模型一次都没被问", asked.map(brief), []);
  // #175 去掉了引导页和首页上的绑定入口，绑定熊宝账号改在「我 › 设置 › 熊宝账号」。
  await fresh.getByRole("button", { name: "我", exact: true }).click();
  const settingsLink = fresh.locator('a[href="/settings"]:visible').first();
  await settingsLink.waitFor({ timeout: 20_000 });
  await settingsLink.click();
  await fresh.waitForURL((url: URL) => url.pathname === "/settings", {
    timeout: 20_000,
  });
  const binding = fresh.locator("#xiongbao-account");
  await binding
    .getByText("绑定熊宝账号", { exact: true })
    .waitFor({ timeout: 20_000 });
  same(
    "设置里有绑定熊宝账号的入口",
    [
      await binding.getByText("绑定熊宝账号", { exact: true }).count(),
      await binding.getByRole("button", { name: "绑定" }).count(),
    ],
    [1, 1],
  );
  await shot(fresh, "新人的绑定入口");
  same("打开绑定入口，模型一次都没被问", asked.map(brief), []);
  await fresh.goto(`${SITE}/`);
  await fresh.waitForTimeout(1500);
  await send(fresh, "帮我写一句问候");
  await fresh.getByText("写好了。").first().waitFor({ timeout: 40_000 });
  same("没有配对任何电脑，第一件事有回答", asked.length > 0, true);
  await shot(fresh, "新人的第一件事");
  const xin = { email: address("xin"), id: "", open: browser() } as Person;
  await byEmail({
    ...xin,
    id: platform(`SELECT id FROM users WHERE email='${xin.email}';`),
  }).then((open) => {
    xin.open = open;
  });
  xin.id = (await who(xin.open)) ?? "";
  same(
    "新人名下没有电脑",
    (await xin.open("/api/devices")).json.devices.length,
    0,
  );

  say("# 五、同时点");
  const tabs = await Promise.all(
    [0, 1, 2].map(() => fresh.context().newPage()),
  );
  await Promise.all(tabs.map((tab) => tab.goto(`${SITE}/`)));
  await Promise.all(tabs.map((tab) => tab.waitForTimeout(2000)));
  asked.length = 0;
  await Promise.all(tabs.map((tab, index) => send(tab, `同时第 ${index} 件`)));
  const answered = await Promise.all(
    tabs.map((tab) =>
      tab
        .locator("main")
        .first()
        .getByText("写好了。", { exact: true })
        .first()
        .waitFor({ timeout: 60_000 })
        .then(
          () => true,
          () => false,
        ),
    ),
  );
  await Promise.all(tabs.map((tab, index) => shot(tab, `同时开-${index}`)));
  same("三个页面同时开第一件事，三件都有回答", answered, [true, true, true]);
  say(
    `记录 - ${tabs.map((tab) => new URL(tab.url()).pathname).join(" ")}；模型收到：${JSON.stringify(asked.map((words) => words.slice(0, 80)))}`,
  );
  same(
    "每件的正文只问了模型一次",
    [0, 1, 2].map(
      (index) => asked.filter((words) => words === `同时第 ${index} 件`).length,
    ),
    [1, 1, 1],
  );
  platform(
    `UPDATE plans SET limits = limits || '{"devices":1}' WHERE id = 'free';`,
  );
  const codes = await Promise.all([code(xin.open), code(xin.open)]).then(
    ([a, b]) => [a, b ?? a],
  );
  const two = await Promise.all(
    codes.map((one, index) => register(one, `新电脑${index}`)),
  );
  same(
    "名额只有一台，两台同时连：只进一台",
    two.map((one) => one.status).filter((status) => status === 201).length,
    1,
  );
  say(
    `记录 - 另一台的答复：${JSON.stringify(two.find((one) => one.status !== 201))}`,
  );
  same("名下只有一台", (await xin.open("/api/devices")).json.devices.length, 1);
  const [only] = (await xin.open("/api/devices")).json.devices;
  same(
    "移除后换一台能连上",
    [
      (await xin.open(`/api/devices/${only.id}`, undefined, "DELETE")).status,
      (await register(await code(xin.open), "换的电脑")).status,
    ],
    [200, 201],
  );
  const decisions = ["allow_always", "allow_all_team_bots", "allow_once"];
  const storm = await Promise.all(
    Array.from({ length: 24 }, (_, index) =>
      index % 4 === 3
        ? lao.open("/api/team-bots/consents/revoke-app", {
            serverIds: ["google-drive"],
          })
        : lao.open(`/api/team-bots/${shared}/consents`, {
            serverId: "google-drive",
            decision: decisions[index % 4],
          }),
    ),
  );
  same(
    "一边给授权一边全部撤销，没有一次出错",
    storm.filter((one) => one.status !== 204).map((one) => one.status),
    [],
  );
  await lao.open("/api/team-bots/consents/revoke-app", {
    serverIds: ["google-drive"],
  });
  same(
    "最后撤一次，这个应用一份都不剩",
    JSON.stringify((await lao.open("/api/team-bots/consents")).json).includes(
      "google-drive",
    ),
    false,
  );
  {
    reply.answer = (last) =>
      last.includes("本地化译者") ? '{"translations":["中文译文"]}' : undefined;
    asked.length = 0;
    const same3 = await Promise.all(
      [0, 1, 2].map(() =>
        boss.open("/api/translations/translate", { texts: [LIVE] }),
      ),
    );
    same(
      "同一段英文同时点三次翻译，都拿到译文",
      same3.map((one) => [one.status, Object.values(one.json?.zh ?? {})]),
      [
        [200, ["中文译文"]],
        [200, ["中文译文"]],
        [200, ["中文译文"]],
      ],
    );
    same(
      "存下来只有一份",
      platform(
        "SELECT count(*) FROM text_translations WHERE translated = '中文译文';",
      ),
      "1",
    );
    say(`记录 - 三次同时点，问了模型 ${asked.length} 次`);
    const mine = "This is my own private skill text that nobody else can read.";
    must(
      await lao.open("/api/plugins/skills", {
        title: "私有",
        slug: "mine",
        summary: mine,
        instructions: mine,
      }),
      "建自建技能",
      200,
    );
    asked.length = 0;
    same(
      "自建内容翻得了",
      Object.values(
        (await lao.open("/api/translations/translate", { texts: [mine] })).json
          ?.zh ?? {},
      ),
      ["中文译文"],
    );
    same(
      "别人拿同一段来翻，不给",
      (await xin.open("/api/translations/translate", { texts: [mine] })).status,
      403,
    );
    same(
      "译文没有存下",
      platform(
        "SELECT count(*) FROM text_translations WHERE translated = '中文译文';",
      ),
      "1",
    );
    reply.answer = () => undefined;
  }

  // 对话的名字每十秒起一轮，也要问模型。等新人的四段都有名字了再停用，后面数到的才只会是停用那个人的。
  await until(
    "新人的对话都起好名字",
    60,
    async () =>
      platform(
        `SELECT count(*) FROM channels c JOIN channel_memberships m ON m.channel_id = c.id WHERE m.user_id = '${xin.id}' AND c.summary IS NOT NULL;`,
      ).trim(),
    (named) => Number(named) >= 4,
  );

  say("# 六、停用以后：登录、电脑、翻译、撤销都进不来，也不花模型的钱");
  must(
    await boss.open(`/api/admin/people/${lao.id}/access`, { revoked: true }),
    "停用",
    200,
  );
  asked.length = 0;
  same(
    "停用以后点翻译",
    (await lao.open("/api/translations/translate", { texts: [LIVE] })).status,
    401,
  );
  same(
    "停用以后撤销授权",
    (
      await lao.open("/api/team-bots/consents/revoke-app", {
        serverIds: ["notion"],
      })
    ).status,
    401,
  );
  same("停用以后电脑连不上", (await beats(laptop.json.token)) === 200, false);
  // 至少再过一轮起名字和别的巡查，后台也不许替停用的人花钱。
  await Bun.sleep(12_000);
  same("模型一次都没被问", asked.map(brief), []);
  await chrome.close();
});
