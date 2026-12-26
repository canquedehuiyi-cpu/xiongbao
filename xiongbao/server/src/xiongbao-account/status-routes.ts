import { createHash, timingSafeEqual } from "node:crypto";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { ACCOUNT_ID, AccountUnreachableError } from "./client";
import { ACCOUNT_ROUTE } from "./routes";
import type { AccountService } from "./service";

/**
 * AIGC 的通知入口，`POST /api/xiongbao-account/service/recheck`，内容 `{ userId }`。
 *
 * 账号注销、停用或重新启用后，AIGC 来说一声，这边马上回查，不用等巡查。通知只说「去看看」，从不说结果：
 * 停不停人只看回查到的。密钥是两边共用的那一个（`XIONGBAO_ACCOUNT_SERVICE_KEY`）。重复通知没有坏处；
 * 丢了的由巡查补上。
 */
export const ACCOUNT_NOTICE_ROUTE = `${ACCOUNT_ROUTE}/service`;
export const NOTICE_KEY_HEADER = "x-xiongbao-service-key";
/** 每分钟最多回查几次。超过的答 429，等下一分钟重试，或由巡查补上。 */
export const NOTICES_PER_MINUTE = 120;
const MINUTE = 60_000;
const BODY_LIMIT = 4 * 1024;

const ERRORS = {
  unauthorized: { status: 401, message: "服务密钥无效。" },
  account_required: { status: 400, message: "缺少有效的 userId。" },
  too_large: { status: 413, message: "请求内容太大。" },
  too_many: { status: 429, message: "通知太频繁，请稍后再试。" },
  account_unavailable: {
    status: 503,
    message: "暂时回查不到这个账号，请稍后再试。",
  },
  unavailable: { status: 503, message: "没有做成，请稍后再试。" },
} as const;

const notice = z.object({
  userId: z.string().trim().toLowerCase().regex(ACCOUNT_ID),
});

const digest = (value: string) => createHash("sha256").update(value).digest();

export function createAccountNoticeRoutes(deps: {
  key: string;
  service: Pick<AccountService, "check">;
  now?: () => number;
}) {
  const routes = new Hono();
  const expected = digest(deps.key);
  const now = deps.now ?? Date.now;
  const window = { from: 0, used: 0 };
  const refuse = (context: Context, code: keyof typeof ERRORS) => {
    const { status, message } = ERRORS[code];
    return context.json({ error: { code, message } }, status);
  };

  routes.use("*", async (context, next) => {
    const sent = context.req.header(NOTICE_KEY_HEADER)?.trim();
    if (!sent || !timingSafeEqual(digest(sent), expected))
      return refuse(context, "unauthorized");
    await next();
    context.header("cache-control", "no-store");
  });
  routes.use(
    "*",
    bodyLimit({
      maxSize: BODY_LIMIT,
      onError: (context) => refuse(context, "too_large"),
    }),
  );
  routes.onError((error, context) => {
    if (error instanceof AccountUnreachableError)
      return refuse(context, "account_unavailable");
    console.error(
      JSON.stringify({ type: "account-notice-error", error: error.name }),
    );
    return refuse(context, "unavailable");
  });

  routes.post("/recheck", async (context) => {
    const body = notice.safeParse(await context.req.json().catch(() => null));
    if (!body.success) return refuse(context, "account_required");
    const at = now();
    if (at - window.from >= MINUTE)
      Object.assign(window, { from: at, used: 0 });
    if (window.used >= NOTICES_PER_MINUTE) {
      context.header(
        "retry-after",
        String(Math.ceil((window.from + MINUTE - at) / 1000)),
      );
      return refuse(context, "too_many");
    }
    window.used += 1;
    return context.json({ status: await deps.service.check(body.data.userId) });
  });
  return routes;
}
