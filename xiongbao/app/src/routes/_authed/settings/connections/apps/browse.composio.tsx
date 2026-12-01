import { createFileRoute } from "@tanstack/react-router";
import { BrokerDirectoryPage } from "@/components/manage/broker-directory-page";
import { guardSubpage } from "@/lib/settings/audience";

/**
 * 浏览应用：Composio 的目录（N27、Q07）。两个版本同一页：个人版添加后接着连接，团队版是管理员为团队添加
 * （原来 管理 › 插件 › composio 那一页）。部署跑的不是 Composio 时，目录页自己把人送回连接子页。
 */
export const Route = createFileRoute(
  "/_authed/settings/connections/apps/browse/composio",
)({
  // 添加应用是为整个部署添加：个人版那一个人、团队版的管理员；团队版成员送回连接子页。
  beforeLoad: guardSubpage(
    "team-admin-or-personal",
    "/settings/connections/apps",
  ),
  component: () => <BrokerDirectoryPage provider="composio" />,
});
