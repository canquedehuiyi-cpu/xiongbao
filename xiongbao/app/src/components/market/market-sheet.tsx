import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { PluginLogo } from "@/components/plugins/plugin-logo";
import { ResourceSymbol, Tag } from "@/components/resources/resource-kit";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useZh } from "@/lib/translations/queries";
import type { MarketBot, MarketItem } from "../../../../shared/plugin-market";
import { BotPicker } from "./bot-picker";
import { statusTone } from "./market-card";

/**
 * 一项的详情抽屉（设计 §5.3）：说明、来源、装在哪几位员工身上，底部按这一项对你的 `action` 给一个主按钮。
 * 逐个动作调整不放在市场里，每位已装的员工给一个「按动作调整」去装配页。全部取自市场汇总那一次读，
 * 不另发请求。
 *
 * 用户 2026-12-04 改了范围：人人独立，没有谁批准谁，所以市场里没有申请、撤回和申请进度，服务端也不再给
 * `request`（own-apps 规格 §5.6）。装不了的只有 `unavailable`，灰着按钮写服务端给的原因。
 */
export function MarketSheet({
  item,
  bots,
  onClose,
}: {
  item: MarketItem | null;
  bots: MarketBot[];
  onClose: () => void;
}) {
  return (
    <Sheet
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open={item !== null}
    >
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        {item ? <Details bots={bots} item={item} /> : null}
      </SheetContent>
    </Sheet>
  );
}

function Details({ item, bots }: { item: MarketItem; bots: MarketBot[] }) {
  const zh = useZh();
  const [picking, setPicking] = useState(false);
  const nameOf = new Map(bots.map((bot) => [bot.id, bot.name]));
  const name = (agentId: string) => nameOf.get(agentId) ?? agentId;
  const installedOn = item.bots.filter((state) => state.installed);

  return (
    <>
      <SheetHeader className="gap-[12px] border-border border-b pr-12 pb-[14px]">
        <div className="flex min-w-0 items-center gap-[10px]">
          <ResourceSymbol className="size-[40px] rounded-[11px]">
            <PluginLogo logo={item.logo} />
          </ResourceSymbol>
          <div className="flex min-w-0 flex-col gap-[2px]">
            <SheetTitle className="truncate font-bold text-[17px] tracking-[-0.02em]">
              {zh(item.title)}
            </SheetTitle>
            <SheetDescription className="truncate text-[12px] text-faint">
              {item.source ? `@${item.source}` : null}
            </SheetDescription>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-[6px]">
          <Tag tone={statusTone(item.status)}>{item.status}</Tag>
        </div>
      </SheetHeader>
      <div className="flex flex-col gap-[14px] px-4 pb-4 text-[13px] leading-[1.6]">
        <p>{zh(item.summary) || "它没有提供说明。"}</p>
        {item.readOnlyOnly ? (
          <p className="text-muted-foreground">只给只读动作。</p>
        ) : null}

        <section
          aria-label="装在哪些员工身上"
          className="flex flex-col gap-[8px]"
        >
          <p className="text-muted-foreground">
            {installedOn.length > 0
              ? `装在：${installedOn.map((state) => name(state.agentId)).join("、")}`
              : "还没装在员工身上。"}
          </p>
          {installedOn.length > 0 ? (
            <ul className="flex flex-col gap-[4px]">
              {installedOn.map((state) => (
                <li
                  className="flex items-center justify-between gap-[8px] rounded-[9px] bg-muted px-[10px] py-[5px]"
                  key={state.agentId}
                >
                  <span className="min-w-0 truncate">
                    {name(state.agentId)}
                  </span>
                  <Link
                    className={buttonVariants({ size: "sm", variant: "ghost" })}
                    params={{ agentId: state.agentId }}
                    to="/bots/$agentId/setup"
                  >
                    按动作调整
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <div className="flex flex-wrap items-center gap-[7px] border-border border-t pt-[14px]">
          <MainAction
            installedOn={installedOn.map((state) => name(state.agentId))}
            item={item}
            onPick={() => setPicking(true)}
          />
        </div>
      </div>
      <BotPicker
        bots={bots}
        item={item}
        onOpenChange={setPicking}
        open={picking}
      />
    </>
  );
}

/**
 * 灰着的主按钮，旁边写为什么。已经装在员工身上的，市场里拿不掉（服务端不给 `install`），说装在谁身上、
 * 去装配页改。
 */
function NotInstallable({
  reason,
  installedOn,
}: {
  reason: string | null;
  installedOn: string[];
}) {
  return (
    <>
      <Button disabled size="sm" variant="outline">
        不可安装
      </Button>
      {reason ? <p className="text-muted-foreground">{reason}</p> : null}
      {installedOn.length > 0 ? (
        <p className="text-muted-foreground">
          {`已装在 ${installedOn.join("、")} 上；要拿掉，到员工装配页里改。`}
        </p>
      ) : null}
    </>
  );
}

/** 抽屉底部的主按钮，按服务端给的 `action`（设计 §5.3 的表，申请一行按用户 2026-12-04 的改动去掉）。 */
function MainAction({
  item,
  installedOn,
  onPick,
}: {
  item: MarketItem;
  /** 装着它的员工的名字。 */
  installedOn: string[];
  onPick: () => void;
}) {
  const action = item.action;
  switch (action.kind) {
    case "install":
      return (
        <Button onClick={onPick} size="sm">
          安装到员工…
        </Button>
      );
    case "connect-first":
      return (
        <Link
          className={buttonVariants({ size: "sm" })}
          params={{ key: action.appKey }}
          to="/settings/connections/apps/$key"
        >
          先连接账号
        </Link>
      );
    case "add-first":
      /*
       * 人人都能用：落在应用页的「我的应用」一节，在那里加给自己（own-apps 规格 §5.6）。管理员要加成站点预置，
       * 同一节里有那个按钮。站点已经有这个应用、但那一份用站点的账号时（`besideSitePreset`），说清为什么还要
       * 加：加的是他自己的一份（用户 2026-12-04 定）。
       */
      return (
        <>
          <Link
            className={buttonVariants({ size: "sm" })}
            hash="app-settings"
            params={{ key: action.appKey }}
            to="/settings/connections/apps/$key"
          >
            {action.besideSitePreset ? "添加我自己的一份" : "先添加这个应用"}
          </Link>
          {action.besideSitePreset ? (
            <p className="text-muted-foreground">
              站点的这一份用的是站点的账号，只给管理员的员工用。加一份你自己的，就能装给你自己的员工。
            </p>
          ) : null}
        </>
      );
    case "unavailable":
      return (
        <NotInstallable installedOn={installedOn} reason={action.reason} />
      );
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}
