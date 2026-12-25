import { useMutation, useQuery } from "@tanstack/react-query";
import { PageRows } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { relativeTime } from "@/lib/relative-time";
import {
  type PausedWork,
  pausedWorkQueryOptions,
  resumePausedWorkMutationOptions,
} from "@/lib/xiongbao-account/queries";
import { queryClient } from "@/query-client";

const KINDS: Record<PausedWork["kind"], string> = {
  routine: "定时任务",
  automation: "自动任务",
  goal: "长期职责",
};
const REASONS: Record<PausedWork["reason"], string> = {
  xiongbao: "用熊宝账号登录安排的",
  unknown: "看不出是用哪种方式登录安排的",
};

function describe({ kind, reason, pausedAt, schedule }: PausedWork): string {
  return [
    KINDS[kind],
    ...(schedule ? [`${schedule.cron}（${schedule.timezone}）`] : []),
    REASONS[reason],
    ...(pausedAt ? [`${relativeTime(pausedAt)}暂停`] : []),
  ].join(" · ");
}

/**
 * 熊宝账号停用或注销时替本人暂停的任务：写明为什么停、原来怎么安排的，本人看过以后一件一件恢复。
 * 一件都没有就不画。
 */
export function PausedWorkList() {
  const { data, error } = useQuery(pausedWorkQueryOptions());
  const resume = useMutation(resumePausedWorkMutationOptions(queryClient));
  const problem = resume.error?.message ?? (data ? null : error?.message);
  const done = resume.isSuccess ? resume.variables : null;
  const items = data?.items ?? [];
  if (items.length === 0 && !problem && !done) return null;
  return (
    <section aria-label="暂停的任务">
      <PageRows>
        <Item size="sm">
          <ItemContent>
            <ItemTitle>暂停的任务</ItemTitle>
            {items.length > 0 ? (
              <ItemDescription className="line-clamp-none">
                熊宝账号停用或注销后，没法证明是用原来的方式登录安排的任务都会暂停，内容和记录都还在。看过没问题的，可以一件一件恢复，暂停期间错过的不会补做。
                {data?.canResume
                  ? null
                  : "你这次不是用原来的方式登录的，要恢复请先退出，再用原来的方式登录。"}
              </ItemDescription>
            ) : null}
            {done ? (
              <p className="text-sm" role="status">
                「{done.title}」已恢复
                {resume.data ? `，下次 ${relativeTime(resume.data)}` : ""}。
              </p>
            ) : null}
            {problem ? (
              <p className="text-destructive text-sm" role="alert">
                {problem}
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
}
