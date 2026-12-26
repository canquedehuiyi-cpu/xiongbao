import {
  keepPreviousData,
  QueryClient,
  QueryClientContext,
  queryOptions,
  useQuery,
} from "@tanstack/react-query";
import {
  needsChinese,
  translationBatches,
} from "@xiongbao/shared/needs-chinese";
import { useCallback, useContext } from "react";
import { client } from "@/lib/client";

/**
 * 中文 for skills and plugins that arrived in English (`GET /api/translations/plugins`): names,
 * summaries, tool descriptions and skill instructions, keyed by the original text.
 *
 * Display only. The originals are what is stored, edited and given to a model; a screen shows the
 * Chinese version where one exists and the original where none does yet. This read only looks: the
 * home page and every conversation make it for the `/` menu. A model is asked only when somebody
 * presses 「翻译成中文」 (`components/translations/translate-button.tsx`), about the texts it names.
 */
export const translationKeys = {
  plugins: ["translations", "plugins"] as const,
  lookup: ["translations", "lookup"] as const,
};

/** 中文 by original text. */
export type Translations = Record<string, string>;

export function pluginTranslationsQueryOptions() {
  return queryOptions({
    queryKey: translationKeys.plugins,
    queryFn: () =>
      client<Translations>("/api/translations/plugins", "zh", {
        fallback: "读不到中文翻译。",
      }),
    staleTime: 60_000,
    // A missing translation is never worth an error on screen: the original is shown instead.
    retry: false,
  });
}

/** Stands in where text is drawn with no query client (isolated previews, tests): never fetches. */
const DETACHED = new QueryClient();

/** What is translated already, or undefined until that is known. */
export function usePluginTranslations(): Translations | undefined {
  const queryClient = useContext(QueryClientContext);
  return useQuery(
    { ...pluginTranslationsQueryOptions(), enabled: queryClient !== undefined },
    queryClient ?? DETACHED,
  ).data;
}

/**
 * `zh(text)`: the Chinese version of a skill's or plugin's text if there is one, otherwise the text
 * itself. Outside a query client it is the identity.
 */
export function useZh(): (text: string) => string {
  const map = usePluginTranslations();
  return useCallback((text: string) => map?.[text] ?? text, [map]);
}

/** How many live texts one look-up may carry (the server's own bound). */
export const LOOKUP_MAX_TEXTS = 60;

/**
 * What is translated already of texts no table holds, as a screen shows them (`POST
 * /api/translations/lookup`, administrators only): the Composio app directory, read live from
 * Composio. The first {@link LOOKUP_MAX_TEXTS} are looked up; undefined until they are.
 */
export function useLookupTranslations(
  texts: readonly string[],
): Translations | undefined {
  const wanted = [...new Set(texts.filter((text) => text.trim()))]
    .slice(0, LOOKUP_MAX_TEXTS)
    .sort();
  return useQuery({
    queryKey: [...translationKeys.lookup, wanted] as const,
    queryFn: () =>
      client<Translations>("/api/translations/lookup", "zh", {
        method: "POST",
        body: { texts: wanted },
        fallback: "读不到中文翻译。",
      }),
    enabled: wanted.length > 0,
    staleTime: 60_000,
    // A search narrows the list as it is typed; what was Chinese a letter ago stays Chinese.
    placeholderData: keepPreviousData,
    retry: false,
  }).data;
}

/** The ones of `texts` that are English and have no Chinese version yet. */
export function untranslated(
  texts: readonly string[],
  known: Translations,
): string[] {
  return [...new Set(texts)].filter(
    (text) => needsChinese(text) && known[text] === undefined,
  );
}

/**
 * Ask the model for these texts, a few at a time, adding each answer to every screen that shows it as
 * it arrives. Resolves to how many it could not translate.
 */
export async function requestTranslations(
  queryClient: QueryClient,
  texts: readonly string[],
  onProgress: (done: number) => void,
): Promise<number> {
  let done = 0;
  let missed = 0;
  for (const batch of translationBatches(texts)) {
    const zh = await client<Translations>("/api/translations/translate", "zh", {
      method: "POST",
      body: { texts: batch },
      fallback: "没能翻译，请稍后再试。",
    });
    for (const key of [translationKeys.plugins, translationKeys.lookup]) {
      queryClient.setQueriesData<Translations>({ queryKey: key }, (current) =>
        current ? { ...current, ...zh } : current,
      );
    }
    done += batch.length;
    missed += batch.filter((text) => zh[text] === undefined).length;
    onProgress(done);
  }
  return missed;
}
