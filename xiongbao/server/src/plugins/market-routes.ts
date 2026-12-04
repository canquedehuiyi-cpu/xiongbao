import type {
  MarketBot,
  MarketItem,
  MarketPage,
} from "@xiongbao/shared/plugin-market";
import type { Hono, MiddlewareHandler } from "hono";
import type { AgentActor } from "../agents/profile-types";
import type { canManageAgent } from "../agents/profile-policy";
import type { AdminScope } from "../auth/admin-scope";
import type { AppVariables } from "../auth/guards";
import { capabilityFor, currentTenant } from "../tenant/context";
import { avatarAgentId } from "../tenant/provisioning";
import type { AppAccessFacts, AppAccessState } from "./app-access";
import type { AppDirectory } from "./app-access-store";
import { CATALOGUE, catalogueEntry } from "./catalogue";
import {
  type MarketBotFacts,
  type MarketInput,
  marketActionOf,
  marketCategoryOf,
  marketStatusOf,
  marketTabOf,
} from "./market";
import { ownerAppsAllowed } from "./owner-grants";
import type { PluginStore } from "./store";

/** 分身的 id 前缀（`avatar-<主人>`）。 */
const AVATAR_PREFIX = avatarAgentId("");

/**
 * 能力市场的汇总（规格 5.6 第 1 条）：`GET /market`，按当前用户一次算好每一项的分类、状态、动作，以及装在
 * 他哪几位员工身上、他在哪几位员工上有在等的申请。只读，都是现有 store 的读；判断在 `./market`。
 *
 * 列哪些员工：都按 `canManageAgent` 挑。成员是他做主人、不是系统的员工（含他发布出去的公开员工），在他
 * 自己的帧里读，别人的员工一位也不列；管理员是他能改的所有员工，以 platform 读（`asAdminPlatform`），每位
 * 员工持有什么再在它主人的帧里读（`asBotOwner`）。一个人的分身只列给他自己，管理员的列表里没有别人的分身。
 *
 * 列哪些项：部署技能与这个人自己写的技能；团队已添加的应用（这个人自己添加的不列，它们不归市场管）；
 * 内置目录里还没添加的条目。不列 broker 的整个目录。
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
  /** 管理员看别人的员工时，持有什么要在员工主人的帧里读；routes.ts 的 `asBotOwner`。 */
  asBotOwner: <T>(
    context: { var: AppVariables },
    agentId: string,
    work: () => Promise<T>,
  ) => Promise<T>;
  /**
   * 管理员的门（`createAdminScope(...)`）：管理员（带能力）列「他能改的所有员工」时以 platform 读一次，别人的
   * 私有员工在各自主人的租户里，他自己的帧看不见。没给时管理员也只在本帧里读。
   */
  adminScope?: Pick<AdminScope, "asAdminPlatform">;
  composioConfigured: boolean;
  directory: AppDirectory | undefined;
}) {
  const { routes, store, requireUser, canManage, composioConfigured } = options;
  /** 管理员的门，只给这次请求里持有能力的管理员（与 `team-bots/routes.ts` 同一道判断）。 */
  const adminDoors = (actor: AgentActor) =>
    options.adminScope &&
    actor.role === "admin" &&
    capabilityFor(currentTenant()) === "admin"
      ? options.adminScope
      : undefined;

  routes.get("/market", requireUser, async (context) => {
    const actor: AgentActor = context.var.actor;
    const isAdmin = actor.role === "admin";
    // 管理员的员工散在各人的租户里，以 platform 读；成员在自己的帧里读。两者都按 `canManageAgent` 挑：
    // 成员得到的就是他做主人、又不是系统的员工（系统员工装上去会被拒绝）。
    const doors = adminDoors(actor);
    const visible = doors
      ? await doors.asAdminPlatform(context.var.actor, () => store.botsHere())
      : await store.botsHere();
    // 一个人的分身只出现在他自己的列表里：管理员能改它，但不在市场里替别人的分身装东西。
    const bots = visible.filter(
      (bot) =>
        canManage(actor, bot) &&
        (!bot.id.startsWith(AVATAR_PREFIX) || bot.ownerUserId === actor.id),
    );
    const [listings, pending, skills, apps, toolRefs] = await Promise.all([
      store.listInstallListings(),
      store.pendingAppAccessRequests({ requesterUserId: actor.id }),
      // 部署技能与这个人自己的；管理员也只列这两种，别人写的技能不进市场。
      store.listSkills({ id: actor.id, isAdmin: false }),
      ownerAppsAllowed(actor.id).then((mayGiveOwn) =>
        store.appFactsForPerson({
          userId: actor.id,
          composioConfigured,
          mayGiveOwn,
        }),
      ),
      store.toolRefsByApp(),
    ]);

    /** 每位员工持有的技能 slug，和它持有的应用对这个人是什么状态（按应用键）。 */
    const held = await Promise.all(
      bots.map(async (bot) => {
        const ownersHeld = isAdmin
          ? () =>
              options.asBotOwner(context, bot.id, () =>
                store.listForAgent(bot.id),
              )
          : undefined;
        const [mine, owners, access] = await Promise.all([
          store.listForAgent(bot.id),
          ownersHeld ? ownersHeld() : { skills: [] },
          store.appAccessForBot({
            userId: actor.id,
            agentId: bot.id,
            composioConfigured,
            directory: options.directory,
            ...(ownersHeld ? { ownersHeld } : {}),
          }),
        ]);
        return {
          skills: new Set(
            [...mine.skills, ...owners.skills].map((skill) => skill.slug),
          ),
          apps: new Map<string, AppAccessState>(
            access.map((app) => [app.key, app.state]),
          ),
        };
      }),
    );

    const listed = new Set(
      listings
        .filter((listing) => listing.kind === "mcp")
        .map((listing) => listing.ref),
    );
    /** 这个人在一位员工上对一个应用在等的申请（最新的那条）。 */
    const waiting = new Map<string, string>();
    for (const request of pending) {
      const key = `${request.appKey}\n${request.botId}`;
      if (!waiting.has(key)) waiting.set(key, request.id);
    }

    const item = (
      fields: Omit<
        MarketItem,
        "tab" | "status" | "action" | "readOnlyOnly" | "bots"
      >,
      input: MarketInput,
      pendingIds: (string | null)[],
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
          pendingRequestId: pendingIds[index] ?? null,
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
    ): MarketItem => {
      const pendingIds = bots.map(
        (bot) => waiting.get(`${app.key}\n${bot.id}`) ?? null,
      );
      const botFacts: MarketBotFacts[] = bots.map((_bot, index) => {
        const state = held[index]?.apps.get(app.key) ?? null;
        return {
          installed: state !== null,
          pending: pendingIds[index] !== null,
          state,
        };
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
          listed: listed.has(app.key),
          isAdmin,
          bots: botFacts,
        },
        pendingIds,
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
              pending: false,
              state: null,
            })),
          },
          [],
        );
      }),
      ...apps
        .filter((app) => !app.own)
        .map((app) => {
          const entry = catalogueEntry(app.key);
          return appItem(
            {
              key: app.key,
              title: app.displayName,
              summary: entry?.summary ?? "",
              logo: app.logo,
              source:
                entry?.vendor ??
                (app.facts.provider === "custom"
                  ? "团队添加"
                  : app.displayName),
            },
            app.facts,
          );
        }),
      // 内置目录里还没添加的：事实与 store 叫出一个没有行的目录条目时一样（`present: false`）。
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
            mayGiveOwn: false,
            personal: null,
            shared: null,
            sharedAdmitted: null,
          },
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
