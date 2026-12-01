import {
  IconChevronRight,
  IconListCheck,
  IconRadar,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PageRows, PageSection } from "@/components/layout/page-shell";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { proactiveAllowedQueryOptions } from "@/lib/proactive";
import {
  saveUserPreferencesMutationOptions,
  useUserPreferences,
} from "@/lib/settings/message-list";
import { queryClient } from "@/query-client";

/**
 * 开着时的说明。每位员工自己的巡检在它自己的页上：有记忆时是员工的「记忆」页，没有记忆时（个人版）是
 * 「它能做什么」页。两种身份说同一句话，不点页名：原来按版本写「记忆」或「能力」，而个人版没有叫「能力」的
 * 员工页，导航里的「能力」也已对个人版隐藏（A57）。
 */
export const CHECK_INS_ON =
  "已开启。每位员工的巡检还可以在它自己的页面上单独设置。";

/**
 * The person's own switch for every one of their Bots' check-ins at once. Off stops every Bot's
 * background checks for them before any model call; each Bot's own setting is kept, so turning this
 * back on restores them as they were.
 *
 * When an admin turned check-ins off for this person, the switch is off and cannot be changed, and
 * says who turned it off. Their own choice is kept underneath for when the admin turns it back on.
 *
 * 节的锚点是 `#check-ins`（spec §5.3.6）。下面一行「各位员工的巡检」去 自主工作（C05）：能力 › 记忆里的全员
 * 列表拿掉以后（P11），全员的巡检列在那里，每位员工的设置仍在它自己的页上。读不到偏好时这一行照样在。
 */
export function CheckInsSection() {
  const preferences = useUserPreferences();
  const allowed = useQuery(proactiveAllowedQueryOptions());
  const save = useMutation(
    saveUserPreferencesMutationOptions(queryClient, preferences.userId),
  );
  // The switch follows the press while the save is out, and the stored answer after.
  const chosen =
    (save.isPending ? save.variables?.proactive : undefined) ??
    preferences.data?.proactive;
  const byAdmin = allowed.data === false;
  const on = chosen === "on" && !byAdmin;
  return (
    <PageSection
      description="员工会查看它们能读取的应用，有需要你处理的事就告诉你，最多每小时一次。没经过你同意，它们不会动手。"
      id="check-ins"
      title="主动巡检"
    >
      {preferences.error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          读不到你的主动巡检设置。请刷新页面。
        </p>
      ) : null}
      <PageRows>
        {preferences.isPending || preferences.error ? null : (
          <>
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconRadar />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>你的所有员工</ItemTitle>
                <ItemDescription>
                  {byAdmin
                    ? "已被管理员关闭。"
                    : on
                      ? CHECK_INS_ON
                      : "已关闭。你的员工都不会为你巡检。"}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Switch
                  aria-label="为你的所有员工开启主动巡检"
                  checked={on}
                  disabled={byAdmin || save.isPending}
                  onCheckedChange={(next) =>
                    save.mutate({ proactive: next ? "on" : "off" })
                  }
                />
              </ItemActions>
            </Item>
            <Separator />
          </>
        )}
        <Item
          render={(props) => <Link {...props} to="/autonomous" />}
          size="sm"
        >
          <ItemMedia variant="icon">
            <IconListCheck />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>各位员工的巡检</ItemTitle>
            <ItemDescription>
              在「自主工作」里查看每位员工的巡检。
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <IconChevronRight className="size-4 text-muted-foreground" />
          </ItemActions>
        </Item>
      </PageRows>
      {save.error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {save.error.message}
        </p>
      ) : null}
    </PageSection>
  );
}
