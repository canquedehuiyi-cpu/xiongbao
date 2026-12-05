import type {
  MarketBot,
  MarketItem,
  MarketPage,
} from "@xiongbao/shared/plugin-market";
import type { Hono, MiddlewareHandler } from "hono";
import type { AgentActor } from "../agents/profile-types";
import type { canManageAgent } from "../agents/profile-policy";
import type { AppVariables } from "../auth/guards";
import type { AppAccessFacts, AppAccessState } from "./app-access";
import type { AppDirectory } from "./app-access-store";
import { CATALOGUE, catalogueEntry } from "./catalogue";
import {
  type MarketBotFacts,
  type MarketHolder,
  type MarketInput,
  marketActionOf,
  marketCategoryOf,
  marketStatusOf,
  marketTabOf,
} from "./market";
import { ownerAppsAllowed, PUBLISHED_BOT_PRESETS_ONLY } from "./owner-grants";
import type { PluginStore } from "./store";

/**
 * 能力市场的汇总（规格 5.6 第 1 条）：`GET /market`，按当前用户一次算好每一项的分类、状态、动作，以及装在
 * 他哪几位员工身上。只读，都是现有 store 的读；判断在 `./market`。
 *
 * 列哪些员工：每个人只列他自己做主人的员工，管理员也一样（用户 2026-12-04 选甲：每个注册用户完全独立，
 * 不共用员工）。再按 `canManageAgent` 挑掉系统员工。都在这个人自己的帧里读，含他发布出去的公开员工和他的
 * 分身；别人的员工一位也不列，管理员要改别人的员工照旧去设置页。
 *
 * 列哪些项：部署技能与这个人自己写的技能；站点预置和这个人自己添加的应用（同一个目录键两者都有时，他自己的
 * 那行应答，规格 §5.2）；内置目录里站点没有预置、他也没加的条目（先添加）。不列 broker 的整个目录。上架不再
 * 参与：预置人人能装（规格 §5.3）。
 *
 * 发布出去的员工只带站点预置（规格 §5.2a）：那一位员工的格子按只认预置读（`appAccessForBot` 自己会这样读），
 * 只有他自己添加、没有预置的应用，那一格带上装不上的原话，选员工时不给勾。
 *
 * 代价：每位员工读一次它持有什么（`listForAgent`）和一次它持有的应用的状态（`appAccessForBot`），应用的
 * 事实整份读一次（`appFactsForPerson`），所以随员工数线性增长，不是员工数乘应用数。
 */
export function mountMarketRoutes(options: {
  routes: Hono<{ Variables: AppVariables }>;
  store: PluginStore;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  /** 谁能改哪位员工：`canManageAgent`。 */
  canManage: typeof canManageAgent;
  composioConfigured: boolean;
  directory: AppDirectory | undefined;
}) {
  const { routes, store, requireUser, canManage, composioConfigured } = options;

  routes.get("/market", requireUser, async (context) => {
    const actor: AgentActor = context.var.actor;
    const isAdmin = actor.role === "admin";
    // 只列他自己做主人、又不是系统的员工（系统员工装上去会被拒绝）。管理员的帧里看得见的别人的员工也不列。
    const bots = (await store.botsHere()).filter(
      (bot) => bot.ownerUserId === actor.id && canManage(actor, bot),
    );
    // 没人加过的目录条目也要用真实值：被关掉自己添加应用的人，市场不能再叫他先添加。
    const mayGiveOwn = await ownerAppsAllowed(actor.id);
    const [presetsOnly, skills, apps, toolRefs] = await Promise.all([
      Promise.all(bots.map((bot) => store.carriesPresetsOnly(bot.id))),
      // 部署技能与这个人自己的；管理员也只列这两种，别人写的技能不进市场。
      store.listSkills({ id: actor.id, isAdmin: false }),
      store.appFactsForPerson({
        userId: actor.id,
        composioConfigured,
        mayGiveOwn,
      }),
      store.toolRefsByApp(),
    ]);

    /** 每位员工持有的技能 slug，和它持有的应用对这个人是什么状态（按应用键）。 */
    const held = await Promise.all(
      bots.map(async (bot) => {
        const [mine, access] = await Promise.all([
          store.listForAgent(bot.id),
          store.appAccessForBot({
            userId: actor.id,
            agentId: bot.id,
            composioConfigured,
            directory: options.directory,
          }),
        ]);
        return {
          skills: new Set(mine.skills.map((skill) => skill.slug)),
          apps: new Map<string, AppAccessState>(
            access.map((app) => [app.key, app.state]),
          ),
        };
      }),
    );

    const item = (
      fields: Omit<
        MarketItem,
        "tab" | "status" | "action" | "readOnlyOnly" | "bots"
      >,
      input: MarketInput,
      /** 与 `bots` 同序：装不上那一位时的原话。 */
      refusals?: (string | null)[],
    ): MarketItem => {
      const action = marketActionOf(input);
      return {
        ...fields,
        tab: marketTabOf(fields.category),
        status: marketStatusOf(input),
        action,
        readOnlyOnly: action.kind === "install" && action.via === "give",
        bots: bots.map((bot, index) => ({
          agentId: bot.id,
          installed: input.bots[index]?.installed ?? false,
          ...(refusals?.[index] ? { refusal: refusals[index] } : {}),
        })),
      };
    };

    const appItem = (
      app: {
        key: string;
        title: string;
        summary: string;
        logo: string | null;
        source: string;
      },
      facts: AppAccessFacts,
      holder: MarketHolder,
      /** 站点有没有这个应用的预置：没有时，发布出去的员工装不上它。 */
      hasPreset: boolean,
    ): MarketItem => {
      const botFacts: MarketBotFacts[] = held.map((bot) => {
        const state = bot.apps.get(app.key) ?? null;
        return { installed: state !== null, state };
      });
      return item(
        {
          category: marketCategoryOf(facts),
          ref: app.key,
          toolRefs: toolRefs.get(app.key) ?? [],
          title: app.title,
          summary: app.summary,
          logo: app.logo,
          source: app.source,
        },
        {
          kind: "app",
          appKey: app.key,
          facts,
          holder,
          isAdmin,
          bots: botFacts,
        },
        presetsOnly.map((only) =>
          only && holder === "own" && !hasPreset
            ? PUBLISHED_BOT_PRESETS_ONLY
            : null,
        ),
      );
    };

    const items: MarketItem[] = [
      ...skills.map((skill) => {
        const mine = skill.ownerUserId !== null;
        return item(
          {
            category: mine ? "my-skill" : "team-skill",
            ref: skill.slug,
            toolRefs: [],
            title: skill.title,
            summary: skill.summary,
            logo: null,
            source: mine ? "我" : "团队",
          },
          {
            kind: "skill",
            isAdmin,
            bots: held.map((bot) => ({
              installed: bot.skills.has(skill.slug),
              state: null,
            })),
          },
        );
      }),
      ...apps.map((app) => {
        const entry = catalogueEntry(app.key);
        return appItem(
          {
            key: app.key,
            title: app.displayName,
            summary: entry?.summary ?? "",
            logo: app.logo,
            source: app.own
              ? "我"
              : (entry?.vendor ??
                (app.facts.provider === "custom" ? "站点" : app.displayName)),
          },
          app.facts,
          app.own ? "own" : "preset",
          app.hasPreset,
        );
      }),
      // 内置目录里站点没有预置、他也没加的：事实与 store 叫出一个没有行的目录条目时一样（`present: false`）。
      ...CATALOGUE.filter(
        (entry) => !apps.some((app) => app.key === entry.key),
      ).map((entry) =>
        appItem(
          {
            key: entry.key,
            title: entry.title,
            summary: entry.summary,
            logo: null,
            source: entry.vendor,
          },
          {
            provider: "catalogue",
            present: false,
            composioConfigured,
            authScheme: null,
            accountMode: null,
            catalogueAuth: entry.auth,
            hasCredential: false,
            granted: false,
            ownerGrants: null,
            mayGiveOwn,
            personal: null,
            shared: null,
            sharedAdmitted: null,
          },
          "absent",
          false,
        ),
      ),
    ].sort((left, right) => left.title.localeCompare(right.title));

    const page: MarketPage = {
      isAdmin,
      bots: bots.map(
        (bot): MarketBot => ({
          id: bot.id,
          name: bot.name,
          avatar: bot.avatarSeed || null,
        }),
      ),
      items,
    };
    return context.json(page);
  });
}
