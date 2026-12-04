import { createFileRoute } from "@tanstack/react-router";
import { BrokerDirectoryPage } from "@/components/manage/broker-directory-page";

/**
 * 浏览应用：Composio 的目录（N27、Q07）。两个版本同一页：个人版添加后接着连接；团队版人人都能进，添加的应用
 * 进看的人自己的「我的应用」，管理员可以明说加成站点预置（own-apps 规格 §5.6）。部署跑的不是 Composio 时，
 * 目录页自己把人送回连接子页。
 */
export const Route = createFileRoute(
  "/_authed/settings/connections/apps/browse/composio",
)({
  // 不设守卫：团队版每个人都能往「我的应用」里加平台上的应用（own-apps 规格 §5.6）。
  component: () => <BrokerDirectoryPage provider="composio" />,
});
