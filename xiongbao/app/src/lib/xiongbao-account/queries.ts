import {
  mutationOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { client } from "@/lib/client";

/** 我的账户绑没绑熊宝账号。 */
export type AccountLink = {
  account: {
    userName: string;
    disabled: boolean;
    /** 这个熊宝账号注销了，也过了恢复期限，可以改绑新的。 */
    closed: boolean;
  } | null;
  /** 这个工作区本来就是用熊宝账号登录时建的，没有要绑的。 */
  native: boolean;
  /** 开始绑定前要不要再输一次密码。 */
  password: boolean;
  /** 组织要求只用单点登录：不能绑，绑好的也暂时不能用来登录。 */
  ssoRequired: boolean;
  /** 已经从熊宝账号那边回来、等我确认的。 */
  pending: { id: string; userName: string } | null;
};

/** 现在能不能绑：还没绑，或者绑着的已经注销。 */
export const canLink = (link: AccountLink) =>
  !link.native && !link.ssoRequired && (!link.account || link.account.closed);

const linkKey = ["xiongbao-account", "link"] as const;
const PATH = "/api/xiongbao-account/link";
const START_FALLBACK = "没能开始绑定，请再试一次。";

export function accountLinkQueryOptions() {
  return queryOptions({
    queryKey: linkKey,
    queryFn: () =>
      client<AccountLink>(PATH, "link", {
        fallback: "读不到熊宝账号的绑定情况",
      }),
  });
}

/** 答浏览器接下来要去的地址，由调用方跳过去。 */
export function startAccountLinkMutationOptions() {
  return mutationOptions({
    mutationFn: async (password: string | undefined): Promise<string> => {
      const next = await client<string>(`${PATH}/start`, "next", {
        method: "POST",
        body: { password },
        fallback: START_FALLBACK,
      });
      // 只跟着本站自己的接口走。
      if (!next?.startsWith("/api/xiongbao-account/"))
        throw new Error(START_FALLBACK);
      return next;
    },
  });
}

/** 确认绑上页面上写着的那个账号，或放下这一次。不管成不成都重读，页面画的是服务端说的。 */
export function settleAccountLinkMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (confirmed: string | null) => {
      await client(`${PATH}/${confirmed ? "confirm" : "cancel"}`, {
        method: "POST",
        body: confirmed ? { account: confirmed } : {},
        fallback: "没有办成，请再试一次。",
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: linkKey }),
  });
}
