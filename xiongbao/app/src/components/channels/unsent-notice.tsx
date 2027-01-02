import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMemo, useState, useSyncExternalStore } from "react";
import { isGroupChannel } from "@/components/app-sidebar/roster";
import { HERE_ONLY_NOTE } from "@/components/channels/composer/queue-recovery";
import { usePageAccount } from "@/lib/auth/page-account";
import { conversationLabel } from "@/lib/channels/label";
import {
  dropFailedStart,
  type FailedStart,
  handBack,
  handBackHome,
  hasFailedStart,
  takeFailedStart,
} from "@/lib/channels/pending-start";
import { channelListQueryOptions } from "@/lib/channels/queries";
import {
  forgetUnsentAt,
  type UnsentMessage,
  unsentPlaces,
  watchUnsent,
} from "@/lib/channels/unsent";
import {
  forgetStart,
  putDown,
  takeStart,
  unstartedOf,
} from "@/lib/channels/unstarted";
import { newId } from "@/lib/new-id";
import { cn } from "@/lib/utils";
import { useSkinId } from "@/skins/store";
import { DEFAULT_SKIN } from "@/skins/types";

const BOX_TAKEN =
  "输入框里有你正在写的字。先把它发出去或者清空，再放回这一条。";

/**
 * 没发出去的话在哪里：哪几段对话里有，和还没开始成对话的那几句。断开、关掉页面以后再回来，不用一段段翻就看得到。
 *
 * 对话里的只带人过去，在那里重新发送；没有对话可去的，在这里放回输入框，由本人再按发送。什么都不自己发。没有就什么
 * 都不画。
 */
export function UnsentNotice({ className }: { className?: string }) {
  const accountId = usePageAccount();
  const raw = useSyncExternalStore(watchUnsent, () =>
    accountId
      ? JSON.stringify({
          starts: unstartedOf(accountId),
          places: unsentPlaces(accountId),
        })
      : null,
  );
  const kept = useMemo(
    () =>
      raw === null
        ? null
        : (JSON.parse(raw) as {
            starts: UnsentMessage[];
            places: ReturnType<typeof unsentPlaces>;
          }),
    [raw],
  );
  if (
    !accountId ||
    !kept ||
    (kept.starts.length === 0 && kept.places.length === 0)
  )
    return null;
  // 刚断线、还没问到服务器的，不能说没有发出去：员工可能正在做。
  const asking =
    kept.starts.length === 0 && kept.places.every((place) => place.asking);
  return (
    <section
      aria-label={asking ? "正在确认的消息" : "没有发出去的消息"}
      className={cn(
        "flex flex-col gap-2 rounded-[12px] border border-signal/30 bg-signal-soft px-3 py-2.5 text-left text-[13px] text-signal-ink",
        className,
      )}
    >
      <p className="m-0 font-semibold">
        {asking ? "有消息还在确认有没有送到" : "有消息没有发出去"}
      </p>
      {kept.places.length > 0 ? (
        <Places accountId={accountId} places={kept.places} />
      ) : null}
      {kept.starts.map((message) => (
        <Unstarted accountId={accountId} key={message.id} message={message} />
      ))}
    </section>
  );
}

/** 默认外观的会话列表就在旁边（手机上就是这一页），已经列着；别的外观没有，首页自己画。 */
export function HomeUnsentNotice() {
  return useSkinId() === DEFAULT_SKIN ? null : (
    <UnsentNotice className="mb-4 w-full max-w-2xl" />
  );
}

function Places({
  accountId,
  places,
}: {
  accountId: string;
  places: ReturnType<typeof unsentPlaces>;
}) {
  const channels = useInfiniteQuery(channelListQueryOptions()).data;
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {places.map(({ channelId, count }) => {
        const channel = channels?.find(({ id }) => id === channelId);
        return (
          <li className="flex min-w-0 items-baseline gap-3" key={channelId}>
            <Link
              className="flex min-w-0 items-baseline gap-1.5 rounded-sm underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              params={{ channelId }}
              to={
                channel && isGroupChannel(channel)
                  ? "/group/$channelId"
                  : "/channel/$channelId"
              }
            >
              <span className="min-w-0 truncate">
                {channel ? conversationLabel(channel) : "较早的一段对话"}
              </span>
              <span className="shrink-0">{count} 条</span>
            </Link>
            {/* 列表里没有它：可能在更早的一页，也可能在别处删掉了，那就没有地方可去重新发送。 */}
            {channels && !channel ? (
              <Discard
                onDiscard={() => forgetUnsentAt({ accountId, channelId })}
                what="较早的一段对话"
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

const buttonClassName =
  "cursor-pointer border-0 bg-transparent p-0 underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-60";

function Unstarted({
  accountId,
  message,
}: {
  accountId: string;
  message: UnsentMessage;
}) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const files = message.files ?? [];
  const what = message.text.trim() || files.join("、");

  const putBack = async () => {
    setBusy(true);
    setSaid(null);
    try {
      const back = await takeStart(accountId, message.id);
      // 别的窗口已经拿去了：那边放下以前这里不再列它。
      if (!back) return;
      const words: FailedStart = {
        startId: message.id,
        text: message.text,
        error: [
          message.reason ?? "上次没有发出去。",
          back.lost.length > 0
            ? `没能留住的附件要重新选：${back.lost.join("、")}。`
            : "",
          "没有自动重发，看过再按发送。",
        ].join(""),
        ...(back.files.length > 0 ? { files: back.files } : {}),
        agentId: message.agentId ?? null,
      };
      const to = [...(message.to ?? [])];
      if (to[0]) {
        const composition = newId();
        handBack(composition, words);
        await navigate({
          to: "/channel/new",
          search: { agent: to[0] },
          state: { newConversation: composition, newConversationTo: to },
        });
        return;
      }
      handBackHome(words);
      await navigate({ to: "/" });
      // 首页的输入框里有别的字，没有接。首页可能还在画，等它一下。
      for (let wait = 0; wait < 20 && hasFailedStart(); wait++)
        await new Promise((resolve) => setTimeout(resolve, 50));
      if (hasFailedStart()) {
        takeFailedStart();
        putDown(accountId, message.id);
        setSaid(BOX_TAKEN);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-1 border-signal/30 border-t pt-2">
      <p className="m-0 line-clamp-3 whitespace-pre-wrap break-words">{what}</p>
      <p className="m-0 text-[12px]">
        {message.reason}
        {files.length > 0 && message.text.trim()
          ? `附件：${files.join("、")}。`
          : ""}
        {message.hereOnly ? HERE_ONLY_NOTE : ""}
      </p>
      {said ? (
        <p className="m-0 text-[12px]" role="alert">
          {said}
        </p>
      ) : null}
      <p className="m-0 flex gap-3">
        <button
          aria-label={`放回输入框：${what}`}
          className={buttonClassName}
          disabled={busy}
          onClick={() => void putBack()}
          type="button"
        >
          放回输入框
        </button>
        <Discard
          disabled={busy}
          onDiscard={() => {
            dropFailedStart(message.id);
            forgetStart(message.id);
          }}
          what={what}
        />
      </p>
    </div>
  );
}

/** 删掉就找不回来了，所以按两下。 */
function Discard({
  what,
  onDiscard,
  disabled = false,
}: {
  what: string;
  onDiscard: () => void;
  disabled?: boolean;
}) {
  const [sure, setSure] = useState(false);
  const label = sure ? "确定删除" : "不要了";
  return (
    <button
      aria-label={`${label}：${what}`}
      className={cn(buttonClassName, "shrink-0")}
      disabled={disabled}
      onBlur={() => setSure(false)}
      onClick={() => (sure ? onDiscard() : setSure(true))}
      type="button"
    >
      {label}
    </button>
  );
}
