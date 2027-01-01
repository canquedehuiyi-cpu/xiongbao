import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { cn } from "@/lib/utils";
import { peekReturnPoint, readStashedDraft, takeReturnPoint } from "./draft";

/**
 * 「回到原来的对话」（settings consolidation §5.7.3）：从对话里的卡片、发送区状态行点去设置、去连接、去申请授权时
 * 才有。设置的每一页共用外壳画的这一条（`routes/_authed/settings/route.tsx`）；对话外壳里的应用页、装配页自己画。
 * 草稿和附件存在 `draft.ts` 里，回到那段对话时输入框接着写。没有返回点什么都不画。
 *
 * 挂载和切换账号时重新读返回点：在设置里换页不会变，去授权页再回来是整页重新加载，会重新读。草稿是输入框卸载时才存下
 * 的，所以晚一步读，真有存下的才说还在。
 */
export function ReturnToConversation({ className }: { className?: string }) {
  const accountId = useQuery({
    ...currentUserQueryOptions(),
    enabled: false,
  }).data?.id;
  const scope = useMemo(
    () => (accountId ? { accountId } : undefined),
    [accountId],
  );
  const point = useMemo(() => peekReturnPoint(scope), [scope]);
  const [keptFor, setKeptFor] = useState<typeof point>(null);
  useEffect(() => {
    setKeptFor(
      point && readStashedDraft(point.channelId, scope) ? point : null,
    );
  }, [point, scope]);
  if (!point) return null;
  return (
    <Item
      className={cn(className)}
      data-slot="return-to-conversation"
      size="sm"
      variant="outline"
    >
      {/* 窄的时候按钮折到下一行，字不被挤成一列。 */}
      <ItemContent className="min-w-40">
        <ItemTitle>你是从一段对话过来的</ItemTitle>
        {keptFor === point ? (
          <ItemDescription className="line-clamp-none">
            没发出的消息和附件都还在，回去可以接着写。
          </ItemDescription>
        ) : null}
      </ItemContent>
      <ItemActions>
        <Button
          render={
            <Link
              onClick={() => takeReturnPoint(scope)}
              params={{ channelId: point.channelId }}
              to="/channel/$channelId"
            />
          }
          size="sm"
        >
          回到原来的对话
        </Button>
      </ItemActions>
    </Item>
  );
}
