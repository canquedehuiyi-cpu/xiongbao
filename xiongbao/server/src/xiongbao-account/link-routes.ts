import { type Context, Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import type { AppVariables } from "../auth/guards";
import { asPlatform } from "../tenant/context";
import {
  type AccountLinking,
  type LinkRefusal,
  LinkRefusedError,
  type LinkSession,
} from "./link";
import { ACCOUNT_ROUTE } from "./routes";

/**
 * 「绑定熊宝账号」的网页入口，挂在 {@link ACCOUNT_ROUTE} 的 `/link` 下，都要先登录原来的账户。
 *
 * `POST /link/start` 验过密码后发一个 cookie，浏览器接着走平常的 `/start?link=1` 去 AIGC 登录。从 AIGC 回到
 * `/enter` 时只记下账号、回设置页等确认（{@link createLinkArrival}），不会拿这个账号登录。
 */
const LINK_COOKIE = "xiongbao_account_link";
/** 比一次绑定的时限长：超时才回来的人还认得出是在绑定，看到的是「已过期」。 */
const COOKIE_SECONDS = 60 * 60;
const TOKEN = /^[0-9a-f]{64}$/;

const REFUSALS: Record<
  LinkRefusal,
  { status: 400 | 403 | 409 | 429; error: string }
> = {
  password: { status: 403, error: "密码不对，请再试一次。" },
  too_many_tries: { status: 429, error: "密码试错太多次，请十五分钟后再试。" },
  sign_in_again: {
    status: 403,
    error: "为了确认是你本人，请先退出，用原来的方式重新登录，再回来绑定。",
  },
  sso_required: {
    status: 403,
    error: "你的组织要求使用单点登录，不能绑定熊宝账号。",
  },
  expired: { status: 409, error: "这次绑定已经过期，请重新开始。" },
  account_changed: {
    status: 409,
    error: "要绑定的熊宝账号和刚才显示的不一样了，没有绑定。请看清楚再确认。",
  },
  already_linked: { status: 409, error: "这个账户已经绑定了熊宝账号。" },
  account_taken: {
    status: 409,
    error: "这个熊宝账号已经属于另一个账户，不能再绑定到这里。",
  },
  account_closed: {
    status: 409,
    error:
      "这个熊宝账号在这里开过一个账户，后来由本人注销了。请联系管理员恢复那个账户，再来绑定。",
  },
  account_in_use: {
    status: 409,
    error:
      "这个熊宝账号已经有自己的工作区，里面有内容或设置。为了不丢东西，没有绑定，两边都没有改动。",
  },
};

/** 答了这几种，手里的这次绑定就走到头了。 */
const ENDED: ReadonlySet<LinkRefusal> = new Set([
  "expired",
  "already_linked",
  "account_taken",
  "account_closed",
  "account_in_use",
]);

export type LinkRoutesDeps = {
  linking: AccountLinking;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  /** 这个请求是哪一次登录。 */
  sessionOf: (headers: Headers) => Promise<LinkSession | undefined>;
  appUrl: string;
};

const cookieOptions = (appUrl: string) =>
  ({
    path: ACCOUNT_ROUTE,
    httpOnly: true,
    sameSite: "Lax",
    secure: appUrl.startsWith("https:"),
  }) as const;

const forget = (context: Context) =>
  deleteCookie(context, LINK_COOKIE, { path: ACCOUNT_ROUTE });

const keep = (context: Context, token: string, appUrl: string) =>
  setCookie(context, LINK_COOKIE, token, {
    ...cookieOptions(appUrl),
    maxAge: COOKIE_SECONDS,
  });

const tokenOf = (context: Context) => {
  const token = getCookie(context, LINK_COOKIE);
  return token !== undefined && TOKEN.test(token) ? token : undefined;
};

export function createLinkRoutes(deps: LinkRoutesDeps) {
  const { linking } = deps;
  const routes = new Hono<{
    Variables: AppVariables & { login: LinkSession };
  }>();

  routes.use("*", deps.requireUser);
  routes.use("*", async (context, next) => {
    const login = await deps.sessionOf(context.req.raw.headers);
    if (login?.userId !== context.var.actor.id)
      return context.json({ error: "请重新登录。" }, 401);
    context.set("login", login);
    await next();
    context.header("cache-control", "no-store");
  });
  routes.onError((error, context) => {
    if (!(error instanceof LinkRefusedError)) throw error;
    if (ENDED.has(error.code)) forget(context);
    const { status, error: message } = REFUSALS[error.code];
    return context.json({ error: message, code: error.code }, status);
  });

  routes.get("/", async (context) =>
    context.json({
      link: await linking.status(context.var.login, tokenOf(context)),
    }),
  );
  routes.post("/start", async (context) => {
    const body = z
      .object({ password: z.string().max(1000).optional() })
      .safeParse(await context.req.json().catch(() => ({})));
    if (!body.success) throw new LinkRefusedError("password");
    const token = await linking.start(
      context.var.login,
      context.req.raw.headers,
      body.data.password,
    );
    keep(context, token, deps.appUrl);
    return context.json({ next: `${ACCOUNT_ROUTE}/start?link=1` });
  });
  routes.post("/confirm", async (context) => {
    const body = z
      .object({ account: z.string().max(100) })
      .safeParse(await context.req.json().catch(() => ({})));
    if (!body.success) throw new LinkRefusedError("account_changed");
    const account = await linking.confirm(
      context.var.login,
      tokenOf(context),
      body.data.account,
    );
    forget(context);
    return context.json({ account });
  });
  routes.post("/cancel", async (context) => {
    forget(context);
    await linking.cancel(context.var.login);
    return context.body(null, 204);
  });
  return routes;
}

/** `/start` 和 `/enter` 用的那一半。 */
export function createLinkArrival(
  deps: Pick<LinkRoutesDeps, "sessionOf" | "appUrl"> & {
    linking: Pick<AccountLinking, "arrive" | "open">;
  },
) {
  const sessionOf = (context: Context) =>
    deps.sessionOf(context.req.raw.headers);
  const go = (context: Context, address: string) =>
    context.redirect(new URL(address, deps.appUrl).toString(), 302);
  return {
    /** 平常的登录：放下没走完的绑定，免得把这次登录当成绑定。 */
    forget,
    held: (context: Context) => getCookie(context, LINK_COOKIE) !== undefined,
    /** 正在绑定，而且还走得下去：过期的、退出过登录的都不算。 */
    async open(context: Context): Promise<boolean> {
      const token = tokenOf(context);
      const session = token && (await sessionOf(context));
      return !!session && deps.linking.open(session, token);
    },
    /**
     * 为绑定走的一趟回来了：记下账号，答去设置页。`state` 对不上的票据不给进来（undefined）：那可能是别人发来的
     * 链接。
     *
     * 没成也留着 cookie：同时回来的另一个请求可能已经记下了账号；退回去再来一次的，也还认得出是在绑定。
     */
    async arrive(
      context: Context,
      ticket: string | undefined,
    ): Promise<Response> {
      const session = await sessionOf(context);
      if (!session) {
        forget(context);
        return go(context, "/sign?account=link");
      }
      const token = tokenOf(context);
      const { result, token: next } = token
        ? await deps.linking.arrive(session, token, ticket)
        : { result: "expired" as const };
      if (next) keep(context, next, deps.appUrl);
      const problem = result === "confirm" ? "" : `?link=${result}`;
      return go(context, `/settings${problem}#xiongbao-account`);
    },
  };
}

type SessionApi = {
  getSession: (input: {
    headers: Headers;
    query: { disableCookieCache: boolean };
  }) => Promise<{
    session: { id: string; createdAt: Date };
    user: { id: string; email: string };
  } | null>;
  verifyPassword: (input: {
    headers: Headers;
    body: { password: string };
  }) => Promise<{ status: boolean }>;
};

/** 从 Better Auth 取绑定要用的两样：是哪一次登录，密码对不对。 */
export function createLinkProof(auth: { api: unknown }) {
  const api = auth.api as SessionApi;
  return {
    sessionOf: async (headers: Headers): Promise<LinkSession | undefined> => {
      const found = await asPlatform(() =>
        api.getSession({ headers, query: { disableCookieCache: true } }),
      );
      return (
        (found && {
          id: found.session.id,
          userId: found.user.id,
          email: found.user.email,
          createdAt: new Date(found.session.createdAt),
        }) ??
        undefined
      );
    },
    passwordMatches: async (headers: Headers, password: string) => {
      try {
        return (
          await asPlatform(() =>
            api.verifyPassword({ headers, body: { password } }),
          )
        ).status;
      } catch (error) {
        if ((error as { status?: unknown }).status === "BAD_REQUEST")
          return false;
        throw error;
      }
    },
  };
}
