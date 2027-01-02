import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PageShell } from "@/components/layout/page-shell";
import { CloseAccountDialog } from "@/components/legal/close-account-dialog";
import {
  LegalConsentCheckbox,
  useConsentTick,
} from "@/components/legal/legal-links";
import { Button } from "@/components/ui/button";
import { signOutMutationOptions } from "@/lib/auth/mutations";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { safeReturnPath } from "@/lib/auth/return-to";
import { onSessionEvent } from "@/lib/auth/session-watch";
import { RequestError } from "@/lib/client";
import {
  cancelAllPendingPairCodes,
  currentPairingSession,
  isPairingSessionCurrent,
  isSessionChangedError,
  type PairingSession,
  readPendingPairCodes,
} from "@/lib/devices/mutations";
import { acceptLegalMutationOptions } from "@/lib/legal/mutations";
import {
  consentHistoryQueryOptions,
  legalSummaryQueryOptions,
} from "@/lib/legal/queries";
import { searchTextEntry } from "@/lib/search-text";
import { queryClient } from "@/query-client";

/**
 * 新公布或更新过的《用户协议》和《隐私政策》：登录后先到这里，同意了才进应用（`_authed.tsx` 的守卫）。
 * 不同意的人可以退出登录，也可以在这里注销账号；若账号下仍有未使用的待配对码，也可先主动取消。
 */
export const Route = createFileRoute("/_authed/legal-consent")({
  validateSearch: (search: Record<string, unknown>): { redirect?: string } => {
    const back = safeReturnPath(
      searchTextEntry("redirect", search.redirect).redirect,
    );
    return back ? { redirect: back } : {};
  },
  beforeLoad: async ({ context, search }) => {
    // Asked now: a page that has been open since before the texts were published still remembers "not due".
    const user = await context.queryClient.fetchQuery({
      ...currentUserQueryOptions(),
      staleTime: 0,
    });
    // Agreed meanwhile, on the phone for one: back to the page that sent this person here.
    if (user?.legalConsentDue) return;
    if (search.redirect) throw redirect({ href: search.redirect });
    throw redirect({ to: "/" });
  },
  component: LegalConsentPage,
});

function LegalConsentPage() {
  const back = safeReturnPath(Route.useSearch().redirect);
  const navigate = useNavigate();
  const legal = useQuery(legalSummaryQueryOptions());
  // 只为说明为什么又问一次。读不到也不妨碍同意，所以它出错不写在页面上。
  const history = useQuery(consentHistoryQueryOptions());
  const again = history.data?.published ? history.data.because : null;
  const accept = useMutation(acceptLegalMutationOptions(queryClient));
  const signOut = useMutation(signOutMutationOptions(queryClient));
  const [closing, setClosing] = useState(false);
  const revision = legal.data?.published ? legal.data.revision : undefined;
  const tick = useConsentTick(revision);
  // The line over the box already says that the texts changed; the refusal that found out says it again.
  const failure =
    signOut.error ?? legal.error ?? (tick.outdated ? null : accept.error);

  return (
    <main className="min-h-dvh bg-background">
      <PageShell
        description="继续使用前，请先阅读《用户协议》和《隐私政策》。"
        title="请确认协议和隐私政策"
      >
        <div className="flex flex-col gap-4">
          {legal.data?.published ? (
            <p className="text-muted-foreground text-sm">
              由{legal.data.operator.name}公布，版本 {legal.data.version}，
              {legal.data.effectiveDate} 起生效。
            </p>
          ) : null}
          {again ? <p className="text-sm">{again}</p> : null}
          <LegalConsentCheckbox
            tick={{
              ...tick,
              setAgreed: (next) => {
                accept.reset();
                tick.setAgreed(next);
              },
            }}
          />
          {failure ? (
            <p className="text-destructive text-sm" role="alert">
              {failure.message}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={!tick.agreed || accept.isPending}
              onClick={() => {
                if (revision === undefined) return;
                accept.mutate(revision, {
                  onSuccess: () =>
                    back ? navigate({ href: back }) : navigate({ to: "/" }),
                  onError: () => tick.setAgreed(false),
                });
              }}
              size="lg"
            >
              {accept.isPending ? "请稍候…" : "同意并继续"}
            </Button>
            <Button
              disabled={signOut.isPending}
              onClick={() =>
                signOut.mutate(undefined, {
                  onSuccess: () => navigate({ to: "/sign" }),
                })
              }
              size="lg"
              variant="outline"
            >
              退出登录
            </Button>
            <Button onClick={() => setClosing(true)} size="lg" variant="ghost">
              不同意，注销账号
            </Button>
          </div>
          <PendingPairCodesStopLoss />
        </div>
        <CloseAccountDialog onOpenChange={setClosing} open={closing} />
      </PageShell>
    </main>
  );
}

/**
 * 同意页独站时无法进入「我的设备」；只在本账号确实还有未使用的待配对码时出现，
 * 读不到或旧服务不支持时保持安静，不阻挡同意，也不自动取消或展示任何配对码。
 */
function PendingPairCodesStopLoss() {
  const [pending, setPending] = useState<{
    status: "idle" | "loading" | "ready" | "error";
    count: number;
    latestExpiresAt: string | null;
    error: string | null;
    session: PairingSession | null;
  }>({
    status: "idle",
    count: 0,
    latestExpiresAt: null,
    error: null,
    session: null,
  });
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const reqIdRef = useRef(0);
  const inFlightRef = useRef(false);

  const clearPending = useCallback((keepError = false) => {
    abortRef.current?.abort();
    reqIdRef.current += 1;
    setPending({
      status: "idle",
      count: 0,
      latestExpiresAt: null,
      error: null,
      session: null,
    });
    setConfirming(false);
    setNotice(null);
    if (!keepError) setCancelError(null);
  }, []);

  const handleConflict = useCallback(
    (possibleCode: boolean) => {
      clearPending(true);
      if (possibleCode) {
        setConflict(true);
        setCancelError(
          "登录账号可能已切换，已暂停取消待配对码。请刷新页面确认账号后再试。原有待配对码在过期前可能仍然有效，请勿分享。",
        );
      }
    },
    [clearPending],
  );

  useEffect(
    () =>
      onSessionEvent(() => {
        clearPending(inFlightRef.current);
      }),
    [clearPending],
  );

  const refresh = useCallback(
    async (quiet = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqId = reqIdRef.current + 1;
      reqIdRef.current = reqId;
      const session = currentPairingSession();
      if (!quiet) {
        setPending((previous) =>
          previous.session && isPairingSessionCurrent(previous.session)
            ? { ...previous, status: "loading", error: null }
            : previous,
        );
      }
      try {
        const result = await readPendingPairCodes(controller.signal, session);
        if (controller.signal.aborted || reqId !== reqIdRef.current) {
          return { kind: "aborted" as const };
        }
        if (!isPairingSessionCurrent(session)) {
          handleConflict(false);
          return { kind: "conflict" as const };
        }
        if (result === null) {
          clearPending();
          return { kind: "unsupported" as const };
        }
        if (result.count === 0) setConfirming(false);
        setPending({
          status: "ready",
          count: result.count,
          latestExpiresAt: result.latestExpiresAt,
          error: null,
          session,
        });
        return { kind: "ready" as const, data: result };
      } catch (err) {
        if (controller.signal.aborted || reqId !== reqIdRef.current) {
          return { kind: "aborted" as const };
        }
        if (isSessionChangedError(err) || !isPairingSessionCurrent(session)) {
          handleConflict(false);
          return { kind: "conflict" as const };
        }
        const message =
          err instanceof Error
            ? err.message
            : "暂时无法确认是否还有未使用的待配对码。";
        if (!quiet) {
          setPending((previous) =>
            previous.session &&
            isPairingSessionCurrent(previous.session) &&
            previous.count > 0
              ? { ...previous, status: "error", error: message }
              : previous,
          );
        }
        return { kind: "error" as const, message };
      }
    },
    [clearPending, handleConflict],
  );

  useEffect(() => {
    let cancelled = false;
    // Defer one microtask so sibling SessionWatch finishes populating pageUserId on initial mount.
    queueMicrotask(() => {
      if (!cancelled) void refresh(true);
    });
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
  }, [refresh]);

  const confirmCancel = async () => {
    if (inFlightRef.current) return;
    const session = pending.session ?? currentPairingSession();
    if (!isPairingSessionCurrent(session)) {
      handleConflict(pending.count > 0);
      return;
    }
    abortRef.current?.abort();
    inFlightRef.current = true;
    setCancelling(true);
    setCancelError(null);
    setNotice(null);
    try {
      const { cancelled } = await cancelAllPendingPairCodes(session);
      if (!isPairingSessionCurrent(session)) {
        handleConflict(true);
        return;
      }
      const baseNotice =
        cancelled > 0
          ? `已取消 ${cancelled} 个未使用的待配对码。`
          : "目前没有需要取消的未使用配对码（可能已过期、已使用或已在其他窗口取消）。";
      setConfirming(false);
      const checked = await refresh(true);
      if (checked.kind === "ready") {
        setNotice(
          checked.data.count > 0
            ? `${baseNotice} 之后又有 ${checked.data.count} 个新的未使用配对码生成，如需取消请再次确认。`
            : baseNotice,
        );
      } else if (checked.kind === "error") {
        setNotice(
          `${baseNotice} 重新核对当前数量失败，请稍后手动点「重新核对」。`,
        );
      } else if (checked.kind !== "conflict") {
        setNotice(baseNotice);
      }
    } catch (err) {
      if (isSessionChangedError(err) || !isPairingSessionCurrent(session)) {
        handleConflict(true);
        return;
      }
      if (err instanceof RequestError && err.status === 401) {
        setConfirming(false);
      }
      setCancelError(
        err instanceof Error
          ? err.message
          : "未能确认取消全部待配对码，原有配对码在过期前可能仍然有效。请检查网络后手动重试。",
      );
    } finally {
      inFlightRef.current = false;
      setCancelling(false);
    }
  };

  const expiryLabel = useMemo(() => {
    if (!pending.latestExpiresAt) return null;
    const ms = Date.parse(pending.latestExpiresAt);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
    });
  }, [pending.latestExpiresAt]);

  const showCard =
    !conflict &&
    pending.session !== null &&
    isPairingSessionCurrent(pending.session) &&
    pending.count > 0;

  if (!showCard && !notice && !cancelError) return null;

  return (
    <div className="grid gap-3 rounded-lg border border-border bg-card p-4 text-sm">
      {showCard ? (
        <>
          <div className="space-y-1">
            <p className="font-medium">
              你有 {pending.count} 个仍有效的未使用配对码
              {expiryLabel ? `（最晚 ${expiryLabel} 过期）` : ""}
            </p>
            <p className="text-muted-foreground">
              暂不同意新协议也可以先取消这些未使用的配对码，出于安全考虑这里不会显示原配对码。
            </p>
          </div>
          {confirming ? (
            <div className="grid gap-2 rounded-md border border-border/80 bg-muted/40 p-3">
              <p>
                将取消当前账号下所有未使用的待配对码（包括其他窗口刚生成的），使其立即失效。已绑定的电脑和已使用过的配对码不受影响。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  disabled={cancelling}
                  onClick={() => void confirmCancel()}
                  size="sm"
                  variant="destructive"
                >
                  {cancelling ? "正在取消…" : "确认取消全部待配对码"}
                </Button>
                <Button
                  disabled={cancelling}
                  onClick={() => {
                    setConfirming(false);
                    setCancelError(null);
                  }}
                  size="sm"
                  variant="outline"
                >
                  暂不取消
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={cancelling}
                onClick={() => {
                  setCancelError(null);
                  setNotice(null);
                  setConfirming(true);
                }}
                size="sm"
                variant="outline"
              >
                取消全部待配对码
              </Button>
              <Button
                disabled={pending.status === "loading" || cancelling}
                onClick={() => {
                  setCancelError(null);
                  void refresh(false);
                }}
                size="sm"
                variant="ghost"
              >
                {pending.status === "loading" ? "正在核对…" : "重新核对"}
              </Button>
            </div>
          )}
          {pending.status === "error" && pending.error ? (
            <p className="text-muted-foreground text-xs" role="status">
              {pending.error}
            </p>
          ) : null}
        </>
      ) : null}
      {notice ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-muted-foreground" role="status">
            {notice}
          </p>
          {!showCard && !conflict && notice.includes("重新核对当前数量失败") ? (
            <Button
              disabled={pending.status === "loading" || cancelling}
              onClick={() => {
                setCancelError(null);
                void refresh(false);
              }}
              size="sm"
              variant="outline"
            >
              {pending.status === "loading" ? "正在核对…" : "重新核对"}
            </Button>
          ) : null}
        </div>
      ) : null}
      {cancelError ? (
        <p className="text-destructive" role="alert">
          {cancelError}
        </p>
      ) : null}
    </div>
  );
}
