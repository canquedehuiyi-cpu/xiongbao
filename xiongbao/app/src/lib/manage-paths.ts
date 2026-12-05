import { useQuery } from "@tanstack/react-query";
import { linkOptions } from "@tanstack/react-router";
import { productName } from "@/lib/brand";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";

export type BrokerDirectory = "composio" | "arcade";

/** 应用列表的名字：设置 › 连接与技能 › 连接（§5.8），两个版本一样。 */
const APPS_LABEL = "连接";

/**
 * 回到应用列表的返回按钮。看得见的字是「连接」（§5.8）；读屏念「返回连接」：应用页上自己就有一个叫「连接」的
 * 按钮（去厂商那边授权），两个同名的控件分不清哪个是走开、哪个是连上。
 */
function backTo<T>(linkProps: T) {
  return { label: APPS_LABEL, ariaLabel: `返回${APPS_LABEL}`, linkProps };
}

/**
 * 应用页的返回按钮：两个版本、不论谁在看，都回连接子页顶上（团队版管理员的工具页、员工页另回团队的应用
 * 一节，见 `managePaths().pluginsBack`）。
 */
export const APPS_BACK = backTo(
  linkOptions({ to: "/settings/connections/apps" }),
);

/**
 * 员工能碰到的东西在哪里设置：两个版本都在设置的话题页下（管理后台解散，Task 28），同一份页面组件，页面之间的
 * 链接都从这里取，不各自写地址。应用在 设置 › 连接与技能 › 连接（Task 22），技能在 › 技能（Task 24），密钥在
 * › 密钥（Task 25），审批与安全的子页（Task 11）、审计记录、模型库两个版本同一处。
 *
 * 只有几处确有差别，按版本取：团队版落到「团队的……」一节（团队的应用、团队的电脑、团队的模型）或团队管理，个人版
 * 没有这些节，落到自己的那一节；个人版每位员工都有已连接应用的每个工具，没有单个工具、单个员工的页。旧的 `/admin`
 * 地址只由 `SETTINGS_MOVES` 接（§7），这里不写。
 */
export function managePaths(edition: "team" | "personal") {
  const team = edition === "team";
  // 应用列表：团队版是连接子页里团队的应用一节（U11），个人版是连接子页本身（U04）。
  const appsList = () =>
    team
      ? linkOptions({ to: "/settings/connections/apps", hash: "team-apps" })
      : linkOptions({ to: "/settings/connections/apps" });
  const appPage = (key: string) =>
    linkOptions({ to: "/settings/connections/apps/$key", params: { key } });
  return {
    /*
     * What the list of apps is called where a back button names it: 连接 in both editions (§5.8).
     * A back button says it through `pluginsBack`, which also gives it the spoken name 返回连接: an
     * app's page has a Connect button of its own called 连接.
     */
    pluginsLabel: APPS_LABEL,
    plugins: appsList,
    // 工具页、员工页、目录页是管理员从团队的应用一节进去的，回到那一节；个人版回连接子页顶上。
    pluginsBack: () => backTo(appsList()),
    // 应用页（Task 22）：两个版本、管理员和成员同一页，团队版管理员多一节团队设置。
    plugin: appPage,
    /*
     * 个人版落在应用页本身：每位员工都有已连接应用的每个工具，没有单个工具、单个员工的页。见服务器的
     * `personal-defaults.ts`。
     */
    pluginTool: (key: string, tool: string) =>
      team
        ? linkOptions({
            to: "/settings/connections/apps/$key/tools/$tool",
            params: { key, tool },
          })
        : appPage(key),
    pluginBot: (key: string, agentId: string) =>
      team
        ? linkOptions({
            to: "/settings/connections/apps/$key/bots/$agentId",
            params: { key, agentId },
          })
        : appPage(key),
    // 按地址添加（own-apps 规格 §5.6）：团队版加到「我的应用」，管理员带 `preset` 加成站点预置。
    newCustomApp: (target: "own" | "preset") =>
      target === "preset"
        ? linkOptions({
            to: "/settings/connections/apps/new",
            search: { target: "preset" },
          })
        : linkOptions({ to: "/settings/connections/apps/new" }),
    brokerDirectory: (directory: BrokerDirectory) =>
      directory === "composio"
        ? linkOptions({ to: "/settings/connections/apps/browse/composio" })
        : linkOptions({ to: "/settings/connections/apps/browse/arcade" }),
    // 技能子页里团队的技能一节（U23；个人版的技能管理同一个锚点，U26）；写技能、详情是它下面的两页。
    skills: () =>
      linkOptions({ to: "/settings/connections/skills", hash: "team-skills" }),
    newSkill: () => linkOptions({ to: "/settings/connections/skills/new" }),
    skill: (slug: string) =>
      linkOptions({
        to: "/settings/connections/skills/$slug",
        params: { slug },
      }),
    // 设置 › 连接与技能 › 密钥（U19–U22）；添加密钥是它下面的一页。两个版本同名同地址（§5.8）。
    credentialsLabel: "密钥",
    credentials: () => linkOptions({ to: "/settings/connections/keys" }),
    newCredential: () => linkOptions({ to: "/settings/connections/keys/new" }),
    // 电脑与设备里团队的电脑一节（U51），个人版的电脑一节（U52）。
    computers: () =>
      linkOptions({
        to: "/settings/devices",
        hash: team ? "team-computers" : "this-computer",
      }),
    /*
     * What the trail is called, on its page and wherever another page sends a person to it: 审计记录
     * in both editions, a page under 审批与安全. In the personal edition a person reads what their own
     * Bots did; in the team edition an admin reads everybody's.
     */
    auditLabel: "审计记录",
    audit: () => linkOptions({ to: "/settings/approvals/audit" }),
    /*
     * 审批与安全里团队版管理员那几行指向的子页（N17、N18、N04、N45）。个人版进不去这些页（守卫送回
     * /settings），两个版本一样只是为了形状一致。
     */
    reviewerGuidance: () => linkOptions({ to: "/settings/approvals/guidance" }),
    describeTeamRules: () =>
      linkOptions({ to: "/settings/approvals/describe" }),
    boundaries: () => linkOptions({ to: "/settings/approvals/boundaries" }),
    whatIf: () => linkOptions({ to: "/settings/approvals/what-if" }),
    // 能力开关（使用员工等）在 团队管理 › 权限 一节（U55）；个人版没有这一页，回到设置。
    capabilities: () =>
      team
        ? linkOptions({ to: "/settings/team", hash: "permissions" })
        : linkOptions({ to: "/settings" }),
    // 员工与模型里的模型库（U33）。
    modelLibrary: () =>
      linkOptions({ to: "/settings/models", hash: "model-library" }),
    // 团队的模型一节（提供方、允许的模型，U34）；个人版没有团队的模型，「去允许」也落在模型库。
    providers: () =>
      linkOptions({
        to: "/settings/models",
        hash: team ? "team-models" : "model-library",
      }),
    /** What a sentence calls the product itself: its name alone, "本部署" for an admin. */
    deploymentName: team ? "本部署" : productName(),
    /** Which edition these paths are for, for the sentences that differ beyond a name. */
    edition,
  };
}

/** A name from these paths at the start of a sentence: "This deployment", and "XiongBao" as it is. */
export function atStart(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export type ManagePaths = ReturnType<typeof managePaths>;

/**
 * The paths for this deployment. The edition is read once per page load and cached for good, so
 * this is a lookup, not a request; until it answers, the team edition's paths, which are what every
 * deployment from before the switch has.
 */
export function useManagePaths(): ManagePaths {
  const { data } = useQuery(deploymentCapabilitiesQueryOptions());
  return managePaths(data?.edition ?? "team");
}
