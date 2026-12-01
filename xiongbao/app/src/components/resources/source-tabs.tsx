import { IconPlus } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { shortName } from "@/lib/brand";
import { wakerFlowsQueryOptions } from "@/lib/wakerflows";
import { ResourceCard, textMatch } from "./capability-tabs";
import {
  CardGrid,
  NoMatch,
  QueryState,
  TabEmpty,
  TabHeader,
  TabSearch,
  Tag,
} from "./resource-kit";

type SearchProps = { query: string; onQuery: (value: string) => void };

/**
 * 能力与资源 › WakerFlow: the workspace's Flows as cards, with the way to the standalone page
 * (`/wakerflows`, story WF1) where they are written, edited and run.
 */
export function WakerFlowsTab({ query, onQuery }: SearchProps) {
  const flows = useQuery(wakerFlowsQueryOptions());
  const rows = flows.data ?? [];
  const visible = rows.filter((flow) =>
    textMatch(query, flow.name, flow.description),
  );
  const newButton = (
    <Button
      render={(props) => <Link search={{}} to="/wakerflows/new" {...props} />}
    >
      <IconPlus />
      新建
    </Button>
  );
  return (
    <>
      <TabHeader
        actions={
          <>
            {rows.length > 0 ? newButton : null}
            <Button
              render={(props) => <Link to="/wakerflows" {...props} />}
              variant="outline"
            >
              打开 WakerFlow 页
            </Button>
          </>
        }
        description="用一句话描述想要的流程，生成由多位员工分步执行、可以修改保存的计划。"
        search={
          <TabSearch label="搜索 WakerFlow" onChange={onQuery} value={query} />
        }
      />
      <QueryState label="读不到 WakerFlow" query={flows}>
        {rows.length === 0 ? (
          <TabEmpty
            action={newButton}
            description={`说出你想要的流程，比如周会准备或工作周报，${shortName()}会帮你生成一份可编辑的计划。`}
            title="还没有 WakerFlow"
          />
        ) : visible.length === 0 ? (
          <NoMatch onClear={() => onQuery("")} title="没有匹配的 WakerFlow" />
        ) : (
          <CardGrid className="mt-[12px]" label="WakerFlow 列表">
            {visible.map((flow) => (
              <ResourceCard
                actions={
                  <Button
                    render={(props) => (
                      <Link
                        params={{ flowId: flow.id }}
                        to="/wakerflows/$flowId"
                        {...props}
                      />
                    )}
                    size="sm"
                    variant="outline"
                  >
                    查看
                  </Button>
                }
                description={flow.description || undefined}
                key={flow.id}
                meta={
                  flow.plan ? `${flow.plan.steps.length} 个步骤` : undefined
                }
                title={
                  <>
                    {flow.name}
                    <Tag tone={flow.status === "ready" ? "positive" : "muted"}>
                      {flow.status === "ready" ? "可运行" : "草稿"}
                    </Tag>
                  </>
                }
              />
            ))}
          </CardGrid>
        )}
      </QueryState>
    </>
  );
}
