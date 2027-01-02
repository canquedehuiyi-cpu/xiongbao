import { QueryClientContext, useMutation } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  requestTranslations,
  type Translations,
  untranslated,
  usePluginTranslations,
} from "@/lib/translations/queries";
import { cn } from "@/lib/utils";

/**
 * 「翻译成中文」: the one thing on any screen that has a model translate English text. Nothing is sent
 * before it is pressed, and what is sent is what this screen is showing.
 *
 * Drawn only while one of `texts` is English with no Chinese version. `also` goes along when it is
 * pressed but is no reason to draw it: a product's name reads the same in both languages.
 */
export function TranslateButton({
  texts,
  also,
  known,
  what = "这些文字",
  className,
}: {
  texts: readonly string[];
  also?: readonly string[];
  /** What is translated already, where that is not the plugins' own table (`useLookupTranslations`). */
  known?: Translations | undefined;
  /** What will be sent, for the line beside the button. */
  what?: string;
  className?: string;
}) {
  const plugins = usePluginTranslations();
  const queryClient = useContext(QueryClientContext);
  const map = known ?? plugins;
  if (!queryClient || !map) return null;
  const waiting = untranslated(texts, map);
  if (waiting.length === 0) return null;
  return (
    <Ask
      className={className}
      texts={[...waiting, ...untranslated(also ?? [], map)]}
      what={what}
    />
  );
}

function Ask({
  texts,
  what,
  className,
}: {
  texts: string[];
  what: string;
  className?: string | undefined;
}) {
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const translate = useMutation({
    mutationFn: (asked: string[], { client }) => {
      setProgress({ done: 0, total: asked.length });
      return requestTranslations(client, asked, (done) =>
        setProgress({ done, total: asked.length }),
      );
    },
  });
  const problem = translate.error
    ? translate.error.message
    : translate.data
      ? `有 ${translate.data} 段没有翻译成功，请再试一次。`
      : null;
  return (
    <div
      className={cn("flex flex-wrap items-center gap-x-3 gap-y-1", className)}
      data-slot="translate"
    >
      <Button
        disabled={translate.isPending}
        onClick={() => translate.mutate(texts)}
        size="sm"
        type="button"
        variant="outline"
      >
        {translate.isPending
          ? `正在翻译（${progress.done}/${progress.total}）…`
          : "翻译成中文"}
      </Button>
      {problem ? (
        <p className="text-destructive text-xs" role="alert">
          {problem}
        </p>
      ) : (
        <p className="text-muted-foreground text-xs">
          会把{what}
          发给模型翻译。只改显示，原文不变。自建内容的译文只给你看，刷新后不保留。
        </p>
      )}
    </div>
  );
}
