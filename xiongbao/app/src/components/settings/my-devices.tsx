import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  peekReturnPoint,
  takeReturnPoint,
} from "@/components/channels/composer/draft";
import { RemoveDevice } from "@/components/devices/remove-device";
import { PageSection } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { onSessionEvent } from "@/lib/auth/session-watch";
import { productName } from "@/lib/brand";
import { RequestError } from "@/lib/client";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { deviceAbilities } from "@/lib/devices/abilities";
import { deviceCalled, deviceFacts, noneChosen } from "@/lib/devices/facts";
import {
  cancelAllPendingPairCodes,
  cancelPairCode,
  chooseDeviceMutationOptions,
  currentPairingSession,
  type IssuedPairing,
  isPairingSessionCurrent,
  isSessionChangedError,
  mayHaveIssuedPairCode,
  mintPairCodeMutationOptions,
  type PairingSession,
  type PairStatus,
  readPairStatus,
  readPendingPairCodes,
  reviewDeviceActionMutationOptions,
  setDeviceAppTrustMutationOptions,
} from "@/lib/devices/mutations";
import {
  type DeviceActionReview,
  deviceActionsQueryOptions,
  deviceKeys,
  devicesQueryOptions,
  type RegisteredDevice,
} from "@/lib/devices/queries";
import { useDeviceSeats } from "@/lib/devices/seats";
import {
  askToConnectThisComputer,
  pairedHere,
  useThisComputer,
} from "@/lib/devices/this-computer";
import { relativeTime } from "@/lib/relative-time";

const noDevices: readonly RegisteredDevice[] = [];

/** How a runner is told where to dial, in the form the person can paste. */
function runnerCommand(server: string, code: string): string {
  return `bun runner/src/index.ts --server ${server} --pair ${code}`;
}

/**
 * 我的设备（2026-12-26 改版）：先说哪台电脑连着、员工能用它做什么、还缺什么；配对别的电脑排在后面，只有一台
 * 都没有时才是主要的一步。连接方式、源码命令、核查记录收在「技术细节」里。结果不明和「只读免审」这两样风险一直
 * 写在外面，不收起来。
 *
 * 在设备端自己的窗口里打开这一页时，这台电脑的连接由设备端来问（`lib/devices/this-computer.ts`），不用抄配对码。
 */
export function MyDevices() {
  const queryClient = useQueryClient();
  const employeesRunOn = useQuery(deploymentCapabilitiesQueryOptions()).data
    ?.employeesRunOn;
  const mint = useMutation(mintPairCodeMutationOptions());
  const mintResetRef = useRef(mint.reset);
  mintResetRef.current = mint.reset;

  /*
   * The code lives in component state and nowhere else.
   *
   * It is a credential that admits a machine, and it is good for one pairing; caching it would let it
   * outlive the screen it was minted on and be served again by a cache hit. Leaving this screen, or
   * reloading it, drops the local view. Explicit cancellation invalidates unused codes on the server.
   */
  const [pairing, setPairing] = useState<IssuedPairing | null>(null);
  const [pairingConflict, setPairingConflict] = useState<
    null | "no-code" | "possible-code"
  >(null);
  const [pending, setPending] = useState<{
    status: "idle" | "loading" | "unsupported" | "ready" | "error";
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
  const [confirmingCancelAll, setConfirmingCancelAll] = useState(false);
  const [cancellingPending, setCancellingPending] = useState(false);
  const [pendingCancelError, setPendingCancelError] = useState<string | null>(
    null,
  );
  const [pendingCancelNotice, setPendingCancelNotice] = useState<string | null>(
    null,
  );
  const codeMayExistRef = useRef(false);
  const mintInFlightRef = useRef(false);
  const cancelPendingInFlightRef = useRef(false);
  const pendingRequestIdRef = useRef(0);
  const pendingAbortRef = useRef<AbortController | null>(null);
  const pairingRef = useRef<IssuedPairing | null>(null);
  pairingRef.current = pairing;
  const resetPendingState = useCallback((keepError = false) => {
    pendingAbortRef.current?.abort();
    pendingRequestIdRef.current += 1;
    setPending({
      status: "idle",
      count: 0,
      latestExpiresAt: null,
      error: null,
      session: null,
    });
    setConfirmingCancelAll(false);
    setPendingCancelNotice(null);
    if (!keepError) setPendingCancelError(null);
  }, []);
  const clearPairingSession = useCallback(() => {
    setPairing(null);
    resetPendingState();
    mintResetRef.current();
  }, [resetPendingState]);
  const handleSessionEvent = useCallback(() => {
    setPairing(null);
    resetPendingState(cancelPendingInFlightRef.current);
    // Keep an in-flight mint observer alive so its post-POST conflict handler can report whether a code may exist.
    if (!mintInFlightRef.current) mintResetRef.current();
  }, [resetPendingState]);
  // A 409 can reach us just as the follow-up session read loses the network.
  // Hide any credential immediately and explain accurately whether a code may already exist.
  const handlePairingConflict = useCallback(
    (possibleCode: boolean) => {
      const hasPossible =
        possibleCode || pairingRef.current !== null || codeMayExistRef.current;
      clearPairingSession();
      setPairingConflict(hasPossible ? "possible-code" : "no-code");
    },
    [clearPairingSession],
  );
  const handlePairingInvalidated = useCallback(() => {
    handlePairingConflict(true);
  }, [handlePairingConflict]);
  useEffect(() => onSessionEvent(handleSessionEvent), [handleSessionEvent]);
  const refreshPending = useCallback(async () => {
    pendingAbortRef.current?.abort();
    const controller = new AbortController();
    pendingAbortRef.current = controller;
    const requestId = pendingRequestIdRef.current + 1;
    pendingRequestIdRef.current = requestId;
    const session = currentPairingSession();
    setPending((previous) =>
      previous.session && isPairingSessionCurrent(previous.session)
        ? { ...previous, status: "loading", error: null }
        : {
            status: "loading",
            count: 0,
            latestExpiresAt: null,
            error: null,
            session,
          },
    );
    try {
      const result = await readPendingPairCodes(controller.signal, session);
      if (
        controller.signal.aborted ||
        requestId !== pendingRequestIdRef.current
      )
        return { kind: "aborted" as const };
      if (!isPairingSessionCurrent(session)) {
        handlePairingConflict(false);
        return { kind: "conflict" as const };
      }
      if (result === null) {
        setConfirmingCancelAll(false);
        setPending({
          status: "unsupported",
          count: 0,
          latestExpiresAt: null,
          error: null,
          session,
        });
        return { kind: "unsupported" as const };
      }
      if (result.count === 0) setConfirmingCancelAll(false);
      setPending({
        status: "ready",
        count: result.count,
        latestExpiresAt: result.latestExpiresAt,
        error: null,
        session,
      });
      return { kind: "ready" as const, data: result };
    } catch (err) {
      if (
        controller.signal.aborted ||
        requestId !== pendingRequestIdRef.current
      )
        return { kind: "aborted" as const };
      if (isSessionChangedError(err) || !isPairingSessionCurrent(session)) {
        handlePairingConflict(false);
        return { kind: "conflict" as const };
      }
      const message =
        err instanceof Error
          ? err.message
          : "暂时无法确认是否还有未使用的待配对码。";
      setPending((previous) =>
        previous.session &&
        isPairingSessionCurrent(previous.session) &&
        previous.count > 0
          ? { ...previous, status: "error", error: message }
          : {
              status: "error",
              count: 0,
              latestExpiresAt: null,
              error: message,
              session,
            },
      );
      return { kind: "error" as const, message };
    }
  }, [handlePairingConflict]);
  useEffect(() => {
    if (pairing || pairingConflict !== null) return;
    void refreshPending();
    return () => {
      pendingAbortRef.current?.abort();
    };
  }, [pairing, pairingConflict, refreshPending]);
  const confirmCancelPending = async () => {
    if (cancelPendingInFlightRef.current || mintInFlightRef.current) return;
    const session = pending.session ?? currentPairingSession();
    if (!isPairingSessionCurrent(session)) {
      handlePairingConflict(pending.count > 0);
      return;
    }
    pendingAbortRef.current?.abort();
    cancelPendingInFlightRef.current = true;
    setCancellingPending(true);
    setPendingCancelError(null);
    setPendingCancelNotice(null);
    try {
      const { cancelled } = await cancelAllPendingPairCodes(session);
      if (!isPairingSessionCurrent(session)) {
        handlePairingConflict(true);
        return;
      }
      const baseNotice =
        cancelled > 0
          ? `已取消 ${cancelled} 个未使用的待配对码。`
          : "目前没有需要取消的未使用配对码（可能已过期、已使用或已在其他窗口取消）。";
      setConfirmingCancelAll(false);
      void queryClient.invalidateQueries({ queryKey: deviceKeys.list() });
      const checked = await refreshPending();
      if (checked.kind === "ready") {
        if (checked.data.count === 0) {
          codeMayExistRef.current = false;
          setPendingCancelNotice(baseNotice);
        } else {
          setPendingCancelNotice(
            `${baseNotice} 之后又有 ${checked.data.count} 个新的未使用配对码生成，如需取消请再次确认。`,
          );
        }
      } else if (checked.kind === "error") {
        setPendingCancelNotice(
          `${baseNotice} 重新核对当前数量失败，请稍后手动点「重新核对」。`,
        );
      } else if (checked.kind !== "conflict") {
        setPendingCancelNotice(baseNotice);
      }
    } catch (err) {
      if (isSessionChangedError(err) || !isPairingSessionCurrent(session)) {
        handlePairingConflict(true);
        return;
      }
      if (err instanceof RequestError && err.status === 401) {
        setConfirmingCancelAll(false);
      }
      setPendingCancelError(
        err instanceof Error
          ? err.message
          : "未能确认取消全部待配对码，原有配对码在过期前可能仍然有效。请检查网络后手动重试。",
      );
    } finally {
      cancelPendingInFlightRef.current = false;
      setCancellingPending(false);
    }
  };
  /** 这个页面开在设备端里时，眼前这台电脑；普通浏览器里没有。 */
  const here = useThisComputer();
  const [asked, setAsked] = useState(false);
  const devices = useQuery({
    ...devicesQueryOptions(),
    // 有人正看着配对码、或正在设备端里点连接，问得勤一些。
    ...(pairing || asked ? { refetchInterval: 3_000 } : {}),
  });
  const devicesReady = devices.data !== undefined;
  const list = devices.data ?? noDevices;
  const own = pairedHere(here, list);
  /** 眼前这台还没连接：主要的一步是连它，不是抄配对码。列表读到以后才说，免得闪一下。 */
  const connectHere = here !== null && devicesReady && !own;
  /** 套餐的台数连满或额度未明时，不提前放行发码。 */
  const seats = useDeviceSeats(devicesReady ? list.length : 0);
  const full = seats.state === "full" ? seats.limit : null;
  const quotaUnknown =
    devicesReady && list.length > 0 && seats.state === "unknown";
  const startPairing = () => {
    if (
      !devicesReady ||
      devices.isError ||
      seats.state !== "open" ||
      mint.isPending ||
      cancelPendingInFlightRef.current
    )
      return;
    setConfirmingCancelAll(false);
    setPendingCancelError(null);
    setPendingCancelNotice(null);
    mintInFlightRef.current = true;
    mint.mutate(undefined, {
      onSuccess: (minted) => {
        mintInFlightRef.current = false;
        if (!isPairingSessionCurrent(minted.session)) {
          handlePairingConflict(true);
          return;
        }
        codeMayExistRef.current = true;
        mintResetRef.current();
        setPairing(minted);
      },
      onError: (err) => {
        mintInFlightRef.current = false;
        const possibleCode = mayHaveIssuedPairCode(err);
        if (possibleCode) codeMayExistRef.current = true;
        if (isSessionChangedError(err)) {
          handlePairingConflict(possibleCode);
          return;
        }
        if (possibleCode) void refreshPending();
      },
    });
  };

  /** 有电脑，还没有选员工用哪一台：服务器不替人选，先说清楚，再给按钮。 */
  const unsaid = noneChosen(list);
  const error =
    devices.error ??
    (mint.error && !isSessionChangedError(mint.error) ? mint.error : null);
  const none = devicesReady && list.length === 0;
  const pendingExpiryLabel = useMemo(() => {
    if (!pending.latestExpiresAt) return null;
    const ms = Date.parse(pending.latestExpiresAt);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
    });
  }, [pending.latestExpiresAt]);
  const showPendingCard =
    !pairing &&
    pending.session !== null &&
    isPairingSessionCurrent(pending.session) &&
    pending.count > 0;
  const showPendingReadError =
    !pairing &&
    !showPendingCard &&
    !devices.isError &&
    pending.status === "error" &&
    pending.error !== null;

  if (pairingConflict !== null) {
    return (
      <PageSection id="my-devices" title="我的设备">
        <div className="mt-4 grid justify-items-start gap-3 text-sm">
          <p role="alert">
            {pairingConflict === "possible-code"
              ? "登录账号可能已切换，配对已暂停。请刷新页面，确认账号后再连接。之前生成的配对码在过期前可能仍然有效，请勿分享。"
              : "登录账号可能已切换，配对已暂停。本次未生成配对码，请刷新页面确认账号后再连接。"}
          </p>
          <Button size="sm" onClick={() => window.location.reload()}>
            刷新页面
          </Button>
        </div>
      </PageSection>
    );
  }

  return (
    <PageSection
      description={
        employeesRunOn === "device"
          ? "员工在你连接的电脑上干活。电脑关机或断网时，要用到它的事会等它回来。"
          : "聊天不需要连接电脑。任务要用到你电脑上的窗口、文件夹或应用时，再连接。"
      }
      id="my-devices"
      title="我的设备"
    >
      <div className="mt-4 flex flex-col gap-3">
        {connectHere ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4 text-sm">
            <div className="min-w-0 flex-1 basis-60">
              <p className="font-medium">这台电脑还没有连接</p>
              <p className="mt-0.5 text-muted-foreground">
                {full
                  ? "先移除下面一台不再用的电脑，再连接这一台。"
                  : quotaUnknown
                    ? "暂时读不到套餐设备额度，确认后再连接。"
                    : "点「连接」后会弹出一个小窗口，写着连接以后员工能做什么，在那里确认就行，不用填配对码。"}
              </p>
            </div>
            {seats.state === "open" ? (
              <Button
                onClick={() => {
                  setAsked(true);
                  askToConnectThisComputer(() => setAsked(false));
                }}
                size="sm"
              >
                连接这台电脑
              </Button>
            ) : null}
          </div>
        ) : null}
        {unsaid ? (
          <p
            className="rounded-lg border border-border bg-card p-4 text-sm"
            role="status"
          >
            还没有选员工用哪一台电脑。选好以前，要用到电脑的事会先停下来问你。
            {list.some((device) => device.online)
              ? "请在要用的那台上点「用这台」。"
              : "打开要用的那台上的设备端，连上后在这里点「用这台」。"}
          </p>
        ) : null}
        {list.map((device) => (
          <DeviceCard
            device={device}
            employeesRunOn={employeesRunOn}
            facts={deviceFacts(device, list)}
            here={device === own}
            key={device.id}
            onReconnect={() => {
              setAsked(true);
              askToConnectThisComputer(() => setAsked(false));
            }}
            several={list.length > 1}
            unsaid={unsaid}
          />
        ))}
        {none && !connectHere && !pairing ? (
          <p className="text-muted-foreground text-sm">
            {employeesRunOn === "device"
              ? "还没有连接电脑。可以先聊天，要员工动手做事时再连接一台。"
              : "还没有连接电脑，不影响聊天。"}
          </p>
        ) : null}

        {showPendingCard ? (
          <div className="grid gap-3 rounded-lg border border-border bg-card p-4 text-sm">
            <div className="space-y-1">
              <p className="font-medium">
                你有 {pending.count} 个仍有效的未使用配对码
                {pendingExpiryLabel
                  ? `（最晚 ${pendingExpiryLabel} 过期）`
                  : ""}
              </p>
              <p className="text-muted-foreground">
                出于安全考虑，刷新页面后不再显示原配对码。如果你不再需要，可以主动取消当前账号下所有未使用的配对码。
              </p>
            </div>
            {confirmingCancelAll ? (
              <div className="grid gap-2 rounded-md border border-border/80 bg-muted/40 p-3">
                <p>
                  将取消当前账号下所有未使用的待配对码（包括其他窗口刚生成的），使其立即失效。已绑定的电脑和已使用过的配对码不受影响。
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    disabled={cancellingPending}
                    onClick={() => void confirmCancelPending()}
                    size="sm"
                    variant="destructive"
                  >
                    {cancellingPending ? "正在取消…" : "确认取消全部待配对码"}
                  </Button>
                  <Button
                    disabled={cancellingPending}
                    onClick={() => {
                      setConfirmingCancelAll(false);
                      setPendingCancelError(null);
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
                  disabled={cancellingPending || mint.isPending}
                  onClick={() => {
                    setPendingCancelError(null);
                    setPendingCancelNotice(null);
                    setConfirmingCancelAll(true);
                  }}
                  size="sm"
                  variant="outline"
                >
                  取消全部待配对码
                </Button>
                <Button
                  disabled={pending.status === "loading" || cancellingPending}
                  onClick={() => {
                    setPendingCancelError(null);
                    void refreshPending();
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
            {pendingCancelError ? (
              <p className="text-destructive" role="alert">
                {pendingCancelError}
              </p>
            ) : null}
          </div>
        ) : null}

        {pendingCancelNotice && !pairing ? (
          <p className="text-muted-foreground text-sm" role="status">
            {pendingCancelNotice}
          </p>
        ) : null}

        {showPendingReadError ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <p className="text-muted-foreground" role="status">
              {pending.error}
            </p>
            <Button
              disabled={cancellingPending}
              onClick={() => void refreshPending()}
              size="sm"
              variant="outline"
            >
              重新核对
            </Button>
          </div>
        ) : null}

        {!showPendingCard && pendingCancelError && !pairing ? (
          <p className="text-destructive text-sm" role="alert">
            {pendingCancelError}
          </p>
        ) : null}

        {pairing ? (
          <PairingCard
            list={list}
            onClose={(outcome) => {
              if (outcome === "confirmed-gone") codeMayExistRef.current = false;
              setPairing(null);
              void queryClient.invalidateQueries({
                queryKey: deviceKeys.list(),
              });
            }}
            onSessionInvalidated={handlePairingInvalidated}
            pairing={pairing}
          />
        ) : full ? (
          <p className="text-muted-foreground text-sm">
            你的套餐最多连接 {full}{" "}
            台电脑，不在线的也算。要连接别的，先移除上面一台不再用的。
          </p>
        ) : quotaUnknown ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <p
              className={
                seats.error ? "text-destructive" : "text-muted-foreground"
              }
              role={seats.error ? "alert" : "status"}
            >
              {seats.error
                ? "暂时读不到套餐设备额度，先不生成配对码。请稍后重试。"
                : "正在确认可用设备额度…"}
            </p>
            {seats.error ? (
              <Button
                onClick={() => void seats.refetch()}
                size="sm"
                variant="outline"
              >
                重试读取额度
              </Button>
            ) : null}
          </div>
        ) : !devicesReady || devices.isError ? (
          devices.isError ? null : (
            <div className="flex flex-wrap items-center gap-3">
              <Button disabled size="sm" variant="outline">
                正在读取设备…
              </Button>
            </div>
          )
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              disabled={mint.isPending || cancellingPending}
              onClick={startPairing}
              size="sm"
              variant={none && !connectHere && !pairing ? "default" : "outline"}
            >
              {mint.isPending
                ? "正在生成配对码…"
                : list.length > 0 || connectHere
                  ? "配对另一台电脑"
                  : "配对一台电脑"}
            </Button>
          </div>
        )}

        {error ? (
          <p className="text-destructive text-sm" role="alert">
            {error.message}
          </p>
        ) : null}
        {devices.isError ? (
          <Button
            className="self-start"
            disabled={devices.isFetching}
            onClick={() => {
              void devices.refetch();
              void refreshPending();
            }}
            size="sm"
            variant="outline"
          >
            {devices.isFetching ? "正在读取设备…" : "重新读取设备"}
          </Button>
        ) : null}
      </div>
    </PageSection>
  );
}

/** 一台配对过的电脑：连没连着、员工能用它做什么、还缺什么，要人处理的风险，移除，最后是收起来的技术细节。 */
function DeviceCard({
  device,
  employeesRunOn,
  facts,
  here,
  onReconnect,
  several,
  unsaid,
}: {
  device: RegisteredDevice;
  employeesRunOn: "cloud" | "device" | undefined;
  /** 连没连着，和认出是哪一台用的几样（`lib/devices/facts.ts`）。 */
  facts: readonly string[];
  /** 就是眼前这台：这个页面开在它的设备端里。 */
  here: boolean;
  /** 请设备端再连一次眼前这台。 */
  onReconnect: () => void;
  /** 不止一台，才用得着说员工用的是哪一台。 */
  several: boolean;
  /** 还没有选员工用哪一台：没有「改」可说。 */
  unsaid: boolean;
}) {
  const choose = useMutation(chooseDeviceMutationOptions(useQueryClient()));
  const [removing, setRemoving] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const { can, missing } = deviceAbilities(device, employeesRunOn);
  const [presence, ...others] = facts;
  return (
    <div
      className="grid gap-3 rounded-lg border border-border bg-card p-4 text-sm"
      data-device={device.id}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 font-medium">
            <span
              aria-hidden
              className={
                device.online
                  ? "size-2 shrink-0 rounded-full bg-emerald-500"
                  : "size-2 shrink-0 rounded-full bg-muted-foreground/40"
              }
            />
            <span className="min-w-0 break-words">{device.name}</span>
          </h3>
          <p className="mt-0.5 flex flex-wrap gap-x-1 text-muted-foreground">
            <span>{presence}</span>
            {here ? <span>· 就是这台电脑</span> : null}
            {several && device.inUse ? <span>· 员工用的是这台</span> : null}
            {others.map((fact) => (
              <span key={fact}>· {fact}</span>
            ))}
            {device.queued ? <span>· {device.queued} 项等待执行</span> : null}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {device.online && device.inUse === false ? (
            <Button
              aria-label={`让员工${unsaid ? "" : "改"}用 ${device.name}`}
              disabled={choose.isPending}
              onClick={() => choose.mutate(device.id)}
              size="sm"
              variant={unsaid ? "default" : "outline"}
            >
              {unsaid ? "用这台" : "改用这台"}
            </Button>
          ) : null}
          <Button
            aria-label={`移除 ${device.name}`}
            onClick={() => setRemoving(true)}
            size="sm"
            variant="outline"
          >
            移除
          </Button>
        </div>
      </div>
      {choose.error ? (
        <p className="text-destructive" role="alert">
          {choose.error.message}
        </p>
      ) : null}
      {removing ? (
        <RemoveDevice
          device={device}
          here={here}
          onClose={() => setRemoving(false)}
        />
      ) : null}

      {device.uncertain ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
          <p className="min-w-0 flex-1 basis-60">
            {device.uncertain}{" "}
            项结果不明，已暂停自动执行。请在这台电脑上核查实际结果，再恢复。
          </p>
          <Button
            onClick={() => setReviewing(!reviewing)}
            size="sm"
            variant="outline"
          >
            核查并恢复
          </Button>
        </div>
      ) : null}
      {/* 只有一个位置：核查完最后一项，「已保存」那句还在眼前，不跟着上面的提示一起消失。 */}
      {reviewing ? <DeviceReviews id={device.id} /> : null}

      {device.online ? (
        <p className="text-muted-foreground">
          退出设备端就断开，重新打开会自动连上，不用再连接一次。不想再让员工用它，点「移除」。
        </p>
      ) : here ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 flex-1 basis-60">
            刚打开的话等一下就会自动连上。一直连不上，就重新连接一次，不用填配对码。
          </p>
          <Button onClick={onReconnect} size="sm" variant="outline">
            重新连接这台电脑
          </Button>
        </div>
      ) : (
        <p>
          打开这台电脑上的「{productName()}{" "}
          设备端」，通常会自动连上。一直连不上，就在那台电脑上重新连接一次。
        </p>
      )}
      <div>
        <p className="font-medium">
          {device.online ? "员工现在可以" : "连上以后，员工可以"}
        </p>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
          {can.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>
      {missing.length > 0 ? (
        <div>
          <p className="font-medium">还缺什么</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
            {missing.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {device.apps?.some((app) => typeof app.trustReadOnly === "boolean") ? (
        <DeviceApps device={device} />
      ) : null}

      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground">
          技术细节
        </summary>
        <div className="mt-2 grid gap-2 text-muted-foreground">
          <p>
            这台电脑主动连到{productName()}
            ，自己不开放任何端口，在公司或家里的网络后面也能用，不用改路由器设置。
          </p>
          <p>设备编号：{device.deviceId}</p>
          {device.uncertain ? null : (
            <div>
              <Button
                onClick={() => setReviewing(!reviewing)}
                size="sm"
                variant="outline"
              >
                核查记录
              </Button>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}

/** 要抄到设备端里的一个值：单独一格，旁边能复制。 */
function CopyValue({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      // 浏览器不让写剪贴板时，字就在旁边，可以手动选中。
      setCopied(false);
    }
  };
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-center justify-between gap-2 sm:justify-start">
        {/* 单独一个元素只装这个值：设备端的配对码一栏不收带空格的内容。 */}
        <code className="min-w-0 break-all rounded bg-foreground/5 px-1.5 py-0.5 font-mono">
          {value}
        </code>
        <Button
          aria-label={`复制${label}`}
          onClick={() => void copy()}
          size="sm"
          variant="outline"
        >
          {copied ? "已复制" : "复制"}
        </Button>
      </dd>
    </>
  );
}

/** 配对成功后，若用户是从某段对话跳过来的，在「完成」旁提供直达原对话的按钮。 */
function JoinedActions({ onClose }: { onClose: () => void }) {
  const accountId = useQuery({
    ...currentUserQueryOptions(),
    enabled: false,
  }).data?.id;
  const scope = useMemo(
    () => (accountId ? { accountId } : undefined),
    [accountId],
  );
  const point = useMemo(() => peekReturnPoint(scope), [scope]);
  if (!point) {
    return (
      <Button onClick={onClose} size="sm">
        完成
      </Button>
    );
  }
  return (
    <div className="flex flex-wrap gap-2">
      <Button onClick={onClose} size="sm" variant="outline">
        完成
      </Button>
      <Button
        render={
          <Link
            onClick={() => takeReturnPoint(scope)}
            params={{ channelId: point.channelId }}
            to="/channel/$channelId"
          />
        }
        size="sm"
      >
        回到原来的对话
      </Button>
    </div>
  );
}

/** 配对码那张卡片。那台电脑一连上，它自己说「已连接」，不用人猜成没成。 */
function PairingCard({
  list,
  onClose,
  onSessionInvalidated,
  pairing,
}: {
  list: readonly RegisteredDevice[];
  onClose: (outcome: "confirmed-gone" | "unknown") => void;
  onSessionInvalidated: () => void;
  pairing: IssuedPairing;
}) {
  const download = useQuery(deploymentCapabilitiesQueryOptions()).data
    ?.deviceDownloadUrl;
  const isAdmin = useQuery(currentUserQueryOptions()).data?.role === "admin";
  const [result, setResult] = useState<PairStatus | { state: "unknown" }>({
    state: "waiting",
  });
  const [cancel, setCancel] = useState<"idle" | "waiting" | "failed" | "spent">(
    "idle",
  );
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [pollStopped, setPollStopped] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const card = useRef<HTMLFieldSetElement>(null);
  const checking = useRef<AbortController | null>(null);
  const joined =
    result.state === "used"
      ? list.find((device) => device.deviceId === result.deviceId)
      : undefined;
  const terminal = result.state === "used" || result.state === "unavailable";

  // A different window can pair another device while this code is still active.
  // Only a new or repeated pairing needs an early check. Heartbeats must not
  // abort a slow status request. Only the issuer's code proves a match.
  const pairings = list
    .map(({ deviceId, pairedAt }) => JSON.stringify([deviceId, pairedAt]))
    .sort()
    .join(",");
  useEffect(() => {
    if (terminal || cancel === "waiting" || pollStopped) {
      setCheckingStatus(false);
      return;
    }
    if (!isPairingSessionCurrent(pairing.session)) {
      onSessionInvalidated();
      return;
    }
    const watch = new AbortController();
    checking.current = watch;
    let alarm: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      setCheckingStatus(true);
      try {
        const answer = await readPairStatus(
          pairing.code,
          watch.signal,
          pairing.session,
        );
        if (watch.signal.aborted) return;
        setResult(answer);
        if (answer.state !== "waiting") return;
      } catch (error) {
        if (watch.signal.aborted) return;
        if (isSessionChangedError(error)) {
          onSessionInvalidated();
          return;
        }
        setResult({ state: "unknown" });
      } finally {
        if (!watch.signal.aborted) setCheckingStatus(false);
      }
      const expiresAtMs = Date.parse(pairing.expiresAt);
      const remaining = Number.isFinite(expiresAtMs)
        ? expiresAtMs - Date.now()
        : 0;
      if (remaining <= 0) {
        setPollStopped(true);
        return;
      }
      const next = pairings ? 10000 : 15000;
      alarm = setTimeout(check, Math.min(next, remaining + 200));
    };
    void check();
    return () => {
      watch.abort();
      clearTimeout(alarm);
    };
  }, [cancel, onSessionInvalidated, pairing, pairings, pollStopped, terminal]);

  useEffect(() => {
    if (card.current) {
      card.current.focus({ preventScroll: true });
      card.current.scrollIntoView?.({ block: "start" });
    }
  }, []);

  async function stopPairing() {
    if (cancel === "waiting") return;
    if (!isPairingSessionCurrent(pairing.session)) {
      onSessionInvalidated();
      return;
    }
    checking.current?.abort();
    setCancel("waiting");
    setCancelError(null);
    let cancelled = false;
    try {
      await cancelPairCode(pairing.code, pairing.session);
      cancelled = true;
      // Cancellation is idempotent. A concurrent registration can have won the race.
      const answer = await readPairStatus(
        pairing.code,
        undefined,
        pairing.session,
      );
      if (answer.state === "unavailable") return onClose("confirmed-gone");
      if (answer.state === "used") {
        setResult(answer);
        setCancel("spent");
        return;
      }
      setCancelError(
        "已发出取消请求，但配对码目前仍显示等待中，可能仍然有效。请重试取消。",
      );
    } catch (error) {
      if (isSessionChangedError(error)) {
        onSessionInvalidated();
        return;
      }
      // Keep the same code and retry action when the outcome isn't known.
      setCancelError(
        cancelled
          ? "已发出取消请求，但暂时无法核对配对码是否已失效，配对码可能仍然有效。请重试或在设备列表确认。"
          : error instanceof Error
            ? error.message
            : "没能确认取消，配对码在过期前可能仍然有效。请检查网络后重试。",
      );
    }
    setCancel("failed");
  }

  if (
    result.state === "unavailable" ||
    (result.state === "used" && (!joined || cancel === "spent"))
  ) {
    return (
      <div
        role="status"
        className="grid gap-3 rounded-lg border border-border p-3 text-sm"
      >
        <p>
          {result.state === "unavailable"
            ? "这个配对码已失效。如需连接，请重新生成。"
            : cancel === "spent"
              ? "这台电脑已在取消前完成配对。要断开连接，请在设备列表里移除它。"
              : "配对码已使用。请查看设备列表，确认连接的是你的电脑。"}
        </p>
        <Button onClick={() => onClose("confirmed-gone")} size="sm">
          知道了
        </Button>
      </div>
    );
  }
  if (joined) {
    const used = list.find((device) => device.inUse);
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4 text-sm"
        role="status"
      >
        <div className="min-w-0 flex-1 basis-60">
          <p className="font-medium">
            {deviceCalled(joined, list)}已经连接
            {joined.inUse === false ? "" : "，可以用了"}。
          </p>
          {joined.inUse === false ? (
            <p className="mt-0.5 text-muted-foreground">
              {used
                ? `员工用的还是${deviceCalled(used, list)}，不会自己换。要换成新连接的，在上面点「改用这台」。`
                : "要让员工用它，在上面点「用这台」。"}
            </p>
          ) : null}
        </div>
        <JoinedActions onClose={() => onClose("confirmed-gone")} />
      </div>
    );
  }
  const device = `${productName()} 设备端`;
  return (
    <fieldset
      ref={card}
      tabIndex={-1}
      aria-label="连接电脑"
      className="grid min-w-0 grid-cols-1 gap-3 rounded-lg border border-border bg-card p-3 text-sm md:p-4"
    >
      <p className="font-medium">在要连接的电脑上操作</p>
      <ol className="list-decimal space-y-1.5 pl-5">
        <li>
          打开「{device}」。还没有安装，就
          {download ? (
            <>
              先
              <a
                className="underline underline-offset-4"
                href={download}
                rel="noreferrer"
                target="_blank"
              >
                下载安装包
              </a>
              ，装好再打开。
            </>
          ) : (
            "找管理员要安装包，装好再打开。"
          )}
        </li>
        <li>点开「用配对码连接」。</li>
        <li>填上下面两项，点「配对」。</li>
      </ol>
      {/*
       * The two fields the desktop app asks for, each on its own.
       *
       * This used to show only the source-checkout command, and the first real pairing
       * (2026-11-06) pasted that whole line into the app's code field, which refuses anything
       * with a space in it. The app is how a person pairs now; the command stays below for a
       * machine that runs the runner from a checkout.
       */}
      <dl className="grid min-w-0 grid-cols-1 items-center gap-x-3 gap-y-1 sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-y-2">
        <CopyValue label="服务器地址" value={window.location.origin} />
        <CopyValue label="配对码" value={pairing.code} />
      </dl>
      <p className="text-muted-foreground">
        配对码在{" "}
        {new Date(pairing.expiresAt).toLocaleTimeString("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
        })}{" "}
        前有效，只能用一次，别发给他人。连接成功后这里会自动显示。
      </p>
      <div>
        {cancel === "idle" && pollStopped ? (
          <p role="status" className="mb-2">
            {result.state === "unknown"
              ? "配对码已过有效期，且暂时无法向服务器核对最终结果。自动检查已停止，请检查网络后点「重新核对」，或在设备列表里确认。"
              : "页面记录的配对码到期时间已过，自动检查已停止。请点「重新核对」，或在设备列表里确认。"}
          </p>
        ) : result.state === "unknown" && cancel === "idle" ? (
          <p role="status" className="mb-2">
            暂时无法核对配对结果。请检查网络，或在设备列表里确认。不要重复配对。
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={cancel === "waiting"}
            onClick={() => void stopPairing()}
            size="sm"
            variant="outline"
          >
            {cancel === "waiting"
              ? "正在取消…"
              : cancel === "failed"
                ? "重试取消"
                : "取消配对"}
          </Button>
          {pollStopped && cancel !== "waiting" ? (
            <Button
              disabled={checkingStatus}
              onClick={() => setPollStopped(false)}
              size="sm"
              variant="outline"
            >
              {checkingStatus ? "正在核对…" : "重新核对"}
            </Button>
          ) : null}
          {cancel === "failed" ? (
            <Button
              onClick={() => onClose("unknown")}
              size="sm"
              variant="ghost"
            >
              关闭（码可能仍有效）
            </Button>
          ) : pollStopped ? (
            <Button
              onClick={() => onClose("unknown")}
              size="sm"
              variant="ghost"
            >
              关闭（未确认结果）
            </Button>
          ) : null}
        </div>
        {cancel === "failed" ? (
          <div role="alert" className="mt-2 space-y-1">
            <p className="text-destructive">
              {cancelError ??
                "没能确认取消，配对码可能仍然有效。请检查网络后重试。"}
            </p>
            {Date.now() >= Date.parse(pairing.expiresAt) ? (
              <p className="text-muted-foreground text-xs">
                提示：页面记录的到期时间已过，若未被使用，配对码会在过期后自动失效。
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">
          找不到入口或已连过其他服务器？
        </summary>
        <p className="mt-2">
          旧版可直接填写。如果连过其他服务器，在「高级」里点「更换服务器」。
        </p>
        {isAdmin && !download ? (
          <p className="text-muted-foreground">
            你是管理员：在服务器上设置 XIONGBAO_DEVICE_DOWNLOAD_URL
            以后，这里会直接给出下载入口。
          </p>
        ) : null}
      </details>
      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground">
          从源码运行设备端（开发者）
        </summary>
        <code className="mt-1 block break-all rounded bg-foreground/5 p-2 font-mono">
          {runnerCommand(window.location.origin, pairing.code)}
        </code>
      </details>
    </fieldset>
  );
}

/**
 * One switch per local app: whether its「只读」claims are believed.
 *
 * A local MCP server names its own tools read-only, and nothing on this side can check that it is
 * telling the truth (a tool called "query" can still run a DELETE). So a newly offered app starts with
 * every tool asking first, and the owner turns this on only for an app they trust. Turning it off
 * again takes effect at the next call.
 */
function DeviceApps({ device }: { device: RegisteredDevice }) {
  const queryClient = useQueryClient();
  const setTrust = useMutation(
    setDeviceAppTrustMutationOptions(queryClient, device.id),
  );
  const apps = (device.apps ?? []).filter(
    (app) => typeof app.trustReadOnly === "boolean",
  );
  return (
    <div className="w-full space-y-2 rounded-md border p-3 text-sm">
      <p className="text-muted-foreground">
        本机应用自己声明哪些操作「只读」，这里无法核实。默认每个操作都先请你批准；只有你信得过的应用，才打开「只读免审」，让它声明只读的操作直接运行。会改动东西的操作始终先问你。
      </p>
      {apps.map((app) => (
        <div className="flex items-center justify-between gap-3" key={app.ref}>
          <span>{app.name}</span>
          <span className="flex items-center gap-2 text-muted-foreground">
            只读免审
            <Switch
              aria-label={`只读免审：${app.name}`}
              checked={app.trustReadOnly === true}
              disabled={setTrust.isPending}
              onCheckedChange={(checked) =>
                setTrust.mutate({ ref: app.ref, trusted: checked })
              }
              size="sm"
            />
          </span>
        </div>
      ))}
      {setTrust.error ? (
        <p className="text-destructive" role="alert">
          {setTrust.error.message}
        </p>
      ) : null}
    </div>
  );
}

function DeviceReviews({ id }: { id: string }) {
  const actions = useQuery(deviceActionsQueryOptions(id));
  return (
    <div className="w-full space-y-3 rounded-md border p-3">
      <p className="text-sm">
        请先在设备上检查文件、命令或网页的实际结果，并停止仍在运行的相关命令。全部不明动作核查后才恢复后续自动执行；原动作不会重放。
      </p>
      {actions.isPending ? <p role="status">正在加载核查记录…</p> : null}
      {actions.error ? <p role="alert">{actions.error.message}</p> : null}
      {actions.data?.length === 0 ? (
        <p>没有待核查或已核查的不明动作。</p>
      ) : null}
      {actions.data?.map((action) => (
        <ReviewAction key={action.key} id={id} action={action} />
      ))}
    </div>
  );
}

function ReviewAction({
  id,
  action,
}: {
  id: string;
  action: DeviceActionReview;
}) {
  const queryClient = useQueryClient();
  const review = useMutation(
    reviewDeviceActionMutationOptions(queryClient, id),
  );
  const [resolution, setResolution] = useState<
    "checked_executed" | "checked_not_executed"
  >("checked_executed");
  const [note, setNote] = useState("");
  const [checked, setChecked] = useState(false);
  const labels: Record<string, string> = {
    exec: "运行命令",
    "files.write": "写入文件",
    "files.read": "读取文件",
    navigate: "打开网页",
    click: "网页点击",
    type: "网页输入",
  };
  return (
    <div className="space-y-2 rounded border p-3 text-sm">
      <p className="font-medium">
        {labels[action.action] ?? `设备动作（${action.action}）`} ·{" "}
        {relativeTime(action.createdAt)}
      </p>
      <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">
        {JSON.stringify(action.payload, null, 2)}
      </pre>
      {action.review ? (
        <p>
          已核查：
          {action.review.resolution === "checked_executed"
            ? "已发生或部分发生"
            : "确认未发生"}
          。{action.review.note}
        </p>
      ) : (
        <>
          <label className="block">
            设备上的实际结果
            <select
              aria-label="设备上的实际结果"
              value={resolution}
              onChange={(event) =>
                setResolution(event.target.value as typeof resolution)
              }
              className="ml-2 rounded border p-1"
            >
              <option value="checked_executed">已发生或部分发生</option>
              <option value="checked_not_executed">确认未发生</option>
            </select>
          </label>
          <label className="block">
            核查说明
            <textarea
              aria-label="核查说明"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={2000}
              className="mt-1 block w-full rounded border p-2"
              placeholder="记录检查了哪些文件或操作，以及实际结果"
            />
          </label>
          <label className="flex gap-2">
            <input
              type="checkbox"
              checked={checked}
              onChange={(event) => setChecked(event.target.checked)}
            />
            我已在设备上核查结果并停止相关命令，确认可以继续后续动作
          </label>
          <Button
            size="sm"
            disabled={!checked || !note.trim() || review.isPending}
            onClick={() =>
              review.mutate({
                key: action.key,
                resolution,
                note: note.trim(),
                confirmedChecked: true,
              })
            }
          >
            {review.isPending ? "正在保存…" : "保存核查结果"}
          </Button>
          {review.error ? <p role="alert">{review.error.message}</p> : null}
          {review.data ? (
            <p role="status">
              {review.data.paused
                ? `仍有 ${review.data.uncertain} 项需核查，设备继续暂停。`
                : "核查已保存，后续动作可以继续；原动作不会重放。"}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
