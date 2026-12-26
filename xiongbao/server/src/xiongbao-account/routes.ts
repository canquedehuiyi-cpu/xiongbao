import { randomBytes } from "node:crypto";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { AccountRefusedError, AccountUnreachableError } from "./client";
import { AccountUninvitedError } from "./invitee";
import type { AccountService } from "./service";

/**
 * 用熊宝账号登录：`start` 把人送去熊宝 AIGC 登录，AIGC 带着一次性票据把人送回 `enter`，票据由本站服务端
 * 去兑换。浏览器只拿得到票据，拿不到服务密钥，也不经手 AIGC 的会话。
 *
 * 票据只说得出是谁的账号，说不出是不是眼前这个人要登录：别人可以把带着自己票据的链接发来，点开就登录成他，之后
 * 写的东西都进他的工作区。所以 `start` 给这个浏览器留一个随机的 `state`，AIGC 原样带回来，对得上才兑换。
 */
export const ACCOUNT_ROUTE = "/api/xiongbao-account";
const RETURN_COOKIE = "xiongbao_account_return";
const STATE_COOKIE = "xiongbao_account_state";
const STATE = /^[a-f0-9]{64}$/;
const TICKET = /^[A-Za-z0-9_-]{16,256}$/;

/** 没受到邀请的那个账号的编号，只有登录页读得到。 */
const UNINVITED_COOKIE = "xiongbao_account_uninvited";

/** 登录页认得的几种失败，写在地址里。 */
export type AccountSignInProblem =
  | "expired"
  | "disabled"
  /** 本人在本站注销了账号。 */
  | "closed"
  | "unavailable";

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
  service: Pick<AccountService, "enter">;
  /** 给这个用户开一个会话，答要写进响应的 `Set-Cookie`。 */
  openSession: (userId: string, request: Request) => Promise<string[]>;
  loginUrl: string;
  /** 页面所在的地址。 */
  appUrl: string;
}) {
  const routes = new Hono();
  const cookieOptions = {
    path: ACCOUNT_ROUTE,
    httpOnly: true,
    sameSite: "Lax",
    secure: deps.appUrl.startsWith("https:"),
    maxAge: 600,
  } as const;
  const page = (path: string) => new URL(path, `${deps.appUrl}/`).toString();
  const refuse = (
    context: Context,
    problem: AccountSignInProblem | "uninvited",
  ) => context.redirect(page(`/sign?account=${problem}`), 302);

  /** 带着新的 `state` 去 AIGC 登录。`again` 记下这是补走的一趟，免得来回跳个没完。 */
  const toLogin = (context: Context, again = false) => {
    const state = randomBytes(32).toString("hex");
    setCookie(
      context,
      STATE_COOKIE,
      again ? `again.${state}` : state,
      cookieOptions,
    );
    const url = new URL(deps.loginUrl);
    url.searchParams.set("state", state);
    return context.redirect(url.toString(), 302);
  };

  routes.use("*", async (context, next) => {
    await next();
    // 票据在地址里：不缓存，也不随来源地址带去别处。
    context.header("cache-control", "no-store");
    context.header("referrer-policy", "no-referrer");
  });

  routes.get("/start", (context) => {
    const back = pagePath(context.req.query("redirect"));
    if (back) setCookie(context, RETURN_COOKIE, back, cookieOptions);
    else deleteCookie(context, RETURN_COOKIE, { path: ACCOUNT_ROUTE });
    return toLogin(context);
  });

  routes.get("/enter", async (context) => {
    const ticket = context.req.query("aigc_ticket") ?? "";
    const asked = pagePath(context.req.query("redirect"));
    const remembered = pagePath(getCookie(context, RETURN_COOKIE));
    const state = context.req.query("state");
    const kept = getCookie(context, STATE_COOKIE);
    if (state === undefined && !kept?.startsWith("again.")) {
      // 从 AIGC 那边直接点进来的，没有经过 `start`：这张票据不用，自己走一趟，登录的就是这个浏览器里的人。
      if (asked && asked !== "/")
        setCookie(context, RETURN_COOKIE, asked, cookieOptions);
      return toLogin(context, true);
    }
    deleteCookie(context, STATE_COOKIE, { path: ACCOUNT_ROUTE });
    if (
      !state ||
      !STATE.test(state) ||
      kept?.replace(/^again\./, "") !== state ||
      !TICKET.test(ticket)
    )
      return refuse(context, "expired");
    try {
      const userId = await deps.service.enter(ticket);
      for (const cookie of await deps.openSession(userId, context.req.raw))
        context.header("set-cookie", cookie, { append: true });
    } catch (error) {
      if (error instanceof AccountUninvitedError) {
        // 编号给登录页显示，好让本人发给管理员。放在 cookie 里、不放在地址里：不然别人可以发一个带着自己编号的
        // 链接来，骗人把它当成自己的交给管理员。
        setCookie(context, UNINVITED_COOKIE, error.accountId, {
          ...cookieOptions,
          path: "/sign",
          httpOnly: false,
        });
        return refuse(context, "uninvited");
      }
      if (error instanceof AccountRefusedError)
        return refuse(
          context,
          error.reason === "disabled" || error.reason === "closed"
            ? error.reason
            : "expired",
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
