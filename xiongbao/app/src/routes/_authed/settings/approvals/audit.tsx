import { useQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  useNavigate,
  useSearch,
} from "@tanstack/react-router";
import { z } from "zod";
import { AuditPage } from "@/components/manage/audit-page";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { guardSubpage } from "@/lib/settings/audience";

/**
 * 审计记录（N44）：审批与安全的子页，一页按受众画。个人版人人进得去，看自己的员工；团队版只有管理员
 * 进得去，看所有人的员工，另有提问框和筛选标签；团队成员被送回审批与安全。旧地址 `/admin/audit`（U48）
 * 和个人版的 `/settings/activity`（U49）都转到这里。
 *
 * `bot` narrows the trail to one employee, which is how an employee's own activity page links here.
 *  `AuditPage`（提问框、筛选标签、每行的「为什么？」、按动作合并行、事件搜索）；操作录制在
 * 审批与安全的「记录与导出」一节，这里不重复画。
 */
export const Route = createFileRoute("/_authed/settings/approvals/audit")({
  validateSearch: z.object({ bot: z.string().optional() }),
  beforeLoad: guardSubpage("team-admin-or-personal", "/settings/approvals"),
  component: AuditRecordsPage,
});

const BACK = {
  label: "审批与安全",
  linkProps: { to: "/settings/approvals" as const, hash: "audit" },
};

/**
 * Search is read without `strict`, so the page also renders where it is mounted on a route of
 * another name, as the audit tests do. The route's own `validateSearch` has already checked it.
 * 版本由守卫先读好，所以第一次画就知道是哪一版，不会先画团队版的提问框再收起。
 */
function AuditRecordsPage() {
  const { bot } = useSearch({ strict: false }) as { bot?: string };
  const navigate = useNavigate();
  const personal =
    useQuery(deploymentCapabilitiesQueryOptions()).data?.edition === "personal";
  return (
    <AuditPage
      ask={!personal}
      backButton={BACK}
      bot={bot}
      description={
        personal
          ? "看看你的员工做了什么，以及哪些动作被放行、被拦下或没有发生。"
          : undefined
      }
      onClearBot={() => navigate({ to: "/settings/approvals/audit" })}
    />
  );
}
