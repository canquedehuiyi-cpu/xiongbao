import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render } from "@testing-library/react";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import { settleReactWork } from "./settle-react-work";

/**
 * 对话里用户消息下方的「来自微信」小字（计划 2026-11-16-im-channels-wechat Task 10）。
 * 服务器把微信来的那条用户消息 ID 记成 `delivery:wechat:<runId>`；网页上发的、别的渠道来的不显示。
 */
beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const user = (id: string, content: string): Message => ({
  id,
  role: "user",
  content,
});

test("微信来的用户消息下方有「来自微信」，文字原样", () => {
  const { getByText, getAllByText } = render(
    <ChatTranscript
      messages={[user("delivery:wechat:run-1", "明天几点开会")]}
    />,
  );
  expect(getByText("明天几点开会")).toBeTruthy();
  expect(getAllByText("来自微信")).toHaveLength(1);
});

test("网页上发的消息不显示", () => {
  const { getByText, queryByText } = render(
    <ChatTranscript messages={[user("web-1", "你好")]} />,
  );
  expect(getByText("你好")).toBeTruthy();
  expect(queryByText("来自微信")).toBeNull();
});

test("别的渠道（Slack、短信）来的不显示「来自微信」", () => {
  const { queryByText } = render(
    <ChatTranscript
      messages={[user("delivery:run-2", "from slack"), user("sms-1", "hi")]}
    />,
  );
  expect(queryByText("来自微信")).toBeNull();
});

test("助手的回复不显示，只有微信来的那条用户消息显示", () => {
  const { getAllByText } = render(
    <ChatTranscript
      messages={[
        user("delivery:wechat:run-3", "帮我查一下"),
        { id: "delivery:wechat:reply", role: "assistant", content: "好的" },
        user("web-2", "谢谢"),
      ]}
    />,
  );
  expect(getAllByText("来自微信")).toHaveLength(1);
});

test("飞书来的用户消息下方有「来自飞书」，助手回复不显示", () => {
  const { getByText, getAllByText, queryByText } = render(
    <ChatTranscript
      messages={[
        user("delivery:feishu:run-9", "@代码熊 查构建"),
        { id: "delivery:feishu:reply", role: "assistant", content: "这就去查" },
      ]}
    />,
  );
  expect(getByText("@代码熊 查构建")).toBeTruthy();
  expect(getAllByText("来自飞书")).toHaveLength(1);
  expect(queryByText("来自微信")).toBeNull();
});

test("钉钉与企业微信来的用户消息分别显示「来自钉钉」与「来自企业微信」，助手回复不显示", () => {
  const { getByText, getAllByText, queryByText } = render(
    <ChatTranscript
      messages={[
        user("delivery:dingtalk:run-10", "@研发 查线上告警"),
        {
          id: "delivery:dingtalk:reply",
          role: "assistant",
          content: "已排查完成",
        },
        user("delivery:wecom:run-11", "@法务 审一下合同"),
        { id: "delivery:wecom:reply", role: "assistant", content: "收到" },
      ]}
    />,
  );
  expect(getByText("@研发 查线上告警")).toBeTruthy();
  expect(getByText("@法务 审一下合同")).toBeTruthy();
  expect(getAllByText("来自钉钉")).toHaveLength(1);
  expect(getAllByText("来自企业微信")).toHaveLength(1);
  expect(queryByText("来自微信")).toBeNull();
  expect(queryByText("来自飞书")).toBeNull();
});
