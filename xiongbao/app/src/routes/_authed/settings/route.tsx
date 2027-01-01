import { createFileRoute, Outlet } from "@tanstack/react-router";
import { AppShell } from "@/components/app-sidebar/app-shell";
import { ReturnToConversation } from "@/components/channels/composer/return-to-conversation";
import { SettingsNav } from "@/components/settings/settings-sidebar";
import { useIsMobile } from "@/hooks/use-mobile";
import { useActiveSkin } from "@/skins/registry";

export const Route = createFileRoute("/_authed/settings")({
  component: RouteComponent,
});

/*
 * Settings inside the app shell (description (7) of the parity brief): the app sidebar stays, and
 * settings' own navigation is the second column. The pages keep their `PageShell`, whose own
 * scroller fits the shell's one-viewport frame.
 *
 * 「回到原来的对话」 is drawn here, over whichever page the person came for and outside its scroller: a
 * card in a conversation links to several of them, some at a section further down, and each page that
 * had to draw its own was one that could forget it (审批与安全 did).
 */
function RouteComponent() {
  const phone = useIsMobile();
  const { Frame, frameCoversSettings } = useActiveSkin();
  /*
   * The default skin's workbench keeps its frame on Settings too (`frameCoversSettings`), so the
   * rail stays and 我 stays lit; settings' navigation becomes a column inside the frame's main area.
   * Every other skin, 经典 included, keeps the app shell here exactly as before.
   */
  if (Frame && frameCoversSettings) {
    return (
      <Frame>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
          <SettingsNav compact={phone} />
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <ReturnToConversation className="mx-3 mt-3 w-auto shrink-0" />
            <Outlet />
          </div>
        </div>
      </Frame>
    );
  }
  return (
    <AppShell
      secondary={<SettingsNav backLink={phone} compact={phone} />}
      stackSecondaryOnPhone={phone}
    >
      <ReturnToConversation className="mx-3 mt-3 w-auto shrink-0" />
      <Outlet />
    </AppShell>
  );
}
