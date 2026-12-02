import { CopilotChatSuggestionView } from "@copilotkit/react-core/v2";
import { useMemo } from "react";

type Props = {
  /** 输入框灰字之外的其余几句下一步提示。空就什么也不画。 */
  suggestions: readonly string[];
  disabled?: boolean;
  /** 点了一句：交给父组件填进输入框（`Composer` 的 `fillRef`），不发送。 */
  onPick: (text: string) => void;
};

/**
 * 输入框上方的一排下一步提示，点一下把这句填进输入框，由人改好再发。
 *
 * 和新手建议（`StarterSuggestions`）同一个按钮组件、同一套排法，放在同一个位置，看起来是同一类东西；差别只在
 * 点了以后：新手建议直接发出去，这里只填字。
 */
export function NextStepChips({
  suggestions,
  disabled = false,
  onPick,
}: Props) {
  const items = useMemo(
    () =>
      suggestions.map((sentence) => ({
        title: sentence,
        message: sentence,
        isLoading: false,
      })),
    [suggestions],
  );
  if (items.length === 0) return null;
  return (
    <section
      aria-label="下一步提示"
      className="relative mb-3 w-full max-w-2xl px-3 [&>div]:gap-1 [&>div]:bg-transparent"
    >
      <CopilotChatSuggestionView
        onSelectSuggestion={(suggestion) => {
          if (!disabled) onPick(suggestion.message);
        }}
        suggestion={{
          disabled,
          className:
            "px-2 py-1 text-xs leading-4 text-muted-foreground bg-transparent",
        }}
        suggestions={items}
      />
    </section>
  );
}
