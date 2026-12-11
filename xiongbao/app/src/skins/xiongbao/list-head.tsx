import type { ReactNode } from "react";
import type { Rail } from "@/lib/navigation";
import { RAIL_LABELS } from "./rail";

/** 精修图标按钮：28px 圆角方块，1px 发丝描边与柔和悬停反馈。 */
export const iconButtonClassName =
  "grid size-[28px] shrink-0 place-items-center rounded-[8px] border border-(--wb-line2) bg-(--wb-card) text-(--wb-fg2) shadow-(--wb-inset) outline-none transition-colors hover:bg-(--wb-hover) hover:text-(--wb-fg) focus-visible:outline-2 focus-visible:outline-(--wb-accent) [&>svg]:size-4";

/** 列表栏页头：紧凑 15px 半粗标题，右侧放主动作按钮。 */
export function ListHead({
  rail,
  children,
}: {
  rail: Rail;
  /** 标题右边的按钮。 */
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2 px-4 pt-3.5 pb-2.5">
      <h2 className="m-0 flex-1 font-semibold text-(--wb-fg) text-[15px] tracking-[-0.015em]">
        {RAIL_LABELS[rail]}
      </h2>
      {children}
    </div>
  );
}
