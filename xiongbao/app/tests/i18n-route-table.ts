/**
 * DoD-7 的覆盖台账：`app/src/routes` 下每个路由文件，要么被扫过，要么有一条写明的理由。
 *
 * 为什么要有这个文件：口径说的是「主路径路由的 DOM 扫描」，而扫描表是手写的。手写的表有个必然后果——
 * 新加一个路由文件，没人会记得回来加一行，于是「主路径」悄悄缩小，数出来的 0 还是 0，却盖不到新页面。
 * `server-tests.list.txt` 那类「文件存在但从不运行」的坑就是这么来的。所以先有台账，再有扫表：
 *
 * - `SCANNED`：扫表本身。`at` 是地址，`file` 是 `app/src/routes/` 下的相对路径。两者必须对得上，
 *   `addressOf()` 会从文件名机械推出地址来核对，写错一个字母就红。
 * - `UNCOVERED`：这一轮还没扫的文件，按理由分桶。**只许变短**：扫住一条就从桶里删掉它；
 *   桶里的文件要是已经出现在 `SCANNED` 里，测试会红，逼着把两头对齐。
 *
 * `app/tests/i18n-route-coverage.test.ts` 拿这两份数据跟磁盘上的文件比对，`i18n-dom-scan.test.tsx`
 * 拿 `SCANNED` 当扫表。分成三个文件是为了让「扫」和「算账」各自单独可读：算账不需要渲染，渲染不需要
 * 关心还剩多少没扫。
 */

/** 扫表的一行：一个地址，一个文件。 */
export type Scanned = {
  readonly at: string;
  readonly file: string;
  /**
   * 这条路由渲染出多少行文字才算「真画出来了」。默认 `FLOOR`（10）。
   *
   * 存在这个字段是因为一刀切的下限会误伤**天生很小的页面**：原来的 `/admin/skills`（现在是
   * `/settings/connections/skills` 的 `#team-skills` 一节）加载时只有五行、`/pipelines` 五行。把它们判成
   * 「没扫到」并赶出扫表，等于因为量具粗糙而放弃这一页的覆盖。
   * 每一处下调都要写清是量的哪一次、为什么，不许拿它当「先过了再说」。
   *
   * 可以是单个数字（三态共用，早先的四处就是这种），也可以按状态各配一个。按状态配的理由很简单：
   * 「加载中 2 行、读完了 9 行」的页面，共用下限只能取 2——那等于读完了退化成 2 行也算过。逐态配
   * 才能真正钉住「这一态该画的东西画了」。数字一律是**实测值**，不是估计。
   */
  readonly minLines?:
    | number
    | Partial<Record<"pending" | "loaded" | "failed", number>>;
  /**
   * 扫哪几种状态。默认两种（加载中 / 读完了）。
   *
   * 给 `/capabilities/memory` 这种页用的：它在请求还没回来时**一个字都不画**（连骨架都没有），
   * 「加载中」那一遍得到的 0 行既不能证明画好了、也不能证明画坏了——扫它是空转。
   * 只扫「读完了」，并在报告里如实记成一条，而不是假装两种状态都量过了。
   */
  readonly states?: readonly ("pending" | "loaded" | "failed")[];
  /**
   * `at` 里 `$` 占位符的取值（夹具）。地址含参数的路由必须有这一项，否则量具只能挂一条字面路径，
   * `useParams()` 拿到空对象，页面读的是 `/api/…/undefined`——那既不是真页面，也量不出任何东西。
   *
   * 取值是**编的**，但必须让页面画出真东西：形如 `agt-scan` 这样一段看起来像 id 的字符串，配套的
   * 假答案按同一段字符串返回一个形状合法的对象。不写成 `abc`/`1` 是为了让失败信息自解释——
   * 看到 `agt-scan` 就知道这是量具造的夹具，不是某个人真删了数据。
   */
  readonly params?: Readonly<Record<string, string>>;
  /**
   * 页面带受众守卫（`guardSubpage("team-admin")`）时以谁的身份量。守卫要先读当前用户与版本，`pending`
   * 态永远等不到回答，页面一个字都不画；所以量具先把「团队版管理员」放进缓存，守卫立刻放行，量的是
   * 管理员真正看到的那一页。守卫本身的去向在 `settings-moves.test.tsx` 里测。
   */
  readonly audience?: "team-admin";
  /**
   * 「读完了」那一遍这条路由专用的答案：路径 → JSON 正文，先于扫表通用的空壳答案。
   *
   * 给详情页用的：通用答案是空壳，`/api/plugins` 里一条技能都没有，技能详情页读完了只会画「找不到这个技能」，
   * 详情页自己的字（员工开关、正文表单、删除）一行也扫不到。只给这一条路由一份带那条技能的答案，别的路由照旧
   * 量空壳，不因为多了一条数据而改掉它们各自的空状态。
   */
  readonly answers?: Readonly<Record<string, string>>;
};

/**
 * 已被扫过的路由。地址取的是**落地页**：`/capabilities` 自己会 `redirect` 到 `/capabilities/plugins`，
 * `/routines` 到 `/autonomous`，扫的是跳过去之后那一页。
 *
 * 这一轮的判据是「外壳能带你到的页面」：侧栏与账户菜单的九个目的地、入口栏的入口页、以及「能力」这个
 * 目的地自己的九个页签（只扫它落到的那一个页签，等于这个目的地只盖了十分之一）。
 *
 * 第二轮（2026-11-16）把原先卡在「不足下限」桶里的 26 个文件搬了进来。搬之前先量：每条路由在
 * 「加载中 / 读完了 / 请求失败」三态各画多少行，量到多少就把 `minLines` 写成多少。于是下限不再是
 * 一刀切的 10 行，而是每条页自己的账——一个天生只有一行的 `/bot` 也能进镜头，而它哪天连这一行都
 * 画不出来，照样红。
 */
/** 技能详情页「读完了」那一遍的 `/api/plugins`：一条团队的技能，取自 parity 夹具的 `weekly-report`。 */
const SCAN_SKILL_PAGE = JSON.stringify({
  catalogue: [],
  servers: [],
  skills: [
    {
      id: "skill-01",
      slug: "weekly-report",
      ownerUserId: null,
      title: "经营周报",
      summary: "按固定模板汇总一周经营数据。",
      instructions: "1. 读取销售表\n2. 计算环比\n3. 输出周报",
      origin: "workspace",
      installedBy: null,
      grantedTo: [],
      tools: [],
    },
  ],
  botsMayCallBack: false,
  redirectUri: null,
  composioConfigured: false,
});

/** 已公布的协议和隐私政策，全是编的。`SCAN_CONSENT_DUE` 是一个还没同意这一版的人。 */
const SCAN_LEGAL = JSON.stringify({
  published: true,
  version: "测试版本",
  revision: "测试版本-abc",
  effectiveDate: "2026-12-25",
  operator: {
    name: "测试用运营主体",
    address: "测试用地址",
    contactEmail: null,
    contactPhone: "测试用电话",
  },
  icpNumber: "测试用备案号",
  policeNumber: null,
});
const SCAN_LEGAL_TEXT = JSON.stringify({
  version: "测试版本",
  effectiveDate: "2026-12-25",
  text: "测试用正文。",
});
const SCAN_CONSENT_DUE = JSON.stringify({
  user: {
    id: "usr-scan",
    email: "scan@example.com",
    name: "审计夹具",
    role: "user",
    onboarding: null,
    legalConsentDue: true,
  },
  version: null,
});

/**
 * 团队管理「读完了」那一遍的 `/api/admin/enterprise`：12 个能力开关，标题和描述照服务器原样的英文
 * （`server/src/admin/capabilities.ts`）。页面按能力 id 画中文名（§5.8），扫描就能钉住英文名没露出来。
 */
const SCAN_TEAM_ENTERPRISE = JSON.stringify({
  capabilities: [
    ["useBots", "Use Bots"],
    ["cloudBrowser", "Cloud browser use"],
    ["cloudNetwork", "Cloud network access"],
    ["cloudComputer", "Cloud computer use"],
    ["localComputer", "Local computer access"],
    ["customRules", "Custom rules"],
    ["passwordManager", "Password manager"],
    ["slackTeams", "Add Bots to Slack and Teams"],
    ["teamBots", "Team Bots"],
    ["ownerApps", "Give apps to their own Bots"],
    ["isolatedComputers", "Isolated Bots"],
    ["proactive", "Check-ins"],
  ].map(([capability, title]) => ({
    capability,
    title,
    description: `${title} for everybody.`,
    default: true,
    organization: null,
    roles: {},
    groups: {},
  })),
  settings: {
    ssoRequired: false,
    actionRecording: false,
    inactiveComputerDays: 0,
    modelAllowlist: { enabled: false, models: [] },
    mcpAllowlist: { enabled: false, servers: [] },
    proactiveDailyRuns: 24,
    modelSelection: false,
  },
  groups: [],
  network: [],
  defaultDestinations: [],
  mcpServers: [],
  builtInModel: null,
  scim: { configured: false, connectionId: "", baseUrl: null, rotating: false },
  otel: { configured: false },
  actionRecordRetentionDays: 30,
});

export const SCANNED: readonly Scanned[] = [
  {
    at: "/settings/approvals/boundaries/new",
    file: "_authed/settings/approvals/boundaries_.new.tsx",
    audience: "team-admin",
  },
  {
    // 待审批只剩待办（Task 12）：标题、说明和「等你处理」一节，团队管理员身份下三态实测 8 / 9 / 9 行（含访问申请一节）。
    at: "/approvals",
    file: "_authed/_app/approvals.tsx",
    audience: "team-admin",
    minLines: { pending: 8, loaded: 9, failed: 9 },
  },
  { at: "/autonomous", file: "_authed/_app/autonomous.tsx" },
  { at: "/bots", file: "_authed/_app/bots.index.tsx" },
  // 进页前先读版本（个人版没有市场），请求没回来时整页空白，只扫「读完了」那一遍。
  {
    at: "/capabilities/connectors",
    file: "_authed/_app/capabilities.connectors.tsx",
    states: ["loaded"],
  },
  {
    at: "/capabilities/knowledge",
    file: "_authed/_app/capabilities.knowledge.tsx",
  },
  // 请求没回来时整页空白（连骨架都没有），只扫「读完了」那一遍。
  {
    at: "/capabilities/memory",
    file: "_authed/_app/capabilities.memory.tsx",
    states: ["loaded"],
  },
  { at: "/capabilities/mine", file: "_authed/_app/capabilities.mine.tsx" },
  {
    at: "/capabilities/plugins",
    file: "_authed/_app/capabilities.plugins.tsx",
    states: ["loaded"],
  },
  {
    at: "/capabilities/projects",
    file: "_authed/_app/capabilities.projects.tsx",
  },
  { at: "/capabilities/roles", file: "_authed/_app/capabilities.roles.tsx" },
  {
    at: "/capabilities/skills",
    file: "_authed/_app/capabilities.skills.tsx",
    states: ["loaded"],
  },
  {
    at: "/capabilities/wakerflows",
    file: "_authed/_app/capabilities.wakerflows.tsx",
  },
  // 整页就是个空状态：加载时 5 行，读完了 6 行。
  { at: "/pipelines", file: "_authed/_app/pipelines.tsx", minLines: 5 },
  { at: "/settings", file: "_authed/settings/index.tsx" },
  // 实测：加载中 4 行（审批读回来前 ApprovalSettings 不画，只有页头和后面几节），读完了 23 行，请求失败 24 行。
  {
    at: "/settings/approvals",
    file: "_authed/settings/approvals/index.tsx",
    minLines: { pending: 4, loaded: 23, failed: 24 },
  },
  { at: "/settings/notifications", file: "_authed/settings/notifications.tsx" },
  { at: "/settings/plans", file: "_authed/settings/plans.tsx" },
  { at: "/tasks", file: "_authed/_app/tasks.tsx" },
  {
    at: "/team-bots",
    file: "_authed/_app/team-bots.tsx",
    // 只在团队版（Task 29，U63）：守卫先读版本，「加载中」那一遍等不到回答。以团队版管理员量，守卫立刻放行。
    audience: "team-admin",
  },
  { at: "/wakerflows/new", file: "_authed/_app/wakerflows.new.tsx" },
  { at: "/workbench", file: "_authed/_app/workbench.tsx" },

  /*
   * 下面这批 2026-11-16 第二轮补进来。它们原先都挂在 `UNCOVERED` 里一桶叫「不足下限」的地方，理由是
   * `FLOOR = 10` 一刀切——页面天生只有几行（`/bot` 一行、`/contacts` 六行），十条以下全被判成
   * 「没画出来」。那是量具的缺陷，不是页面的。这一轮改成逐路由配下限（`minLines`），量到多少就写
   * 多少，于是这二十五页能进扫表了（第二十六个 `capabilities.tsx` 是纯 `Outlet`，归「布局」）。
   *
   * 三个数字是三态各自的实测值，按 `pending / loaded / failed` 排。**不是估计**：先让它们以 `FLOOR`
   * 跑一遍，把每条每态画出来的行数读出来，再写回这里。往后改版如果某一态少了行，测试会红——那正是
   * 想要的行为，因为「这一态该画的东西没画出来」。
   */
  {
    at: "/settings/approvals/describe",
    file: "_authed/settings/approvals/describe.tsx",
    audience: "team-admin",
    minLines: { pending: 8, loaded: 8, failed: 8 },
  },
  {
    at: "/settings/approvals/guidance",
    file: "_authed/settings/approvals/guidance.tsx",
    audience: "team-admin",
    minLines: { pending: 3, loaded: 9, failed: 4 },
  },
  {
    at: "/settings/approvals/boundaries",
    file: "_authed/settings/approvals/boundaries.tsx",
    audience: "team-admin",
    // 搬进审批与安全后多了一个返回按钮（「审批与安全」），三态各多一行：2026-11-28 实测 3 / 15 / 4。
    minLines: { pending: 3, loaded: 15, failed: 4 },
  },
  {
    at: "/settings/models/components",
    file: "_authed/settings/models/components/index.tsx",
    audience: "team-admin",
    // 合并三份后多了返回按钮、标题行的说明和「试验台」按钮：2026-11-29 实测 5 / 7 / 6。
    minLines: { pending: 5, loaded: 7, failed: 6 },
  },
  /*
   * 团队管理（Task 27）：原 管理 › 权限、身份提供方两页并进这一页的两节，管理 › 成员、平台、权限的「用一句话
   * 描述」成了它的三个子页。守卫只放团队版管理员，以管理员量。
   */
  {
    at: "/settings/team",
    file: "_authed/settings/team/index.tsx",
    audience: "team-admin",
    answers: { "/api/admin/enterprise": SCAN_TEAM_ENTERPRISE },
    // 2026-11-29 实测 18 / 53 / 21（读完了那一遍带 12 个能力开关，见 `SCAN_TEAM_ENTERPRISE`）。
    minLines: { pending: 18, loaded: 53, failed: 21 },
  },
  {
    at: "/settings/team/people",
    file: "_authed/settings/team/people.tsx",
    audience: "team-admin",
    // 2026-11-29 实测 5 / 7 / 6。原 `/admin/people` 在「缺夹具」桶里：空壳答案没有 `people` 数组，补了真形状后进扫表。
    minLines: { pending: 5, loaded: 7, failed: 6 },
  },
  {
    at: "/settings/team/permissions/describe",
    file: "_authed/settings/team/permissions.describe.tsx",
    audience: "team-admin",
    // 2026-11-29 实测 8 / 8 / 8（原 `/admin/permissions/describe` 8 / 8 / 8，返回按钮从「权限」改「团队管理」）。
    minLines: { pending: 8, loaded: 8, failed: 8 },
  },
  {
    at: "/settings/team/platform",
    file: "_authed/settings/team/platform.tsx",
    audience: "team-admin",
    // 2026-11-29 实测 8 / 8 / 8（原 `/admin/platform` 9 / 9 / 9：改回默认宽度后，工作台宽度那一条顶栏的页名不画了）。
    minLines: { pending: 8, loaded: 8, failed: 8 },
  },
  // 浏览应用（Task 22：管理员的 composio 目录与个人版的目录页合成一页），以团队版管理员量。应用列表没回来
  // 之前一个字都不画（要先知道部署跑的是哪家中转），所以排掉「加载中」；读完了 7 行，请求失败 1 行（读不到
  // 插件设置那一句）。
  {
    at: "/settings/connections/apps/browse/composio",
    file: "_authed/settings/connections/apps/browse.composio.tsx",
    audience: "team-admin",
    states: ["loaded", "failed"],
    minLines: { loaded: 7, failed: 1 },
  },
  {
    at: "/bot",
    file: "_authed/_app/bot.tsx",
    // 请求没回来时一个字都不画（连骨架都没有），扫「加载中」是空转：只扫读完与失败两态。
    states: ["loaded", "failed"],
    minLines: { loaded: 1, failed: 1 },
  },
  {
    at: "/briefing",
    file: "_authed/_app/briefing.tsx",
    minLines: { pending: 7, loaded: 8, failed: 7 },
  },
  {
    at: "/channel/new",
    file: "_authed/_app/channel/new.tsx",
    // 请求没回来时一个字都不画（连骨架都没有），扫「加载中」是空转：只扫读完与失败两态。
    states: ["loaded", "failed"],
    // 读完时选人的列表收着（员工可以不选），只剩「发给」一行和输入框，所以底线比失败态还低。
    minLines: { loaded: 4, failed: 5 },
  },
  {
    at: "/contacts",
    file: "_authed/_app/contacts.tsx",
    minLines: { pending: 2, loaded: 6, failed: 3 },
  },
  {
    at: "/group/new",
    file: "_authed/_app/group/new.tsx",
    minLines: { pending: 6, loaded: 6, failed: 6 },
  },
  {
    at: "/settings/devices",
    file: "_authed/settings/devices.tsx",
    // 三态实测（2026-12-26 页面精简后重量）：加载中 7 行、读完了 8 行、请求失败 8 行。
    minLines: { pending: 7, loaded: 8, failed: 8 },
  },
  // 员工与模型：以团队版管理员量，团队的模型一节也画出来。三态实测：加载中 22 行、读完了 41 行、
  // 请求失败 33 行。
  // 连接与技能（Task 21）：以团队版管理员量。应用、应用能不能用（Task 23）、技能（Task 24）、从对话中学习、
  // 登录信息、团队的密钥（Task 25）六节，2026-11-29 实测 21 / 33 / 23 行。
  {
    at: "/settings/connections",
    file: "_authed/settings/connections/index.tsx",
    audience: "team-admin",
    minLines: { pending: 21, loaded: 33, failed: 23 },
  },
  // 连接子页：你的格子、员工可用的连接器、团队的应用、MCP 服务器。三态实测：加载中 14 行、读完了 31 行、
  // 请求失败 22 行。
  {
    at: "/settings/connections/apps",
    file: "_authed/settings/connections/apps/index.tsx",
    audience: "team-admin",
    minLines: { pending: 14, loaded: 31, failed: 22 },
  },
  // 按地址添加（own-apps Task 9 修复轮 1：原来是「我的应用」上的对话框）。团队版人人进得来，以管理员量。
  {
    at: "/settings/connections/apps/new",
    file: "_authed/settings/connections/apps/new.tsx",
    audience: "team-admin",
    // 2026-12-04 实测 10 / 10 / 10：表单不读数据，三态一样。
    minLines: { pending: 10, loaded: 10, failed: 10 },
  },
  // 技能子页（Task 24）：你的技能那一屏，团队版管理员多团队的技能一节。
  {
    at: "/settings/connections/skills",
    file: "_authed/settings/connections/skills/index.tsx",
    audience: "team-admin",
    // 2026-11-29 实测 14 / 21 / 18（修复轮 2：技能改成设置行后重量）。
    minLines: { pending: 14, loaded: 21, failed: 18 },
  },
  // 写一个团队技能（Task 24：原 管理 › 技能 › 写一个技能与个人版的新建技能）。守卫读当前用户，以管理员量。
  {
    at: "/settings/connections/skills/new",
    file: "_authed/settings/connections/skills/new.tsx",
    audience: "team-admin",
    // 2026-11-29 实测 21 / 22 / 22。
    minLines: { pending: 21, loaded: 22, failed: 22 },
  },
  // 密钥（Task 25：原 管理 › 凭据 与个人版 设置 › 密钥合成一页）。守卫读当前用户，以管理员量。
  {
    at: "/settings/connections/keys",
    file: "_authed/settings/connections/keys/index.tsx",
    audience: "team-admin",
    // 2026-11-29 实测 5 / 8 / 6（原 `/admin/credentials` 4 / 5 / 5，多了返回按钮和空状态的按钮）。
    minLines: { pending: 5, loaded: 8, failed: 6 },
  },
  // 添加密钥（Task 25：原 管理 › 凭据 › 添加凭据），同上以管理员量。
  {
    at: "/settings/connections/keys/new",
    file: "_authed/settings/connections/keys/new.tsx",
    audience: "team-admin",
    // 2026-11-29 实测 13 / 13 / 13。
    minLines: { pending: 13, loaded: 13, failed: 13 },
  },
  // 已保存的登录（Task 25：原 `/settings/passwords`）。人人都有，不带受众。
  {
    at: "/settings/connections/logins",
    file: "_authed/settings/connections/logins.tsx",
    // 实测 4 / 4 / 4（原 `/settings/passwords` 6 / 6 / 6）：列表不再另起一节叫页名；宽度改回默认 prose 后，
    // 工作台宽度那一条顶栏的页名也不画了（修复轮 1）。
    minLines: { pending: 4, loaded: 4, failed: 4 },
  },
  {
    at: "/settings/models",
    file: "_authed/settings/models/index.tsx",
    audience: "team-admin",
    minLines: { pending: 22, loaded: 41, failed: 33 },
  },
  {
    at: "/wakerflows",
    file: "_authed/_app/wakerflows.index.tsx",
    minLines: { pending: 4, loaded: 7, failed: 5 },
  },

  /*
   * 2026-11-16 第三轮：「待翻」桶里最后两页，但它们不是同一种问题。
   *
   * - `/settings/models/playground`（原 `/admin/playground`）一个字都不用翻。它页面本身全是中文（试验台、保存草稿、预览…），那十七行
   *   英文全在四个代码编辑框里：HTML / CSS / JS / JSON 的模板。`<div class="card">`、
   *   `.card { font: 14px }`、`"type": "object"` —— 翻成中文模板就不能用了。所以改的是量具：
   *   跳过 `spellCheck={false}` 的 textarea（写这个属性就是在声明「别当自然语言看」）。
   *   跳过之后它 16 行、0 行英文。
   * - `/desktop-return` 页面（整栈桌面的「回到应用」中转页）已随整栈桌面删除。
   */
  {
    at: "/settings/models/playground",
    file: "_authed/settings/models/playground.tsx",
    audience: "team-admin",
    // 页头多了一个返回「界面组件」的链接：2026-11-29 实测 17 / 17 / 17。
    minLines: { pending: 17, loaded: 17, failed: 17 },
  },

  /*
   * 2026-11-16 第四轮：地址带参数的那 33 个文件。
   *
   * 这一批原先一直挂在「参数」桶里，理由写的是「要真实 id 才画得出来，凭空造一个只会得到找不到这条
   * 对话」。理由对了一半：随手编个 `abc` 确实只会画出「找不到」。但那是**夹具没造**，不是不能扫。
   *
   * 造法：`at` 保留文件路由自己的 `$` 模板（`/bots/$agentId`），量具拿它去挂路由，`useParams()`
   * 就拿到 `params` 里的夹具值；`initialEntries` 用替换后的具体地址，页面收到的是
   * `/api/agents/agt-scan`，假答案按同一段字符串返回一个形状合法的对象。两边对上，页面就画出来了。
   *
   * 三条命名约定，读到这里的下一个人不必再猜：
   * - 夹具 id 带 `-scan` 后缀（`agt-scan`、`tsk-scan`…）。测试红了看到它，就知道是量具造的，
   *   不是某个人的真数据丢了。
   * - 同一类资源在多个页面复用同一个夹具值（11 个 `/bots/*` 都用 `agt-scan`）。换一个值不会更真，
   *   只会让假答案多一份。
   * - 参数值取自**地址里已有的词**（`connections.$key` 用 `github`、`settings/models/components/$name` 用
   *   `button`）。这类参数本来就是可枚举的标识符，用真值比用 `x-scan` 更容易看出页面在讲什么。
   *
   * 关于这一批的 `minLines`：它们普遍只有 1–7 行，比其余页面低得多，别读成「页面就这么小」。
   * 这 24 条都是**详情页**，要一份真的资源才画得满：`/bots/$agentId` 得有一份完整员工档案，
   * `/tasks/$taskId` 得有一张真任务卡。试过把员工档案造全，页面随即要团队 Bot、`plugins.skills`、
   * 授权、电脑……一棵越挖越深的数据依赖，逐个补齐属于「造一套完整假数据」，是另一件事。
   * 所以这里记的是**空壳的量**：它钉住「这一页能画出来、没崩、空状态那句是中文」，不声称整页
   * 文案都过了镜头。要往后推进，动作是给夹具补真数据，不是把下限调高。
   *
   * 另有两条用 `states` 排掉「加载中」：`/settings/models/components/$name` 在请求没回来时一个字都不画（0 行），`/bots/$agentId/memory`
   * 也是。把 0 记进 `minLines` 等于把「没量到」写成「量到了」。
   */
  // 员工的十一个分页。地址里的 `$agentId` 全部用同一个夹具。
  {
    at: "/bots/$agentId",
    file: "_authed/_app/bots.$agentId.index.tsx",
    params: { agentId: "agt-scan" },
    minLines: { pending: 2, loaded: 3, failed: 3 },
  },
  {
    at: "/bots/$agentId/access",
    file: "_authed/_app/bots.$agentId.access.tsx",
    params: { agentId: "agt-scan" },
    minLines: { pending: 3, loaded: 4, failed: 4 },
  },
  {
    at: "/bots/$agentId/activity",
    file: "_authed/_app/bots.$agentId.activity.tsx",
    params: { agentId: "agt-scan" },
    minLines: { pending: 3, loaded: 4, failed: 4 },
  },
  {
    at: "/bots/$agentId/approvals",
    file: "_authed/_app/bots.$agentId.approvals.tsx",
    params: { agentId: "agt-scan" },
    minLines: { pending: 3, loaded: 4, failed: 4 },
  },
  {
    at: "/bots/$agentId/memory",
    file: "_authed/_app/bots.$agentId.memory.tsx",
    params: { agentId: "agt-scan" },
    states: ["loaded", "failed"],
    minLines: { loaded: 4, failed: 4 },
  },
  {
    at: "/bots/$agentId/reach",
    file: "_authed/_app/bots.$agentId.reach.tsx",
    params: { agentId: "agt-scan" },
    minLines: { pending: 3, loaded: 4, failed: 4 },
  },
  {
    at: "/bots/$agentId/responsibilities",
    file: "_authed/_app/bots.$agentId.responsibilities.tsx",
    params: { agentId: "agt-scan" },
    minLines: { pending: 3, loaded: 4, failed: 4 },
  },
  {
    at: "/bots/$agentId/routines",
    file: "_authed/_app/bots.$agentId.routines.tsx",
    params: { agentId: "agt-scan" },
    minLines: { pending: 3, loaded: 4, failed: 4 },
  },
  {
    at: "/bots/$agentId/setup",
    file: "_authed/_app/bots.$agentId.setup.tsx",
    params: { agentId: "agt-scan" },
    minLines: { pending: 3, loaded: 4, failed: 4 },
  },
  {
    at: "/bots/$agentId/sharing",
    file: "_authed/_app/bots.$agentId.sharing.tsx",
    params: { agentId: "agt-scan" },
    minLines: { pending: 3, loaded: 4, failed: 4 },
  },
  // 频道详情。`new` 是固定地址，已在扫表里；这条是看一个真频道。
  {
    at: "/channel/$channelId",
    file: "_authed/_app/channel/$channelId.tsx",
    // 用一段已经有往来的会话验证历史加载、回复操作与输入框。空响应会误扫到语音和历史的报错页。
    answers: {
      "/api/runtime/info": '{"version":"test","agents":{}}',
      "/api/voice/sessions": '{"sessions":[],"nextCursor":null}',
      "/api/runtime/threads/thr-scan/messages": JSON.stringify({
        messages: [
          { id: "scan-u1", role: "user", content: "帮我整理会议纪要" },
          { id: "scan-a1", role: "assistant", content: "请发来会议记录。" },
        ],
      }),
    },
    params: { channelId: "chn-scan" },
    minLines: { pending: 1, failed: 3 },
  },
  // 应用页（Task 22：原来的 `/connections/$key` 与 `/admin/plugins/$key` 合成一页）。`$key` 用 `github`，
  // 那是连接目录里真有的一个键。以团队版管理员量，团队设置一节也算在里面。
  {
    at: "/settings/connections/apps/$key",
    file: "_authed/settings/connections/apps/$key.tsx",
    params: { key: "github" },
    audience: "team-admin",
    // 2026-11-29 实测 1 / 14 / 3。
    minLines: { pending: 1, loaded: 14, failed: 3 },
  },
  {
    at: "/group/$channelId",
    file: "_authed/_app/group/$channelId.tsx",
    params: { channelId: "chn-scan" },
    minLines: { pending: 1, loaded: 5, failed: 2 },
  },
  // 屏幕：`/s/$screen` 是电脑那一路的单个屏幕。
  {
    at: "/tasks/$taskId",
    file: "_authed/_app/tasks.$taskId.tsx",
    params: { taskId: "tsk-scan" },
    minLines: { pending: 2, loaded: 2, failed: 3 },
  },
  {
    at: "/wakerflows/$flowId",
    file: "_authed/_app/wakerflows.$flowId.tsx",
    params: { flowId: "wfr-scan" },
    minLines: { pending: 3, loaded: 3, failed: 4 },
  },
  {
    at: "/wakerflows/import/$token",
    file: "_authed/_app/wakerflows.import.$token.tsx",
    params: { token: "tok-scan" },
    minLines: { pending: 3, loaded: 3, failed: 4 },
  },
  // 管理端详情页。
  {
    at: "/settings/approvals/boundaries/$index",
    file: "_authed/settings/approvals/boundaries_.$index.tsx",
    params: { index: "0" },
    audience: "team-admin",
    minLines: { pending: 2, loaded: 3, failed: 3 },
  },
  {
    at: "/settings/models/components/$name",
    file: "_authed/settings/models/components/$name.tsx",
    params: { name: "button" },
    audience: "team-admin",
    states: ["loaded", "failed"],
    // 2026-11-29 实测 7 / 4（读完了：返回、标题、说明、预览说明、详情节与三行事实）。
    minLines: { loaded: 7, failed: 4 },
  },
  // 应用页下面团队版管理员的工具页、员工页（Task 22 从 管理 › 插件 搬来）：守卫读当前用户，以管理员量。
  {
    at: "/settings/connections/apps/$key/bots/$agentId",
    file: "_authed/settings/connections/apps/$key_.bots.$agentId.tsx",
    params: { agentId: "agt-scan", key: "github" },
    audience: "team-admin",
    minLines: { pending: 1, loaded: 5, failed: 3 },
  },
  {
    at: "/settings/connections/apps/$key/tools/$tool",
    file: "_authed/settings/connections/apps/$key_.tools.$tool.tsx",
    params: { key: "github", tool: "issues" },
    audience: "team-admin",
    minLines: { pending: 1, loaded: 4, failed: 3 },
  },
  // 技能详情（Task 24：原 管理 › 技能 › 详情与个人版 设置 › 技能 › 详情合成一页）。守卫读当前用户，以团队版
  // 管理员量。
  {
    at: "/settings/connections/skills/$slug",
    file: "_authed/settings/connections/skills/$slug.tsx",
    // parity 夹具里有的那条技能；读完了那一遍给它一份带这条技能的答案，扫到的是详情页本身。
    params: { slug: "weekly-report" },
    audience: "team-admin",
    answers: { "/api/plugins": SCAN_SKILL_PAGE },
    // 2026-11-29 实测 2 / 33 / 3：读完了画的是详情页本身（员工、正文表单、管理）。
    minLines: { pending: 2, loaded: 33, failed: 3 },
  },
  // 隐私政策和用户协议（同一个文件）：不用登录就能看。读完了那一遍给一份编的正文，扫到的是标题和版本那一行。
  {
    at: "/legal/$document",
    file: "legal.$document.tsx",
    params: { document: "privacy" },
    answers: {
      "/api/legal": SCAN_LEGAL,
      "/api/legal/privacy": SCAN_LEGAL_TEXT,
    },
    minLines: { pending: 1, loaded: 3, failed: 2 },
  },
  // 新版协议的确认页：只有还没同意的人进得来，其余状态守卫都会送走，所以只扫读完了那一遍。
  {
    at: "/legal-consent",
    file: "_authed/legal-consent.tsx",
    answers: { "/api/me": SCAN_CONSENT_DUE, "/api/legal": SCAN_LEGAL },
    states: ["loaded"],
    minLines: 14,
  },
  // 私密登录表单：链接发到 Slack / 短信 / 手机上，落到的就是这一页。
  {
    at: "/sign-in/$requestId",
    file: "_authed/sign-in/$requestId.tsx",
    params: { requestId: "req-scan" },
    minLines: { pending: 2, failed: 3 },
  },
];

/**
 * 未覆盖的理由。固定几个码，不允许临时发明词汇。
 *
 * 取消掉的两档，都记在这里，别再发明回来：
 * - 「不足下限」：下限改成逐路由配（`Scanned.minLines`），那 26 个文件已在扫表里。
 *   遇到「页面天生太小」，配下限，不要往台账里塞。
 * - 「待翻」：`/settings/models/playground`（原 `/admin/playground`）已翻完并进扫表（2026-11-16 第三轮）。
 *   遇到「有英文」，翻它；翻不动就写在这儿并说明为什么翻不动，别只写「以后补」。
 * - 「参数」：33 个带 `$id` 的文件已进扫表（2026-11-16 第四轮）。理由原本是「要真实 id」，实际是
 *   「夹具没造」——量具保留路由自己的 `$` 模板、`initialEntries` 用夹具值替换，参数就有真值了。
 *   遇到「要参数」，给 `Scanned.params` 造夹具，不要往台账里塞。
 */
export type UncoveredWhy = "布局" | "旧地址" | "缺夹具" | "非界面文案";

export type Uncovered = {
  readonly why: UncoveredWhy;
  /** 这个理由是什么意思，写给人看。 */
  readonly note: string;
  readonly files: readonly string[];
};

/**
 * 这一轮还没扫到的文件。分桶不按「好不好看」分，按**为什么扫不到**分——每一桶的下一轮动作不同：
 *
 * - `布局`：没有自己的地址（`__root`、`_authed`、`_app`、`route.tsx`）。它们只在别的路由里画 `<Outlet/>`，
 *   没有自己的 DOM，扫到的是子路由的内容，重复计算。
 * - `旧地址`：老链接，`beforeLoad` 里就 `throw redirect`，自己不画东西。探针里它们只画出一行
 *   TanStack 默认的 `Not Found`（真应用里 `notFoundComponent` 是跳回首页），这一行不是产品文案。
 * - `缺夹具`：有固定地址，但要先造出某种状态才画得出来——管理员身份、一个已有数据的工作台、
 *   一个能跑浏览器的部署。现在进去会崩，崩在数据形状上，不是文案上。
 * - `非界面文案`：`/settings/about` 的正文是**第三方许可证原文**，三千多行英文，按许可协议不能翻译，
 *   也不该记进「界面没翻」的账。这一条不是「以后补」，是**口径上就不该扫**。
 */
export const UNCOVERED: readonly Uncovered[] = [
  {
    why: "布局",
    note: "没有自己的地址，或者 component 就是个 Outlet（只画子路由）",
    files: [
      "__root.tsx",
      // 有地址，但 component 只有 `Outlet`：`/capabilities` 真正的页面在 `capabilities.<tab>.tsx`
      // 里，扫表收的是落地的 `/capabilities/knowledge`。伪装树里只挂这一条时它画出 0 行。
      "_authed/_app/capabilities.tsx",
      "_authed.tsx",
      "_authed/_app.tsx",
      "_authed/settings/route.tsx",
    ],
  },
  {
    why: "旧地址",
    note: "beforeLoad 里就 throw redirect，自己不画东西",
    files: [
      "_authed/_app/agents/index.tsx",
      "_authed/_app/capabilities.index.tsx",
      "_authed/_app/knowledge.tsx",
      "_authed/_app/memory.tsx",
      "_authed/_app/plans.tsx",
      "_authed/_app/platform.tsx",
      "_authed/_app/resources.tsx",
      "_authed/_app/role-templates.tsx",
      "_authed/_app/routines.tsx",
      "_authed/_app/skills.tsx",
      "_authed/_app/wakers.tsx",
      // 管理后台解散（Task 28）：`/admin` 一族先问旧地址表，表外的送团队管理，两个文件都不画东西。
      "_authed/admin/route.tsx",
      "_authed/admin/$.tsx",
      "_authed/settings/$.tsx",
      "_authed/settings/connected-accounts/index.tsx",
      "_authed/settings/memory.tsx",
      "_authed/settings/setup.tsx",
      "sign.tsx",
      /*
       * 第四轮从「参数」桶搬进来的：它们地址里有 `$id`，但 `beforeLoad` 就 `throw redirect`，
       * 自己不画一个 DOM 节点——带参数与否和「扫不扫得到」无关，跳走才是原因。
       * `bots.$agentId.memory` 不在此列：它是**条件**跳转（部署不支持记忆时才跳），留在扫表里。
       */
      "_authed/_app/assemble.$agentId.tsx",
      // `/capabilities/*` 的兜底：先问旧地址表（U33 模型库），否则 notFound。
      "_authed/_app/capabilities.$.tsx",
      // `/connections` 搬进 设置 › 连接与技能 › 连接（U04），`/connections/*` 的兜底先问旧地址表。
      "_authed/_app/connections.index.tsx",
      "_authed/_app/connections.$.tsx",
      "_authed/_app/wakers_.$agentId.tsx",
      "_authed/settings/connected-accounts/$key.tsx",
    ],
  },
  {
    why: "缺夹具",
    note: "有地址，但要先造出状态（管理员/已有数据）才画得出来",
    files: [
      "_authed/_app/index.tsx",
      "_authed/_app/me.tsx",
      "_authed/_app/responsibilities.tsx",
      "_authed/_app/routines_.new.tsx",
      // 浏览应用的 Arcade 目录：要一个跑 Arcade 的部署才画得出来，否则送回连接子页。
      "_authed/settings/connections/apps/browse.arcade.tsx",
      "_authed/onboarding.tsx",
      "_authed/settings/approvals/audit.tsx",
      "_authed/settings/approvals/what-if.tsx",
      "_authed/_app/reachability.tsx",
      /*
       * 第四轮从「参数」桶搬进来的两条。地址里有参数，但参数不是扫不到的原因：
       * - `/s/$screen` 的内容由**当前皮肤**决定（`useActiveSkin().screens?.[screen]`）。默认皮肤
       *   没有这个屏幕，组件自己 `<Navigate to="/" />` 回首页——真用户拿着旧链接进来看到的也是
       *   首页。要扫它得先切换皮肤，那属于「造状态」。
       * - `/start/$startId` 读的是**这一次点击**留在内存里的待发消息（`readPendingStart`），刷新即失。
       *   量具造不出来，除非先模拟一次从首页发消息的全过程。
       * 两条都不是文案问题，也不是参数问题。
       */
      "_authed/_app/s/$screen.tsx",
      "_authed/_app/start.$startId.tsx",
    ],
  },
  {
    why: "非界面文案",
    note: "正文是第三方许可证原文，按协议不能翻译，口径上就不该扫",
    files: ["_authed/settings/about.tsx"],
  },
];

/**
 * 从文件名机械推出地址：`_` 开头的目录与文件是布局（不占地址），`route` 是布局文件，`index` 落到父级，
 * 结尾的 `_` 表示逃出父布局（`routines_.new` → `/routines/new`），点分与斜杠都是层级。
 *
 * 这个函数存在的唯一目的，是让 `SCANNED` 里的 `at` 与 `file` 不能各说各话。
 */
export function addressOf(file: string): string {
  const out: string[] = [];
  for (const segment of file.replace(/\.tsx$/, "").split("/")) {
    if (segment.startsWith("_") || segment === "route") continue;
    for (const piece of segment.split(".")) {
      if (piece === "index") continue;
      out.push(piece.endsWith("_") ? piece.slice(0, -1) : piece);
    }
  }
  return `/${out.join("/")}`;
}
