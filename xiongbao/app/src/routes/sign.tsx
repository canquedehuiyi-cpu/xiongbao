import { useQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  redirect,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { motion, useReducedMotion } from "motion/react";
import { useState } from "react";
import coolIdleVideo from "@/assets/brand/bao-xiaoxiong/videos/cool-idle.mp4";
import coolPoster from "@/assets/brand/xiongbao-cool.png";
import {
  PeekingMascot,
  type PeekingMascotMood,
} from "@/components/auth/peeking-mascot";
import { ProviderLogo } from "@/components/auth/provider-logo";
import { BrandLogo } from "@/components/layout/brand-logo";
import { CloudFiligree, IP_LOGIN_MEDIA } from "@/components/layout/ip-motifs";
import {
  LegalConsentCheckbox,
  LegalFooter,
  useConsentTick,
} from "@/components/legal/legal-links";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import {
  providerName,
  signInWith,
  signInWithEmail,
  signInWithEmailDomain,
  signUpWithEmail,
} from "@/lib/auth/client";
import {
  invitationFrom,
  keepInvitation,
  keptInvitation,
} from "@/lib/auth/invitation";
import { resumeUrlFor, verifierPathFor } from "@/lib/auth/resume";
import { safeReturnPath } from "@/lib/auth/return-to";
import { signInRefusal, takeRefusal } from "@/lib/auth/sign-in-refusal";
import { appConfig } from "@/lib/generated/application-config";
import { legalSummaryQueryOptions } from "@/lib/legal/queries";
import { searchText, searchTextEntry } from "@/lib/search-text";
import { queryClient } from "@/query-client";
import {
  type AuthProviderId,
  authKeys,
  authProvidersQueryOptions,
  currentUserQueryOptions,
} from "../lib/auth/queries";

const EASE_OUT = [0.23, 1, 0.32, 1] as const;

const ENTRANCE_SECONDS = 0.4;
const ENTRANCE_STAGGER_SECONDS = 0.08;
const ENTRANCE_OFFSET = "translateY(12px)";

/** Better Auth's own minimum for a password, asked here so it is refused by the form, not a 400. */
const MIN_PASSWORD_LENGTH = 8;

/** Which half of the password card is showing. */
type PasswordMode = "sign-in" | "sign-up";

/** 从熊宝账号登录回来却没登上时，地址里带的原因（服务端 `xiongbao-account/routes.ts`）。 */
const ACCOUNT_PROBLEMS = {
  expired: "登录已过期，请再点一次「用熊宝账号登录」。",
  disabled: "这个账号已停用，请联系管理员。",
  closed: "这个账号已由本人注销。要恢复请联系管理员。",
  sso: "你的组织要求使用单点登录，不能用熊宝账号登录。",
  link: "没有绑定：原来的账户已经退出登录。请先用原来的方式登录，再到「设置」里绑定。",
  unavailable: "暂时连不上熊宝账号，请稍后再试。",
  uninvited: "这个熊宝账号还没有受到邀请，不能直接登录。",
} as const;
type AccountProblem = keyof typeof ACCOUNT_PROBLEMS;

/**
 * 没受到邀请的那个账号的编号，由服务端放在只给这一页的短期 cookie 里（`xiongbao-account/routes.ts`）。不看
 * 地址：别人可以发一个写着自己编号的链接来，骗人当成自己的交给管理员。
 */
const uninvitedAccount = () =>
  /(?:^|;\s*)xiongbao_account_uninvited=([\w-]+)/.exec(document.cookie)?.[1];

const accountProblem = (value: unknown): AccountProblem | undefined =>
  typeof value === "string" && Object.hasOwn(ACCOUNT_PROBLEMS, value)
    ? (value as AccountProblem)
    : undefined;

export const Route = createFileRoute("/sign")({
  /*
   * `?flow_id=` is the handle a brokered authorization arrived with, sent here when its session had
   * lapsed. It is a value to carry back, never a place to go: see `resumeUrlFor`.
   *
   * READ AS TEXT WHATEVER THE ROUTER PARSED IT INTO, which is what `searchText` is for: a handle
   * made of digits arrives here as a number and a JSON-shaped one as an object, so a `typeof`
   * guard would drop the correlation for whichever handles the vendor's generator happens to emit
   * — working in testing and losing the return leg's binding in production.
   *
   * The key is omitted rather than set to undefined, for the reason the connected-accounts screen
   * gives for `?connected=`: present-but-undefined makes `search` a required prop on every Link to
   * this route, which is a lot of ripple for a parameter only the verifier sets.
   *
   * `?invited=` is who an invitation link is for (`invitationFrom`), and `?error=` the reason a provider's
   * sign-in was refused (`signInRefusal`), which may come inside one of the others (`takeRefusal`).
   */
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    account?: AccountProblem;
    flow_id?: string;
    redirect?: string;
    invited?: string;
    error?: string;
  } => {
    const problem = accountProblem(search.account);
    const flow = takeRefusal(searchText(search.flow_id));
    const target = takeRefusal(searchText(search.redirect));
    // 登录完回去的那一页：只留本站的相对路径（`safeReturnPath`），别的当没有。原因拿走以后只剩首页的也要
    // 写明是首页：不写的键，路由会照地址里原来的给。
    const back =
      safeReturnPath(target.value) ?? (target.error ? "/" : undefined);
    return {
      ...searchTextEntry("flow_id", flow.value),
      ...(back ? { redirect: back } : {}),
      ...searchTextEntry("invited", search.invited),
      ...searchTextEntry("error", search.error ?? target.error ?? flow.error),
      ...(problem ? { account: problem } : {}),
    };
  },
  beforeLoad: async ({ context, search }) => {
    const user = await context.queryClient.ensureQueryData(
      currentUserQueryOptions(),
    );
    if (user) {
      /*
       * Signed in already, so the handle has nowhere to be lost between here and the verifier.
       *
       * `href` rather than `to` because the verifier is an API path, not a router route — and
       * `reloadDocument` because of what follows from that. A redirect the router is left to
       * handle is a navigation INSIDE the app: it resolves the href against the route tree, finds
       * nothing (there is no route for `/api/…`, and there cannot be — the verifier is served by
       * the server, not this build), and `__root.tsx` sends an address it does not know home. The
       * person who was part-way through connecting an app would be dropped on the home screen with
       * the authorization they started abandoned and nothing said about it, because no request for
       * the verifier was ever made. `reloadDocument` makes this a document navigation, which is
       * the only kind that leaves the app and therefore the only kind that arrives.
       */
      const verifier = verifierPathFor(search.flow_id);
      const back = safeReturnPath(search.redirect);
      throw verifier
        ? redirect({ href: verifier, reloadDocument: true })
        : back
          ? redirect({ href: back })
          : redirect({ to: "/" });
    }
    // Loaded here so the screen paints with its buttons rather than painting empty and then
    // growing them, which reads as "no providers" for exactly as long as the request takes.
    await Promise.all([
      context.queryClient.ensureQueryData(authProvidersQueryOptions()),
      // `prefetch`, which never throws: signing in does not wait on these texts being readable.
      context.queryClient.prefetchQuery(legalSummaryQueryOptions()),
    ]);
  },
  component: SignScreen,
});

/** 没受到邀请的熊宝账号怎么进来：新成员把编号发给管理员；已经有账户的不用邀请，登录以后自己绑定。 */
function UninvitedHelp({
  id,
  canBind,
}: {
  id: string | undefined;
  canBind: boolean;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-3 flex flex-col gap-2 text-[13px] text-muted-foreground">
      {canBind ? (
        <p>已经有账户的，先用原来的方式登录，再到「设置」里绑定熊宝账号。</p>
      ) : null}
      <p>
        {id
          ? "新成员请把这个账号编号发给管理员，受到邀请以后再登录一次。"
          : "新成员请联系管理员，受到邀请以后再登录一次。"}
      </p>
      {id ? (
        <div className="flex gap-2">
          <Input
            aria-label="你的熊宝账号编号"
            className="min-w-0 flex-1 text-[13px]"
            onFocus={(event) => event.target.select()}
            readOnly
            value={id}
          />
          <Button
            onClick={() =>
              // 不让复制的浏览器里，点一下编号就全选了，可以手动复制。
              void navigator.clipboard
                .writeText(id)
                .then(() => setCopied(true))
                .catch(() => undefined)
            }
            type="button"
            variant="outline"
          >
            {copied ? "已复制" : "复制编号"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function SignScreen() {
  const {
    account: problem,
    flow_id: flowId,
    redirect: returnTo,
    invited,
    error: refusedWith,
  } = Route.useSearch();
  /** The one this tab left for a provider with, when the provider's sign-in came back refused. */
  const [kept] = useState(() => (refusedWith ? keptInvitation() : null));
  const invitation =
    invitationFrom(
      invited,
      useLocation({ select: (location) => location.hash }),
    ) ?? kept;
  /** 登录后回到哪里：带着的站内地址，没有就首页（交给身份提供方回跳时是完整网址）。 */
  const back = safeReturnPath(returnTo);
  const callbackFor = (origin: string) =>
    verifierPathFor(flowId) || !back
      ? resumeUrlFor(origin, flowId)
      : `${origin}${back}`;
  /** Where a refusal comes back to: this screen, still knowing where the person was going. */
  const refusedTo = (origin: string) => {
    const screen = new URL("/sign", origin);
    if (flowId) screen.searchParams.set("flow_id", flowId);
    if (back) screen.searchParams.set("redirect", back);
    return screen.toString();
  };
  // Which provider is being opened, rather than whether one is: with three buttons, a single
  // boolean would put "Opening…" on all of them.
  const [opening, setOpening] = useState<AuthProviderId | "sso" | null>(null);
  const [error, setError] = useState<string | null>(
    problem
      ? ACCOUNT_PROBLEMS[problem]
      : signInRefusal(refusedWith, invitation?.email),
  );
  const [accountId] = useState(() =>
    problem === "uninvited" ? uninvitedAccount() : undefined,
  );
  const { data: options } = useQuery(authProvidersQueryOptions());
  const { data: legal } = useQuery(legalSummaryQueryOptions());
  /** The texts a new account agrees to, where this deployment has published them. */
  const legalVersion = legal?.published ? legal.revision : undefined;
  const tick = useConsentTick(legalVersion);
  /** Registering is offered to anybody only where it is open, and otherwise to whoever holds a link. */
  const maySignUp = options?.openSignUp === true || invitation !== null;
  const providers = options?.providers ?? [];
  const [email, setEmail] = useState("");
  const navigate = useNavigate();

  /*
   * The password card's own fields, not the ones the company-address box above uses.
   *
   * The two ask for an address for different reasons — one to choose a provider, one to name an
   * account — and sharing a field would mean either typing it twice for the wrong reason or watching
   * what somebody typed into one form appear in the other.
   */
  const [mode, setMode] = useState<PasswordMode>(
    invitation ? "sign-up" : "sign-in",
  );
  const [accountName, setAccountName] = useState("");
  const [passwordEmail, setPasswordEmail] = useState(invitation?.email ?? "");
  const [password, setPassword] = useState("");
  /** An invitation is for one address: whatever was typed under 登录 is not what it registers. */
  const invitedEmail = mode === "sign-up" ? invitation?.email : undefined;
  const address = invitedEmail ?? passwordEmail;
  const [submitting, setSubmitting] = useState(false);

  /**
   * Sign in through whichever identity provider covers this address.
   *
   * No password is asked for and none is checked here: only the part after the @ is used, to decide
   * which registered provider to hand somebody to.
   */
  async function handleDomainSignIn(submission: React.FormEvent) {
    submission.preventDefault();
    setError(null);
    setOpening("sso");
    keepInvitation(invitation);

    try {
      await signInWithEmailDomain(
        email,
        undefined,
        callbackFor(window.location.origin),
        refusedTo(window.location.origin),
      );
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : "那个地址没有登记任何身份提供方。",
      );
      setOpening(null);
    }
  }

  async function handleSignIn(provider: AuthProviderId) {
    setError(null);
    setOpening(provider);
    keepInvitation(invitation);

    try {
      await signInWith(
        provider,
        undefined,
        callbackFor(window.location.origin),
        refusedTo(window.location.origin),
      );
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : `无法开始 ${providerName(provider)} 登录。`,
      );
      setOpening(null);
    }
  }

  /**
   * Sign in, or create the account and sign into it in the same breath.
   *
   * Both end the same way because Better Auth's `autoSignIn` answers a successful sign-up with a
   * session: registering does not need a second pass through the form.
   *
   * The navigation is the part no other way in on this screen does. A provider sends the browser away
   * and brings it back with a session already in place, so the route guard has never answered for this
   * person yet. Here the session arrives under a page that has already asked that question and been
   * told nobody is signed in — so that answer is dropped before the guard is asked again, which is
   * also what sends somebody who has not finished onboarding to /onboarding rather than to the
   * workbench.
   */
  async function handlePasswordSubmit(submission: React.FormEvent) {
    submission.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      if (mode === "sign-up") {
        await signUpWithEmail({
          name: accountName.trim(),
          email: address.trim(),
          password,
          ...(invitation ? { invitation: invitation.code } : {}),
          ...(legalVersion ? { legalVersion } : {}),
        });
      } else {
        await signInWithEmail(address.trim(), password);
      }
      keepInvitation(null);
      queryClient.removeQueries({ queryKey: authKeys.all });
      await (back ? navigate({ href: back }) : navigate({ to: "/" }));
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : mode === "sign-up"
            ? "未能创建账户。"
            : "未能登录。",
      );
      setSubmitting(false);
    }
  }

  /** The card is submit-worthy once the fields its own mode asks for are filled in. */
  const passwordReady =
    password.length >= MIN_PASSWORD_LENGTH &&
    address.trim().length > 0 &&
    (mode === "sign-in" ||
      (accountName.trim().length > 0 &&
        (legalVersion === undefined || tick.agreed)));

  const [mascotMood, setMascotMood] = useState<PeekingMascotMood>("idle");

  const passwordFields = (
    <div className="flex flex-col gap-2.5">
      {/*
       * The pill segmented control every two-way choice in the redesign uses (docs/design/ios-studio):
       * a sunken track, the chosen half raised. `aria-pressed` says which half is on, since the two
       * are buttons rather than tabs over separate panels.
       */}
      {maySignUp ? (
        <div className="flex gap-[3px] rounded-[11px] border border-border bg-background/60 p-[3px]">
          {(["sign-in", "sign-up"] as const).map((each) => (
            <Button
              aria-pressed={mode === each}
              className={
                mode === each
                  ? "h-[30px] flex-1 rounded-[8px] bg-accent font-medium tracking-tight shadow-[inset_0_1px_0_rgb(255_255_255/0.06)] hover:bg-accent"
                  : "h-[30px] flex-1 rounded-[8px] text-muted-foreground tracking-tight"
              }
              // Toggling is how a person gets out of a refusal they caused on the other half, so the
              // message goes with the mode rather than lingering over a different form.
              key={each}
              onClick={() => {
                setMode(each);
                setError(null);
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              {each === "sign-in" ? "登录" : "注册"}
            </Button>
          ))}
        </div>
      ) : null}
      {mode === "sign-up" && invitation ? (
        <p className="px-1 text-[13px] text-muted-foreground">
          你收到了邀请。填上名字、设一个密码，就能用这个邮箱注册。
        </p>
      ) : null}
      {mode === "sign-up" ? (
        <Input
          aria-label="你的名字"
          autoComplete="name"
          className="h-11 rounded-[10px]"
          onBlur={() => setMascotMood("idle")}
          onChange={(event) => setAccountName(event.target.value)}
          onFocus={() => setMascotMood("typing")}
          placeholder="你的名字"
          required
          value={accountName}
        />
      ) : null}
      <Input
        aria-label="邮箱"
        autoComplete="email"
        className="h-11 rounded-[10px]"
        onBlur={() => setMascotMood("idle")}
        onChange={(event) => setPasswordEmail(event.target.value)}
        onFocus={() => setMascotMood("typing")}
        placeholder="you@example.com"
        // The invitation is for this address and no other, so there is nothing to change it to.
        readOnly={invitedEmail !== undefined}
        required
        type="email"
        value={address}
      />
      <Input
        // `new-password` rather than `current-password` on the registration half, which is what tells
        // a password manager to offer a strong one instead of filling in an old answer.
        autoComplete={mode === "sign-up" ? "new-password" : "current-password"}
        className="h-11 rounded-[10px]"
        minLength={mode === "sign-up" ? MIN_PASSWORD_LENGTH : undefined}
        aria-describedby={mode === "sign-up" ? "sign-password-hint" : undefined}
        aria-label="密码"
        onBlur={() => setMascotMood("idle")}
        onChange={(event) => setPassword(event.target.value)}
        onFocus={() => setMascotMood("covering")}
        placeholder="密码"
        required
        type="password"
        value={password}
      />
      {mode === "sign-up" ? (
        <p className="px-1 text-[12px] text-faint" id="sign-password-hint">
          密码至少 {MIN_PASSWORD_LENGTH} 位。
        </p>
      ) : null}
      {mode === "sign-up" && legalVersion ? (
        <LegalConsentCheckbox tick={tick} />
      ) : null}
      {/*
       * Primary crimson CTA when password form is the sole sign-in option; alongside OAuth
       * providers it stays outlined for parity with Google's sign-in guidelines.
       */}
      <Button
        className={
          providers.length > 0
            ? "mt-1 h-11 w-full rounded-[10px] tracking-tight"
            : "mt-1 h-11 w-full rounded-[10px] border border-[#ff9b96]/25 bg-[#e5322d] font-semibold text-white tracking-tight shadow-[0_8px_24px_-6px_rgba(229,50,45,0.45)] hover:bg-[#cf2621]"
        }
        disabled={!passwordReady || submitting}
        size="lg"
        type="submit"
        variant={providers.length > 0 ? "outline" : "default"}
      >
        {submitting ? "请稍候…" : mode === "sign-up" ? "创建我的账户" : "登录"}
      </Button>
      {maySignUp ? null : (
        <p className="px-1 text-center text-[12px] text-muted-foreground">
          还没有账号？请向管理员要一个邀请链接。
        </p>
      )}
    </div>
  );

  const providerButtons = (
    <div className="flex flex-col gap-2">
      {providers.map((provider) => (
        /*
         * Every provider gets the same button, and it is the light-themed outline one
         * rather than the app's filled primary. Google's guidelines require their button be
         * at least as prominent as any other sign-in option and specify its fill and
         * stroke, so making one provider the loud one would break that for the others. The
         * same size and weight throughout is also the honest presentation: a deployment
         * that configured three has three, and none of them is the recommended one.
         */
        <Button
          className="h-11 w-full justify-start gap-3 rounded-[10px] px-3 tracking-tight"
          disabled={opening !== null}
          key={provider}
          onClick={() => handleSignIn(provider)}
          size="lg"
          variant="outline"
        >
          <ProviderLogo provider={provider} />
          {/* Centred against the button, not against the space left of the mark. */}
          <span className="flex-1 text-center">
            {opening === provider
              ? `正在打开 ${providerName(provider)}…`
              : `使用 ${providerName(provider)} 继续`}
          </span>
          {/* Balances the mark so the label sits in the middle of the button. */}
          <span aria-hidden="true" className="size-[18px]" />
        </Button>
      ))}
    </div>
  );

  /** 只留熊宝账号时，别的方式收进「管理员登录」。 */
  const accountOnly = options?.xiongbaoAccount?.only === true;
  // 带着没走完的授权时先回登录页，由它接着送去验证（见上面的 `beforeLoad`）。
  const accountReturn = verifierPathFor(flowId)
    ? `/sign?${new URLSearchParams({ flow_id: flowId ?? "" })}`
    : back;
  const accountHref = `/api/xiongbao-account/start${
    accountReturn ? `?${new URLSearchParams({ redirect: accountReturn })}` : ""
  }`;
  const orDivider = (
    <div className="mb-3 flex items-center gap-3">
      <Separator className="flex-1" />
      <span className="text-muted-foreground text-xs">或</span>
      <Separator className="flex-1" />
    </div>
  );

  type SignClipId = "hero3d" | "cool";
  const [clipId, setClipId] = useState<SignClipId>("hero3d");
  const [videoReady, setVideoReady] = useState(false);
  const clipOptions: readonly {
    id: SignClipId;
    label: string;
    caption: string;
    video: string;
    poster: string;
    transparent: boolean;
  }[] = [
    {
      id: "hero3d",
      label: "宝小熊 3D 合集",
      caption: "下一代私有化 AI 员工中控台",
      video: IP_LOGIN_MEDIA.video,
      poster: IP_LOGIN_MEDIA.poster,
      transparent: true,
    },
    {
      id: "cool",
      label: "酷炫待机",
      caption: "本机与云端协同 · 随时接管",
      video: coolIdleVideo,
      poster: coolPoster,
      transparent: false,
    },
  ];
  const currentClip =
    clipOptions.find((option) => option.id === clipId) ?? clipOptions[0];

  const prefersReducedMotion = Boolean(useReducedMotion());
  const hidden = {
    opacity: 0,
    ...(prefersReducedMotion ? {} : { transform: ENTRANCE_OFFSET }),
  };
  const shown = {
    opacity: 1,
    ...(prefersReducedMotion ? {} : { transform: "translateY(0px)" }),
  };

  return (
    <div className="flex min-h-dvh w-full flex-col bg-background md:flex-row">
      {/* 左侧品牌展板（md ≥ 768px 显示）：透明 3D 宝小熊循环视频 + 曜石微光底座 + 低噪祥云纹。 */}
      <aside
        aria-label="品牌介绍"
        className="relative hidden flex-col justify-between overflow-hidden border-border border-r bg-sidebar p-8 md:flex md:w-[44%] lg:p-10"
        style={{
          backgroundImage:
            "radial-gradient(circle at 50% 48%, color-mix(in oklch, var(--signal) 10%, transparent), color-mix(in oklch, var(--gold, transparent) 7%, transparent) 46%, transparent 74%)",
        }}
      >
        <CloudFiligree className="pointer-events-none absolute -right-6 bottom-8 w-[420px]" />
        <div className="relative z-[1] flex items-center gap-3">
          <BrandLogo
            className="rounded-[12px] border border-border shadow-[0_8px_22px_rgba(0,0,0,0.28)]"
            size={40}
          />
          <div>
            <div className="font-semibold text-[15px] tracking-tight">
              {appConfig.brand.productName}
            </div>
            {appConfig.brand.englishName ? (
              <div className="font-mono text-[11px] text-gold uppercase tracking-[0.14em]">
                {appConfig.brand.englishName}
              </div>
            ) : null}
          </div>
        </div>

        <div className="relative z-[1] my-4 flex flex-col items-center text-center">
          <div className="relative flex h-[340px] w-[280px] items-center justify-center">
            {/* 曜石钛银 × 朱红微光底座（无蓝光） */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute bottom-2 flex items-center justify-center"
            >
              <div
                className="relative flex size-[210px] items-center justify-center"
                style={{ transform: "perspective(600px) rotateX(74deg)" }}
              >
                <div className="absolute inset-0 rounded-full border border-foreground/25" />
                <div className="absolute inset-5 rounded-full border border-signal/55 border-dashed" />
              </div>
            </div>
            {currentClip.transparent ? (
              <div className="relative z-[1] size-full">
                <img
                  alt={currentClip.label}
                  className={`size-full object-contain select-none drop-shadow-[0_20px_34px_rgba(0,0,0,0.5)] transition-opacity duration-200 ${!prefersReducedMotion && videoReady ? "opacity-0" : "opacity-100"}`}
                  decoding="async"
                  draggable={false}
                  src={currentClip.poster}
                />
                {prefersReducedMotion ? null : (
                  <video
                    autoPlay
                    className={`absolute inset-0 size-full object-contain select-none drop-shadow-[0_20px_34px_rgba(0,0,0,0.5)] transition-opacity duration-200 ${videoReady ? "opacity-100" : "opacity-0"}`}
                    data-login-hero-video=""
                    draggable={false}
                    key={currentClip.id}
                    loop
                    muted
                    onLoadedData={() => setVideoReady(true)}
                    onPlaying={() => setVideoReady(true)}
                    playsInline
                    src={currentClip.video}
                  />
                )}
              </div>
            ) : (
              <div className="relative z-[1] size-[244px] overflow-hidden rounded-full border border-border bg-card shadow-[0_20px_48px_rgba(0,0,0,0.45)]">
                <img
                  alt={currentClip.label}
                  className={`size-full object-cover select-none transition-opacity duration-200 ${!prefersReducedMotion && videoReady ? "opacity-0" : "opacity-100"}`}
                  decoding="async"
                  draggable={false}
                  src={currentClip.poster}
                />
                {prefersReducedMotion ? null : (
                  <video
                    autoPlay
                    className={`absolute inset-0 size-full object-cover select-none transition-opacity duration-200 ${videoReady ? "opacity-100" : "opacity-0"}`}
                    data-login-hero-video=""
                    draggable={false}
                    key={currentClip.id}
                    loop
                    muted
                    onLoadedData={() => setVideoReady(true)}
                    onPlaying={() => setVideoReady(true)}
                    playsInline
                    src={currentClip.video}
                  />
                )}
              </div>
            )}
          </div>

          <div className="mt-3 flex items-center gap-1.5">
            {clipOptions.map((option) => (
              <button
                aria-pressed={clipId === option.id}
                className="cursor-pointer rounded-full border border-border bg-transparent px-3.5 py-1 font-medium text-[12px] text-muted-foreground transition-colors hover:text-foreground aria-pressed:border-foreground/25 aria-pressed:bg-accent aria-pressed:text-foreground"
                key={option.id}
                onClick={() => {
                  setVideoReady(false);
                  setClipId(option.id);
                }}
                type="button"
              >
                {option.label}
              </button>
            ))}
          </div>
          <h2 className="mt-4 font-semibold text-[21px] leading-snug tracking-[-0.02em]">
            {currentClip.caption}
          </h2>
          <p className="mt-1.5 max-w-[340px] text-pretty text-[13px] text-muted-foreground leading-relaxed">
            账号、对话、任务和审计日志都存在你自己的数据库里。付款和公开发布一定会停下来，交给你本人确认。
          </p>
        </div>

        <div className="relative z-[1] grid grid-cols-2 gap-4 border-border border-t pt-4 text-[12px]">
          <div>
            <div className="font-semibold text-foreground">行级隔离 RLS</div>
            <div className="mt-0.5 text-muted-foreground">
              多租户数据严格边界
            </div>
          </div>
          <div>
            <div className="font-semibold text-foreground">本机与云端协同</div>
            <div className="mt-0.5 text-muted-foreground">
              随时查看实时画面并接管
            </div>
          </div>
        </div>
      </aside>

      {/* 右侧登录表单区：上方宝小熊探出上半身连袖扶住登录卡片，眨眼并在输入密码时捂眼。 */}
      <div className="flex flex-1 flex-col items-center justify-center p-6">
        <motion.div
          animate="shown"
          className="flex w-full max-w-[400px] flex-col items-center justify-center"
          initial="hidden"
          variants={{
            hidden: {},
            shown: {
              transition: { staggerChildren: ENTRANCE_STAGGER_SECONDS },
            },
          }}
        >
          <motion.div
            className="w-full"
            transition={{ duration: ENTRANCE_SECONDS, ease: EASE_OUT }}
            variants={{ hidden, shown }}
          >
            <PeekingMascot
              mood={mascotMood}
              reducedMotion={prefersReducedMotion}
            />
          </motion.div>
          <motion.div
            className="relative z-[15] w-full rounded-[20px] border border-border bg-card px-6 pt-7 pb-6 shadow-[0_22px_54px_-16px_rgba(0,0,0,0.35),inset_0_1px_0_rgb(255_255_255/0.06)]"
            transition={{ duration: ENTRANCE_SECONDS, ease: EASE_OUT }}
            variants={{ hidden, shown }}
          >
            <div className="mb-5 text-center">
              {appConfig.brand.englishName ? (
                <p className="mb-1.5 inline-flex items-center gap-[8px] font-mono text-[10px] text-muted-foreground uppercase tracking-[0.14em]">
                  <span
                    aria-hidden="true"
                    className="h-[2px] w-[12px] rounded-[2px] bg-signal"
                  />
                  {appConfig.brand.englishName}
                </p>
              ) : null}
              <h1 className="m-0 font-semibold text-[28px] leading-[1.18] tracking-[-0.025em]">
                登录 {appConfig.brand.productName}
              </h1>
            </div>
            {options?.ssoRequired ? (
              <p className="mb-3 text-center text-sm text-muted-foreground">
                你的组织要求使用单点登录。
              </p>
            ) : null}
            {/* 邮箱邀请要用链接里的邮箱注册；在这里点熊宝账号只会被告知没受到邀请。 */}
            {options?.xiongbaoAccount && !invitation ? (
              <Button
                className="h-11 w-full rounded-[10px] border border-[#ff9b96]/25 bg-[#e5322d] font-semibold text-white tracking-tight shadow-[0_8px_24px_-6px_rgba(229,50,45,0.45)] hover:bg-[#cf2621]"
                render={<a href={accountHref}>用熊宝账号登录</a>}
                role="link"
                size="lg"
              />
            ) : null}
            {options?.xiongbaoAccount &&
            !invitation &&
            options.emailPassword &&
            !options.ssoRequired &&
            !invitation &&
            !accountOnly ? (
              <p className="mt-2 text-center text-muted-foreground text-xs">
                以前用邮箱注册过？先用邮箱登录，再到「设置」里绑定。
              </p>
            ) : null}
            {options?.xiongbaoAccount && !invitation && !accountOnly ? (
              <div className="mt-3">{orDivider}</div>
            ) : null}
            {accountOnly ? null : providers.length > 0 &&
              !options?.ssoRequired ? (
              providerButtons
            ) : options?.sso ||
              options?.ssoRequired ||
              options?.emailPassword ? null : (
              <p className="text-center text-sm text-muted-foreground">
                这个部署没有配置任何登录方式。
              </p>
            )}
            {options?.emailPassword && !options?.ssoRequired && !accountOnly ? (
              <form className="mt-3" onSubmit={handlePasswordSubmit}>
                {providers.length > 0 ? orDivider : null}
                {passwordFields}
              </form>
            ) : null}
            {options?.sso ? (
              <form className="mt-3" onSubmit={handleDomainSignIn}>
                {providers.length > 0 ? orDivider : null}
                <Input
                  aria-label="企业邮箱"
                  autoComplete="email"
                  className="h-11 rounded-[10px]"
                  onBlur={() => setMascotMood("idle")}
                  onChange={(event) => setEmail(event.target.value)}
                  onFocus={() => setMascotMood("typing")}
                  placeholder="you@company.com"
                  required
                  type="email"
                  value={email}
                />
                <Button
                  className="mt-2 h-11 w-full rounded-[10px] tracking-tight"
                  disabled={opening !== null || email.trim().length === 0}
                  size="lg"
                  type="submit"
                  variant="outline"
                >
                  {opening === "sso" ? "正在打开…" : "使用企业账户继续"}
                </Button>
              </form>
            ) : null}
            {accountOnly ? (
              <details className="mt-4 text-sm">
                <summary className="cursor-pointer text-center text-muted-foreground">
                  管理员登录
                </summary>
                <div className="mt-3">
                  {providers.length > 0 ? providerButtons : null}
                  {options?.emailPassword ? (
                    <form className="mt-3" onSubmit={handlePasswordSubmit}>
                      {providers.length > 0 ? orDivider : null}
                      {passwordFields}
                    </form>
                  ) : null}
                </div>
              </details>
            ) : null}
            {options?.ssoRequired && providers.length > 0 && !accountOnly ? (
              <details className="mt-4 text-sm">
                <summary className="cursor-pointer text-center text-muted-foreground">
                  管理员登录
                </summary>
                <div className="mt-3">{providerButtons}</div>
              </details>
            ) : null}
            {error ? (
              <p
                className="mt-3 rounded-[12px] border border-signal/30 bg-signal-soft px-3 py-2 text-[13px] text-signal-ink"
                role="alert"
              >
                {error}
              </p>
            ) : null}
            {problem === "uninvited" ? (
              <UninvitedHelp
                canBind={!accountOnly && !options?.ssoRequired}
                id={accountId}
              />
            ) : null}
          </motion.div>
          <LegalFooter />
        </motion.div>
      </div>
    </div>
  );
}
