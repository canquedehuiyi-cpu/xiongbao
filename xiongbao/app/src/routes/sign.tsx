import { useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { motion, useReducedMotion } from "motion/react";
import { useState } from "react";
import { ProviderLogo } from "@/components/auth/provider-logo";
import { BrandLogo } from "@/components/layout/brand-logo";
import {
  CloudFiligree,
  IP_HERO_IMAGES,
  type IpHeroId,
} from "@/components/layout/ip-motifs";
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
import { resumeUrlFor, verifierPathFor } from "@/lib/auth/resume";
import { safeReturnPath } from "@/lib/auth/return-to";
import { appConfig } from "@/lib/generated/application-config";
import { searchTextEntry } from "@/lib/search-text";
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
   */
  validateSearch: (
    search: Record<string, unknown>,
  ): { flow_id?: string; redirect?: string } => {
    // 登录完回去的那一页：只留本站的相对路径（`safeReturnPath`），别的当没有。
    const back = safeReturnPath(
      searchTextEntry("redirect", search.redirect).redirect,
    );
    return {
      ...searchTextEntry("flow_id", search.flow_id),
      ...(back ? { redirect: back } : {}),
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
    await context.queryClient.ensureQueryData(authProvidersQueryOptions());
  },
  component: SignScreen,
});

function SignScreen() {
  const { flow_id: flowId, redirect: returnTo } = Route.useSearch();
  /** 登录后回到哪里：带着的站内地址，没有就首页（交给身份提供方回跳时是完整网址）。 */
  const back = safeReturnPath(returnTo);
  const callbackFor = (origin: string) =>
    verifierPathFor(flowId) || !back
      ? resumeUrlFor(origin, flowId)
      : `${origin}${back}`;
  // Which provider is being opened, rather than whether one is: with three buttons, a single
  // boolean would put "Opening…" on all of them.
  const [opening, setOpening] = useState<AuthProviderId | "sso" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { data: options } = useQuery(authProvidersQueryOptions());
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
  const [mode, setMode] = useState<PasswordMode>("sign-in");
  const [accountName, setAccountName] = useState("");
  const [passwordEmail, setPasswordEmail] = useState("");
  const [password, setPassword] = useState("");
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

    try {
      await signInWithEmailDomain(
        email,
        undefined,
        callbackFor(window.location.origin),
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

    try {
      await signInWith(
        provider,
        undefined,
        callbackFor(window.location.origin),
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
          email: passwordEmail.trim(),
          password,
        });
      } else {
        await signInWithEmail(passwordEmail.trim(), password);
      }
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
    passwordEmail.trim().length > 0 &&
    (mode === "sign-in" || accountName.trim().length > 0);

  const passwordFields = (
    <div className="flex flex-col gap-2">
      {/*
       * The pill segmented control every two-way choice in the redesign uses (docs/design/ios-studio):
       * a sunken track, the chosen half raised. `aria-pressed` says which half is on, since the two
       * are buttons rather than tabs over separate panels.
       */}
      <div className="flex gap-[3px] rounded-[11px] border border-border bg-background/50 p-[3px]">
        {(["sign-in", "sign-up"] as const).map((each) => (
          <Button
            aria-pressed={mode === each}
            className={
              mode === each
                ? "h-[28px] flex-1 rounded-[8px] bg-accent font-medium tracking-tight shadow-[inset_0_1px_0_rgb(255_255_255/0.05)] hover:bg-accent"
                : "h-[28px] flex-1 rounded-[8px] text-muted-foreground tracking-tight"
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
      {mode === "sign-up" ? (
        <Input
          aria-label="你的名字"
          autoComplete="name"
          onChange={(event) => setAccountName(event.target.value)}
          placeholder="你的名字"
          required
          value={accountName}
        />
      ) : null}
      <Input
        aria-label="邮箱"
        autoComplete="email"
        onChange={(event) => setPasswordEmail(event.target.value)}
        placeholder="you@example.com"
        required
        type="email"
        value={passwordEmail}
      />
      <Input
        // `new-password` rather than `current-password` on the registration half, which is what tells
        // a password manager to offer a strong one instead of filling in an old answer.
        autoComplete={mode === "sign-up" ? "new-password" : "current-password"}
        minLength={mode === "sign-up" ? MIN_PASSWORD_LENGTH : undefined}
        aria-describedby={mode === "sign-up" ? "sign-password-hint" : undefined}
        aria-label="密码"
        onChange={(event) => setPassword(event.target.value)}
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
      {/*
       * White, the redesign's primary action, when the password form is the only way in. Beside a
       * provider's button it stays outlined like them, for the reason given on those buttons: no
       * sign-in option may be louder than Google's.
       */}
      <Button
        className="mt-1 h-10 w-full tracking-tight"
        disabled={!passwordReady || submitting}
        size="lg"
        type="submit"
        variant={providers.length > 0 ? "outline" : "default"}
      >
        {submitting ? "请稍候…" : mode === "sign-up" ? "创建我的账户" : "登录"}
      </Button>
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
          className="h-10 w-full justify-start gap-3 px-3 tracking-tight"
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

  const [hero, setHero] =
    useState<Extract<IpHeroId, "street" | "cyber" | "guofeng">>("street");
  const heroOptions: readonly {
    id: Extract<IpHeroId, "street" | "cyber" | "guofeng">;
    label: string;
    caption: string;
  }[] = [
    { id: "street", label: "潮酷街头", caption: "小管家 · 你的专属分身" },
    { id: "cyber", label: "酷炫科技", caption: "研发与工程员工 · 本机协同" },
    { id: "guofeng", label: "华贵国风", caption: "企业级安全底线 · 审批可控" },
  ];
  const currentHero =
    heroOptions.find((option) => option.id === hero) ?? heroOptions[0];

  const prefersReducedMotion = useReducedMotion();
  const hidden = {
    opacity: 0,
    ...(prefersReducedMotion ? {} : { transform: ENTRANCE_OFFSET }),
  };
  const shown = {
    opacity: 1,
    ...(prefersReducedMotion ? {} : { transform: "translateY(0px)" }),
  };

  return (
    <div className="flex min-h-dvh w-full flex-col bg-background lg:flex-row">
      {/* 左侧品牌展板：融入勇小熊官方 IP 造型与低噪祥云金纹，传达私有化与安全底线。 */}
      <aside
        aria-label="品牌介绍"
        className="relative hidden flex-col justify-between overflow-hidden border-border border-r bg-sidebar p-10 lg:flex lg:w-[46%] xl:w-[44%]"
      >
        <CloudFiligree className="pointer-events-none absolute -right-6 bottom-8 w-[440px]" />
        <div className="relative z-[1] flex items-center gap-3">
          <BrandLogo
            className="rounded-[12px] border border-gold-line shadow-[0_6px_18px_var(--gold-soft)]"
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

        <div className="relative z-[1] my-6 flex flex-col items-center text-center">
          <div className="rounded-[26px] border border-gold-line bg-[radial-gradient(circle_at_50%_45%,var(--gold-soft),transparent_72%)] p-2 shadow-[0_14px_38px_var(--gold-soft)]">
            <div className="h-[228px] w-[172px] overflow-hidden rounded-[20px] bg-[#f7efe4]">
              <img
                alt={currentHero.label}
                className="size-full object-cover object-top select-none"
                decoding="async"
                draggable={false}
                src={IP_HERO_IMAGES[currentHero.id]}
              />
            </div>
          </div>
          <div className="mt-4 flex items-center gap-1.5">
            {heroOptions.map((option) => (
              <button
                aria-pressed={hero === option.id}
                className="cursor-pointer rounded-full border border-border bg-transparent px-3 py-1 font-medium text-[11.5px] text-muted-foreground transition-colors hover:text-foreground aria-pressed:border-gold-line aria-pressed:bg-gold-soft aria-pressed:text-gold"
                key={option.id}
                onClick={() => setHero(option.id)}
                type="button"
              >
                {option.label}
              </button>
            ))}
          </div>
          <h2 className="mt-4 font-semibold text-[21px] leading-snug tracking-[-0.02em]">
            {currentHero.caption}
          </h2>
          <p className="mt-1.5 max-w-[340px] text-pretty text-[13px] text-muted-foreground leading-relaxed">
            账号、对话、任务与审计日志全部留在你的私有
            PostgreSQL；付款、改密码与公开发布永远停下来交给你本人。
          </p>
        </div>

        <div className="relative z-[1] grid grid-cols-2 gap-4 border-border border-t pt-5 text-[12px]">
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

      {/* 右侧高信任登录表单区 */}
      <div className="flex flex-1 flex-col items-center justify-center p-6">
        <motion.div
          animate="shown"
          className="flex w-full max-w-[384px] flex-col items-center justify-center"
          initial="hidden"
          variants={{
            hidden: {},
            shown: {
              transition: { staggerChildren: ENTRANCE_STAGGER_SECONDS },
            },
          }}
        >
          <motion.div
            transition={{ duration: ENTRANCE_SECONDS, ease: EASE_OUT }}
            variants={{ hidden, shown }}
            className="flex items-center justify-center"
          >
            <BrandLogo
              className="rounded-[14px] border border-gold-line shadow-[0_8px_22px_var(--gold-soft)]"
              size={54}
            />
          </motion.div>
          {appConfig.brand.englishName ? (
            <motion.p
              className="mt-5 flex items-center gap-[8px] font-mono text-[10px] text-muted-foreground uppercase tracking-[0.14em]"
              transition={{ duration: ENTRANCE_SECONDS, ease: EASE_OUT }}
              variants={{ hidden, shown }}
            >
              <span
                aria-hidden="true"
                className="h-[2px] w-[12px] rounded-[2px] bg-signal"
              />
              {appConfig.brand.englishName}
            </motion.p>
          ) : null}
          <motion.h1
            className="mt-2.5 text-center font-semibold text-[26px] leading-[1.18] tracking-[-0.03em]"
            transition={{ duration: ENTRANCE_SECONDS, ease: EASE_OUT }}
            variants={{ hidden, shown }}
          >
            登录 {appConfig.brand.productName}
          </motion.h1>
          <motion.div
            className="mt-6 w-full rounded-[16px] border border-border bg-card p-5 shadow-[0_12px_32px_rgb(0_0_0/0.08),inset_0_1px_0_rgb(255_255_255/0.04)]"
            transition={{ duration: ENTRANCE_SECONDS, ease: EASE_OUT }}
            variants={{ hidden, shown }}
          >
            {options?.ssoRequired ? (
              <p className="mb-3 text-center text-sm text-muted-foreground">
                你的组织要求使用单点登录。
              </p>
            ) : null}
            {providers.length > 0 && !options?.ssoRequired ? (
              providerButtons
            ) : options?.sso ||
              options?.ssoRequired ||
              options?.emailPassword ? null : (
              <p className="text-center text-sm text-muted-foreground">
                这个部署没有配置任何登录方式。
              </p>
            )}
            {options?.emailPassword && !options?.ssoRequired ? (
              <form className="mt-3" onSubmit={handlePasswordSubmit}>
                {providers.length > 0 ? (
                  <div className="mb-3 flex items-center gap-3">
                    <Separator className="flex-1" />
                    <span className="text-muted-foreground text-xs">或</span>
                    <Separator className="flex-1" />
                  </div>
                ) : null}
                {passwordFields}
              </form>
            ) : null}
            {options?.sso ? (
              <form className="mt-3" onSubmit={handleDomainSignIn}>
                {providers.length > 0 ? (
                  <div className="mb-3 flex items-center gap-3">
                    <Separator className="flex-1" />
                    <span className="text-muted-foreground text-xs">或</span>
                    <Separator className="flex-1" />
                  </div>
                ) : null}
                <Input
                  aria-label="企业邮箱"
                  autoComplete="email"
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="you@company.com"
                  required
                  type="email"
                  value={email}
                />
                <Button
                  className="mt-2 h-10 w-full tracking-tight"
                  disabled={opening !== null || email.trim().length === 0}
                  size="lg"
                  type="submit"
                  variant="outline"
                >
                  {opening === "sso" ? "正在打开…" : "使用企业账户继续"}
                </Button>
              </form>
            ) : null}
            {options?.ssoRequired && providers.length > 0 ? (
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
          </motion.div>
        </motion.div>
      </div>
    </div>
  );
}
