import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { authProvidersQueryOptions } from "@/lib/auth/queries";
import { relativeTime } from "@/lib/relative-time";
import {
  type PausedWork,
  pausedWorkQueryOptions,
  resumePausedWorkMutationOptions,
} from "@/lib/xiongbao-account/queries";
import { queryClient } from "@/query-client";

const KINDS: Partial<Record<PausedWork["kind"], string>> = {
  routine: "定时任务",
  automation: "自动任务",
  goal: "长期职责",
  check_in: "主动巡检",
  heartbeat: "员工心跳",
  board_card: "派给岗位的卡",
};
const REASONS: Record<PausedWork["reason"], string> = {
  xiongbao: "用熊宝账号登录安排或改过",
  unknown: "看不出是用哪种方式登录安排或改的",
  own: "用原来的方式登录安排的，当时整个账号都登录不了，所以一起暂停",
};

function describe(item: PausedWork): string {
  const { kind, reason, pausedAt, schedule, intervalMinutes } = item;
  return [
    KINDS[kind] ?? "任务",
    ...(schedule ? [`${schedule.cron}（${schedule.timezone}）`] : []),
    ...(intervalMinutes ? [`每隔 ${intervalMinutes} 分钟`] : []),
    REASONS[reason],
    ...(pausedAt ? [`${relativeTime(pausedAt)}暂停`] : []),
  ].join(" · ");
}

/** 恢复成了，下一次是什么时候。只有触发时间、又没有下一次的自动任务，多半是一次性的已经错过。 */
function resumed({ kind, title }: PausedWork, nextRunAt: string | null) {
  if (nextRunAt) return `「${title}」已恢复，下次 ${relativeTime(nextRunAt)}。`;
  if (kind === "board_card") return `「${title}」已恢复，等岗位上的员工来领。`;
  return kind === "automation"
    ? `「${title}」已恢复，但没有排好的下一次。一次性的如果已经错过，要重新设时间。`
    : `「${title}」已恢复。`;
}

/**
 * 熊宝账号停用或注销时替本人暂停的任务：写明为什么停、原来怎么安排的，本人看过以后一件一件恢复。
 * 一件都没有就不画。`alone`：这个工作区本来就是用熊宝账号建的，没有绑定要说，有暂停的才画「熊宝账号」这一节。
 */
export function PausedWorkList({ alone = false }: { alone?: boolean }) {
  const only = useQuery(authProvidersQueryOptions()).data?.xiongbaoAccount
    ?.only;
  const { data, error } = useQuery(pausedWorkQueryOptions());
  const resume = useMutation(resumePausedWorkMutationOptions(queryClient));
  const done = resume.isSuccess ? resume.variables : null;
  const status = useRef<HTMLParagraphElement>(null);
  // 恢复的那一行会消失，按钮也跟着没了：把焦点交给写着结果的这一句，长的列表也会滚回来。
  useEffect(() => {
    if (done) status.current?.focus();
  }, [done]);
  const items = data?.items ?? [];
  const unread = data ? undefined : error?.message;
  if (items.length === 0 && !unread && !done) return null;
  const list = (
    <section aria-label="暂停的任务">
      <PageRows>
        <Item size="sm">
          <ItemContent>
            <ItemTitle>暂停的任务</ItemTitle>
            {items.length > 0 ? (
              <ItemDescription className="line-clamp-none">
                熊宝账号停用或注销后，没法证明是用原来的方式登录安排的任务都会暂停；整个账号停用过的，等人领的卡也会暂停。内容和记录都还在。看过没问题的，可以一件一件恢复，暂停期间错过的不会补做。
                {data?.canResume
                  ? null
                  : only
                    ? "恢复要用原来的方式登录，但这里现在只能用熊宝账号登录，请联系管理员。"
                    : "你这次不是用原来的方式登录的，要恢复请先退出，再用原来的方式登录。"}
              </ItemDescription>
            ) : null}
            {done ? (
              <p
                className="text-sm outline-none"
                ref={status}
                role="status"
                tabIndex={-1}
              >
                {resumed(done, resume.data ?? null)}
              </p>
            ) : null}
            {unread ? (
              <p className="text-destructive text-sm" role="alert">
                {unread}
              </p>
            ) : null}
          </ItemContent>
        </Item>
        {items.map((item) => (
          <Item key={`${item.kind} ${item.id}`} size="sm">
            <ItemContent>
              <ItemTitle>{item.title}</ItemTitle>
              {item.instruction && item.instruction !== item.title ? (
                <ItemDescription className="line-clamp-3">
                  {item.instruction}
                </ItemDescription>
              ) : null}
              <ItemDescription className="line-clamp-none">
                {describe(item)}
              </ItemDescription>
              {resume.isError &&
              resume.variables.kind === item.kind &&
              resume.variables.id === item.id ? (
                <p className="text-destructive text-sm" role="alert">
                  没有恢复：{resume.error.message}
                </p>
              ) : null}
            </ItemContent>
            {data?.canResume ? (
              <ItemActions>
                <Button
                  aria-label={`恢复「${item.title}」`}
                  disabled={resume.isPending}
                  onClick={() => resume.mutate(item)}
                  size="sm"
                  variant="outline"
                >
                  恢复
                </Button>
              </ItemActions>
            ) : null}
          </Item>
        ))}
      </PageRows>
    </section>
  );
  return alone ? (
    <SettingsSection id="xiongbao-account" title="熊宝账号">
      {list}
    </SettingsSection>
  ) : (
    list
  );
}
