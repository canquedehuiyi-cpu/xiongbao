import heroCasual from "@/assets/brand/ip/hero-casual.webp";
import heroCyber from "@/assets/brand/ip/hero-cyber.webp";
import heroGuofeng from "@/assets/brand/ip/hero-guofeng.webp";
import heroLion from "@/assets/brand/ip/hero-lion.webp";
import heroStreet from "@/assets/brand/ip/hero-street.webp";
import loginHeroVideo from "@/assets/brand/ip/login-hero-20261213.webm";
import loginHeroPoster from "@/assets/brand/ip/login-hero-20261213-poster.webp";
import logoGold from "@/assets/brand/ip/logo-gold.webp";
import peekingUpperBlink from "@/assets/brand/ip/peeking-upper-blink.webp";
import peekingUpperOpen from "@/assets/brand/ip/peeking-upper-open.webp";
import { cn } from "@/lib/utils";

/**
 * 宝小熊（熊宝）官方 IP 五大透明精抠造型、鎏金徽标与登录页透明 3D 动画素材。
 * 员工头像仍由 `AbstractAvatar` / `PRESET_IMAGES`（5 表情 + 45 职业熊宝 + 350 态动效）统一承载。
 */
export const IP_HERO_IMAGES = {
  street: heroStreet,
  cyber: heroCyber,
  guofeng: heroGuofeng,
  casual: heroCasual,
  lion: heroLion,
} as const;

export type IpHeroId = keyof typeof IP_HERO_IMAGES;

export const IP_GOLD_LOGO = logoGold;

export const IP_LOGIN_MEDIA = {
  video: loginHeroVideo,
  poster: loginHeroPoster,
  peekingOpen: peekingUpperOpen,
  peekingBlink: peekingUpperBlink,
} as const;

/**
 * 低噪点「祥云金纹」装饰纹样（5%–8% 透明度），只放在品牌情绪锚点（首页欢迎光晕、工作台问候横幅、
 * 员工名片顶部封面、登录页品牌展板），高频对话与数据看板区不叠加。
 */
export function CloudFiligree({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={cn("pointer-events-none select-none", className)}
      fill="none"
      viewBox="0 0 420 180"
    >
      <g
        stroke="var(--wb-cloud-ink, var(--cloud-ink, currentColor))"
        strokeLinecap="round"
        strokeWidth="1.35"
      >
        <path d="M260 155c18 0 28-11 28-23 0-11-9-19-20-19-8 0-15 5-17 12-4-2-8-3-13-3-13 0-23 10-23 22 0 6 3 11 8 11h37Z" />
        <path d="M312 132c14 0 23-9 23-19 0-9-7-16-16-16-6 0-12 4-14 9-3-1-6-2-10-2-10 0-18 8-18 18 0 5 3 10 8 10h27Z" />
        <path d="M362 94c19 0 32-12 32-27 0-13-10-23-24-23-9 0-17 5-20 13-4-2-9-4-15-4-15 0-27 12-27 26 0 8 4 15 11 15h43Z" />
        <path d="M295 56c12 0 20-8 20-17 0-8-6-14-14-14-5 0-10 3-12 8-3-1-6-2-9-2-9 0-16 7-16 15 0 5 3 10 8 10h23Z" />
        <path d="M190 162h90M225 144h40M330 112h62" opacity="0.6" />
      </g>
    </svg>
  );
}
