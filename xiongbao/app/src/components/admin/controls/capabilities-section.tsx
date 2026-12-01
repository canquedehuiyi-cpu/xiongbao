import {
  IconChevronRight,
  IconSparkles,
  IconToggleRight,
  IconUsersGroup,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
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
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { setCapabilityMutationOptions } from "@/lib/enterprise/mutations";
import {
  type CapabilitySetting,
  type EnterpriseOverview,
  enterpriseOverviewQueryOptions,
} from "@/lib/enterprise/queries";
import {
  CAPABILITY_NAMES,
  isKnownCapability,
} from "@/lib/settings/capability-names";
import { queryClient } from "@/query-client";

/** 只画前端认识的能力：服务器多发一个新能力时，不把它的英文名露出来。 */
function knownCapabilities(data: EnterpriseOverview): CapabilitySetting[] {
  return data.capabilities.filter((row) => isKnownCapability(row.capability));
}

/**
 * 团队管理 › 权限（spec §5.3.7 `#permissions`，N40–N42）：12 个能力开关对整个组织生效，一行打开按角色和用户组
 * 例外设置的对话框，一行进「用一句话描述」子页。原来是管理 › 权限一页；企业管控里同一份数据的「能力」两节
 * 随企业管控删除（§5.4）。
 *
 * 开关的名字和描述按能力 id 取中文（`CAPABILITY_NAMES`，§5.8），不显示服务器的英文 `title`。每个开关带
 * `capability.<id>`，例外设置那一行带 `capability.overrides`。团队管理整页只有团队版管理员进得去（路由守卫），
 * 所以这一节不再按受众收起。
 */
export function CapabilitiesSection() {
  return (
    <SettingsSection
      description="每个开关对所有人生效，可以按角色和用户组例外设置。所有改动都会记入审计记录。"
      id="permissions"
      title="权限"
    >
      <CapabilityRows />
    </SettingsSection>
  );
}

function CapabilityRows() {
  const overview = useQuery(enterpriseOverviewQueryOptions());
  const setCapability = useMutation(setCapabilityMutationOptions(queryClient));
  const [overridesOpen, setOverridesOpen] = useState(false);
  if (overview.isPending) return null;
  if (overview.error || !overview.data?.capabilities) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        读不到权限设置。请刷新页面。
      </p>
    );
  }
  const data = overview.data;
  const capabilities = knownCapabilities(data);
  const overrideCount = capabilities.reduce(
    (count, capability) =>
      count +
      Object.keys(capability.roles).length +
      Object.keys(capability.groups).length,
    0,
  );
  return (
    <>
      {setCapability.error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {setCapability.error.message}
        </p>
      ) : null}
      <PageRows>
        {capabilities.map((capability) => {
          const effective = capability.organization ?? capability.default;
          const name = CAPABILITY_NAMES[capability.capability];
          return (
            <div key={capability.capability}>
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconToggleRight />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{name.title}</ItemTitle>
                  <ItemDescription className="line-clamp-none">
                    {effective
                      ? name.description
                      : "对所有人关闭，除非某个角色或用户组把它打开。"}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Switch
                    aria-label={name.title}
                    checked={effective}
                    data-setting-key={`capability.${capability.capability}`}
                    disabled={setCapability.isPending}
                    onCheckedChange={(checked) =>
                      setCapability.mutate({
                        scopeKind: "organization",
                        scopeId: "",
                        capability: capability.capability,
                        allowed: checked,
                      })
                    }
                  />
                </ItemActions>
              </Item>
              <Separator />
            </div>
          );
        })}
        <Item
          render={
            <button
              data-setting-key="capability.overrides"
              onClick={() => setOverridesOpen(true)}
              type="button"
            />
          }
          size="sm"
        >
          <ItemMedia variant="icon">
            <IconUsersGroup />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>按角色和用户组例外设置</ItemTitle>
            <ItemDescription>
              {overrideCount === 0
                ? "无。所有人都按上面的开关来"
                : `已设置 ${overrideCount} 项`}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <IconChevronRight className="size-4 text-muted-foreground" />
          </ItemActions>
        </Item>
        <Separator />
        <Item
          render={<Link to="/settings/team/permissions/describe" />}
          size="sm"
        >
          <ItemMedia variant="icon">
            <IconSparkles />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>用一句话描述</ItemTitle>
            <ItemDescription>
              说出谁可以用什么，由你的模型写成改动。
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <IconChevronRight className="size-4 text-muted-foreground" />
          </ItemActions>
        </Item>
      </PageRows>
      <OverridesDialog
        capabilities={capabilities}
        groups={data.groups}
        onOpenChange={setOverridesOpen}
        open={overridesOpen}
      />
    </>
  );
}

type Tri = "inherit" | "on" | "off";

function OverridesDialog({
  capabilities,
  groups,
  open,
  onOpenChange,
}: {
  capabilities: CapabilitySetting[];
  groups: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const setCapability = useMutation(setCapabilityMutationOptions(queryClient));
  const scopes: { kind: "role" | "group"; id: string; label: string }[] = [
    { kind: "role", id: "admin", label: "管理员" },
    { kind: "role", id: "user", label: "成员" },
    ...groups.map((group) => ({
      kind: "group" as const,
      id: group,
      label: `用户组：${group}`,
    })),
  ];
  const [scopeIndex, setScopeIndex] = useState(0);
  const scope = scopes[scopeIndex] ?? scopes[0];
  const words: Record<Tri, string> = {
    inherit: "沿用",
    on: scope?.kind === "group" ? "授予" : "开启",
    off: "关闭",
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>按角色和用户组例外设置</DialogTitle>
        </DialogHeader>
        <DialogBody className="mt-4 space-y-4 overflow-y-auto">
          <Select
            onValueChange={(value) => setScopeIndex(Number(value))}
            value={String(scopeIndex)}
          >
            <SelectTrigger aria-label="范围">
              <SelectValue>{scope?.label}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {scopes.map((candidate, index) => (
                  <SelectItem
                    key={`${candidate.kind}:${candidate.id}`}
                    value={String(index)}
                  >
                    {candidate.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          <p className="text-muted-foreground text-xs">
            {scope?.kind === "group"
              ? "用户组只能放宽。选「授予」后，即使组织层面关闭了这项能力，组内成员也能使用。"
              : "角色的设置会替代组织层面的开关，对该角色的所有人生效。"}
          </p>
          {scope
            ? capabilities.map((capability) => {
                const name = CAPABILITY_NAMES[capability.capability].title;
                const stored =
                  scope.kind === "role"
                    ? capability.roles[scope.id as "admin" | "user"]
                    : capability.groups[scope.id];
                const value: Tri =
                  stored === undefined ? "inherit" : stored ? "on" : "off";
                return (
                  <div
                    className="flex items-center justify-between gap-4"
                    key={capability.capability}
                  >
                    <Label>{name}</Label>
                    <Select
                      onValueChange={(next) =>
                        setCapability.mutate({
                          scopeKind: scope.kind,
                          scopeId: scope.id,
                          capability: capability.capability,
                          allowed: next === "inherit" ? null : next === "on",
                        })
                      }
                      value={value}
                    >
                      <SelectTrigger
                        aria-label={`${scope.label}的${name}`}
                        className="w-36"
                      >
                        {/* 显示选项的中文，不显示它的值（inherit、on、off）。 */}
                        <SelectValue>{words[value]}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="inherit">
                            {words.inherit}
                          </SelectItem>
                          <SelectItem value="on">{words.on}</SelectItem>
                          {scope.kind === "role" ? (
                            <SelectItem value="off">{words.off}</SelectItem>
                          ) : null}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                );
              })
            : null}
          {setCapability.error ? (
            <p className="text-destructive text-sm" role="alert">
              {setCapability.error.message}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button onClick={() => onOpenChange(false)} size="sm" type="button">
            完成
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
