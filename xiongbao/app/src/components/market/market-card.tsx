import { PluginLogo } from "@/components/plugins/plugin-logo";
import {
  CARD_FACE,
  ResourceSymbol,
  Tag,
} from "@/components/resources/resource-kit";
import { useZh } from "@/lib/translations/queries";
import { cn } from "@/lib/utils";
import type {
  MarketItem,
  MarketStatus,
} from "../../../../shared/plugin-market";

/**
 * 状态标签的底色只呼应字：装好了的亮一点，要人处理的红，其余安静。字本身是服务端给的 `item.status`，
 * 这里只按它挑底色（键是 `MarketStatus` 的七个词，少一个类型检查就报）。
 */
const STATUS_TONE: Record<MarketStatus, "muted" | "positive" | "warning"> = {
  未安装: "muted",
  已安装: "positive",
  已授权: "positive",
  待授权: "warning",
  缺少凭据: "warning",
  连接异常: "warning",
  已申请: "muted",
};

export function statusTone(
  status: MarketStatus,
): "muted" | "positive" | "warning" {
  return STATUS_TONE[status] ?? "muted";
}

/**
 * 卡片和抽屉上写的状态。市场里没有申请（用户 2026-12-04：人人独立，没有谁批准谁），服务端在还留着旧
 * 申请时仍可能给「已申请」，这里按没装写「未安装」。
 */
export function statusLabel(status: MarketStatus): MarketStatus {
  return status === "已申请" ? "未安装" : status;
}

/** 这一项装在你几位员工身上。 */
export function installedCount(item: MarketItem): number {
  return item.bots.filter((bot) => bot.installed).length;
}

/**
 * 市场的一张卡片（照最初 `plugins-tab.tsx` 的卡片）：图标与名字、两行说明、「@来源」与状态标签；
 * 装给了员工时多一行「已装给 N 位员工」。整张卡片是打开详情的按钮，动作都在详情里。
 */
export function MarketCard({
  item,
  onOpen,
}: {
  item: MarketItem;
  onOpen: () => void;
}) {
  const zh = useZh();
  const titleId = `market-card-${item.tab}-${item.ref}`;
  const count = installedCount(item);
  return (
    <li
      aria-labelledby={titleId}
      className={cn(
        CARD_FACE,
        "relative flex min-h-[126px] min-w-0 flex-col px-[11px] py-[10px] transition-colors hover:border-foreground/15 motion-reduce:transition-none",
      )}
    >
      <div className="flex min-w-0 items-center gap-[8px]">
        <ResourceSymbol>
          <PluginLogo logo={item.logo} />
        </ResourceSymbol>
        <span
          className="min-w-0 truncate font-bold text-[13px] leading-[20px]"
          data-slot="market-card-title"
          id={titleId}
        >
          {zh(item.title)}
        </span>
      </div>
      <p className="mt-[6px] mb-[8px] line-clamp-2 text-[12px] text-muted-foreground leading-[1.6]">
        {zh(item.summary) || "它没有提供说明。"}
      </p>
      {count > 0 ? (
        <p className="mb-[6px] text-[11px] text-muted-foreground">
          已装给 {count} 位员工
        </p>
      ) : null}
      <div className="mt-auto flex min-w-0 items-center gap-[5px] text-[11px] text-faint">
        <span className="min-w-0 flex-1 truncate">
          {item.source ? `@${item.source}` : null}
        </span>
        <Tag tone={statusTone(statusLabel(item.status))}>
          {statusLabel(item.status)}
        </Tag>
      </div>
      <button
        className="absolute inset-0 rounded-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        onClick={onOpen}
        type="button"
      >
        <span className="sr-only">详情：{zh(item.title)}</span>
      </button>
    </li>
  );
}
