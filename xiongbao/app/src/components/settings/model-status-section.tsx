import { IconCpu, IconRobot, IconUsers } from "@tabler/icons-react";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment } from "react";
import { PageEmpty, PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { type AgentProfile, agentListQueryOptions } from "@/lib/agents/queries";
import { agentReadinessQueryOptions } from "@/lib/agents/readiness";
import { testModelMutationOptions } from "@/lib/models/mutations";
import { modelCatalogueQueryOptions } from "@/lib/models/queries";
import { useSettingsAudience } from "@/lib/settings/audience";
import {
  modelStatusLine,
  type StatusLine,
  sourceLabel,
} from "@/lib/settings/status-words";
import { cn } from "@/lib/utils";

/**
 * 员工与模型 › 员工能不能跑（`#model-status`，spec §5.3.2、§5.5、§16.1）：本人的每位员工一行，写实际运行的
 * 模型、来源和状态；不能派活的写原因和下一步。判定是服务器的（`GET /api/agents/:id/readiness`，与运行入口
 * 同一判定），每位员工打开页面时读一次，不轮询，也不发模型测试。点员工去它自己的模型设置（那页不搬）。
 * 末行只读：部署默认模型。
 */
export function ModelStatusSection() {
  return (
    <SettingsSection
      description="每位员工现在能不能派活，用的是哪个模型。点员工可以去改它的模型。"
      id="model-status"
      title="员工能不能跑"
    >
      <StatusRows />
    </SettingsSection>
  );
}

function StatusRows() {
  const agents = useQuery(agentListQueryOptions());
  if (agents.isPending) return null;
  if (agents.error) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        {agents.error.message || "读不到你的员工。请刷新页面。"}
      </p>
    );
  }
  const mine = agents.data.filter((agent) => agent.mine);
  return (
    <>
      {mine.length === 0 ? (
        <PageEmpty icon={IconUsers} title="还没有员工">
          有了员工以后，这里会写它能不能派活。
        </PageEmpty>
      ) : null}
      <PageRows>
        {mine.map((agent) => (
          <Fragment key={agent.id}>
            <AgentRow agent={agent} />
            <Separator />
          </Fragment>
        ))}
        <DeploymentDefaultRow agents={mine} />
      </PageRows>
    </>
  );
}

/** 「部署默认模型：<名字>」：取员工 readiness 里的那一份，一位员工都读不到时问模型目录。 */
function DeploymentDefaultRow({ agents }: { agents: AgentProfile[] }) {
  // 与各行同一个查询键：不多发请求，员工的行读完后这一行跟着有名字。
  const readiness = useQueries({
    queries: agents.map((agent) => agentReadinessQueryOptions(agent.id)),
  });
  const fromReadiness = readiness
    .map((query) => query.data?.deploymentDefault)
    .find((name): name is string => Boolean(name));
  const settled = readiness.every((query) => !query.isPending);
  const catalogue = useQuery({
    ...modelCatalogueQueryOptions(),
    enabled: settled && !fromReadiness,
  });
  const name = fromReadiness ?? catalogue.data?.default ?? null;
  return (
    <Item size="sm">
      <ItemMedia variant="icon">
        <IconCpu />
      </ItemMedia>
      <ItemContent>
        <ItemTitle>部署默认模型</ItemTitle>
      </ItemContent>
      <ItemActions>
        <span className="text-muted-foreground text-sm">
          {name ?? (!settled || catalogue.isFetching ? "" : "读不到")}
        </span>
      </ItemActions>
    </Item>
  );
}

/**
 * 一位员工一行。整行可点去员工设置：名字是链接，用 `after:absolute after:inset-0` 铺满整行；下一步的按钮和
 * 链接浮在它上面（`relative z-10`）。这里不用 `Item` 的 `render` 把整行变成链接，因为行里还有别的链接和按钮，
 * 链接里不能再套链接。
 */
function AgentRow({ agent }: { agent: AgentProfile }) {
  const audience = useSettingsAudience();
  const readiness = useQuery(agentReadinessQueryOptions(agent.id));
  const r = readiness.data;
  let summary = "";
  let line: StatusLine | null = null;
  if (readiness.error) {
    summary = "读不到这位员工现在能不能派活";
  } else if (r) {
    const modelLabel = r.model ?? "部署默认模型";
    const source = sourceLabel(r.source, r.deploymentDefault);
    line = modelStatusLine(r, {
      isAdmin: audience.isAdmin,
      edition: audience.edition,
      modelLabel,
      sourceLabel: source,
    });
    summary =
      r.verdict === "blocked"
        ? `${r.model ? `${modelLabel} · 来自${source}` : source} · ${line.text}`
        : line.text;
  }
  /*
   * 「再测一次」「测试」重测员工绑的模型库条目；没绑（`modelRef` 空）就没有可测的，不画一个点不动的按钮。
   * 整行仍然可点去员工设置。
   */
  const next =
    line?.next && !(line.next.action === "retest" && !agent.modelRef)
      ? line.next
      : null;
  return (
    <Item className="relative transition-colors hover:bg-muted/50" size="sm">
      <ItemMedia variant="icon">
        <IconRobot />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle>
          <Link
            className="outline-none after:absolute after:inset-0 focus-visible:underline focus-visible:after:ring-2 focus-visible:after:ring-ring/60 focus-visible:after:ring-inset"
            params={{ agentId: agent.id }}
            to="/bots/$agentId/setup"
          >
            {agent.name}
          </Link>
        </ItemTitle>
        {summary ? (
          <ItemDescription className="line-clamp-none">
            <span
              className={cn(
                "block",
                line?.tone === "blocked" || readiness.error
                  ? "text-destructive"
                  : null,
              )}
            >
              {summary}
            </span>
            {line?.detail ? <span className="block">{line.detail}</span> : null}
            {readiness.error?.message ? (
              <span className="block">{readiness.error.message}</span>
            ) : null}
            {line?.alt ? <NextStep alt step={line.alt} /> : null}
          </ItemDescription>
        ) : null}
      </ItemContent>
      {next ? (
        <ItemActions className="relative z-10">
          <NextStep agent={agent} step={next} />
        </ItemActions>
      ) : null}
    </Item>
  );
}

/** 下一步：有地址的是链接，「再测一次」「测试」重测员工绑的模型库条目，其余（告诉管理员）只是一句话。 */
function NextStep({
  agent,
  alt = false,
  step,
}: {
  agent?: AgentProfile;
  alt?: boolean;
  step: NonNullable<StatusLine["next"]> | NonNullable<StatusLine["alt"]>;
}) {
  const queryClient = useQueryClient();
  const test = useMutation(testModelMutationOptions(queryClient));
  const modelId = agent?.modelRef ?? null;
  if (step.to) {
    return alt ? (
      <Link
        {...step.to}
        className="relative z-10 block underline underline-offset-2"
      >
        {step.label}
      </Link>
    ) : (
      // 去别处的一步是链接（读屏读作链接），只是画成按钮的样子。
      <Link
        {...step.to}
        className={buttonVariants({ size: "sm", variant: "outline" })}
      >
        {step.label}
      </Link>
    );
  }
  if ("action" in step && step.action === "retest") {
    // 没有绑模型库条目就没有可测的东西；调用方已经不画这一步，这里只兜底。
    if (!modelId) return null;
    return (
      <Button
        disabled={test.isPending}
        onClick={() => test.mutate(modelId)}
        size="sm"
        variant="outline"
      >
        {test.isPending ? "正在测试…" : step.label}
      </Button>
    );
  }
  return (
    <span className={cn("text-muted-foreground text-sm", alt ? "block" : "")}>
      {step.label}
    </span>
  );
}
