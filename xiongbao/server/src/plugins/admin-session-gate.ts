/**
 * 插件接口上「会话里还写着管理员、角色已被收回」的那道门，挂在装配处（app.ts）。
 *
 * 会话自己带着角色时，守卫直接用它，不再读 `user_roles`；管理员能力不一样，每次请求由
 * `adminCapability` 重新读过 `user_roles` 之后才给。两者不一致的时候（角色已被收回，会话还说是管理员），
 * 只看会话角色的路径会让这个人继续做管理员的事。会话不带角色时守卫每次请求都读 `user_roles`，不会有这种
 * 不一致，这道门对那样的请求只是多核对一次。
 *
 * 下面这些路径在路由里只看会话角色，数据库也拦不住，或者拦住之前已经去问了厂商：
 *
 * - 单个授予和收回：授予写在请求者自己的帧里，行安全不拦他给自己的员工授予。
 * - 上架和下架：上架表由 store 以 platform 写。
 *
 * 添加应用（从目录、按地址、通过平台）、浏览平台应用目录、换令牌、登记登录方式不在这里（规格 §5.3）：每个人
 * 都能加自己的应用、配自己的行，角色已被收回的人这时就是成员。要写的是站点预置（团队行）时，store 在动手之前
 * 按这次请求有没有能力拒绝，路由答 403；别人的行 store 答「找不到这个应用。」。
 *
 * 判断和路由里的 `decisionRefusal` 是同一个：会话是管理员，而且这次请求持有管理员能力。会话是管理员
 * 却没有能力的请求答 403；成员不归这道门管，原样放过去，由路由照旧回答（成员有自己的自助安装）。没有
 * 角色仓库的装配里没有人拿得到能力，这道门就拒绝每一个会话说自己是管理员的请求，是关着的方向。
 *
 * 其余的管理员路径在路由入口自己核对（`plugins/routes.ts` 的 `staleAdminRefusal`），不在这张表里。
 *
 * 插件以外也有同样只看会话角色、数据库又拦不住的写路径，它们的路由同样被没接角色仓库的单元装配直接
 * 调用，所以也用这道门，各自一张表，挂在各自的前缀上（见下面的 `COMPUTER_ADMIN_PATHS` 等）。
 */
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import { capabilityFor } from "../tenant/context";

/** 会话里写着管理员、这次请求却没有拿到管理员能力时答的话。和路由里的那一句相同。 */
export const STALE_ADMIN_REFUSAL = "你的管理员身份没能确认，没有改变任何东西。";

/** 一条要核对管理员能力的路径：方法，以及完整的请求路径。 */
export type AdminPathRule = { methods: readonly string[]; path: RegExp };

const ADMIN_PATHS: readonly AdminPathRule[] = [
  { methods: ["POST", "DELETE"], path: /^\/api\/plugins\/grants$/ },
  { methods: ["POST", "DELETE"], path: /^\/api\/plugins\/listings$/ },
  // 平台额度：行安全只放带能力的管理员写，门在这里先把「会话说是管理员、能力没拿到」的人挡住。
  { methods: ["PUT"], path: /^\/api\/plugins\/quota\/?$/ },
];

/**
 * 电脑：改整个部署的边界（store 以 `platform` 写，并通知每一台服务器），以及停止、重置、更新任何人的
 * 电脑（重置会删掉保存的登录，这一层没有数据库兜底）；读的是整个部署的边界和电脑清单，也一并核对。
 * 路由文件被很多单元装配直接调用，那些装配不带角色仓库，所以核对放在这里。末尾的斜杠也算上：多拦一个
 * 本来就 404 的路径，只会拒绝会话和角色不一致的人。
 */
export const COMPUTER_ADMIN_PATHS: readonly AdminPathRule[] = [
  { methods: ["GET", "PUT"], path: /^\/api\/computers\/policy\/?$/ },
  { methods: ["GET", "POST"], path: /^\/api\/computers\/fleet\/?$/ },
  { methods: ["GET"], path: /^\/api\/computers\/[^/]+\/computers\/?$/ },
];

/**
 * 组件：数据函数、对员工的授予和收回、发布、草稿。`components`、`component_functions`、
 * `component_exclusions` 都没有行安全，`xiongbao_app` 能增删改；只有发布开关挂了能力，而且对编译进来的
 * 组件也不看它。按前缀拦，名字和后面跟什么都算，同样只多拒绝会话和角色不一致的人。
 */
export const COMPONENT_ADMIN_PATHS: readonly AdminPathRule[] = [
  {
    methods: ["POST", "PUT", "DELETE"],
    path: /^\/api\/components\/[^/]+\/(functions|grants|publication|draft)(\/.*)?$/,
  },
];

/**
 * 企业管控：能力开关、部署设置、网络策略、终止电脑，以及挂在同一前缀下的能力批量保存、描述和预演、网络
 * 名单的描述和重放。`capability_settings`、`enterprise_settings`、`network_policies` 都没有行安全，
 * `xiongbao_app` 能增删改；路由只做 `requireAdmin`，而它的单元装配大多不带角色仓库。`/me` 是任何登录者
 * 读自己能用什么，不在这里。整组都管，读也算：读到的是整个部署的设置和各人的用量。
 */
export const ENTERPRISE_ADMIN_PATHS: readonly AdminPathRule[] = [
  {
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    path: /^\/api\/admin\/enterprise(?!\/me\/?$)(\/.*)?$/,
  },
];

/**
 * 换套餐：`subscriptions` 的行安全允许本人租户的行，会话说是管理员就能给自己免费换成高档套餐。路由由
 * `src/index.ts` 挂在 `createApp` 返回的同一个 app 上，在这道门之后注册，所以门先于它执行。
 */
export const QUOTA_ADMIN_PATHS: readonly AdminPathRule[] = [
  { methods: ["POST"], path: /^\/api\/quota\/plan\/?$/ },
  { methods: ["PUT"], path: /^\/api\/quota\/budget\/?$/ },
  { methods: ["PUT", "DELETE"], path: /^\/api\/quota\/pricing\/?$/ },
];

/**
 * `requireAdminUser` 是装配处那一个：先认出是谁，再让 `adminCapability` 重新读角色。不在表里的请求不查
 * 会话，直接放过去。`rules` 不给就是插件那张表。
 */
/** 飞书企业自建应用连接管理（路线图 T-11）：仅持有效管理员能力的请求可读写或停用部署级连接。 */
export const FEISHU_ADMIN_PATHS: readonly AdminPathRule[] = [
  {
    methods: ["GET", "PUT", "POST", "DELETE"],
    path: /^\/api\/delivery\/feishu\/admin(\/.*)?$/,
  },
];

/** 钉钉 Stream 应用连接管理（路线图 T-12）：仅持有效管理员能力的请求可读写或停用部署级连接。 */
export const DINGTALK_ADMIN_PATHS: readonly AdminPathRule[] = [
  {
    methods: ["GET", "PUT", "POST", "DELETE"],
    path: /^\/api\/delivery\/dingtalk\/admin(\/.*)?$/,
  },
];

/** 企业微信自建应用连接管理（路线图 T-12）：仅持有效管理员能力的请求可读写或停用部署级连接。 */
export const WECOM_ADMIN_PATHS: readonly AdminPathRule[] = [
  {
    methods: ["GET", "PUT", "POST", "DELETE"],
    path: /^\/api\/delivery\/wecom\/admin(\/.*)?$/,
  },
];

export function createStaleAdminGate(
  requireAdminUser: MiddlewareHandler<{ Variables: AppVariables }>,
  rules: readonly AdminPathRule[] = ADMIN_PATHS,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    /*
     * 两种写法的路径都看。Hono 按解码后的路径（`c.req.path`）找路由，`/api/plugins/%67rants` 到的也是
     * 授予那条路由，只拿原始 URL 去比就漏过去了。HEAD 走的是 GET 的处理函数。
     */
    const paths = [
      ...new Set([context.req.path, new URL(context.req.url).pathname]),
    ];
    const method = context.req.method === "HEAD" ? "GET" : context.req.method;
    const gated = rules.some(
      (rule) =>
        rule.methods.includes(method) &&
        paths.some((path) => rule.path.test(path)),
    );
    if (!gated) return next();

    let refused: Response | undefined;
    const answered = await requireAdminUser(context, async () => {
      const actor = context.var.actor;
      if (actor.role === "admin" && capabilityFor(actor.id) !== "admin")
        refused = context.json({ error: STALE_ADMIN_REFUSAL }, 403);
    });
    // 守卫自己答了：没登录，或者没有角色。
    if (answered instanceof Response) return answered;
    if (refused) return refused;
    // 路由在自己的守卫后面，会再打开这个人的帧。
    return next();
  };
}
