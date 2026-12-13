import { QueryClientContext } from "@tanstack/react-query";
import Avatar from "boring-avatars";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { useBotLook } from "@/components/agents/bot-look";
import { BotOrb } from "@/components/agents/bot-orb";
import {
  AVATAR_MOTION_CLASS,
  type AvatarMotionState,
} from "@/components/portraits/preset-animations";
import {
  usePortraitSrc,
  usePortraitVideo,
} from "@/components/portraits/use-portrait";
import type { PortraitKind } from "@/lib/portraits/queries";

/** 头像动效播放策略：always 常播（视口内）、hover 悬停播放、never 静态封面。 */
export type AvatarMotionPolicy = "always" | "hover" | "never";

/** 同一屏最多同时播放的动态头像视频数，防止多行列表同时解码拖垮 GPU。 */
export const MAX_CONCURRENT_AVATAR_VIDEOS = 8;
/** 尺寸 ≤ 32px 的小头像永远保持静态，避免视觉噪点与解码浪费。 */
const MIN_ANIMATED_AVATAR_SIZE = 33;

const activeVideoSlots = new Set<string>();
const slotListeners = new Set<() => void>();

function notifySlotListeners() {
  for (const listener of slotListeners) listener();
}

function tryAcquireVideoSlot(id: string): boolean {
  if (activeVideoSlots.has(id)) return true;
  if (activeVideoSlots.size >= MAX_CONCURRENT_AVATAR_VIDEOS) return false;
  activeVideoSlots.add(id);
  return true;
}

function releaseVideoSlot(id: string) {
  if (activeVideoSlots.delete(id)) notifySlotListeners();
}

function useVideoPlaybackSlot(wantsSlot: boolean): boolean {
  const slotId = useId();
  const [granted, setGranted] = useState<boolean>(() =>
    wantsSlot ? tryAcquireVideoSlot(slotId) : false,
  );

  useEffect(() => {
    if (!wantsSlot) {
      releaseVideoSlot(slotId);
      setGranted(false);
      return;
    }
    const sync = () => {
      setGranted(tryAcquireVideoSlot(slotId));
    };
    sync();
    slotListeners.add(sync);
    return () => {
      slotListeners.delete(sync);
      releaseVideoSlot(slotId);
    };
  }, [slotId, wantsSlot]);

  return wantsSlot && granted;
}

function useInViewport(
  ref: React.RefObject<HTMLSpanElement | null>,
  enabled: boolean,
): boolean {
  const [inView, setInView] = useState(true);
  useEffect(() => {
    if (!enabled || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const node = ref.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setInView(entry.isIntersecting);
      },
      { rootMargin: "40px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, ref]);
  return inView;
}

type FaceProps = {
  name: string;
  seed: string;
  size?: number;
  /**
   * The name is already written beside it (a roster row, a header): draw the face only, so the
   * coworker is announced once and nothing else carries their bare name as a label.
   */
  decorative?: boolean;
  /**
   * Whose face this is. With it, a portrait somebody chose for that coworker or group (头像) is drawn
   * in place of the abstract one; without it, or until one is chosen, the seed's drawing is.
   */
  portrait?: { kind: PortraitKind; id: string };
  /**
   * The motion state to play — one of the seven states a Muse avatar has. Without it the face is
   * still: a list never plays a video on its own, and a detail view plays only the state it is in.
   */
  motion?: AvatarMotionState;
  /**
   * Playback policy: `"always"` plays while visible in viewport (up to 8 concurrent), `"hover"`
   * plays only while hovered (by parent `hovered` prop or pointer over the avatar), `"never"`
   * stays static. Defaults to `"always"` when `motion` is supplied without a policy, else `"never"`.
   */
  motionPolicy?: AvatarMotionPolicy;
  /** External hover signal from an enclosing row or card when `motionPolicy="hover"`. */
  hovered?: boolean;
};

/** A coworker's avatar: a chosen portrait, else its orb, or its face in a skin that has not opted in to orbs. */
export function AbstractAvatar(props: FaceProps) {
  const look = useBotLook();
  /*
   * Only read the workspace's portraits where there is a query client to read them with. A face is
   * also drawn in isolated previews and tests that have none, and there the seed's drawing is right.
   */
  const queryClient = useContext(QueryClientContext);
  if (props.portrait && queryClient) {
    return <PortraitFace {...props} look={look} portrait={props.portrait} />;
  }
  return <Face {...props} look={look} />;
}

function PortraitFace(
  props: FaceProps & {
    look: "orb" | "face";
    portrait: { kind: PortraitKind; id: string };
  },
) {
  const src = usePortraitSrc(props.portrait.kind, props.portrait.id);
  const effectivePolicy: AvatarMotionPolicy =
    props.motionPolicy ?? (props.motion ? "always" : "never");
  const requestedMotion: AvatarMotionState | undefined =
    effectivePolicy === "never" ? undefined : (props.motion ?? "idle");
  const videoUrl = usePortraitVideo(
    props.portrait.kind,
    props.portrait.id,
    requestedMotion,
  );
  return (
    <Face
      {...props}
      motion={requestedMotion}
      motionPolicy={props.motionPolicy}
      src={src ?? undefined}
      videoUrl={videoUrl ?? undefined}
    />
  );
}

/**
 * Whether the viewer asked for less motion. A CSS media query cannot stop a <video>, so the
 * video branch reads this directly and falls back to the poster when motion is reduced.
 */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

function Face({
  name,
  seed,
  size = 40,
  decorative = false,
  src,
  videoUrl,
  motion,
  motionPolicy,
  hovered = false,
  look,
}: FaceProps & {
  src?: string;
  videoUrl?: string;
  look: "orb" | "face";
}) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const [selfHovered, setSelfHovered] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  // A failed video stays failed only for that URL: a replacement upload retries playback.
  useEffect(() => {
    if (videoUrl) setVideoFailed(false);
  }, [videoUrl]);

  const prefersReducedMotion = usePrefersReducedMotion();
  const effectivePolicy: AvatarMotionPolicy =
    motionPolicy ?? (motion ? "always" : "never");
  // Only the new list policies keep small faces still: a caller that names a motion state without a
  // policy (a group's members, a folded line) plays it at any size, as before.
  const sizeAllowsMotion =
    motionPolicy === undefined || size >= MIN_ANIMATED_AVATAR_SIZE;
  const activeHover = hovered || selfHovered;
  const wantsMotion =
    sizeAllowsMotion &&
    !prefersReducedMotion &&
    Boolean(motion) &&
    (effectivePolicy === "always" ||
      (effectivePolicy === "hover" && activeHover));

  const inView = useInViewport(containerRef, wantsMotion && Boolean(videoUrl));
  const wantsVideo = Boolean(videoUrl) && wantsMotion && !videoFailed && inView;
  const videoSlotGranted = useVideoPlaybackSlot(wantsVideo);

  const motionClass =
    wantsMotion && motion ? AVATAR_MOTION_CLASS[motion] : undefined;

  const hoverHandlers =
    effectivePolicy === "hover"
      ? {
          onMouseEnter: () => setSelfHovered(true),
          onMouseLeave: () => setSelfHovered(false),
        }
      : undefined;

  // A skin that draws coworkers as orbs still shows a portrait somebody chose for them.
  if (look === "orb" && !src) {
    const orb = <BotOrb name={name} seed={seed} size={size} />;
    if (!motionClass) {
      return decorative ? (
        <span aria-hidden="true" className="inline-flex shrink-0">
          {orb}
        </span>
      ) : (
        orb
      );
    }
    return (
      <span
        aria-hidden="true"
        className={`inline-flex shrink-0 ${motionClass}`}
      >
        {orb}
      </span>
    );
  }
  const drawing =
    videoUrl && wantsVideo && videoSlotGranted ? (
      <video
        autoPlay
        className="size-full object-cover"
        data-portrait-video=""
        draggable={false}
        height={size}
        loop
        muted
        onError={() => setVideoFailed(true)}
        playsInline
        poster={src}
        src={videoUrl}
        width={size}
      />
    ) : src ? (
      <img
        alt=""
        className="size-full object-cover"
        data-portrait=""
        decoding="async"
        draggable={false}
        height={size}
        src={src}
        width={size}
      />
    ) : (
      <Avatar name={seed} size={size} />
    );
  if (decorative) {
    return (
      <span
        {...hoverHandlers}
        aria-hidden="true"
        className={`inline-flex shrink-0 overflow-hidden rounded-[30%] ${motionClass ?? ""}`}
        ref={containerRef}
        style={{ height: size, width: size }}
      >
        {drawing}
      </span>
    );
  }
  return (
    <span
      {...hoverHandlers}
      aria-label={name}
      className={`inline-flex shrink-0 overflow-hidden rounded-[30%] ${motionClass ?? ""}`}
      ref={containerRef}
      role="img"
      style={{ height: size, width: size }}
    >
      {/* The drawing carries its own role; hidden so the coworker is announced once, by name. */}
      <span aria-hidden="true" className="contents">
        {drawing}
      </span>
    </span>
  );
}
