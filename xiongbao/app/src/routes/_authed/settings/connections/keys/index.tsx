import { createFileRoute } from "@tanstack/react-router";
import { CredentialsPage } from "@/components/manage/credentials-page";
import { guardSubpage } from "@/lib/settings/audience";

/**
 * 设置 › 连接与技能 › 密钥（spec §5.3.4 `#keys`，N02、L01）：原来团队版的 管理 › 凭据 与个人版的 设置 › 密钥合成
 * 一页，画的是`CredentialsPage`（X11 删了本产品的对话框版）。旧地址由 U19、U21 带来，部署清单发的就是
 * 它们。团队版只有管理员进得来（话题页上那一节叫「团队的密钥」），成员送回连接与技能；个人版是本人的「你的密钥」。
 */
export const Route = createFileRoute("/_authed/settings/connections/keys/")({
  beforeLoad: guardSubpage("team-admin-or-personal", "/settings/connections"),
  component: CredentialsPage,
});
