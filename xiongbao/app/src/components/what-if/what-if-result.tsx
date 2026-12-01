import {
  IconBan,
  IconChecks,
  IconCircleCheck,
  IconHandStop,
  IconInfoCircle,
  IconLifebuoy,
  IconLockAccess,
  IconMessageQuestion,
  IconPlug,
  IconPuzzle,
  IconShieldCheck,
  IconWorld,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import type {
  WhatIfLayer,
  WhatIfLayerId,
  WhatIfOutcome,
  WhatIfResult,
  WhatIfVerdict,
} from "@xiongbao/shared/what-if";
import type * as React from "react";
import { PageRows } from "@/components/layout/page-shell";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { movedHref } from "@/lib/settings/moves";
import { cn } from "@/lib/utils";

/**
 * What each of XiongBao's controls says about one action, in the order it asks them.
 *
 * One row per control, stacked, so it reads down a narrow column: the control, what it says and why,
 * and its verdict as a pill. The control that settles the action is tinted; the ones a real action
 * would never reach are faded and say so. Each row links to the Admin page its setting lives on.
 */

/** The same icons the Admin sidebar gives the pages these controls are set on. */
const ICONS: Record<
  WhatIfLayerId,
  React.ComponentType<{ className?: string }>
> = {
  grant: IconPuzzle,
  app_allowlist: IconPlug,
  capabilities: IconLockAccess,
  network: IconWorld,
  boundaries: IconShieldCheck,
  safety: IconLifebuoy,
  approvals: IconChecks,
};

/** What the row's detail line is about, by control. */
const BASIS_WORDS: Record<WhatIfLayerId, string> = {
  grant: "没有授予",
  app_allowlist: "设置",
  capabilities: "权限",
  network: "允许列表",
  boundaries: "规则",
  safety: "原因",
  approvals: "规则",
};

/**
 * The page each control's setting is on, as the settings name it. Keys are the server's addresses,
 * which stay as they are; the link itself goes through `movedHref` to where the page is now.
 */
const PAGE_WORDS: Record<NonNullable<WhatIfLayer["page"]>, string> = {
  "/admin/plugins": "打开团队的应用",
  "/admin/permissions": "打开权限",
  "/admin/computers": "打开电脑与设备",
  "/admin/boundaries": "打开边界规则",
  "/admin/approvals": "打开审批与安全",
};

const VERDICTS: Record<WhatIfVerdict, { label: string; tone: string }> = {
  allows: {
    label: "允许",
    tone: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  refuses: { label: "拒绝", tone: "bg-destructive/10 text-destructive" },
  asks: {
    label: "先问",
    tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  },
  hands_off: {
    label: "交给本人",
    tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  },
  trial: {
    label: "本会拒绝",
    tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  },
};

/** The tint on the row that settles the action, as Audit tints the rows worth stopping at. */
const DECIDES_ROW: Record<WhatIfVerdict, string> = {
  allows: "",
  refuses: "bg-destructive/5",
  asks: "bg-amber-500/5",
  hands_off: "bg-amber-500/5",
  trial: "",
};

export const OUTCOMES: Record<
  WhatIfOutcome,
  {
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    tone: string;
  }
> = {
  allowed: {
    label: "会放行",
    icon: IconCircleCheck,
    tone: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  refused: {
    label: "会被拒绝",
    icon: IconBan,
    tone: "bg-destructive/10 text-destructive",
  },
  asks: {
    label: "会先问",
    icon: IconMessageQuestion,
    tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  },
  hands_off: {
    label: "由本人来做",
    icon: IconHandStop,
    tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  },
};

const LINK =
  "rounded-sm font-medium text-primary underline-offset-2 outline-none hover:underline focus-visible:underline focus-visible:ring-3 focus-visible:ring-ring";

export function VerdictPill({ verdict }: { verdict: WhatIfVerdict }) {
  const { label, tone } = VERDICTS[verdict];
  return (
    <span
      className={cn(
        "whitespace-nowrap rounded-full px-2 py-0.5 font-medium text-xs",
        tone,
      )}
      data-verdict={verdict}
    >
      {label}
    </span>
  );
}

function LayerRow({ layer }: { layer: WhatIfLayer }) {
  const navigate = useNavigate();
  const pageHref = layer.page ? movedHref(layer.page) : undefined;
  const Icon = ICONS[layer.id];
  const hasFooter = layer.basis || layer.rule || layer.caveat || layer.page;
  return (
    <Item
      className={cn(
        layer.decides && DECIDES_ROW[layer.verdict],
        layer.unreached && "opacity-60",
      )}
      data-decides={layer.decides ? "true" : undefined}
      data-layer={layer.id}
      data-unreached={layer.unreached ? "true" : undefined}
      size="sm"
    >
      <ItemMedia variant="icon">
        <Icon />
      </ItemMedia>
      <ItemContent className="min-w-0">
        {/* `line-clamp-none` makes the title a block, so the tag keeps its own space. */}
        <ItemTitle className="line-clamp-none">
          {layer.title}
          {layer.decides ? (
            <span className="ms-2 whitespace-nowrap font-medium text-foreground text-xs">
              起决定作用
            </span>
          ) : layer.unreached ? (
            <span className="ms-2 whitespace-nowrap font-normal text-muted-foreground text-xs">
              走不到这一步
            </span>
          ) : null}
        </ItemTitle>
        <ItemDescription className="line-clamp-none [overflow-wrap:anywhere]">
          {layer.summary}
        </ItemDescription>
      </ItemContent>
      <ItemActions className="shrink-0 self-start">
        <VerdictPill verdict={layer.verdict} />
      </ItemActions>
      {hasFooter ? (
        <ItemFooter className="flex-col items-start gap-1 pl-11 text-muted-foreground text-xs">
          {layer.basis ? (
            <span className="[overflow-wrap:anywhere]">
              <span className="font-medium text-foreground/80">
                {BASIS_WORDS[layer.id]}：
              </span>
              {layer.basis}
            </span>
          ) : null}
          {layer.rule && layer.rule !== layer.basis ? (
            <code
              className="line-clamp-2 font-mono [overflow-wrap:anywhere]"
              title={layer.rule}
            >
              {layer.rule}
            </code>
          ) : null}
          {layer.caveat ? (
            <span className="flex gap-1">
              <IconInfoCircle className="mt-px size-3.5 shrink-0" />
              <span>{layer.caveat}</span>
            </span>
          ) : null}
          {layer.page ? (
            // 旧地址表可能给出带 `#锚点` 的新地址，它不是类型化的 `to`，所以按完整地址走。
            <a
              className={LINK}
              href={pageHref}
              onClick={(event) => {
                if (
                  event.defaultPrevented ||
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                ) {
                  return;
                }
                event.preventDefault();
                if (pageHref) void navigate({ href: pageHref });
              }}
            >
              {PAGE_WORDS[layer.page]}
            </a>
          ) : null}
        </ItemFooter>
      ) : null}
    </Item>
  );
}

/**
 * The answer: what happens, in one line, then each control's row. `inDialog` draws the rows on the
 * dialog's muted fill, where a card's colour would vanish into the popover's.
 */
export function WhatIfResultView({
  result,
  inDialog = false,
}: {
  result: WhatIfResult;
  inDialog?: boolean;
}) {
  const outcome = OUTCOMES[result.outcome];
  const decider = result.layers.find((layer) => layer.decides);
  const rows = cn(inDialog && "bg-muted dark:bg-muted");
  return (
    <div className="flex flex-col" data-what-if-result={result.outcome}>
      <PageRows className={cn(rows, inDialog && "mt-0")}>
        <Item size="sm" data-what-if-headline>
          <ItemMedia
            className={cn("rounded-full", outcome.tone)}
            variant="icon"
          >
            <outcome.icon />
          </ItemMedia>
          <ItemContent className="min-w-0">
            <ItemTitle className="line-clamp-none">{outcome.label}</ItemTitle>
            <ItemDescription className="line-clamp-none">
              {decider
                ? `由「${decider.title}」决定。${decider.summary}`
                : result.headline.replace(/^[^.]*\.\s*/, "")}
            </ItemDescription>
          </ItemContent>
        </Item>
      </PageRows>
      <PageRows className={rows}>
        {result.layers.map((layer, index) => (
          <div key={layer.id}>
            {index > 0 ? <Separator /> : null}
            <LayerRow layer={layer} />
          </div>
        ))}
      </PageRows>
      <div className="mt-3 flex flex-col gap-1.5 text-muted-foreground text-xs">
        {result.notApplicable.length > 0 ? (
          <p>对这类动作不适用：{result.notApplicable.join("、")}。</p>
        ) : null}
        {result.notChecked.length > 0 ? (
          <div>
            <p>这里没有检查，因为只有真实的动作才看得出来：</p>
            <ul className="mt-1 list-disc ps-4">
              {result.notChecked.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </div>
  );
}
