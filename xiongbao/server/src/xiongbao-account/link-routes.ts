import { type Context, Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import type { AppVariables } from "../auth/guards";
import { asPlatform } from "../tenant/context";
import {
  type AccountLinking,
  type LinkArrival,
  type LinkRefusal,
  LinkRefusedError,
  type LinkSession,
} from "./link";
import { ACCOUNT_ROUTE } from "./routes";

/**
 * 「绑定熊宝账号」的网页入口，挂在 {@link ACCOUNT_ROUTE} 的 `/link` 下，都要先登录原来的账户。
 *
 * `POST /link/start` 验过密码后发一个 cookie，浏览器接着走平常的 `/start?link=1` 去 AIGC 登录。从 AIGC 回到
 * `/enter` 时带着这个 cookie，就只记下账号、回设置页等确认（{@link arrival}），不会拿这个账号登录。
 */
const LINK_COOKIE = "xiongbao_account_link";
/** 比一次绑定的时限长：超时才回来的人看到「已过期」，而不是悄悄登录进一个新工作区。 */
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
  already_linked: { status: 409, error: "这个账户已经绑定了熊宝账号。" },
  account_taken: {
    status: 409,
    error: "这个熊宝账号已经属于另一个账户，不能再绑定到这里。",
  },
  account_in_use: {
    status: 409,
    error:
      "这个熊宝账号已经有自己的工作区，里面有内容或设置。为了不丢东西，没有绑定，两边都没有改动。",
  },
};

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

const tokenOf = (context: Context) => {
  const token = getCookie(context, LINK_COOKIE);
  return token !== undefined && TOKEN.test(token) ? token : undefined;
};

export function createLinkRoutes(deps: LinkRoutesDeps) {
  const { linking } = deps;
  const routes = new Hono<{
    Variables: AppVariables & { login: LinkSession };
  }>();
  const forget = (context: Context) =>
    deleteCookie(context, LINK_COOKIE, { path: ACCOUNT_ROUTE });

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
    setCookie(context, LINK_COOKIE, token, {
      ...cookieOptions(deps.appUrl),
      maxAge: COOKIE_SECONDS,
    });
    return context.json({ next: `${ACCOUNT_ROUTE}/start?link=1` });
  });
  routes.post("/confirm", async (context) => {
    forget(context);
    return context.json({
      account: await linking.confirm(context.var.login, tokenOf(context)),
    });
  });
  routes.post("/cancel", async (context) => {
    forget(context);
    await linking.cancel(context.var.login);
    return context.body(null, 204);
  });
  return routes;
}

/** `/start` 和 `/enter` 用的那一半：认出是在绑定，还是平常登录。 */
export function createLinkArrival(deps: {
  linking: Pick<AccountLinking, "arrive">;
  appUrl: string;
}) {
  const back = (context: Context, result: LinkArrival) => {
    if (result !== "confirm")
      deleteCookie(context, LINK_COOKIE, { path: ACCOUNT_ROUTE });
    const page = new URL("/settings", deps.appUrl);
    if (result !== "confirm") page.searchParams.set("link", result);
    page.hash = "xiongbao-account";
    return context.redirect(page.toString(), 302);
  };
  return {
    /** 平常的登录：放下没走完的绑定，免得把这次登录当成绑定。 */
    forget: (context: Context) =>
      deleteCookie(context, LINK_COOKIE, { path: ACCOUNT_ROUTE }),
    /**
     * 在绑定就记下账号、答去设置页；不在就答 undefined，照常登录。`state` 对不上的票据不给进来（undefined）：
     * 那可能是别人发来的链接。
     */
    async arrive(context: Context, ticket: string | undefined) {
      if (getCookie(context, LINK_COOKIE) === undefined) return undefined;
      const token = tokenOf(context);
      if (!token) return back(context, "expired");
      return back(context, await deps.linking.arrive(token, ticket));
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
