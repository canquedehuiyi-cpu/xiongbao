import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { type AppVariables, requireAdmin } from "../auth/guards";
import { CATALOGUE } from "../plugins/catalogue";
import type { PluginStore } from "../plugins/store";
import { type TranslationStore, translateNow } from "./store";
import { TRANSLATE_MAX_TEXTS } from "./text";
import type { Translate } from "./translator";

type Ctx = { Variables: AppVariables };

/**
 * 中文: the Chinese versions of what the Plugins and Skills screens show, for the texts that arrived
 * in English.
 *
 * READING AND ASKING ARE TWO REQUESTS. `GET /plugins` and `POST /lookup` only look in the cache: they
 * are read by the home page's `/` menu and by every conversation, so a read that also asked the model
 * sent a newcomer's first page load, skill instructions included, to it. `POST /translate` is the one
 * that asks, for the texts named in it, and only a press of 「翻译成中文」 sends it.
 */
export function createTranslationRoutes(
  translations: TranslationStore,
  plugins: Pick<PluginStore, "listServers" | "listSkills">,
  requireUser: MiddlewareHandler<Ctx>,
  translate: Translate,
) {
  const routes = new Hono<Ctx>();

  /**
   * What the Plugins and Skills screens read for this person: the catalogue, the added servers and
   * their tools, and the skills they may see. Nothing outside it is ever answered or translated.
   */
  const readable = async (actor: AppVariables["actor"]) => {
    const [servers, skills] = await Promise.all([
      plugins.listServers(),
      plugins.listSkills({ id: actor.id, isAdmin: actor.role === "admin" }),
    ]);
    const texts = new Set<string>();
    for (const entry of CATALOGUE) texts.add(entry.title).add(entry.summary);
    for (const server of servers) {
      texts.add(server.title).add(server.summary);
      for (const tool of server.tools) {
        if (tool.description) texts.add(tool.description);
      }
    }
    for (const skill of skills) {
      texts.add(skill.title).add(skill.summary).add(skill.instructions);
    }
    return texts;
  };

  /**
   * Served beside `GET /api/plugins` rather than inside it, so the page draws at once and fills in
   * Chinese when this answers.
   */
  routes.get("/plugins", requireUser, async (context) =>
    context.json({
      zh: await translations.chineseFor(await readable(context.var.actor)),
    }),
  );

  /**
   * Chinese for texts an administrator is looking at that no table holds: the Composio app
   * directory, read live from Composio and never stored.
   */
  routes.post("/lookup", requireUser, async (context) => {
    const forbidden = requireAdmin(context);
    if (forbidden) return forbidden;
    const texts = textsOf(await bodyOf(context.req), LOOKUP_MAX_TEXTS)?.filter(
      (text) => text.length <= LOOKUP_MAX_CHARACTERS,
    );
    if (!texts) {
      return context.json(
        { error: `请发送最多 ${LOOKUP_MAX_TEXTS} 段要查的文字。` },
        400,
      );
    }
    return context.json({ zh: await translations.chineseFor(texts) });
  });

  /**
   * Translate these texts now, for the person who asked. Bounded in number, and in what: a text they
   * can already read here, or, for an administrator, a short live one as in `/lookup`. So it cannot
   * become a general translation service.
   */
  routes.post("/translate", requireUser, async (context) => {
    const texts = textsOf(await bodyOf(context.req), TRANSLATE_MAX_TEXTS);
    if (!texts || texts.length === 0) {
      return context.json(
        { error: `一次请发送 1 到 ${TRANSLATE_MAX_TEXTS} 段要翻译的文字。` },
        400,
      );
    }
    const actor = context.var.actor;
    const allowed = await readable(actor);
    const live = (text: string) =>
      actor.role === "admin" && text.length <= LOOKUP_MAX_CHARACTERS;
    if (!texts.every((text) => allowed.has(text) || live(text))) {
      return context.json(
        { error: "要翻译的内容已经变了，请刷新页面再试一次。" },
        403,
      );
    }
    return context.json({
      zh: await translateNow(translations, translate, texts),
    });
  });

  return routes;
}

const LOOKUP_MAX_TEXTS = 60;
const LOOKUP_MAX_CHARACTERS = 2000;

const bodyOf = (request: { json: () => Promise<unknown> }) =>
  request.json().catch(() => null);

/** The body's `texts`, or null when it is not a list of at most `max` strings. */
function textsOf(body: unknown, max: number): string[] | null {
  const texts = (body as { texts?: unknown } | null)?.texts;
  if (!Array.isArray(texts) || texts.length > max) return null;
  return texts.every((text): text is string => typeof text === "string")
    ? texts
    : null;
}
