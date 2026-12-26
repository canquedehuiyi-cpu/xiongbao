import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { authKeys } from "@/lib/auth/queries";
import { CONSENT_DUE, RequestError } from "@/lib/client";

/**
 * 页面开着的时候协议换了版本：服务器从那时起拒绝这个人的写入和对话（`server/src/legal/gate.ts`），页面却还
 * 记着他同意过。第一次被这样拒绝就重新读一次「我是谁」，再过一遍 `_authed` 的守卫，由它带去同意页。
 */
let goAndAsk: (() => Promise<void>) | undefined;
let going: Promise<void> | undefined;

function askForConsent(): void {
  if (!goAndAsk || going) return;
  going = goAndAsk().finally(() => {
    going = undefined;
  });
}

/** 任何读写失败都问一句：是不是因为没同意。 */
export function askConsentIfRefused(error: unknown): void {
  if (error instanceof RequestError && error.consentDue) askForConsent();
}

/** 一轮对话的 `RUN_ERROR` 也一样。 */
export function askConsentIfRunRefused(event: unknown): void {
  if ((event as { code?: unknown } | undefined)?.code === CONSENT_DUE)
    askForConsent();
}

/** 登录后的每一页都挂着。 */
export function ConsentWatch() {
  const queryClient = useQueryClient();
  const router = useRouter();
  useEffect(() => {
    const go = async () => {
      await queryClient.invalidateQueries({
        queryKey: authKeys.currentUser(),
        refetchType: "all",
      });
      await router.invalidate();
    };
    goAndAsk = go;
    return () => {
      if (goAndAsk === go) goAndAsk = undefined;
    };
  }, [queryClient, router]);
  return null;
}
