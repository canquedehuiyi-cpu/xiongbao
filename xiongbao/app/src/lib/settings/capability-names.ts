import type { CapabilityKey } from "@/lib/enterprise/queries";

/**
 * 团队管理 › 权限里 12 个能力开关的名字和描述（spec §5.8）。服务器发来的 `title`、`description` 是英文
 * （`server/src/admin/capabilities.ts`），按 3.1 不改服务器，所以前端按能力 id 在这里取中文，不再显示服务器的
 * 那两句。权限一节、按角色和用户组例外设置的对话框、用一句话描述页都读这一处，一个开关只有一个名字。
 *
 * 描述说开关打开时谁能做什么（开关行即时生效，描述用现在时说后果）。「成员可以保存个人规则」挡的是保存规则
 * 这个动作，规则生不生效是审批与安全里的另一个开关，两处描述互相点名（§5.4）。
 */
export const CAPABILITY_NAMES: Record<
  CapabilityKey,
  { title: string; description: string }
> = {
  useBots: {
    title: "使用员工",
    description: "成员可以和员工对话，让员工以自己的名义干活。",
  },
  cloudBrowser: {
    title: "员工电脑上的浏览器",
    description: "员工可以操作它电脑上的浏览器。",
  },
  cloudNetwork: {
    title: "员工电脑联网",
    description: "员工的电脑可以连上互联网，能连到哪里由网络规则决定。",
  },
  cloudComputer: {
    title: "员工电脑",
    description: "员工可以在它的电脑上运行命令、读写文件。",
  },
  localComputer: {
    title: "访问本人的电脑",
    description: "员工可以使用成员自己电脑上的文件夹和命令。",
  },
  customRules: {
    title: "成员可以保存个人规则",
    description:
      "成员可以保存自己的「总是允许」和「先问」规则。这些规则能不能放宽审批，在 审批与安全 › 成员的个人规则可以放宽审批 里设置。",
  },
  passwordManager: {
    title: "保存登录信息",
    description: "成员可以保存网站的登录信息，交给员工的浏览器去登录。",
  },
  slackTeams: {
    title: "把员工加进 Slack 和 Teams",
    description: "成员可以把员工接进 Slack 或 Teams 的对话。",
  },
  teamBots: {
    title: "发布团队 Bot",
    description: "成员可以把一位员工发布给整个团队使用。",
  },
  ownerApps: {
    title: "把自己连接的应用给自己的员工",
    description: "成员可以让自己的员工使用自己连接的应用。",
  },
  isolatedComputers: {
    title: "独立运行",
    description: "成员可以给员工一台它自己的电脑，不和本人共用。",
  },
  proactive: {
    title: "主动巡检",
    description: "员工在后台查看大家连接的应用，有需要处理的事就告诉本人。",
  },
};

/** 服务器可能发来前端还不认识的能力：只画认识的，免得把它的英文名露出来。 */
export function isKnownCapability(
  capability: string,
): capability is CapabilityKey {
  return Object.hasOwn(CAPABILITY_NAMES, capability);
}
