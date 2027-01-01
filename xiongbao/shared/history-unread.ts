/**
 * 一段对话以前的内容一时读不出来时，服务器说的那一句：打开时，和因此没有开始的一轮（`server/src/threads/postgres-runner.ts`）。
 *
 * 前后端共用这一处：网页按同一句认出来（`app/src/components/channels/channel-chat.tsx`），这一句话没有发出去，页面上的
 * 也不是全部，再发以前要先把以前的内容读回来。
 */
export const HISTORY_UNREAD = "这段对话以前的内容现在读不出来，请稍后再试。";
