import { useEffect, useState } from "react";
import { IP_LOGIN_MEDIA } from "@/components/layout/ip-motifs";
import { cn } from "@/lib/utils";

export type PeekingMascotMood = "idle" | "typing" | "covering";

/**
 * 登录卡片上方的宝小熊互动形象：
 * - 上半身（头 + 脖子 + 红衬卫衣领 + 胸前「宝」徽标 + 祥云双肩）从卡片后缘自然探出；
 * - 黑底红边袖口 + 3D 黑色手套掌直接连着双肩扶住登录卡片上沿；
 * - 常规状态下自然眨眼；聚焦邮箱时微微歪头；聚焦密码框时双臂顺肩线抬起捂住双眼。
 * 严格遵守 `prefers-reduced-motion`。
 */
export function PeekingMascot({
  mood,
  reducedMotion,
}: {
  mood: PeekingMascotMood;
  reducedMotion: boolean;
}) {
  const [blinking, setBlinking] = useState(false);

  useEffect(() => {
    if (reducedMotion || mood === "covering") {
      setBlinking(false);
      return;
    }
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const blinkOnce = () => {
      setBlinking(true);
      closeTimer = setTimeout(() => setBlinking(false), 155);
    };
    const initial = setTimeout(blinkOnce, 950);
    const interval = setInterval(blinkOnce, 3400);
    return () => {
      clearTimeout(initial);
      clearInterval(interval);
      if (closeTimer) clearTimeout(closeTimer);
    };
  }, [mood, reducedMotion]);

  const covering = mood === "covering";
  const typing = mood === "typing";

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none relative mx-auto h-[150px] w-[224px] select-none"
      data-peeking-mood={mood}
    >
      {/* 上半身层（位于登录卡片后缘 z-[5]，露出头、脖子、卫衣领与双肩） */}
      <div
        className={cn(
          "absolute top-0 left-1/2 z-[5] h-[202px] w-[178px] -translate-x-1/2 origin-bottom transition-transform duration-300 ease-[cubic-bezier(0.34,1.56,0.64,1)]",
          !reducedMotion && typing && "-translate-y-1 -rotate-[2.5deg]",
          !reducedMotion && covering && "translate-y-2.5 scale-[0.985]",
        )}
      >
        <img
          alt=""
          className={cn(
            "absolute inset-0 size-full object-contain drop-shadow-[0_14px_24px_rgba(0,0,0,0.45)]",
            blinking ? "opacity-0" : "opacity-100",
          )}
          decoding="async"
          draggable={false}
          src={IP_LOGIN_MEDIA.peekingOpen}
        />
        <img
          alt=""
          className={cn(
            "absolute inset-0 size-full object-contain drop-shadow-[0_14px_24px_rgba(0,0,0,0.45)]",
            blinking ? "opacity-100" : "opacity-0",
          )}
          decoding="async"
          draggable={false}
          src={IP_LOGIN_MEDIA.peekingBlink}
        />
      </div>

      {/* 连袖扶手层（位于登录卡片前缘 z-[25]，红边黑袖口 + 3D 黑色手套掌扶住卡片顶边） */}
      <div className="absolute top-[130px] left-1/2 z-[25] h-[52px] w-[224px] -translate-x-1/2">
        <svg
          aria-hidden="true"
          className={cn(
            "absolute top-0 left-4 origin-[24%_80%] drop-shadow-[0_8px_14px_rgba(0,0,0,0.55)] transition-transform duration-400 ease-[cubic-bezier(0.34,1.56,0.64,1)]",
            !reducedMotion &&
              covering &&
              "translate-x-[26px] -translate-y-[70px] rotate-[36deg] scale-[1.06]",
          )}
          fill="none"
          height="52"
          viewBox="0 0 76 52"
          width="76"
        >
          <defs>
            <linearGradient id="xb-cuff-l" x1="0" x2="1" y1="0" y2="1">
              <stop offset="0%" stopColor="#28282D" />
              <stop offset="60%" stopColor="#141418" />
              <stop offset="100%" stopColor="#09090B" />
            </linearGradient>
            <radialGradient cx="42%" cy="32%" id="xb-glove-l" r="65%">
              <stop offset="0%" stopColor="#4A4A52" />
              <stop offset="52%" stopColor="#1D1D22" />
              <stop offset="100%" stopColor="#0A0A0C" />
            </radialGradient>
          </defs>
          <path
            d="M6 12 C12 2, 34 2, 46 10 L42 30 C28 32, 12 28, 6 18 Z"
            fill="url(#xb-cuff-l)"
          />
          <path
            d="M25 6 C35 6, 44 10, 48 16 L44 26 C38 22, 30 19, 21 18 Z"
            fill="#D92922"
          />
          <path
            d="M26 7 C35 7, 43 11, 47 16"
            stroke="#FF756E"
            strokeOpacity="0.55"
            strokeWidth="1"
          />
          <ellipse
            cx="47"
            cy="27"
            fill="url(#xb-glove-l)"
            rx="22"
            ry="15"
            stroke="rgba(255,255,255,0.18)"
            strokeWidth="1"
          />
          <path
            d="M35 37 C36 30, 39 27, 42 27"
            stroke="rgba(255,255,255,0.14)"
            strokeLinecap="round"
            strokeWidth="1.5"
          />
          <path
            d="M44 40 C45 32, 48 28, 51 28"
            stroke="rgba(255,255,255,0.14)"
            strokeLinecap="round"
            strokeWidth="1.5"
          />
          <path
            d="M54 39 C55 32, 57 29, 60 29"
            stroke="rgba(255,255,255,0.14)"
            strokeLinecap="round"
            strokeWidth="1.5"
          />
          <ellipse
            cx="42"
            cy="21"
            fill="rgba(255,255,255,0.16)"
            rx="8"
            ry="4"
          />
        </svg>

        <svg
          aria-hidden="true"
          className={cn(
            "absolute top-0 right-4 origin-[76%_80%] drop-shadow-[0_8px_14px_rgba(0,0,0,0.55)] transition-transform duration-400 ease-[cubic-bezier(0.34,1.56,0.64,1)]",
            !reducedMotion &&
              covering &&
              "-translate-x-[26px] -translate-y-[70px] -rotate-[36deg] scale-[1.06]",
          )}
          fill="none"
          height="52"
          viewBox="0 0 76 52"
          width="76"
        >
          <defs>
            <linearGradient id="xb-cuff-r" x1="1" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor="#28282D" />
              <stop offset="60%" stopColor="#141418" />
              <stop offset="100%" stopColor="#09090B" />
            </linearGradient>
            <radialGradient cx="58%" cy="32%" id="xb-glove-r" r="65%">
              <stop offset="0%" stopColor="#4A4A52" />
              <stop offset="52%" stopColor="#1D1D22" />
              <stop offset="100%" stopColor="#0A0A0C" />
            </radialGradient>
          </defs>
          <path
            d="M70 12 C64 2, 42 2, 30 10 L34 30 C48 32, 64 28, 70 18 Z"
            fill="url(#xb-cuff-r)"
          />
          <path
            d="M51 6 C41 6, 32 10, 28 16 L32 26 C38 22, 46 19, 55 18 Z"
            fill="#D92922"
          />
          <path
            d="M50 7 C41 7, 33 11, 29 16"
            stroke="#FF756E"
            strokeOpacity="0.55"
            strokeWidth="1"
          />
          <ellipse
            cx="29"
            cy="27"
            fill="url(#xb-glove-r)"
            rx="22"
            ry="15"
            stroke="rgba(255,255,255,0.18)"
            strokeWidth="1"
          />
          <path
            d="M41 37 C40 30, 37 27, 34 27"
            stroke="rgba(255,255,255,0.14)"
            strokeLinecap="round"
            strokeWidth="1.5"
          />
          <path
            d="M32 40 C31 32, 28 28, 25 28"
            stroke="rgba(255,255,255,0.14)"
            strokeLinecap="round"
            strokeWidth="1.5"
          />
          <path
            d="M22 39 C21 32, 19 29, 16 29"
            stroke="rgba(255,255,255,0.14)"
            strokeLinecap="round"
            strokeWidth="1.5"
          />
          <ellipse
            cx="34"
            cy="21"
            fill="rgba(255,255,255,0.16)"
            rx="8"
            ry="4"
          />
        </svg>
      </div>
    </div>
  );
}
