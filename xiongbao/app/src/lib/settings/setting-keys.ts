/**
 * 每个键恰好对应一个可写控制；控制上写 `data-setting-key={key}`，只读行不带。
 *
 * 键名规则：写哪份数据就叫什么——审批偏好 `approvals.*`、团队审批 `approvals.team.*`、
 * 能力开关 `capability.<id>`、企业设置 `enterprise.<EnterpriseSettings 的键>`、
 * 网络策略 `network.policy.*`。整份数据只有一处入口的，可以只有一段（`logins`）。
 *
 * 后续 PR 把自己搬进来的设置键追加到这里；`tests/settings-render-once.test.tsx` 逐受众检查
 * 它们在所有话题页里恰好出现一次，`tests/settings-single-writer.test.ts` 检查写它们的
 * mutation 只被一个组件文件引用。
 */
export const SETTING_KEYS: readonly string[] = [
  "account.name",
  "account.instructions",
  "appearance.theme",
  "appearance.skin",
  "appearance.messageList",
  "appearance.nextSteps",
  "approvals.enabled",
  "approvals.autoReview",
  "approvals.hostCommands",
  "approvals.rules",
  "approvals.sharedConsents",
  "approvals.team.enforceAutoReview",
  "approvals.team.customRulesEnabled",
  "approvals.team.enforceDangerousCommands",
  "approvals.team.hostCommandsCap",
  "approvals.team.actionKinds.sending",
  "approvals.team.actionKinds.deleting",
  "approvals.team.actionKinds.sharing",
  "approvals.team.actionKinds.publishing",
  "approvals.team.desktopActionWords",
  "approvals.team.rules",
  "enterprise.actionRecording",
  "network.policy.organization",
  "enterprise.inactiveComputerDays",
  // 员工与模型（Task 19）。唯一的白名单开关「只用允许的模型」写 `modelAllowlist.enabled`，记在
  // `enterprise.modelAllowlist`；打开允许的模型对话框的那一行写 `modelAllowlist.models`，按它写的数据
  // 叫 `enterprise.modelAllowlist.models`（§5.1.5，同 actionKinds 的子键）。
  "enterprise.modelAllowlist",
  "enterprise.modelAllowlist.models",
  // 模型库的「接入」：人人都有，两个版本都有。
  "models.library",
  // 连接与技能（Task 21）：连接子页 MCP 服务器一节的开关「只用已批准的 MCP 服务器」写 `mcpAllowlist`。
  // 每个服务器的批准开关个数随部署变，同网络的分组行一样不带键。
  "enterprise.mcpAllowlist",
  // 连接与技能（Task 25）：从对话中学习的开关写本人的 `learning.enabled`；登录信息那一行带 `logins`，它打开的
  // 已保存的登录子页里只有删除（删除不算设置，不带键），同「允许的模型」那一行带它打开的对话框写的数据。
  // 一段的键名照 brief 原样（`logins`），键名规则里的点分段因此可以没有。
  "learning.enabled",
  "logins",
  // 主动与通知（Task 26）：团队的主动巡检里「每日上限」那一行打开对话框，写 `proactiveDailyRuns`。同一节的
  // 「主动巡检」一行只读组织层的 `capability.proactive`，不带键（开关在权限里，§5.4）。
  "enterprise.proactiveDailyRuns",
  // 团队管理（Task 27）：权限一节的 12 个能力开关（组织层，`capability.<能力 id>`），和打开按角色和用户组例外
  // 设置对话框的那一行（`capability.overrides`，它写的是各角色、各用户组的同一批开关）。主动与通知里那一行只读
  // `capability.proactive`，开关在这里。
  "capability.useBots",
  "capability.cloudBrowser",
  "capability.cloudNetwork",
  "capability.cloudComputer",
  "capability.localComputer",
  "capability.customRules",
  "capability.passwordManager",
  "capability.slackTeams",
  "capability.teamBots",
  "capability.ownerApps",
  "capability.isolatedComputers",
  "capability.proactive",
  "capability.overrides",
  // 登录一节的强制 SSO；身份提供方一节的添加按钮（整份数据只有这一个入口，一段键名，同 `logins`）。
  "enterprise.ssoRequired",
  "identityProviders",
];
