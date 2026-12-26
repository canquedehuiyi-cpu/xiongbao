import { z } from "zod";

/** 向熊宝 AIGC 问账号的客户端。接口说明在 AIGC 仓库的 `docs/xiongbaoServiceApi.md`。 */

export type AccountUser = {
  id: string;
  userName: string;
  disabled: boolean;
  /** 注销后过了可恢复的期限，再也不会回来。没过期限的注销和停用一样，只有 `disabled`。 */
  expired?: boolean;
};
export type Entitlement = { plan: string; expiresAt: Date | null };

/** 不能进来：票据无效、账号停用、没有这个人；`closed` 是本人在本站注销了，熊宝账号那边是好的。 */
export class AccountRefusedError extends Error {
  override name = "AccountRefusedError";
  constructor(
    readonly reason: "ticket" | "disabled" | "missing" | "sso" | "closed",
  ) {
    super(`account refused: ${reason}`);
  }
}

/** 问不到：连不上、超时、出错，或者答复看不懂。此时什么都不能断定。 */
export class AccountUnreachableError extends Error {
  override name = "AccountUnreachableError";
}

export type AccountClient = {
  exchange(ticket: string): Promise<AccountUser>;
  user(accountId: string): Promise<AccountUser>;
  entitlement(accountId: string): Promise<Entitlement>;
};

/** 普通账号的 id 都是 UUID（小写）。AIGC 的固定超管身份不是，所以进不来。 */
export const ACCOUNT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const accountUser = z.object({
  id: z.string().toLowerCase().regex(ACCOUNT_ID),
  userName: z.string().trim().min(1).max(200),
  disabled: z.boolean(),
  expired: z.boolean().optional(),
});
const entitlement = z.object({
  plan: z.string().trim().min(1).max(64),
  expiresAt: z
    .union([z.number(), z.string()])
    .nullish()
    .transform((value) => (value == null ? null : new Date(value)))
    .refine((value) => value === null || !Number.isNaN(value.getTime())),
});

const TIMEOUT_MS = 10_000;

export function createAccountClient(options: {
  url: string;
  serviceKey: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): AccountClient {
  const send = options.fetch ?? fetch;

  async function call<T>(
    path: string,
    body: Record<string, string>,
    shape: z.ZodType<T>,
    refusals: Partial<Record<number, AccountRefusedError["reason"]>>,
  ): Promise<T> {
    let response: Response;
    let payload: unknown;
    try {
      response = await send(`${options.url}/api/multiTenant/service/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-xiongbao-service-key": options.serviceKey,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      payload = await response.json().catch(() => null);
    } catch (error) {
      throw new AccountUnreachableError(`${path}: no answer`, { cause: error });
    }
    const refused = refusals[response.status];
    if (refused) throw new AccountRefusedError(refused);
    if (!response.ok)
      throw new AccountUnreachableError(`${path}: HTTP ${response.status}`);
    const parsed = shape.safeParse(
      (payload as { data?: unknown } | null)?.data,
    );
    if (!parsed.success)
      throw new AccountUnreachableError(`${path}: unreadable answer`);
    return parsed.data;
  }

  return {
    exchange: (ticket) =>
      call("exchange", { ticket }, accountUser, {
        400: "ticket",
        // 密钥不对也是 401；`user` 上的 401 会当成问不到，服务端日志里看得出来。
        401: "ticket",
        403: "disabled",
        404: "ticket",
        409: "ticket",
        410: "ticket",
      }),
    user: async (accountId) => {
      const user = await call("user", { userId: accountId }, accountUser, {
        404: "missing",
      });
      // 答的不是问的那个人，就当没答。
      if (user.id !== accountId)
        throw new AccountUnreachableError("user: answered somebody else");
      return user;
    },
    entitlement: (accountId) =>
      call("entitlement", { userId: accountId }, entitlement, {
        403: "disabled",
        404: "missing",
      }),
  };
}
