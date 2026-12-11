import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { CopilotKitProvider as ChatRuntimeProvider } from "@copilotkit/react-core/v2";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render, waitFor } from "@testing-library/react";
import { AssistantAnswerMessage } from "@/components/channels/assistant-answer-message";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import { generativeUiProviderOptions } from "@/lib/copilot/a2ui";
import { settleReactWork } from "./settle-react-work";

/**
 * A /bot answer is drawn the way a reply in a conversation is: XiongBao's own Streamdown, with its
 * code plugin, its links and its line breaks.
 *
 * The SDK's assistant message draws markdown through the Streamdown the SDK resolves. The build
 * dedupes `streamdown` to the app's 2.x (`vite.config.ts`), which has no code highlighting of its
 * own: it comes from the plugin the caller passes, and the SDK passes none. So the answer has to be
 * drawn by the app, not handed to the SDK's renderer.
 */

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const ANSWER = [
  "## 结果",
  "",
  "第一行",
  "第二行",
  "",
  "见 [说明](https://example.com/guide)。",
  "",
  "```rust",
  "fn main() {",
  '    println!("hi");',
  "}",
  "```",
].join("\n");

function renderAnswer(content: string) {
  const message: Message = { id: "a1", role: "assistant", content };
  return render(
    <ChatRuntimeProvider {...generativeUiProviderOptions(true)}>
      <AssistantAnswerMessage message={message as never} />
    </ChatRuntimeProvider>,
  );
}

function renderReply(content: string) {
  const messages: Message[] = [{ id: "a1", role: "assistant", content }];
  return render(<ChatTranscript messages={messages} restoring={false} />);
}

/** The span Shiki drew `token` as, coloured by the classes XiongBao's stylesheet carries. */
function highlighted(root: Element, token: string) {
  return waitFor(() => {
    const span = Array.from(
      root.querySelectorAll<HTMLElement>(
        '[data-streamdown="code-block-body"] code span',
      ),
    ).find((candidate) => candidate.textContent === token);
    expect(span?.getAttribute("style") ?? "").toContain("--shiki-dark");
    expect(span?.className ?? "").toContain("dark:text-[var(--shiki-dark");
    return span as HTMLElement;
  });
}

const answerOf = (root: HTMLElement) =>
  root.querySelector('[data-slot="assistant-answer"]') as HTMLElement;

test("code in a /bot answer is highlighted for both themes", async () => {
  const view = renderAnswer(ANSWER);
  await waitFor(() => expect(answerOf(view.container)).toBeTruthy());
  await highlighted(answerOf(view.container), "fn");
});

test("a /bot answer draws the same markup as the same markdown in a reply", async () => {
  const root = '[data-streamdown="heading-2"]';
  const reply = renderReply(ANSWER);
  await highlighted(reply.container, "fn");
  const inReply = reply.container.querySelector(root)?.parentElement?.outerHTML;
  expect(inReply).toBeTruthy();
  cleanup();

  const answer = renderAnswer(ANSWER);
  await waitFor(() => expect(answerOf(answer.container)).toBeTruthy());
  await highlighted(answerOf(answer.container), "fn");
  const inAnswer = answerOf(answer.container).querySelector(root)?.parentElement
    ?.outerHTML;
  expect(inAnswer).toBe(inReply);
});
