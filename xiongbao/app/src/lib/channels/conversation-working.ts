import { createContext } from "react";

/**
 * 这段对话此刻有没有一轮在跑（spec §5.7.5，Task 34 修复 I1）。转录和群聊把自己已知的「在跑」交给画在里面的
 * 卡片：单聊是 `ChatTranscript` 的 `busy`（这一页的一轮、服务器批准后的续跑）或 `working`（例行任务、问别的
 * 员工），群聊是有回复还在跑或排着。
 *
 * 接活回执靠它判断「本轮结束，任务受阻」能不能说：单聊里一轮失败后，人发消息开的新一轮服务器不写「开工」行，
 * 卡片接口也不带正在跑的那一轮，只有对话自己知道又在跑了。默认 false：不在对话里画的卡照流水说。
 */
export const ConversationWorkingContext = createContext(false);
