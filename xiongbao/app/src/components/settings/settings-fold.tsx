import { IconChevronDown } from "@tabler/icons-react";
import { useRouterState } from "@tanstack/react-router";
import { type ReactNode, useId, useState } from "react";
import {
  type SectionAudience,
  shows,
  useSettingsAudience,
} from "@/lib/settings/audience";
import { cn } from "@/lib/utils";

const EVERYONE: SectionAudience = { who: "everyone", edition: "both" };

/**
 * 设置话题页上收起来的一组节：多数人用不到的（高级设置），和管理员替团队管的。标题和一句说明一直在，
 * 点开才看得到里面的节；默认收着，让一页只剩这个人自己用得着的几项。
 *
 * 收着时里面照样画，只是带 `hidden`：读屏、键盘和查找都碰不到它，展开时不用再等读取。`notice` 是里面的事里收起来也要看得到的风险提示，一直画在标题下面。
 *
 * `anchors` 是里面每一节的 `id`。地址带着其中一个锚点来（旧链接、子页的返回），这一组就自己展开，
 * `useAnchorScroll` 才滚得到那一节。需要人处理的事（风险、待核查）不要放进来，要留在外面。
 */
export function SettingsFold({
  anchors,
  audience = EVERYONE,
  children,
  className,
  description,
  notice,
  title,
}: {
  anchors: readonly string[];
  audience?: SectionAudience;
  children: ReactNode;
  className?: string;
  description: ReactNode;
  notice?: ReactNode;
  title: string;
}) {
  const current = useSettingsAudience();
  const hash = useRouterState({ select: (state) => state.location.hash });
  const inside = anchors.includes(hash.replace(/^#/, ""));
  const [open, setOpen] = useState(inside);
  // 人已经在这一页时换了锚点也要展开；同一个锚点只展开一次，之后人可以自己收起来。
  const [seen, setSeen] = useState(hash);
  if (seen !== hash) {
    setSeen(hash);
    if (inside) setOpen(true);
  }
  const contentId = useId();
  if (!shows(audience, current)) return null;
  return (
    <div className={cn("mt-12", className)} data-settings-fold={title}>
      <h2>
        <button
          aria-controls={contentId}
          aria-expanded={open}
          className="flex w-full items-center justify-between gap-4 rounded-[12px] border border-border bg-card px-4 py-3 text-left outline-none transition-colors hover:border-foreground/20 focus-visible:ring-3 focus-visible:ring-ring"
          onClick={() => setOpen(!open)}
          type="button"
        >
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="font-semibold text-base">{title}</span>
            <span className="text-pretty font-normal text-muted-foreground text-sm">
              {description}
            </span>
          </span>
          <IconChevronDown
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </button>
      </h2>
      {notice}
      {/* 收起来的第一节不再隔开 48px：它紧跟在展开它的那一行下面。 */}
      <div className="[&>*:first-child]:mt-6" hidden={!open} id={contentId}>
        {children}
      </div>
    </div>
  );
}
