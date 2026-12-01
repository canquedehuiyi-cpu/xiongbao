import { createFileRoute } from "@tanstack/react-router";
import { NewCredentialPage } from "@/components/manage/new-credential-page";
import { guardSubpage } from "@/lib/settings/audience";

/**
 * 添加密钥（N03、L02）：原来的 管理 › 凭据 › 添加凭据 与个人版 设置 › 密钥 › 添加凭据，旧地址由 U20、U22 带来。
 * 密钥是整个部署的，所以团队版只有管理员进得来，成员送回连接与技能；个人版人人（那一个人）进得来。
 */
export const Route = createFileRoute("/_authed/settings/connections/keys/new")({
  beforeLoad: guardSubpage("team-admin-or-personal", "/settings/connections"),
  component: NewCredentialPage,
});
