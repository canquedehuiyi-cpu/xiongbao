import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import { asPlatform } from "../tenant/context";
import { asAccountSignIn } from "./identity";

/** `decideSignInMethod` 认得的登录方式名。 */
export const ACCOUNT_METHOD = "xiongbao-account";

/**
 * 熊宝账号在 Better Auth 里的两个动作：建用户、开会话。没有网址，浏览器调不到，只给本进程用。
 *
 * 走 Better Auth 自己的端点，是为了让停用名单、开通工作区、登录留痕那些钩子照样跑，会话 cookie 也由它来写。
 */
export function accountSignInPlugin() {
  return {
    id: "xiongbao-account",
    endpoints: {
      createXiongbaoAccountUser: createAuthEndpoint.serverOnly(
        {
          method: "POST",
          body: z.object({ email: z.string(), name: z.string() }),
        },
        async (context) => {
          const user = await context.context.internalAdapter.createUser(
            { ...context.body, emailVerified: false },
            { method: ACCOUNT_METHOD },
          );
          return { id: user.id };
        },
      ),
      openXiongbaoAccountSession: createAuthEndpoint.serverOnly(
        { method: "POST", body: z.object({ userId: z.string() }) },
        async (context) => {
          const adapter = context.context.internalAdapter;
          const user = await adapter.findUserById(context.body.userId);
          if (!user) throw new APIError("NOT_FOUND");
          const session = await adapter.createSession(user.id);
          await setSessionCookie(context, { session, user });
          return { ok: true };
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

type AccountApi = {
  createXiongbaoAccountUser: (input: {
    body: { email: string; name: string };
  }) => Promise<{ id: string }>;
  openXiongbaoAccountSession: (input: {
    body: { userId: string };
    headers: Headers;
    returnHeaders: true;
  }) => Promise<{ headers: Headers }>;
};

export function createAccountSessions(auth: { api: unknown }) {
  // 插件只在配置了熊宝账号时才装，所以 `createAuth` 的返回类型里不一定有它。
  const api = auth.api as AccountApi;
  return {
    createUser: async (user: { email: string; name: string }) =>
      (await api.createXiongbaoAccountUser({ body: user })).id,

    /** 给这个用户开一个会话，答要写进响应的 `Set-Cookie`。 */
    openSession: async (userId: string, request: Request) => {
      const { headers } = await asPlatform(() =>
        asAccountSignIn(() =>
          api.openXiongbaoAccountSession({
            body: { userId },
            headers: request.headers,
            returnHeaders: true,
          }),
        ),
      );
      return headers.getSetCookie();
    },
  };
}
