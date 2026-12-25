import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { AccountRefusedError, AccountUnreachableError } from "./client";
import type { createLinkArrival } from "./link-routes";
import type { AccountService } from "./service";

/**
 * 用熊宝账号登录：`start` 把人送去熊宝 AIGC 登录，AIGC 带着一次性票据把人送回 `enter`，票据由本站服务端
 * 去兑换。浏览器只拿得到票据，拿不到服务密钥，也不经手 AIGC 的会话。
 */
export const ACCOUNT_ROUTE = "/api/xiongbao-account";
const RETURN_COOKIE = "xiongbao_account_return";
const TICKET = /^[A-Za-z0-9_-]{16,256}$/;

/** 登录页认得的几种失败，写在地址里。 */
export type AccountSignInProblem = "expired" | "disabled" | "unavailable";

/** 只留站内的页面路径：别的网站、协议相对地址和接口地址都当没有。 */
export function pagePath(value: string | undefined): string | undefined {
  if (!value?.startsWith("/") || value.length > 2000) return undefined;
  const base = "http://page.invalid";
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return undefined;
  }
  if (url.origin !== base || /^\/api(\/|$)/.test(url.pathname))
    return undefined;
  return `${url.pathname}${url.search}${url.hash}`;
}

export function createAccountRoutes(deps: {
  service: Pick<AccountService, "enter" | "closed">;
  /** 给这个用户开一个会话，答要写进响应的 `Set-Cookie`。 */
  openSession: (userId: string, request: Request) => Promise<string[]>;
  loginUrl: string;
  /** 页面所在的地址。 */
  appUrl: string;
  /** 从 AIGC 回来的可能是在绑定现有账户，不是登录（`link-routes.ts`）。 */
  linking?: ReturnType<typeof createLinkArrival>;
}) {
  const routes = new Hono();
  const page = (path: string) => new URL(path, `${deps.appUrl}/`).toString();
  const refuse = (context: Context, problem: AccountSignInProblem) =>
    context.redirect(page(`/sign?account=${problem}`), 302);

  routes.use("*", async (context, next) => {
    await next();
    // 票据在地址里：不缓存，也不随来源地址带去别处。
    context.header("cache-control", "no-store");
    context.header("referrer-policy", "no-referrer");
  });

  routes.get("/start", (context) => {
    if (context.req.query("link") === undefined) deps.linking?.forget(context);
    const back = pagePath(context.req.query("redirect"));
    if (back)
      setCookie(context, RETURN_COOKIE, back, {
        path: ACCOUNT_ROUTE,
        httpOnly: true,
        sameSite: "Lax",
        secure: deps.appUrl.startsWith("https:"),
        maxAge: 600,
      });
    else deleteCookie(context, RETURN_COOKIE, { path: ACCOUNT_ROUTE });
    return context.redirect(deps.loginUrl, 302);
  });

  routes.get("/enter", async (context) => {
    const ticket = context.req.query("aigc_ticket") ?? "";
    const asked = pagePath(context.req.query("redirect"));
    const remembered = pagePath(getCookie(context, RETURN_COOKIE));
    const linked = await deps.linking?.arrive(
      context,
      TICKET.test(ticket) ? ticket : undefined,
    );
    if (linked) return linked;
    if (!TICKET.test(ticket)) return refuse(context, "expired");
    try {
      const userId = await deps.service.enter(ticket);
      const cookies = await deps.openSession(userId, context.req.raw);
      if (await deps.service.closed(userId))
        return refuse(context, "unavailable");
      for (const cookie of cookies)
        context.header("set-cookie", cookie, { append: true });
    } catch (error) {
      if (error instanceof AccountRefusedError)
        return refuse(
          context,
          error.reason === "disabled" ? "disabled" : "expired",
        );
      console.error(
        JSON.stringify({
          type: "xiongbao-account-enter-failed",
          unreachable: error instanceof AccountUnreachableError,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return refuse(context, "unavailable");
    }
    deleteCookie(context, RETURN_COOKIE, { path: ACCOUNT_ROUTE });
    const target = asked && asked !== "/" ? asked : (remembered ?? "/");
    return context.redirect(page(target), 302);
  });

  return routes;
}
