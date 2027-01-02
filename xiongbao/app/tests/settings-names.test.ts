import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appSources, stripComments } from "./i18n-accessible";

/*
 * 一个设置一个名字（spec §5.8、§10.3）：改名清单左列的旧名不再出现在 `app/src` 的**界面字符串**里。
 * 扫用户可能读到的字：`.tsx` 的 JSX 文字，以及 `.ts`、`.tsx` 里的每一个字符串字面量（双引号、单引号、模板，
 * 不论写在属性、对象字段、三元表达式还是 `fallback:`、`new Error(…)` 里）。注释和标识符不扫。
 * 原来只扫 title / label / aria-label / placeholder 这几种属性和对象字段，对象字面量的值和三元表达式里的字
 * 漏过去了（Task 25 审查：审计记录的「凭据已保存」就是这样漏的），所以改成扫全部字面量。
 * 写法同 glossary-terms.test.ts：只按字面包含判断。
 */

/** 旧名。后续 PR 把自己改掉的名字追加到这里（§5.8 左列）。 */
const RETIRED: readonly string[] = [
  "偏好设置",
  "我的电脑",
  "我的设备",
  "全部高级设置",
  "做任何改动前都先问我",
  "员工动手之前",
  "自动审核",
  "在你电脑上执行命令",
  // 「审批」改「待审批」（§5.8）只在作页标题、侧栏和磁贴的名字时才算旧名，而「审批」是「审批与安全」等
  // 的子串，按字面包含无法单独扫，所以只收下面两条随 `/approvals` 里的团队设置一起删掉的旧标签。
  "允许成员设置个人规则",
  "成员电脑上执行命令的上限",
  // 员工与模型（Task 19）：白名单只叫「只用允许的模型」，页叫员工与模型、节叫团队的模型。
  "模型白名单",
  "模型提供方",
  "模型与套餐",
  // 界面组件（Task 20）：设置里的「组件展示」、能力里的「组件」页签并进 员工与模型 › 界面组件。
  "组件展示",
  // 连接（Task 21）：管理插件页的「发现插件」与共享组件里的「浏览插件」合成「发现应用」（N22）。「已连接」
  // 「插件」是太多合法说法的子串，不收。
  "发现插件",
  "浏览插件",
  // 应用页（Task 22）：返回按钮两个版本都叫「连接」（§5.8，`pluginsLabel`）。
  "全部连接",
  // 学习、已保存的登录、密钥（Task 25）：侧栏的「密码」、管理页的「凭据」两个版本都叫「已保存的登录」「密钥」，
  // 按钮「添加密钥」、列表「已保存的密钥」。「插件市场」随连接（§5.8）一起退役。「写一个技能」两处去向不同：
  // 团队的技能一节的按钮叫「写一个团队技能」（Task 24，§5.8）；员工技能页空状态写自己的技能，按钮改叫「撰写
  // 技能」，同技能页的「撰写」，点了带 `?new=true` 直接打开撰写面板。「全部连接」「发现插件」「浏览插件」上面已收。
  "密码",
  "凭据",
  "添加凭据",
  "已配置的凭据",
  "已保存的凭据",
  "插件市场",
  "写一个技能",
  // 管理后台和企业管控解散（Task 28，§5.8、§5.10）：企业管控拆进团队管理和各话题页；「按角色和分组覆盖」统一成
  // 「按角色和用户组例外设置」；磁贴「平台设置」改名「平台管理」。「模型与套餐」「模型白名单」「模型提供方」上面
  // 已收（Task 19）。
  "企业管控",
  "平台设置",
  "按角色和分组覆盖",
  // 员工确认卡的旧名（§5.6、T01：标题 Approval → 向你确认；默认按钮 批准 / 拒绝 → 同意 / 不同意）不收进来：
  // 「Approval」是大量标识符的子串，JSX 文字的量具会把代码片段读成界面字符串；「批准」「拒绝」在系统审批卡
  // 和访问申请上是合法的。员工卡的标题和按钮词由 approval-card-distinction.test.tsx 管。
];

/**
 * 只在**整段字就是它**时才算旧名的词。「管理」作为菜单项、列表标题、首页区名退役（§5.8：我 菜单、工作台、
 * 经典账户菜单的「管理」删除），但它是「团队管理」「管理员」等大量合法说法的子串，按字面包含扫不了，只能按整段相等扫。
 */
const RETIRED_EXACT: readonly string[] = ["管理"];

type Kept = { file: string; text: string; reason: string };

/**
 * 合法保留的说法：`text` 是含旧名的那段界面字符串的全文（去掉首尾空白）。
 * 例：节名「我的设备」、「从我的电脑招」（5.8：页与入口改叫电脑与设备，节名保留我的设备）。
 */
const KEPT: readonly Kept[] = [
  {
    file: "app/src/components/manage/new-credential-page.tsx",
    text: "模型提供方的密钥，或连接器登录用的密钥。",
    reason:
      "添加密钥页「类型」的说明：说的是哪家模型服务商的密钥，不是改名清单里的「模型提供方」页（§5.8 那一行改的是页名与磁贴名）",
  },
  // 「密码」退役的是侧栏和页名（§5.8：改叫已保存的登录）。下面几处说的是密码这样东西本身，不是那一页。
  {
    file: "app/src/routes/_authed/settings/connections/logins.tsx",
    text: "这个工作区关闭了密码保存。已有的登录信息会保留，但不会再提供。",
    reason:
      "已保存的登录子页在工作区关了密码保存时的空态，spec §5.3.4、I03 要求原样不变",
  },
  {
    file: "app/src/routes/sign.tsx",
    text: "密码",
    reason: "登录页的密码输入框（标签与占位字），说的是账号密码",
  },
  {
    file: "app/src/routes/sign.tsx",
    text: 'aria-label="密码" onBlur=',
    reason: "登录页密码输入框的读屏名（量具把属性读进了 JSX 文字），同上",
  },
  {
    file: "app/src/routes/sign.tsx",
    text: 'placeholder="密码" required type="password" value=',
    reason: "登录页密码输入框的占位字（量具把属性读进了 JSX 文字），同上",
  },
  {
    file: "app/src/routes/sign.tsx",
    text: "密码至少",
    reason: "登录页对密码长度的提示，同上",
  },
  {
    file: "app/src/routes/sign.tsx",
    text: "你收到了邀请。填上名字、设一个密码，就能用这个邮箱注册。",
    reason: "登录页用邀请链接注册时的提示，同上",
  },
  {
    file: "app/src/components/legal/close-account-dialog.tsx",
    text: "登录密码",
    reason: "注销账号时确认本人用的账号密码，同上",
  },
  {
    file: "app/src/components/settings/xiongbao-account.tsx",
    text: "这个账户现在的密码",
    reason: "绑定熊宝账号前确认本人的输入框，说的是账号密码",
  },
  {
    file: "app/src/components/passwords/sign-in-form.tsx",
    text: "密码",
    reason: "帮员工登录网站的表单里的密码输入框，说的是那个网站的密码",
  },
  {
    file: "app/src/components/people/directory-claim-dialog.tsx",
    text: "邮箱和密码",
    reason: "核实目录认不出的人时，写这个账号怎么登录，说的是账号密码",
  },
  {
    file: "app/src/components/people/directory-claim-dialog.tsx",
    text: "这个账号是用密码注册的，邮箱没有验证过，谁都可能填这个邮箱。请问清楚是不是对方本人注册的：确认以后，原来的密码仍然能登录。",
    reason: "提醒管理员：确认以后，原来的账号密码仍然能登录，同上",
  },
  {
    file: "app/src/components/browser/browser-bar.tsx",
    text: "Cookie、保存的密码和浏览记录都会被清除，所有网站都要重新登录。",
    reason: "清空员工浏览器时会清掉浏览器自己记住的密码，不是已保存的登录",
  },
  {
    file: "app/src/components/computer/computer-terminal.tsx",
    text: "点击终端就能输入。你交还之前，员工会一直等着。终端里的命令以员工的身份运行，员工之后也能看到你在这里留下的东西，不要在这里输入密码或密钥。",
    reason: "提醒别在终端里输入密码这样东西，不是页名",
  },
  {
    file: "app/src/components/resources/projects-section.tsx",
    text: "地址里不要带密码或密钥。私有仓库请在这台设备上配置 SSH 密钥或 Git 登录信息，代码由设备拉取，服务器不会连接仓库。",
    reason: "提醒仓库地址里别带密码这样东西，不是页名",
  },
  {
    file: "app/src/components/approvals/team-settings.tsx",
    text: "密码和登录信息",
    reason:
      "团队审批里一类动作的名字（kind credentials：改密码和登录信息总是交给本人），不是已保存的登录那一页",
  },
  {
    file: "app/src/routes/_authed/settings/approvals/guidance.tsx",
    text: "内置的安全规则永远优先：删除、对外发送、分享、公开发布每次都要先问，只能「允许一次」；付款、改密码和登录信息、改安全设置总是交给本人去做。指引改变不了这些。",
    reason: "引用上面那一类动作的名字「密码和登录信息」，同上",
  },
  {
    file: "app/src/components/approvals/team-settings.tsx",
    text: "员工做这些事之前都会先问。删除、对外发送、分享、公开发布只能「允许一次」或拒绝，没有「在这段对话里都允许」和「总是允许」；付款、改安全设置、改密码和登录信息总是交给成员本人。这里只能改得更严。",
    reason: "引用团队审批里那一类动作的名字「密码和登录信息」，同上",
  },
  {
    file: "app/src/components/bot-profile/permissions.tsx",
    text: "你在这里的设定是员工所有者设定：其他人使用这位员工时同样适用。修改密码、安全设置和付款永远交给本人。",
    reason: "说的是改网站密码这一类动作总交给本人，不是已保存的登录那一页",
  },
  {
    file: "app/src/lib/auth/sign-in-refusal.ts",
    text: "邮箱或密码不对。",
    reason: "登录失败的提示，说的是账号密码",
  },
  {
    file: "app/src/lib/boundaries/rules.ts",
    text: "绝不在密码框里输入",
    reason: "边界规则的名字，说的是网页上的密码输入框",
  },
  {
    file: "app/src/lib/boundaries/rules.ts",
    text: "不让员工在标为密码的输入框里打字。",
    reason: "同上那条边界规则的说明",
  },
  {
    file: "app/src/lib/boundaries/rules.ts",
    text: "页面上标签不叫 password 的密码框不在覆盖范围内，规则匹配的是标签。",
    reason: "同上那条边界规则的说明",
  },
  {
    file: "app/src/lib/plugins/provider-vocabulary.ts",
    text: "你在浏览器里登录 …，…永远看不到你的密码。",
    reason: "说的是你在厂商那边登录用的账号密码",
  },
  // 「管理」按整段相等扫（RETIRED_EXACT）：退役的是管理后台的入口（我 菜单、工作台列表、首页区名、经典账户菜单）。
  // 下面几处说的是管理某一位员工或某一个技能，或别的皮肤里一组导航的标题，不是管理后台。
  {
    file: "app/src/components/agents/agent-dialog.tsx",
    text: "管理",
    reason:
      "员工设置对话框里的一节（置顶、隐藏、复制、删除这位员工），管的是这位员工",
  },
  {
    file: "app/src/components/bot-profile/manage.tsx",
    text: "管理",
    reason: "员工资料页的一节（置顶、隐藏、复制这位员工），管的是这位员工",
  },
  {
    file: "app/src/components/manage/skill-page.tsx",
    text: "管理",
    reason: "技能详情页的一节（删除这个技能），管的是这个技能",
  },
  {
    file: "app/src/components/app-sidebar/conversation-workspace.tsx",
    text: "管理",
    reason: "对话栏头部员工名字旁的链接，打开这位员工的资料页",
  },
  {
    file: "app/src/skins/openduet/menu-sheet.tsx",
    text: "管理",
    reason:
      "OpenDuet 皮肤抽屉里收起全部导航项（员工、任务看板、自主工作等）的那一组的标题，不是管理后台的入口；管理后台那一项已从导航清单删掉",
  },
  {
    file: "app/src/components/settings/my-devices.tsx",
    text: "我的设备",
    reason:
      "§5.8：页与入口改叫电脑与设备，电脑与设备页第一节（#my-devices）的节名保留「我的设备」",
  },
  {
    file: "app/src/components/bots/bots-page.tsx",
    text: "从我的电脑招",
    reason:
      "招人页签的名字（?source=computer，外部员工 Task 10），说的是从本人电脑上招智能体，不是 我 菜单里改名的「我的电脑」入口",
  },
  {
    file: "app/src/components/agents/external/hire-from-computer.tsx",
    text: "现在请先在「从我的电脑招」里，把电脑上的智能体招进来。",
    reason: "引用招人页签「从我的电脑招」的名字，同上",
  },
  {
    file: "app/src/skins/xiongbao/contacts.tsx",
    text: "人才市场 · 从我的电脑招",
    reason: "引用招人页签「从我的电脑招」的名字，同上",
  },
  {
    file: "app/src/components/market/market-screen.tsx",
    text: "插件市场",
    reason:
      "能力市场按用户 2026-12-04 要求恢复「插件市场 / 我的插件」（docs/specs/2026-12-04-capability-market-design.md §5.1）",
  },
];

type UiString = { file: string; number: number; text: string };

const UI_ATTRIBUTE = "(?:title|label|aria-label|placeholder)";
// title="…" / label='…' / title={"…"}，以及对象字段 label: "…"
const ATTRIBUTE_LITERAL = new RegExp(
  String.raw`\b${UI_ATTRIBUTE}(?:=\{?\s*|\s*:\s*)(?:"([^"\n]*)"|'([^'\n]*)'|` +
    "`([^`$\\n]*)`" +
    ")",
  "g",
);
// 两个标签或花括号之间的文字：`>文字<`、`}文字<`、`>文字{`
const JSX_TEXT = /[>}]([^<>{}]*)(?=[<{])/g;
// 任何一个字符串字面量：双引号、单引号（都不跨行），模板（可以跨行，`${…}` 里的字一并算进来）。
// 模板里的占位 `${…}`（不处理占位里再套花括号的写法）。
const PLACEHOLDER = /\$\{([^}]*)\}/g;
const STRING_LITERAL =
  /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;

function lineOf(code: string, index: number): number {
  return code.slice(0, index).split("\n").length;
}

/** 一份源码里的界面字符串（已去注释）。同一行同一段字只记一次（属性字面量也是字符串字面量）。 */
export function uiStringsIn(file: string, source: string): UiString[] {
  const code = stripComments(source);
  const found: UiString[] = [];
  const seen = new Set<string>();
  const add = (index: number, text: string) => {
    if (!text) return;
    const number = lineOf(code, index);
    const key = `${number}\u0000${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ file, number, text });
  };
  if (file.endsWith(".tsx")) {
    for (const match of code.matchAll(ATTRIBUTE_LITERAL))
      add(match.index ?? 0, (match[1] ?? match[2] ?? match[3] ?? "").trim());
    for (const match of code.matchAll(JSX_TEXT))
      add(match.index ?? 0, (match[1] ?? "").replace(/\s+/g, " ").trim());
  }
  const literals = (text: string, at: number) => {
    for (const match of text.matchAll(STRING_LITERAL)) {
      const index = at + (match.index ?? 0);
      if (match[3] === undefined) {
        add(index, (match[1] ?? match[2] ?? "").replace(/\s+/g, " ").trim());
        continue;
      }
      // 模板：占位处记成「…」（KEPT 照这样写），占位里面的字面量另外再扫一遍。
      add(
        index,
        match[3].replace(PLACEHOLDER, "…").replace(/\s+/g, " ").trim(),
      );
      for (const inner of match[3].matchAll(PLACEHOLDER))
        literals(inner[1] ?? "", index);
    }
  };
  literals(code, 0);
  return found;
}

function retiredHits(
  strings: UiString[],
  retired: readonly string[],
  exact: readonly string[] = [],
): (UiString & { word: string })[] {
  return strings.flatMap((entry) => [
    ...retired
      .filter((word) => entry.text.includes(word))
      .map((word) => ({ ...entry, word })),
    ...exact
      .filter((word) => entry.text === word)
      .map((word) => ({ ...entry, word })),
  ]);
}

describe("量具自检：小样本", () => {
  const sample = [
    "// 偏好设置 在注释里",
    "/* 我的设备 在块注释里 */",
    "const 我的电脑 = 1;",
    "export const a = <h1>偏好设置</h1>;",
    'export const b = <Tab title="我的设备" />;',
    'export const c = <Item label={"我的电脑"} />;',
    'const d = { label: "偏好设置页" };',
    'export const e = <i aria-label="干净" />;',
    "export const f = <p>{n} 台我的电脑</p>;",
    'throw new Error("偏好设置没读到");',
  ].join("\n");
  const hits = retiredHits(uiStringsIn("x.tsx", sample), [
    "偏好设置",
    "我的设备",
    "我的电脑",
  ]);

  test("抓得到 JSX 文字、title、label={…}、label: 字段、花括号后的文字、错误信息", () => {
    expect(
      [...hits]
        .sort((a, b) => a.number - b.number)
        .map((hit) => [hit.number, hit.word, hit.text]),
    ).toEqual([
      [4, "偏好设置", "偏好设置"],
      [5, "我的设备", "我的设备"],
      [6, "我的电脑", "我的电脑"],
      [7, "偏好设置", "偏好设置页"],
      [9, "我的电脑", "台我的电脑"],
      [10, "偏好设置", "偏好设置没读到"],
    ]);
  });

  test("`.ts` 里三元表达式、模板和对象字面量的值也抓得到", () => {
    // 拼出模板占位的写法，免得测试自己的字符串里出现 `${`。
    const open = "$" + "{";
    const ts = [
      "// 我的设备 在注释里",
      `const g = ok ? "我的设备在这" : \`还有${open}n}台我的电脑\`;`,
      "const h = { \"credential.created\": '偏好设置已保存' };",
      `const i = \`前缀${open}ok ? "偏好设置页" : ""}后缀\`;`,
    ].join("\n");
    expect(
      retiredHits(uiStringsIn("x.ts", ts), ["偏好设置", "我的设备", "我的电脑"])
        .sort((a, b) => a.number - b.number)
        .map((hit) => [hit.number, hit.word, hit.text]),
    ).toEqual([
      [2, "我的设备", "我的设备在这"],
      [2, "我的电脑", "还有…台我的电脑"],
      [3, "偏好设置", "偏好设置已保存"],
      [4, "偏好设置", "偏好设置页"],
    ]);
  });

  test("整段相等的旧名只在整段字就是它时才算：「团队管理」「管理员」不算", () => {
    const tsx = [
      "export const a = <h2>管理</h2>;",
      'export const b = <Item title="团队管理" />;',
      "export const c = <p>只有管理员看得到。</p>;",
      'const d = { label: "管理" };',
    ].join("\n");
    expect(
      retiredHits(uiStringsIn("x.tsx", tsx), [], ["管理"])
        .sort((a, b) => a.number - b.number)
        .map((hit) => [hit.number, hit.word, hit.text]),
    ).toEqual([
      [1, "管理", "管理"],
      [4, "管理", "管理"],
    ]);
  });

  test("忽略注释和标识符", () => {
    const lines = new Set(hits.map((hit) => hit.number));
    for (const ignored of [1, 2, 3]) expect(lines.has(ignored)).toBe(false);
  });
});

describe("界面字符串里没有旧名", () => {
  const strings = appSources().flatMap(({ file, source }) =>
    uiStringsIn(file, source),
  );
  const hits = retiredHits(strings, RETIRED, RETIRED_EXACT);
  const isKept = (hit: { file: string; text: string }) =>
    KEPT.some((kept) => kept.file === hit.file && kept.text === hit.text);

  test("量具没有扫空：能读出大量界面字符串", () => {
    expect(strings.length).toBeGreaterThan(500);
  });

  test("旧名没有空串、没有重复", () => {
    expect(RETIRED.every((word) => word.trim().length > 0)).toBe(true);
    expect(new Set(RETIRED).size).toBe(RETIRED.length);
    expect(RETIRED_EXACT.every((word) => word.trim().length > 0)).toBe(true);
    expect(RETIRED_EXACT.filter((word) => RETIRED.includes(word))).toEqual([]);
  });

  test("没有旧名落在保留清单之外", () => {
    const offenders = hits
      .filter((hit) => !isKept(hit))
      .map(
        (hit) =>
          `${hit.file}:${hit.number}: 「${hit.word}」 in 「${hit.text}」`,
      );
    expect(offenders).toEqual([]);
  });

  test("保留清单只收窄：每条都还对得上一处真实的旧名", () => {
    const stale = KEPT.filter(
      (kept) =>
        !hits.some((hit) => hit.file === kept.file && hit.text === kept.text),
    ).map((kept) => `${kept.file}: ${kept.text}`);
    expect(stale).toEqual([]);
    expect(KEPT.every((kept) => kept.reason.trim().length > 0)).toBe(true);
  });
});

/*
 * 服务器和前端共用的两份说法（审计记录的「做了什么」、新建项目时仓库地址的报错）成员也看得到，但不在
 * `app/src` 里，上面扫不到。管理员页以外不出现「凭据」「令牌」：两份都改成了「密钥」（终审 #38）。
 */
describe("前后端共用的说法里没有凭据、令牌", () => {
  const SHARED = ["shared/audit-words.ts", "shared/projects.ts"];
  const strings = SHARED.flatMap((file) =>
    uiStringsIn(
      file,
      readFileSync(join(import.meta.dir, "../..", file), "utf8"),
    ),
  );

  test("量具读得出这两份的字（审计词、仓库地址报错都在）", () => {
    const texts = strings.map((entry) => entry.text);
    expect(texts).toContain("保存密钥");
    expect(texts).toContain("仓库地址里不能带密码或密钥。");
  });

  test("一条也没有", () => {
    expect(
      retiredHits(strings, ["凭据", "令牌"]).map(
        (hit) =>
          `${hit.file}:${hit.number}: 「${hit.word}」 in 「${hit.text}」`,
      ),
    ).toEqual([]);
  });
});
