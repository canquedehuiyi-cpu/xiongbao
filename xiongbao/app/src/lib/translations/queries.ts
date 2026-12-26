import {
  keepPreviousData,
  QueryClient,
  QueryClientContext,
  queryOptions,
  skipToken,
  useQuery,
} from "@tanstack/react-query";
import {
  needsChinese,
  translationBatches,
} from "@xiongbao/shared/needs-chinese";
import { useCallback, useContext, useMemo } from "react";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/queries";
import { client } from "@/lib/client";

/**
 * 中文 for skills and plugins that arrived in English (`GET /api/translations/plugins`): names,
 * summaries, tool descriptions and skill instructions, keyed by the original text.
 *
 * Display only. The originals are what is stored, edited and given to a model; a screen shows the
 * Chinese version where one exists and the original where none does yet. This read only looks: the
 * home page and every conversation make it for the `/` menu. A model is asked only when somebody
 * presses 「翻译成中文」 (`components/translations/translate-button.tsx`), about the texts it names.
 *
 * What the server keeps is what everybody here reads. The translation of a person's own skill or app
 * is answered to them once and kept by nobody, so this page holds what they asked for
 * (`translationKeys.asked`) until it is reloaded: under their account, so somebody who signs in after
 * them in the same tab is shown none of it.
 */
export const translationKeys = {
  plugins: ["translations", "plugins"] as const,
  lookup: ["translations", "lookup"] as const,
  asked: (userId: string | null) =>
    ["translations", "asked", { userId }] as const,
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

const askedKey = (queryClient: QueryClient) =>
  translationKeys.asked(
    queryClient.getQueryData<AuthenticatedUser | null>(authKeys.currentUser())
      ?.id ?? null,
  );

/** `known`, with what this person had translated since the page was opened. */
function useWithAsked(
  known: Translations | undefined,
): Translations | undefined {
  const queryClient = useContext(QueryClientContext) ?? DETACHED;
  // Only ever written, by `requestTranslations`; there is nothing to fetch.
  const { data: asked } = useQuery<Translations>(
    { queryKey: askedKey(queryClient), queryFn: skipToken },
    queryClient,
  );
  return useMemo(
    () => (known && asked ? { ...known, ...asked } : known),
    [known, asked],
  );
}

/** What is translated already, or undefined until that is known. */
export function usePluginTranslations(): Translations | undefined {
  const queryClient = useContext(QueryClientContext);
  return useWithAsked(
    useQuery(
      {
        ...pluginTranslationsQueryOptions(),
        enabled: queryClient !== undefined,
      },
      queryClient ?? DETACHED,
    ).data,
  );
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
  const found = useQuery({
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
  return useWithAsked(found);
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
  // Whose they are is settled now: an answer that arrives after a sign-out is still theirs alone.
  const queryKey = askedKey(queryClient);
  queryClient.setQueryDefaults(queryKey, { gcTime: Number.POSITIVE_INFINITY });
  let done = 0;
  let missed = 0;
  for (const batch of translationBatches(texts)) {
    const zh = await client<Translations>("/api/translations/translate", "zh", {
      method: "POST",
      body: { texts: batch },
      fallback: "没能翻译，请稍后再试。",
    });
    queryClient.setQueryData<Translations>(queryKey, (current) => ({
      ...current,
      ...zh,
    }));
    done += batch.length;
    missed += batch.filter((text) => zh[text] === undefined).length;
    onProgress(done);
  }
  return missed;
}
