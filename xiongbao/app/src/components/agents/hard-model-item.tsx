import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { modelPickRef } from "@xiongbao/shared/model-pick";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  hardModelQueryOptions,
  saveHardModelMutationOptions,
} from "@/lib/agents/hard-model";
import { modelGroups, takesOwnModels } from "@/lib/models/choices";
import {
  modelCatalogueQueryOptions,
  modelLibraryQueryOptions,
} from "@/lib/models/queries";
import { ModelGroupItems } from "./model-group-items";

/** 选择器里表示「没设置」的那一项（真正的模型名不会长这样）：子代理用员工平时的模型。 */
const DEFAULT = "__default__";
const DEFAULT_LABEL = "默认模型";

/**
 * 员工设置「模型」那一节里的「难任务模型」（期七）。
 *
 * 选项和上面的「模型」一样（`modelGroups`）：部署的模型、平台体验模型、自己的模型库，第一项「默认模型」是留空。
 * 存下来的那个模型要是已经不在里面了（管理员收回、换了提供方、从模型库删了），照样列出来、标明，子代理遇到时会
 * 退回默认模型。不归你管的员工只能看。读不到时只在这一行说一句话，不影响别的设置。
 */
export function HardModelItem({
  agentId,
  canManage,
}: {
  agentId: string;
  canManage: boolean;
}) {
  const queryClient = useQueryClient();
  const saved = useQuery(hardModelQueryOptions(agentId));
  const catalogue = useQuery(modelCatalogueQueryOptions());
  const library = useQuery(modelLibraryQueryOptions());
  const save = useMutation(saveHardModelMutationOptions(queryClient, agentId));

  const groups = modelGroups(
    catalogue.data,
    takesOwnModels(catalogue.data) ? library.data : undefined,
  );
  const labels: Record<string, string> = { [DEFAULT]: DEFAULT_LABEL };
  for (const group of groups)
    for (const item of group.items) labels[item.value] = item.name;
  const stored = saved.data ?? DEFAULT;
  // 按住的那一下在存的时候就先画出来；存好以后以服务器存的为准。
  const current = save.isPending ? (save.variables ?? DEFAULT) : stored;
  const gone = current !== DEFAULT && !(current in labels);
  if (gone)
    labels[current] = modelPickRef(current)
      ? "模型库里的一个模型（已不在可用的模型里）"
      : `${current}（已不在可用的模型里）`;

  return (
    <Item>
      <ItemContent>
        <ItemTitle id={`hard-model-${agentId}`}>难任务模型</ItemTitle>
        <ItemDescription className="line-clamp-none">
          子代理遇到难的子任务时会用这个模型。留空就用上面的模型。
        </ItemDescription>
        {saved.isError ? (
          <p className="m-0 text-destructive text-sm" role="alert">
            读不到这位员工的难任务模型。
          </p>
        ) : null}
        {save.error ? (
          <p className="m-0 text-destructive text-sm" role="alert">
            {save.error.message}
          </p>
        ) : null}
      </ItemContent>
      <ItemActions>
        {canManage ? (
          <Select
            disabled={
              saved.isPending ||
              saved.isError ||
              catalogue.isPending ||
              library.isPending ||
              save.isPending
            }
            items={labels}
            onValueChange={(next) => {
              const value = next ?? DEFAULT;
              if (value === stored) return;
              save.mutate(value === DEFAULT ? null : value);
            }}
            value={current}
          >
            <SelectTrigger aria-label="难任务模型" className="w-56 max-w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT}>{DEFAULT_LABEL}</SelectItem>
              <ModelGroupItems groups={groups} />
              {gone ? (
                <SelectItem value={current}>{labels[current]}</SelectItem>
              ) : null}
            </SelectContent>
          </Select>
        ) : (
          <span className="text-muted-foreground text-sm">
            {labels[current] ?? DEFAULT_LABEL}
          </span>
        )}
      </ItemActions>
    </Item>
  );
}
