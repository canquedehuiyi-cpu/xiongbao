import { IP_GOLD_LOGO } from "@/components/layout/ip-motifs";
import { cn } from "@/lib/utils";

/**
 * 熊宝数字员工官方鎏金圆角徽标（勇小熊京剧脸谱形象配拉丝金圈），深浅双色背景均可自然融洽呈现。
 *
 * `alt` is empty by default because the logo usually stands beside the product's written name; pass
 * one where the picture is the only thing naming what it stands for.
 */
export function BrandLogo({
  size,
  alt = "",
  className,
}: {
  size: number;
  alt?: string;
  className?: string;
}) {
  return (
    <img
      alt={alt}
      className={cn("shrink-0 select-none object-cover", className)}
      decoding="async"
      draggable={false}
      height={size}
      src={IP_GOLD_LOGO}
      width={size}
    />
  );
}
