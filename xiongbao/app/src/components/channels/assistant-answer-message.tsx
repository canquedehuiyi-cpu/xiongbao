import {
  CopilotChatAssistantMessage,
  type CopilotChatAssistantMessageProps,
} from "@copilotkit/react-core/v2";
import { useGenerativeUIRuntime } from "@copilotkit/react-core/v2/generative-ui";
import type { ComponentProps } from "react";
import { Streamdown } from "streamdown";
import {
  markdownComponents,
  markdownPlugins,
  replyRemarkPlugins,
} from "@/lib/markdown";

/**
 * The answer's markdown body in a `data-slot` wrapper, the hook a screen frames the answer by (the Bot
 * chat's graphite card), drawn the way a reply in a conversation is (`ChatTranscript`).
 *
 * NOT THE SDK'S RENDERER. The SDK draws markdown through the Streamdown it resolves, and the build
 * dedupes `streamdown` to the app's 2.x (`vite.config.ts`). Streamdown 2 highlights code only through
 * the plugin its caller passes, and the SDK passes none, so the SDK's renderer drew every code block
 * plain. Only the SDK's markdown transport for generated interfaces still goes to the SDK: that draws
 * surfaces inside the text, which this does not.
 */
function AnswerMarkdownRenderer(
  props: ComponentProps<typeof CopilotChatAssistantMessage.MarkdownRenderer>,
) {
  const { content, className, messageId, mode } = props;
  const surfacesInText =
    useGenerativeUIRuntime()?.transport === "markdown" &&
    messageId !== undefined;
  return (
    <div data-slot="assistant-answer">
      {surfacesInText ? (
        <CopilotChatAssistantMessage.MarkdownRenderer {...props} />
      ) : (
        <Streamdown
          className={className}
          components={markdownComponents}
          mode={mode}
          plugins={markdownPlugins}
          remarkPlugins={replyRemarkPlugins}
        >
          {content ?? ""}
        </Streamdown>
      )}
    </div>
  );
}

/** The SDK's assistant message, with its markdown body wrapped so a screen can frame it. */
function AnswerAssistantMessage(props: CopilotChatAssistantMessageProps) {
  return (
    <CopilotChatAssistantMessage
      {...props}
      markdownRenderer={props.markdownRenderer ?? AnswerMarkdownRenderer}
    />
  );
}

// The SDK slot type includes its static subcomponents, which callers may also customize.
export const AssistantAnswerMessage = Object.assign(
  AnswerAssistantMessage,
  CopilotChatAssistantMessage,
);
