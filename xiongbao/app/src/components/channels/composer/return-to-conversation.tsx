import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { peekReturnPoint, takeReturnPoint } from "./draft";

/**
 * 连接页、应用页顶部的「回到原来的对话」（settings consolidation §5.7.3）：从发送区状态行点「去连接」「申请管理员
 * 授权」过来时才有。草稿和附件存在 `draft.ts` 里，回到那段对话时输入框接着写。没有返回点什么都不画。
 *
 * 只在挂载时读一次返回点：这一页停留期间它不会变，去授权页再回来是整页重新加载，会重新读。
 */
export function ReturnToConversation() {
  const accountId = useQuery({
    ...currentUserQueryOptions(),
    enabled: false,
  }).data?.id;
  const scope = accountId ? { accountId } : undefined;
  const [point] = useState(() => peekReturnPoint(scope));
  if (!point) return null;
  return (
    <Item data-slot="return-to-conversation" size="sm" variant="outline">
      {/* 窄的时候按钮折到下一行，字不被挤成一列。 */}
      <ItemContent className="min-w-40">
        <ItemTitle>你是从一段对话过来的</ItemTitle>
        <ItemDescription className="line-clamp-none">
          没发出的消息和附件都还在，回去可以接着写。
        </ItemDescription>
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
