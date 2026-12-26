/*
 * 平台管理（原 `routes/_authed/_app/platform.tsx` 的页面主体，挂在 团队管理 › 平台管理 `/settings/team/platform`；
 * 旧地址 `/admin/platform`、`/platform` 由 U59、U60 转来）。服务端只认 `role === "admin"`。暂停租户要二次确认。
 */

import { IconBuildingSkyscraper, IconChartBar } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { StatusBadge } from "@/components/admin/admin-kit";
import {
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import {
  TOKEN_SCOPE_CAPTION,
  type TokenUsage,
  tokenReadout,
} from "@/lib/quota/queries";

type TenantRow = {
  id: string;
  email: string;
  name: string | null;
  plan: string;
  wakers: number;
  activeRoutines: number;
  suspended: boolean;
  /** 不是这里停的：熊宝账号停用了，或者公司目录里停用了。要那边启用，这里恢复不了。 */
  heldBy?: "account" | "directory";
  createdAt: string;
};

const HELD_BY = {
  account: "熊宝账号已停用",
  directory: "公司目录已停用",
} as const;

const restorable = (tenant: TenantRow) => tenant.suspended && !tenant.heldBy;

async function loadTenants(): Promise<TenantRow[]> {
  const response = await fetch("/api/platform/tenants", {
    credentials: "include",
  });
  if (!response.ok) return [];
  const body = (await response.json()) as { tenants?: TenantRow[] };
  return body.tenants ?? [];
}

/**
 * 租户一行的第二行：有名字时先写地址（标题是名字），再写套餐、员工数、定时任务数。
 *
 * 原来是一张六列的表，手机宽度下只看得到「租户」一列，其余列被裁在表格右边（PR5 截图）。设置页一律用行列表
 * （xiongbao-screen-layout），这些数字放进描述，窄屏照样换行看全。
 */
function tenantFacts(tenant: TenantRow): string {
  return [
    ...(tenant.name ? [tenant.email] : []),
    tenant.plan,
    `${tenant.wakers.toLocaleString("zh-CN")} 位员工`,
    `${tenant.activeRoutines.toLocaleString("zh-CN")} 个定时任务`,
  ].join(" · ");
}

export function PlatformPage() {
  const queryClient = useQueryClient();
  const tenants = useQuery({
    queryKey: ["platform", "tenants"],
    queryFn: loadTenants,
  });
  const act = useMutation({
    mutationFn: async (input: { id: string; verb: "suspend" | "restore" }) => {
      await fetch(`/api/platform/tenants/${input.id}/${input.verb}`, {
        method: "POST",
        credentials: "include",
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["platform", "tenants"] });
    },
  });
  /*
   * Suspending stops a whole workspace, so it is asked twice: the row's button opens this, and only
   * the dialog's own button sends it. Restoring gives something back and goes straight through.
   */
  const [suspending, setSuspending] = useState<TenantRow | null>(null);
  const rows = tenants.data ?? [];

  return (
    <PageShell
      backButton={{
        label: "团队管理",
        linkProps: { to: "/settings/team", hash: "platform" },
      }}
      description="这个部署服务的所有租户，以及对单个租户的两个操作。"
      title="平台管理"
    >
      <PageSection className="mt-6" title="租户">
        {tenants.isPending ? (
          <p className="mt-2 text-muted-foreground text-sm" role="status">
            正在读取租户…
          </p>
        ) : rows.length === 0 ? (
          <p className="mt-2 text-muted-foreground text-sm">
            没有可以显示的租户。
          </p>
        ) : (
          <PageRows>
            {rows.map((tenant, index) => (
              <Fragment key={tenant.id}>
                {index > 0 ? <Separator /> : null}
                <Item size="sm">
                  <ItemMedia variant="icon">
                    <IconBuildingSkyscraper />
                  </ItemMedia>
                  {/*
                   * 描述允许在任意处换行（长邮箱），那会把这一列的最小宽度压到一个字：给它一个下限，放不下时让
                   * 右边的状态和按钮换到下一行，而不是把名字挤成一字一行（手机宽度）。
                   */}
                  <ItemContent className="min-w-32">
                    <ItemTitle className="line-clamp-none w-auto [overflow-wrap:anywhere]">
                      {tenant.name ?? tenant.email}
                    </ItemTitle>
                    <ItemDescription className="line-clamp-none [overflow-wrap:anywhere]">
                      {tenantFacts(tenant)}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="flex-wrap">
                    <StatusBadge
                      tone={tenant.suspended ? "attention" : "positive"}
                    >
                      {tenant.heldBy
                        ? HELD_BY[tenant.heldBy]
                        : tenant.suspended
                          ? "已暂停"
                          : "正常"}
                    </StatusBadge>
                    <Button
                      disabled={act.isPending}
                      onClick={() =>
                        restorable(tenant)
                          ? act.mutate({ id: tenant.id, verb: "restore" })
                          : setSuspending(tenant)
                      }
                      size="sm"
                      variant={restorable(tenant) ? "outline" : "destructive"}
                    >
                      {restorable(tenant) ? "恢复" : "暂停"}
                    </Button>
                  </ItemActions>
                </Item>
              </Fragment>
            ))}
          </PageRows>
        )}
      </PageSection>

      <Dialog
        onOpenChange={(open) => (open ? null : setSuspending(null))}
        open={suspending !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>暂停这个租户？</DialogTitle>
            <DialogDescription>
              {suspending
                ? `${suspending.name ?? suspending.email} 的成员和员工会立刻停下来，直到你在这里恢复它。`
                : null}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button
              onClick={() => setSuspending(null)}
              size="sm"
              type="button"
              variant="ghost"
            >
              取消
            </Button>
            <Button
              disabled={act.isPending}
              onClick={() => {
                if (suspending)
                  act.mutate({ id: suspending.id, verb: "suspend" });
                setSuspending(null);
              }}
              size="sm"
              type="button"
              variant="destructive"
            >
              暂停租户
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TenantUsageAndAudit />
    </PageShell>
  );
}

type TenantUsageRow = {
  tenantId: string;
  email: string;
  name: string | null;
  usage: TokenUsage;
};

type TenantUsagePage = {
  period: string;
  tenants: TenantUsageRow[];
  nextOffset: number | null;
};

type AuditEventRow = {
  id: string;
  eventType: string;
  targetType: string;
  targetId: string | null;
  initiatorKind: string;
  createdAt: string;
};

/** Tenants per page of the usage table. */
const USAGE_PAGE = 50;

/** The server's own sentence when it refused, so a 403 or 503 is not drawn as an empty list. */
async function readJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { credentials: "include" });
  const body = (await response.json().catch(() => null)) as
    | (T & { error?: string })
    | null;
  if (!response.ok || body === null)
    throw new Error(body?.error ?? `请求失败（HTTP ${response.status}）`);
  return body;
}

/**
 * Spec J5: every tenant's model tokens this month (the same count each tenant's own plan panel
 * shows, K2) and one tenant's audit trail. Both read across tenants, so the server answers only an
 * administrator holding the admin capability.
 */
export function TenantUsageAndAudit() {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<TenantUsageRow | null>(null);
  const usage = useQuery({
    queryKey: ["platform", "usage", offset],
    queryFn: () =>
      readJson<TenantUsagePage>(
        `/api/platform/usage?limit=${USAGE_PAGE}&offset=${offset}`,
      ),
  });
  const audit = useQuery({
    queryKey: ["platform", "audit", selected?.tenantId],
    queryFn: () =>
      readJson<{ events: AuditEventRow[] }>(
        `/api/platform/tenants/${encodeURIComponent(selected?.tenantId ?? "")}/audit?limit=20`,
      ),
    enabled: selected !== null,
  });
  const page = usage.data;
  return (
    <>
      <PageSection
        className="mt-10"
        description={TOKEN_SCOPE_CAPTION}
        title={
          page ? `按租户的 Token 用量（${page.period}）` : "按租户的 Token 用量"
        }
      >
        {usage.isPending ? (
          <p className="mt-3 text-muted-foreground text-sm" role="status">
            正在加载用量…
          </p>
        ) : usage.error ? (
          <p className="mt-3 text-destructive text-sm" role="alert">
            {usage.error.message}
          </p>
        ) : (page?.tenants ?? []).length === 0 && offset === 0 ? (
          <p className="mt-3 text-muted-foreground text-sm">
            这个月还没有租户的用量。
          </p>
        ) : (
          <>
            <PageRows>
              {(page?.tenants ?? []).map((row, index) => (
                <Fragment key={row.tenantId}>
                  {index > 0 ? <Separator /> : null}
                  <Item size="sm">
                    <ItemMedia variant="icon">
                      <IconChartBar />
                    </ItemMedia>
                    <ItemContent className="min-w-32">
                      <ItemTitle className="line-clamp-none w-auto [overflow-wrap:anywhere]">
                        {row.name ?? row.email}
                      </ItemTitle>
                      <ItemDescription className="line-clamp-none [overflow-wrap:anywhere]">
                        {row.name ? `${row.email} · ` : ""}调用{" "}
                        {row.usage.calls.toLocaleString("zh-CN")} 次 ·{" "}
                        <span>{tokenReadout(row.usage)}</span>
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <Button
                        aria-pressed={selected?.tenantId === row.tenantId}
                        onClick={() => setSelected(row)}
                        size="sm"
                        type="button"
                        variant={
                          selected?.tenantId === row.tenantId
                            ? "default"
                            : "outline"
                        }
                      >
                        查看审计
                      </Button>
                    </ItemActions>
                  </Item>
                </Fragment>
              ))}
            </PageRows>
            {offset > 0 || page?.nextOffset != null ? (
              <div className="mt-3 flex gap-2">
                {offset > 0 ? (
                  <Button
                    onClick={() => setOffset(Math.max(0, offset - USAGE_PAGE))}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    上一页
                  </Button>
                ) : null}
                {page?.nextOffset != null ? (
                  <Button
                    onClick={() => setOffset(page.nextOffset ?? 0)}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    下一页
                  </Button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </PageSection>
      {selected ? (
        <PageSection
          className="mt-10"
          description="最近 20 条，最新在前。"
          title={`${selected.name ?? selected.email} 的审计记录`}
        >
          {audit.isPending ? (
            <p className="mt-3 text-muted-foreground text-sm" role="status">
              正在加载审计记录…
            </p>
          ) : audit.error ? (
            <p className="mt-3 text-destructive text-sm" role="alert">
              {audit.error.message}
            </p>
          ) : (audit.data?.events ?? []).length === 0 ? (
            <p className="mt-3 text-muted-foreground text-sm">
              这个租户还没有审计记录。
            </p>
          ) : (
            <ul
              aria-label="审计记录"
              className="mt-4 divide-y divide-border overflow-hidden rounded-[14px] border border-border bg-card text-[13px] shadow-[inset_0_1px_0_rgb(255_255_255/0.03)]"
            >
              {(audit.data?.events ?? []).map((event) => (
                <li
                  className="grid grid-cols-1 gap-x-4 gap-y-1 px-4 py-[10px] sm:grid-cols-[150px_minmax(0,1fr)_minmax(0,1fr)]"
                  key={event.id}
                >
                  <span className="font-mono text-[12px] text-muted-foreground tabular-nums">
                    {new Date(event.createdAt).toLocaleString("zh-CN")}
                  </span>
                  <span className="break-all font-medium">
                    {event.eventType}
                  </span>
                  <span className="break-all text-muted-foreground">
                    {event.targetType}
                    {event.targetId ? ` · ${event.targetId}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </PageSection>
      ) : null}
    </>
  );
}
