import type { ReactNode } from "react";
import { CloudFiligree } from "@/components/layout/ip-motifs";
import { PRESET_IMAGES } from "@/components/portraits/preset-images";
import { shortName } from "@/lib/brand";
import type { PortraitPreset } from "@/lib/portraits/queries";
import { cn } from "@/lib/utils";

/** 调皮 · 可爱 · 帅气 · 开心 · 卖萌, as the character sheet names them. */
export type BearMood = PortraitPreset;

/**
 * 熊宝, the product's own mascot: the 京剧脸谱 panda of the logo, in one of the character sheet's
 * expressions, as a squircle portrait ringed in brushed gold. Each empty state picks the expression
 * that fits what it says; `happy` (开心) is the default.
 */
export function BearMascot({
  size = 64,
  mood = "happy",
  className,
}: {
  size?: number;
  mood?: BearMood;
  className?: string;
}) {
  return (
    <img
      alt={shortName()}
      className={cn(
        "shrink-0 select-none rounded-[30%] border border-gold-line bg-accent object-cover shadow-[0_0_0_1px_var(--gold-line),0_8px_22px_var(--gold-soft)]",
        className,
      )}
      data-mood={mood}
      decoding="async"
      draggable={false}
      height={size}
      src={PRESET_IMAGES[mood]}
      width={size}
    />
  );
}

/** A workbench empty state: the mascot, subtle auspicious cloud filigree, a title and one sentence, and an optional action. */
export function WorkbenchEmpty({
  title,
  description,
  action,
  icon,
  mood,
  className,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  /**
   * A symbol in place of 熊宝, for a list whose emptiness is about a thing rather than a person (自主工作's
   * lightning). Drawn in a crisp matte signal tile.
   */
  icon?: ReactNode;
  /** Which of 熊宝's expressions greets the empty list; 开心 unless the page says otherwise. */
  mood?: BearMood;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "relative flex min-h-[168px] flex-col items-center justify-center gap-1 overflow-hidden rounded-[14px] bg-[radial-gradient(ellipse_at_50%_30%,var(--gold-soft),transparent_68%)] px-6 py-10 text-center",
        className,
      )}
    >
      <CloudFiligree className="pointer-events-none absolute right-0 bottom-0 w-[260px] opacity-80" />
      <div className="relative z-[1] flex flex-col items-center gap-1">
        {icon ? (
          <span
            aria-hidden="true"
            className="flex size-[44px] items-center justify-center rounded-[12px] border border-border bg-card text-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.06)] [&_svg]:size-[22px]"
          >
            {icon}
          </span>
        ) : (
          <BearMascot mood={mood} size={48} />
        )}
        <p className="mt-2 font-semibold text-[15px] tracking-[-0.01em]">
          {title}
        </p>
        {description ? (
          <p className="max-w-md text-pretty text-[12.5px] text-muted-foreground leading-[1.6]">
            {description}
          </p>
        ) : null}
        {action ? <div className="mt-2.5">{action}</div> : null}
      </div>
    </div>
  );
}
