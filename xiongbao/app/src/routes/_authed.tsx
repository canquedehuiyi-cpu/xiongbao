import {
  createFileRoute,
  Outlet,
  redirect,
  useLocation,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { BotLookProvider } from "../components/agents/bot-look";
import { QuotaGuidanceDialog } from "../components/quota/quota-guidance-dialog";
import { currentUserQueryOptions, needsOnboarding } from "../lib/auth/queries";
import { safeReturnPath } from "../lib/auth/return-to";
import { SessionWatch } from "../lib/auth/session-watch";
import { CopilotProvider } from "../lib/copilot/provider";
import { AppHotkeys } from "../lib/hotkeys/app-hotkeys";
import { ConsentWatch } from "../lib/legal/consent-watch";
import { BrowserTimeZoneSync } from "../lib/settings/work-hours";
import { rememberShareImport, takeShareImport } from "../lib/wakerflows";
import { SkinAccountSync } from "../skins/account-sync";
import { useActiveSkin } from "../skins/registry";

export const Route = createFileRoute("/_authed")({
  beforeLoad: async ({ context, location }) => {
    const user = await context.queryClient.ensureQueryData(
      currentUserQueryOptions(),
    );
    if (!user) {
      // WF9 (D9): a WakerFlow share link opened signed out is come back to after signing in.
      rememberShareImport(location.pathname);
      // 登录完回到这一页（一张卡、清点页……），不落到首页；只带本站的相对路径（`safeReturnPath`）。
      const back = safeReturnPath(location.href);
      throw redirect({
        to: "/sign",
        ...(back ? { search: { redirect: back } } : {}),
      });
    }
    /*
     * The published terms and privacy policy come before everything else in the app, onboarding
     * included. The server says whether they are due, and until they are agreed to it starts nothing for
     * this person and refuses whatever they change; what is theirs can still be read.
     */
    if (user.legalConsentDue) {
      if (location.pathname === "/legal-consent") return;
      const back = safeReturnPath(location.href);
      throw redirect({
        to: "/legal-consent",
        ...(back && back !== "/" ? { search: { redirect: back } } : {}),
      });
    }
    /*
     * Somebody who has not finished onboarding goes there and nowhere else. Here rather than in
     * `_app`, so admin and settings are behind the same gate; checked against the destination so
     * the onboarding route itself stays reachable. 原来要去的那一页一起带上（同一个 `safeReturnPath`），
     * 填完名字回到那里，不落到首页。
     */
    if (needsOnboarding(user) && location.pathname !== "/onboarding") {
      const next = safeReturnPath(location.href);
      throw redirect({ to: "/onboarding", search: next ? { next } : {} });
    }
    if (!needsOnboarding(user)) {
      const token = takeShareImport();
      if (token && !location.pathname.endsWith(token))
        throw redirect({
          to: "/wakerflows/import/$token",
          params: { token },
        });
    }
  },
  // Mounted INSIDE the authed boundary, not at the root: the runtime endpoint requires a session, so
  // a provider above the sign-in gate would open a run for a visitor who has not signed in yet.
  component: AuthedLayout,
});

function AuthedLayout() {
  /*
   * The consent page stands alone. What the rest of the app mounts writes on its own as soon as it is
   * there (this browser's time zone, the components it can draw), and those writes would be refused and
   * not tried again. By address and not by what is due, so agreeing does not take the page away while it
   * is still leaving.
   */
  const askingConsent = useLocation({
    select: (location) => location.pathname === "/legal-consent",
  });
  if (askingConsent)
    return (
      <>
        <SessionWatch />
        <Outlet />
      </>
    );
  return (
    <CopilotProvider>
      <AppHotkeys />
      <SessionWatch />
      <ConsentWatch />
      {/* The skin saved on the account, drawn over the browser's cached one once it loads. */}
      <SkinAccountSync />
      {/* 第一次登录时把浏览器的时区记成作息时区（服务器存过的不改），交付闭环的推送和清点按它走。 */}
      <BrowserTimeZoneSync />
      {/*
       * 这里不挂 TeamFeaturesDialog（个人版里 Business 版入口打开的销售弹窗），
       * 属于有意不收的销售入口，不挂。
       */}
      <SkinBotLook>
        <Outlet />
      </SkinBotLook>
      {/*
       * Every structured quota refusal lands here, once (K4). Here rather than in `_app`, so a refusal
       * met on settings, admin or onboarding gets the same way out as one met in the app shell.
       */}
      <QuotaGuidanceDialog />
    </CopilotProvider>
  );
}

/** Bots are drawn the way the active skin asks for, on every authed page. */
function SkinBotLook({ children }: { children: ReactNode }) {
  return (
    <BotLookProvider value={useActiveSkin().botLook ?? "face"}>
      {children}
    </BotLookProvider>
  );
}
