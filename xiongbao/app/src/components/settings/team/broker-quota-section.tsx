import {
  IconBolt,
  IconChevronRight,
  IconListSearch,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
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
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Label } from "@/components/ui/label";
import { setPluginQuotaMutationOptions } from "@/lib/plugins/mutations";
import {
  type PluginQuota,
  pluginQuotaQueryOptions,
} from "@/lib/plugins/queries";

/**
 * 团队管理里的「第三方应用额度」一节（own-apps 规格 §5.5）：每人每天通过第三方平台调用应用、浏览应用目录
 * 各多少次，0 表示不限。两行各开一个对话框；服务器整份替换，所以保存时两个数一起发，没改的那个照原样带上。
 *
 * 整页只有团队版管理员进得去，所以这一节不再标适用对象。
 */
export function BrokerQuotaSection() {
  return (
    <SettingsSection
      description="每人每天通过第三方平台使用应用、浏览应用目录各能用几次，管理员自己的员工和定时任务也算在内。次数每天零点（UTC）清零。"
      id="app-quota"
      title="第三方应用额度"
    >
      <QuotaRows />
    </SettingsSection>
  );
}

type Limit = {
  key: keyof PluginQuota;
  title: string;
  label: string;
  icon: ReactNode;
};

const LIMITS: Limit[] = [
  {
    key: "callsPerDay",
    title: "每日调用",
    label: "每人每天最多调用几次",
    icon: <IconBolt />,
  },
  {
    key: "browsesPerDay",
    title: "每日浏览",
    label: "每人每天最多浏览几次",
    icon: <IconListSearch />,
  },
];

function summary(count: number): string {
  return count === 0 ? "不限" : `每人每天 ${count} 次`;
}

function QuotaRows() {
  const queryClient = useQueryClient();
  const quota = useQuery(pluginQuotaQueryOptions());
  const save = useMutation(setPluginQuotaMutationOptions(queryClient));
  const [editing, setEditing] = useState<Limit | null>(null);
  if (quota.isPending) return null;
  if (quota.error) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        读不到每天的额度。请刷新页面。
      </p>
    );
  }
  const current = quota.data;

  return (
    <>
      {save.error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {save.error.message}
        </p>
      ) : null}
      <PageRows>
        {LIMITS.map((limit) => (
          <Item
            key={limit.key}
            render={
              <button
                disabled={save.isPending}
                onClick={() => setEditing(limit)}
                type="button"
              />
            }
            size="sm"
          >
            <ItemMedia variant="icon">{limit.icon}</ItemMedia>
            <ItemContent>
              <ItemTitle>{limit.title}</ItemTitle>
              <ItemDescription>{summary(current[limit.key])}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <IconChevronRight className="size-4 text-muted-foreground" />
            </ItemActions>
          </Item>
        ))}
      </PageRows>
      {editing ? (
        <CountDialog
          initial={current[editing.key]}
          key={editing.key}
          limit={editing}
          onClose={() => setEditing(null)}
          onSave={(count) => save.mutate({ ...current, [editing.key]: count })}
        />
      ) : null}
    </>
  );
}

function CountDialog({
  limit,
  initial,
  onSave,
  onClose,
}: {
  limit: Limit;
  initial: number;
  onSave: (count: number) => void;
  onClose: () => void;
}) {
  const [count, setCount] = useState(String(initial));
  const trimmed = count.trim();
  const parsed = Number(trimmed);
  const valid =
    /^\d+$/.test(trimmed) && Number.isSafeInteger(parsed) && parsed >= 0;
  const id = `quota-${limit.key}`;
  return (
    <Dialog onOpenChange={(next) => (next ? undefined : onClose())} open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{limit.title}</DialogTitle>
        </DialogHeader>
        <DialogBody className="mt-4 space-y-2">
          <Label htmlFor={id}>{limit.label}</Label>
          <Input
            id={id}
            inputMode="numeric"
            onChange={(event) => setCount(event.target.value)}
            value={count}
          />
          <p className="text-muted-foreground text-xs">
            填 0 表示不限。用完的人当天再用会被拒绝，第二天零点（UTC）恢复。
          </p>
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button onClick={onClose} size="sm" type="button" variant="outline">
            取消
          </Button>
          <Button
            disabled={!valid}
            onClick={() => {
              onSave(parsed);
              onClose();
            }}
            size="sm"
            type="button"
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
