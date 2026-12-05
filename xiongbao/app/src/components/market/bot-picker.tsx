import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { BotOrb } from "@/components/agents/bot-orb";
import { Tag } from "@/components/resources/resource-kit";
import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  applyInstall,
  type InstallOutcome,
  outcomeParts,
} from "@/lib/market/install";
import { marketKeys } from "@/lib/market/queries";
import { invalidatePlugins } from "@/lib/plugins/mutations";
import { queryClient } from "@/query-client";
import type { MarketBot, MarketItem } from "../../../../shared/plugin-market";

/** 全部写完再刷新一次：市场和插件的各页读的是同一份授予。 */
function refresh() {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: marketKeys.page() }),
    invalidatePlugins(queryClient),
  ]);
}

/**
 * 选员工弹窗（设计 §5.3）：列出你能改的员工（成员是他是主人的，管理员是全部），每行一个勾选框，已装的
 * 预先勾上。确定后装上新勾的、拿掉取消勾选的，逐位提交，拒了不中断，结果写在弹窗里。
 *
 * 只给 `action.kind === "install"` 的项用。用户 2026-12-04 改了范围：人人独立，市场里没有申请与批准，
 * 所以这里没有申请的勾法。
 */
export function BotPicker({
  item,
  bots,
  open,
  onOpenChange,
}: {
  item: MarketItem;
  bots: MarketBot[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent>
        {/* 每次打开都从服务器给的现状重新勾起，上一次没提交的勾选不留下。 */}
        {open ? (
          <PickerBody
            bots={bots}
            item={item}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function PickerBody({
  item,
  bots,
  onClose,
}: {
  item: MarketItem;
  bots: MarketBot[];
  onClose: () => void;
}) {
  const installedOn = new Set(
    item.bots.filter((state) => state.installed).map((state) => state.agentId),
  );
  /*
   * 服务端说这一项装不上某位员工的原因（发布出去的员工只能用站点预置，own-apps 规格 §5.2a）：那位员工勾不上，
   * 旁边写原话。已经装着的照旧能取消勾选，拿掉总是可以的。
   */
  const refusalOf = new Map(
    item.bots.flatMap((state) =>
      state.refusal ? [[state.agentId, state.refusal] as const] : [],
    ),
  );
  const [checked, setChecked] = useState(
    () =>
      new Set(bots.filter((bot) => installedOn.has(bot.id)).map((b) => b.id)),
  );
  const add = bots
    .filter((bot) => checked.has(bot.id) && !installedOn.has(bot.id))
    .map((bot) => bot.id);
  const remove = bots
    .filter((bot) => !checked.has(bot.id) && installedOn.has(bot.id))
    .map((bot) => bot.id);

  const submit = useMutation({
    mutationFn: (): Promise<InstallOutcome> =>
      applyInstall(item, { add, remove }),
    onSettled: refresh,
  });
  const outcome = submit.data;
  // 成功的一句平常颜色，只有没成的一句标红、读屏立刻读出。
  const parts = outcome
    ? outcomeParts(outcome, new Map(bots.map((bot) => [bot.id, bot.name])))
    : null;

  return (
    <>
      <DialogHeader>
        <DialogTitle>安装到员工</DialogTitle>
        <DialogDescription>
          {item.readOnlyOnly
            ? "勾上的员工装上它，只给只读动作。取消勾选的员工拿掉它。"
            : "勾上的员工装上它，取消勾选的员工拿掉它。"}
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="mt-4 overflow-y-auto">
        {bots.length === 0 ? (
          <div className="flex flex-col items-start gap-3 rounded-lg bg-muted px-4 py-3.5">
            <p className="font-medium">你还没有自己的员工</p>
            <Link
              className={buttonVariants({ size: "sm", variant: "outline" })}
              search={{ new: true }}
              to="/bots"
            >
              新建员工
            </Link>
          </div>
        ) : (
          <ul aria-label="员工" className="flex flex-col gap-1">
            {bots.map((bot) => (
              <li key={bot.id}>
                <label
                  className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg bg-muted px-3 py-2"
                  htmlFor={`market-picker-${bot.id}`}
                >
                  <Checkbox
                    checked={checked.has(bot.id)}
                    disabled={
                      outcome !== undefined ||
                      (refusalOf.has(bot.id) && !installedOn.has(bot.id))
                    }
                    id={`market-picker-${bot.id}`}
                    onCheckedChange={(next) =>
                      setChecked((current) => {
                        const copy = new Set(current);
                        if (next) copy.add(bot.id);
                        else copy.delete(bot.id);
                        return copy;
                      })
                    }
                  />
                  {/* 名字就在旁边，头像不再读一遍：勾选框的读屏名是这一行的字。 */}
                  <span aria-hidden="true" className="inline-flex">
                    <BotOrb
                      name={bot.name}
                      seed={bot.avatar || bot.id}
                      size={22}
                    />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{bot.name}</span>
                    {refusalOf.has(bot.id) && !installedOn.has(bot.id) ? (
                      <span className="text-[13px] text-muted-foreground">
                        {refusalOf.get(bot.id)}
                      </span>
                    ) : null}
                  </span>
                  {installedOn.has(bot.id) ? (
                    <Tag tone="positive">已安装</Tag>
                  ) : null}
                </label>
              </li>
            ))}
          </ul>
        )}
        {parts?.done ? (
          <p className="text-[13px] text-muted-foreground" role="status">
            {parts.done}
          </p>
        ) : null}
        {parts?.failed ? (
          <p className="text-[13px] text-destructive" role="alert">
            {parts.failed}
          </p>
        ) : null}
        {submit.error ? (
          <p className="text-[13px] text-destructive" role="alert">
            {submit.error.message}
          </p>
        ) : null}
      </DialogBody>
      <DialogFooter className="mt-4">
        {outcome ? (
          <Button onClick={onClose} size="sm">
            完成
          </Button>
        ) : (
          <>
            <Button onClick={onClose} size="sm" variant="outline">
              取消
            </Button>
            {bots.length > 0 ? (
              <Button
                disabled={
                  (add.length === 0 && remove.length === 0) || submit.isPending
                }
                onClick={() => submit.mutate()}
                size="sm"
              >
                {submit.isPending ? "正在提交…" : "确定"}
              </Button>
            ) : null}
          </>
        )}
      </DialogFooter>
    </>
  );
}
