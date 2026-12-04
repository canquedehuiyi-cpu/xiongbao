# 能力市场 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 能力页重新有插件、技能、连接器三个市场页签，每个成员能把一项能力装给自己选的员工、改选、卸载，要团队凭据的走「申请安装」，管理员批准时可勾「同时对所有成员开放」。

**Architecture:** 服务器加一个只读汇总接口 `GET /api/plugins/market`（按当前用户算好每一项的分类、状态、可做的动作、装在他哪几位员工身上），并对申请、批准、自助安装各做一处小扩展；授予仍是现有 `plugin_grants`。前端在 `/capabilities/{plugins,skills,connectors}` 画同一个市场骨架（照旧仓库 `plugins-tab.tsx` 的布局），按汇总接口给的动作调现有的授予、主人可给、申请接口。

**Tech Stack:** Bun、TypeScript、Hono（服务器）、React + TanStack Router/Query（前端）、`bun test`（服务器 integration 测试连 Postgres，前端测试 happy-dom + Testing Library）、Biome。

**Spec:** `docs/specs/2026-12-04-capability-market-design.md`（用户 2026-12-04 确认）

## Global Constraints

- 所有命令在 `xiongbao/` 下跑：单测 `bun test <文件>`；提交前 `bunx biome lint --error-on-warnings <改过的文件>`、`bunx biome format --write <改过的文件>`、`bun run typecheck`。
- 不加数据库表；目标是不加迁移。若某一步非加迁移不可，停下来报告，不自行加。
- 「谁能改哪位员工」不变：成员只能改自己是主人的员工（含自己是主人的公开员工，服务器 `store.agentOwner === actor.id`）；管理员能改所有员工。
- 授予仍是 `plugin_grants`；市场、员工装配页 `/bots/$id/setup`、设置页读写同一份，不另存「装没装」。
- 个人版不做市场：个人版没有能力页（`CapabilitiesShell` 的个人版分支），个人版行为不变。
- Composio、Arcade 的整个目录不进市场；市场列「团队已添加的应用 + 内置目录 `CATALOGUE` 里还没添加的条目」。
- 文案中文，不出现旧品牌名；状态标签用这几个词：未安装、已安装、已授权、待授权、缺少凭据、连接异常、已申请。
- 界面改动推送前先截图给用户确认（Task 8）；Task 8 之前不推送界面提交。
- 提交信息结尾：
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01MJUqVcFToyopKbNJ4sEoWY
  ```

## Review Focus

1. 成员对别人的员工、没有主人的员工提交安装：汇总接口不把它们列进 `bots`，就算前端被绕过直接调接口，服务器照旧拒绝，弹窗汇总写出被拒原因（Task 1 测试「member never sees others' bots」，Task 4 测试「partial refusal is summarised」）。
2. 已上架的团队账号应用被成员装上后员工能用：装完再查 `inspectApp` 状态是 `ready` 而不是 `shared_not_approved`（Task 3 测试）。
3. 同一成员给同一应用、同一员工重复申请：服务器已有去重，市场卡片显示「已申请」并能撤回，不会出第二条（Task 1 汇总里 `pending`，Task 6 抽屉测试）。
4. 「同时对所有成员开放」批准后，别的成员在市场里看到的动作从「申请安装」变成「安装到员工…」（Task 2 测试）。
5. 旧地址 `/capabilities/plugins`、`/capabilities/skills` 不再转去设置，而是打开市场页签；`/capabilities` 默认落在插件（Task 5 测试）。

---

### Task 1: 共享类型与市场汇总接口 `GET /api/plugins/market`

**Files:**
- Create: `shared/plugin-market.ts`
- Create: `server/src/plugins/market.ts`（纯函数：分类、状态、动作）
- Create: `server/src/plugins/market-routes.ts`（`mountMarketRoutes`）
- Modify: `server/src/plugins/routes.ts`（在 `mountAppAccessRoutes({...})` 旁边调用 `mountMarketRoutes`，约 5400 行）
- Test: `server/tests/plugin-market.test.ts`（纯函数）、`server/tests/plugin-market.integration.test.ts`（路由）

**Interfaces:**
- Produces（`shared/plugin-market.ts`，前后端共用）：
  ```ts
  export type MarketTab = "plugins" | "skills" | "connectors";
  export type MarketCategory =
    | "builtin" | "open" | "brokered" | "custom"   // 插件页签：内置能力、免凭据、第三方应用、自定义
    | "personal" | "team"                          // 连接器页签：个人账号、团队凭据
    | "team-skill" | "my-skill";                    // 技能页签：团队技能、我写的
  export const MARKET_CATEGORY_LABEL: Record<MarketCategory, string>; // 上面注释里的中文
  export type MarketStatus = "未安装" | "已安装" | "已授权" | "待授权" | "缺少凭据" | "连接异常" | "已申请";
  export type MarketAction =
    | { kind: "install"; via: "skill" | "listed" | "give" | "admin" }
    | { kind: "connect-first"; appKey: string }
    | { kind: "request"; requestKind: "enable" | "grant" }
    | { kind: "unavailable"; reason: string };
  export type MarketBotState = { agentId: string; installed: boolean; pendingRequestId: string | null };
  export type MarketItem = {
    tab: MarketTab; category: MarketCategory;
    ref: string;            // 技能 slug 或应用键
    title: string; summary: string; logo: string | null; source: string; // source 是卡片上的「@来源」
    status: MarketStatus; action: MarketAction;
    readOnlyOnly: boolean;  // action.via === "give" 时为真：只给只读动作
    bots: MarketBotState[]; // 与 MarketPage.bots 同序
  };
  export type MarketBot = { id: string; name: string; avatar: string | null };
  export type MarketPage = { isAdmin: boolean; bots: MarketBot[]; items: MarketItem[] };
  ```
- Produces（`server/src/plugins/market.ts`）：`marketCategoryOf(facts): MarketCategory`、`marketTabOf(category): MarketTab`、`marketActionOf(input): MarketAction`、`marketStatusOf(input): MarketStatus`，输入是 `AppAccessFacts`/`AppAccess` 加 `{ listed: boolean; isAdmin: boolean }` 与该用户在各员工上的 `AppAccessState`。分类规则（规格 5.2）：目录 `auth` 为 `builtin` → builtin；`none` 或 `authScheme=NO_AUTH` → open；broker 应用免凭据 → brokered；自定义地址免凭据 → custom；`accountOf(...) === "personal"` → personal；`shared` 或目录 `deployment-*` 密钥 → team。动作规则（规格 5.3 表）：管理员一律 `install/admin`；技能 `install/skill`；已上架 `install/listed`；`owner_grants=any` 且个人账号已连或内置 → `install/give`；个人账号未连 → `connect-first`；`unavailableReason` 是 `failing`/缺凭据 → `unavailable`；其余 → `request`（未添加或 `disabled` 为 `enable`，否则 `grant`）。
- Produces（路由）：`GET /api/plugins/market` → `MarketPage`，`requireUser`。`bots` = 成员是主人的员工（`store.agentOwner === userId`，含公开员工），管理员 = 他 `canManageAgent` 的所有员工；`items` 的 `bots[].installed` 读 `plugin_grants`（技能 kind=skill；应用任一工具被授予即算），`pendingRequestId` 读 `app_access_requests` 里该用户 `pending` 的。

- [ ] **Step 1: 写纯函数的失败测试** `server/tests/plugin-market.test.ts`：每个分类规则一条（如 `marketCategoryOf({catalogueAuth:{kind:"builtin"},...})` 为 `"builtin"`），每一行动作规则一条（如未上架、`owner_grants=admin`、`account=shared` 的成员得 `{kind:"request",requestKind:"grant"}`；同一条件管理员得 `{kind:"install",via:"admin"}`）；`marketTabOf("team") === "connectors"`、`marketTabOf("open") === "plugins"`。
- [ ] **Step 2: 跑它确认失败** `bun test server/tests/plugin-market.test.ts` → FAIL（模块不存在）。
- [ ] **Step 3: 实现 `shared/plugin-market.ts` 与 `server/src/plugins/market.ts`**，复用 `server/src/plugins/app-access.ts` 的 `accountOf`、`ownerGrantsOf`、`unavailableReason`，不复制判断。
- [ ] **Step 4: 跑纯函数测试确认通过。**
- [ ] **Step 5: 写路由的失败测试** `server/tests/plugin-market.integration.test.ts`，夹具照 `server/tests/plugin-self-install.integration.test.ts` 搭（管理员、成员甲、成员乙；甲有私有员工 A 和自己是主人的公开员工 P，乙有员工 B；一个已上架的应用、一个 `owner_grants=admin` 的团队账号应用、一个团队技能）：
  - 「member never sees others' bots」：甲读到的 `bots` 是 `[A, P]`（按名字），不含 B；
  - 「admin sees every bot」：管理员读到 A、P、B；
  - 已上架应用对甲是 `{kind:"install",via:"listed"}`，团队账号应用对甲是 `{kind:"request",requestKind:"grant"}`、对管理员是 `{kind:"install",via:"admin"}`；
  - 给 A 授予该技能后，技能项的 `bots` 里 A 为 `installed: true`，`status` 为「已安装」；
  - 甲为 A 申请团队账号应用后，该项 `status` 为「已申请」，A 的 `pendingRequestId` 等于那条申请的 id；
  - 未登录 401。
- [ ] **Step 6: 跑它确认失败**，然后实现 `mountMarketRoutes({ routes, store, requireUser, canManage, composioConfigured, directory, sharedAudience })`，逐个员工用 `store.inspectApp`/现有授予查询算状态（不新写 SQL 判断规则）。在 `routes.ts` 挂上。
- [ ] **Step 7: 跑两份测试通过；`bunx biome lint`、`bun run typecheck` 干净。**
- [ ] **Step 8: 提交** `git commit -m "能力市场：共享类型与市场汇总接口 GET /api/plugins/market"`（带结尾两行）。

### Task 2: 申请与批准的扩展

**Files:**
- Modify: `server/src/plugins/app-access.ts`（`REQUEST_KIND_FOR.shared_not_approved`）
- Modify: `server/src/plugins/routes.ts`（`/access-requests/:id/approve` 的 body 与 `carryOutApproval`，约 5134、5356 行）
- Test: `server/tests/app-access-requests.integration.test.ts`（加用例）、`server/tests/app-access-state.test.ts`（改期望）

**Interfaces:**
- Consumes: Task 1 的 `GET /api/plugins/market`（验证批准后别人的动作变化）。
- Produces: `POST /api/plugins/access-requests/:id/approve` body `{ refs?: string[]; openToMembers?: boolean }`。`openToMembers` 不是布尔时 400「openToMembers 必须是真或假。」。

- [ ] **Step 1: 写失败测试**：
  - `REQUEST_KIND_FOR.shared_not_approved === "grant"`（改 `app-access-state.test.ts` 里锁着的表）；
  - 「shared app grant approval admits shared use」：成员甲为员工 A 申请团队账号应用（已连接、未批准共享使用），管理员批准（不带 refs）→ A 被授予只读动作，且 `inspectApp({app, agentId:A, userId:甲})` 的状态是 `ready`；
  - 「openToMembers lists the app」：同上但 body `{ openToMembers: true }` → `GET /api/plugins/listings` 含该应用；成员乙读 `/api/plugins/market`，该项动作是 `{kind:"install",via:"listed"}`；
  - 不带 `openToMembers` 时不上架；`openToMembers: "yes"` 得 400。
- [ ] **Step 2: 跑 `bun test server/tests/app-access-requests.integration.test.ts server/tests/app-access-state.test.ts` 确认失败。**
- [ ] **Step 3: 实现**：改表；`carryOutApproval` 多收一个 `openToMembers: boolean` 参数（一按批准路由传 `false`）；`grant` 批准成功后，应用用团队账号时为该员工记共享使用批准（用现有 `approveOwnersSharedUse`，`ownerId` 取员工主人），`openToMembers` 为真时写上架（复用 `POST /listings` 用的 store 方法）。
- [ ] **Step 4: 跑测试通过；同时跑 `bun test server/tests/app-access-card-and-approve.integration.test.ts server/tests/shared-use-routes.integration.test.ts` 不回退。**
- [ ] **Step 5: lint、typecheck、提交** `"能力市场：团队账号未批准共享也能申请，批准时记共享使用、可同时对所有成员开放"`。

### Task 3: 成员装已上架的团队账号应用时记共享使用批准

**Files:**
- Modify: `server/src/plugins/routes.ts`（批量授予路由 `POST /for/:agentId/apps/:app/grants`，约 4416–4600 行，`if (asOwner && sharedUse) approveOwnersSharedUse(...)` 一处）；必要时 `server/src/plugins/shared-use-store.ts`（约 300 行，只在 `owner_grants=any` 时记的那个条件）
- Test: `server/tests/batch-grants-shared-use.integration.test.ts`（加用例）

**Interfaces:**
- Consumes: 无新接口。
- Produces: 行为：成员对自己的员工批量授予一个 **已上架** 的团队账号应用后，该员工的共享使用已批准；未上架时行为不变（仍被 `enablementDecision` 拒）。

- [ ] **Step 1: 写失败测试**「member's listed shared install is usable」：应用已上架、`owner_grants=admin`、团队账号已连接；成员甲 `POST /for/A/apps/:app/grants` 成功后，`inspectApp` 对 A、甲是 `ready`。再加一条「unlisted stays refused」：下架后同样请求得 403。
- [ ] **Step 2: 跑测试确认第一条失败。**
- [ ] **Step 3: 实现**：自助安装（`selfService`）走上架那条路时也调 `approveOwnersSharedUse`；不放宽 `owner_grants=admin` 的未上架情形。
- [ ] **Step 4: 跑该文件和 `server/tests/plugin-self-install.integration.test.ts`、`server/tests/owner-grants-hardening.integration.test.ts` 全过。**
- [ ] **Step 5: lint、typecheck、提交** `"能力市场：成员装已上架的团队账号应用时同时批准共享使用"`。

### Task 4: 前端市场数据层与「装给员工」分派

**Files:**
- Create: `app/src/lib/market/queries.ts`
- Create: `app/src/lib/market/install.ts`
- Test: `app/tests/market-install.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `MarketPage`、`MarketItem`、`MarketAction`（从 `shared/plugin-market.ts` 导入，前端已有 `shared/` 别名的用法照抄）；现有 `grantPlugin`（`app/src/lib/plugins/mutations.ts:109`）、`crewSummary`（`app/src/lib/plugins/crew-grant.ts:149`）、申请创建与撤回（`app/src/lib/plugins/access-requests.ts`）。
- Produces:
  - `marketKeys.page(): readonly ["plugins","market"]`、`marketQueryOptions()`（`GET /api/plugins/market`）；
  - `type InstallOutcome = { done: string[]; refused: { agentId: string; reason: string }[] }`；
  - `applyInstall(item: MarketItem, change: { add: string[]; remove: string[] }): Promise<InstallOutcome>`：按 `item.action.via` 分派——`skill` → `POST/DELETE /api/plugins/grants` kind=skill；`listed`、`admin` → `POST/DELETE /api/plugins/for/:agentId/apps/:app/grants`；`give` → `POST/DELETE /api/plugins/for/:agentId/apps/:app/give`。逐位顺序提交，单位失败记进 `refused`（原因取服务器 `error`），不中断；
  - `requestInstall(item: MarketItem, agentIds: string[]): Promise<InstallOutcome>`：每位一条 `POST /api/plugins/access-requests { agentId, app: item.ref }`；
  - `outcomeSentence(outcome: InstallOutcome, names: Map<string,string>): string`：如「已装给 A、B；C 没装上：只能把应用给你自己的员工。」，全成功时「已装给 A、B。」，写法与 `crewSummary` 一致（能复用就复用）。

- [ ] **Step 1: 写失败测试**（用 `fetch` 打桩，照 `app/tests` 里已有打桩的写法）：
  - 「skill install posts grants per bot」：`via:"skill"`，add `[A,B]` → 两次 `POST /api/plugins/grants`，body 含 `kind:"skill"`、`ref`、`agentId`；
  - 「give uses the give route」、「listed uses the app grants route」、「remove deletes」各一条，断言 URL 与方法；
  - 「partial refusal is summarised」：B 返回 403 `{error:"只能把应用给你自己的员工。"}` → `{done:[A], refused:[{agentId:B,reason:"只能把应用给你自己的员工。"}]}`，`outcomeSentence` 为「已装给 A；B 没装上：只能把应用给你自己的员工。」；
  - 「request creates one request per bot」。
- [ ] **Step 2: `bun test app/tests/market-install.test.ts` 确认失败。**
- [ ] **Step 3: 实现两个文件。** 成功后让调用方失效 `marketKeys.page()` 和 `pluginKeys` 下相关键（返回值里不做，调用方在 Task 6 做）。
- [ ] **Step 4: 测试通过；lint、typecheck。**
- [ ] **Step 5: 提交** `"能力市场：前端数据层与按动作分派的安装、申请"`。

### Task 5: 能力页签与旧地址

**Files:**
- Modify: `app/src/components/resources/resource-tabs.tsx`（页签表加插件、技能、连接器在最前；删 `CAPABILITY_MARKET` 及其画法）
- Create: `app/src/routes/_authed/_app/capabilities.plugins.tsx`、`capabilities.skills.tsx`、`capabilities.connectors.tsx`（先各画 `CapabilitiesShell` 包一个占位 `<MarketScreen tab=… />`，组件在 Task 6 落地；本任务里 `MarketScreen` 先导出一个只渲染标题的最小实现于 `app/src/components/market/market-screen.tsx`）
- Modify: `app/src/routes/_authed/_app/capabilities.index.tsx`（默认转到 `/capabilities/plugins`）
- Modify: `app/src/lib/settings/moves.ts`（删 `/capabilities/plugins`、`/capabilities/skills` 两条旧地址，约 293、336 行）
- Modify: `app/src/components/capabilities/capabilities-shell.tsx`（注释改写成现状）
- Test: 更新 `app/tests/resources-entry-cards.test.tsx`、`app/tests/archive-resource-pages.test.tsx`（或锁落点的那份）、`app/tests/settings-gating.test.tsx` 里涉及的期望；新加 `app/tests/capability-market-tabs.test.tsx`
- Regenerate: TanStack 路由树（照仓库现有做法，`bun run --filter app build` 或项目里生成 `routeTree.gen.ts` 的命令）

**Interfaces:**
- Consumes: 无。
- Produces: 路由 `/capabilities/plugins`、`/capabilities/skills`、`/capabilities/connectors`，search `{ view?: "market" | "mine"; category?: string; page?: number; q?: string }`（与旧 `PluginsSearch` 同形，`validateSearch` 照 `capabilities.knowledge.tsx` 处理数字）；`MarketScreen({ tab, search, onSearch })` 的签名（Task 6 实现内容）。

- [ ] **Step 1: 写失败测试** `capability-market-tabs.test.tsx`：团队版成员进 `/capabilities` 落在 `/capabilities/plugins`；页签依次为 插件、技能、连接器、知识库、WakerFlow、公开项目；`/capabilities/skills` 打开技能页签且是当前页签；没有「能力市场」三格。
- [ ] **Step 2: 跑确认失败。**
- [ ] **Step 3: 实现上述改动，更新受影响的旧测试期望**（只改因本任务落点变化而必然变的断言，不删测试）。
- [ ] **Step 4: `bun test app/tests/capability-market-tabs.test.tsx app/tests/resources-entry-cards.test.tsx app/tests/settings-gating.test.tsx` 及锁旧地址的那份全过；lint、typecheck。**
- [ ] **Step 5: 提交** `"能力市场：能力页签恢复插件、技能、连接器，旧地址不再转去设置"`。

### Task 6: 市场页面：列表、详情抽屉、选员工弹窗

**Files:**
- Modify: `app/src/components/market/market-screen.tsx`
- Create: `app/src/components/market/market-card.tsx`、`app/src/components/market/market-sheet.tsx`、`app/src/components/market/bot-picker.tsx`
- Test: `app/tests/market-screen.test.tsx`

**Interfaces:**
- Consumes: Task 4 的 `marketQueryOptions`、`applyInstall`、`requestInstall`、`outcomeSentence`；Task 5 的路由与 search；`resource-kit.tsx` 的 `QueryState`、`TabEmpty`、`NoMatch`、`Pager`、`SectionHead`、`Tag`、`CARD_FACE`，`SegmentedTabs`，`SearchBox`，`Sheet`。
- Produces: 页面行为（规格 5.1、5.3）：
  - 顶部 `SegmentedTabs`：「插件市场 N / 我的插件 N」（技能页签为「技能市场 / 我的技能」，连接器为「连接器市场 / 我的连接器」）；管理员右侧「管理插件 / 管理技能 / 管理连接器」按钮，分别链 `/settings/connections/apps`、`/settings/connections/skills`、`/settings/connections/apps#team-apps`；技能页签右上「写一个技能」链 `/settings/connections/skills?new=true`。
  - 左栏搜索 + 本页签的分类（`MARKET_CATEGORY_LABEL`，带数量，选中红边）；右边三列卡片，每页 20，`Pager`。
  - 卡片：图标、名字、一句话、`@来源`、状态标签；有装的员工时一行「已装给 N 位员工」。
  - 抽屉：说明、来源、`readOnlyOnly` 时写「只给只读动作；要会改动的动作，请申请」并给「申请更多动作」（走 `requestInstall`）；「装在：A、B」；申请进度；主按钮按 `action`：`install` →「安装到员工…」，`request` →「申请安装…」，`connect-first` →「先连接账号」链 `/settings/connections/apps/$key`，`unavailable` → 灰按钮加原因；有已申请的给「撤回申请」。「按动作调整」链 `/bots/$agentId/setup`（每位已装员工一个）。
  - 选员工弹窗 `BotPicker`：列 `page.bots`，已装预勾，已申请的标「已申请」且不可勾；`install` 时提交 `applyInstall(item, {add, remove})`；`request` 时只收新勾的，提交 `requestInstall`；结果用 `outcomeSentence` 显示在弹窗里；完成后失效 `marketKeys.page()`。`page.bots` 为空时写「你还没有自己的员工」并给「新建员工」链接（照员工页新建入口的地址）。

- [ ] **Step 1: 写失败测试**（打桩 `/api/plugins/market` 返回固定 `MarketPage`）：
  - 「cards per tab」：插件页签只显示 `tab:"plugins"` 的项，分类数量正确，搜索过滤，翻页到第 2 页；
  - 「mine view」：「我的插件」只显示任一 `bots[].installed` 的项；
  - 「install flow」：点卡片 → 「安装到员工…」→ 勾 B、取消 A → 确定 → 断言打到的请求（A 删除、B 新增）并显示 `outcomeSentence` 的句子；
  - 「request flow」：`action.kind:"request"` 显示「申请安装…」，提交后每位一条申请请求；
  - 「pending shown」：`pendingRequestId` 非空的员工在弹窗里标「已申请」且勾选框禁用，抽屉有「撤回申请」；
  - 「admin manage button」：`isAdmin:true` 时有「管理插件」链接，成员没有；
  - 「no bots」：`bots:[]` 时弹窗写「你还没有自己的员工」。
- [ ] **Step 2: 跑确认失败。**
- [ ] **Step 3: 实现组件。** 布局照旧仓库 `xiongbao/app/src/components/resources/plugins-tab.tsx`（提交 `81183a78^`，在 `/home/user/xiongbaowork` 可 `git show` 读到；只参考布局与类名，不搬它的数据逻辑）。
- [ ] **Step 4: 测试通过；lint、typecheck。**
- [ ] **Step 5: 提交** `"能力市场：市场页面、详情抽屉与选员工弹窗"`。

### Task 7: 审批页：合并显示与「同时对所有成员开放」

**Files:**
- Modify: `app/src/components/approvals/access-requests.tsx`
- Modify: `app/src/lib/plugins/access-requests.ts`（`approveAccessRequest(id, options?: { refs?: string[]; openToMembers?: boolean })`）
- Modify: `app/src/components/settings/team/team-skills-section.tsx`（约 180 行「上架后主人可装」的说明改为「成员本来就能把团队技能装给自己的员工；上架只影响它在列表里的位置」——若开关已无任何作用，说明写「这个开关不再影响谁能装」，开关保留）
- Test: `app/tests/access-request-inbox.test.tsx`（若已有同类测试文件则在其中加用例）

**Interfaces:**
- Consumes: Task 2 的 approve body。
- Produces: 收件箱里同一申请人、同一应用的几条待批申请合成一张卡片：「甲 申请把 X 装给 A、B」；卡片上默认只读，「也给会改动的动作」展开现有动作勾选；「同时对所有成员开放」勾选框；「批准」对每条申请调 `approveAccessRequest(id, { refs, openToMembers })`（`openToMembers` 只随第一条发送为真，其余为假，避免重复上架写入），「驳回」逐条驳回。

- [ ] **Step 1: 写失败测试**：两条同人同应用的申请显示为一张卡片，文案含两位员工名；勾「同时对所有成员开放」后批准，第一条请求 body `openToMembers:true`、第二条 `false`；不勾时都为 `false`。
- [ ] **Step 2: 跑确认失败。**
- [ ] **Step 3: 实现。**
- [ ] **Step 4: 测试通过，`bun test app/tests/` 下涉及 approvals 的已有测试不回退；lint、typecheck。**
- [ ] **Step 5: 提交** `"能力市场：审批页合并同一申请、可同时对所有成员开放"`。

### Task 8: 截图给用户确认（不推送）

**Files:**
- Create: `scripts/dev/market-screenshots.ts`（或放在 scratchpad，不进仓库——优先 scratchpad）

- [ ] **Step 1:** 起本地开发环境（端口用 3912，只杀自己起的进程，不碰 3910），用打桩数据或测试库造：一个成员（两位员工）、一个管理员、已上架应用、团队账号应用、主人可给应用、两个技能、一条待批申请。
- [ ] **Step 2:** Playwright 截图（`deviceScaleFactor: 2`）：插件市场、连接器页签里的「申请安装」卡片与抽屉、选员工弹窗（含部分失败汇总）、我的插件、技能市场、审批页的合并卡片。
- [ ] **Step 3:** 截图发给用户，等确认；按反馈改完再推送。

---

## Self-Review 记录

- 规格覆盖：5.1→T5、T6；5.2→T1（分类、列哪些）、T6；5.3→T1（动作）、T4、T6；5.4→T2、T7；5.5→T1（readOnlyOnly）、T3、T6（按动作调整）；5.6 四条→T1、T2（1–3）、T3（4）；技能上架说明→T7；截图→T8；个人版不变→全局约束。
- 类型一致：`MarketItem`/`MarketAction`/`InstallOutcome`/`applyInstall`/`requestInstall`/`outcomeSentence`/`marketKeys` 在 T1、T4、T6 同名。
