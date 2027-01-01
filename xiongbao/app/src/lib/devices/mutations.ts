import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import {
  checkSession,
  checkSessionIfRefused,
  currentPageUserId,
  ensurePageSession,
  SESSION_ACCOUNT_CHANGED_CODE,
} from "@/lib/auth/session-watch";
import { type ClientOptions, client, RequestError } from "@/lib/client";
import { rememberForSession } from "@/lib/session-memory";
import { sidebarKeys } from "@/lib/threads/sidebar";
import { deviceKeys } from "./queries";

/** A code the person types into the runner's command line. It is good for one machine, once. */
export type PairingCode = {
  code: string;
  expiresAt: string;
};

export type PairingSession = {
  epoch: number;
  userId: string | undefined;
};

export type IssuedPairing = PairingCode & {
  session: PairingSession;
};

const MINT_TIMEOUT_MS = 10_000;
const STATUS_TIMEOUT_MS = 8_500;
const CANCEL_TIMEOUT_MS = 10_000;

export const currentPairingSession = (): PairingSession => ({
  epoch: sessionEpoch,
  userId: currentPageUserId(),
});

export const isPairingSessionCurrent = (session: PairingSession): boolean =>
  session.epoch === sessionEpoch &&
  (session.userId === undefined || session.userId === currentPageUserId());

export const isSessionChangedError = (error: unknown): boolean =>
  error instanceof RequestError && error.code === SESSION_ACCOUNT_CHANGED_CODE;

const mintOutcomeUncertain = new WeakSet<object>();

function markMintUncertain<T>(error: T): T {
  if (typeof error === "object" && error !== null) {
    mintOutcomeUncertain.add(error);
  }
  return error;
}

/** True only when a failed mint attempt may already have created a code on the server. */
export const mayHaveIssuedPairCode = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  mintOutcomeUncertain.has(error);

const sessionChangedError = () =>
  new RequestError("当前登录账号已变化，请刷新页面后重试。", 409, {
    code: SESSION_ACCOUNT_CHANGED_CODE,
  });

const isTimeoutOrAbort = (error: unknown, signal: AbortSignal): boolean =>
  signal.aborted ||
  (error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError"));

function assertSessionCurrent(session: PairingSession | undefined): void {
  if (session && !isPairingSessionCurrent(session)) throw sessionChangedError();
}

// Offline indicators can be wrong for an intranet or a service on the same device.
// A verified same-account response is stronger evidence. No queued writes on failure.
async function verifyPairingSession(
  session: PairingSession | undefined,
  fallback: string,
): Promise<void> {
  assertSessionCurrent(session);
  if (!navigator.onLine && !currentPageUserId()) throw new Error(fallback);
  try {
    await ensurePageSession();
  } catch (error) {
    if (isSessionChangedError(error)) throw error;
    throw new Error(fallback);
  }
  assertSessionCurrent(session);
}

function pairingHeaders(session: PairingSession | undefined) {
  const expected = session?.userId ?? currentPageUserId();
  return expected ? { "x-xiongbao-expected-user-id": expected } : undefined;
}

export function mintPairCodeMutationOptions(timeoutMs = MINT_TIMEOUT_MS) {
  return mutationOptions({
    ...NOT_LATER,
    gcTime: 0,
    retry: false,
    mutationFn: async (): Promise<IssuedPairing> => {
      const session = currentPairingSession();
      await verifyPairingSession(
        session,
        "没有连上服务器或无法确认登录，未生成配对码。请检查网络后手动重试。",
      );
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let requestSent = false;
      let responseReceived = false;
      try {
        requestSent = true;
        const response = await client("/api/devices/pair", {
          headers: pairingHeaders(session),
          method: "POST",
          signal: controller.signal,
          fallback: "没能生成配对码。",
        });
        responseReceived = true;
        const body = (await response.json()) as {
          code: string;
          expiresAt: string;
        };
        await verifyPairingSession(
          session,
          "没能核对登录状态，服务器可能已经生成配对码。请确认网络和账号后重试。",
        );
        return { code: body.code, expiresAt: body.expiresAt, session };
      } catch (error) {
        if (isSessionChangedError(error)) {
          void checkSession();
          throw responseReceived ? markMintUncertain(error) : error;
        }
        if (error instanceof RequestError) {
          if (error.status === 401) {
            checkSessionIfRefused(error);
            throw markMintUncertain(
              new RequestError(
                "登录状态已失效或账号已变化，未能确认是否已生成配对码。请重新登录后再试。",
                401,
              ),
            );
          }
          throw responseReceived ? markMintUncertain(error) : error;
        }
        if (isTimeoutOrAbort(error, controller.signal)) {
          throw markMintUncertain(
            new Error(
              "生成配对码超时，服务器可能已经生成。请先确认网络，再手动重试。",
            ),
          );
        }
        const message = !navigator.onLine
          ? "没有连上服务器，未确认是否已生成配对码。请检查网络后手动重试。"
          : "和服务器的连接断了，未确认是否已生成配对码。请检查网络后手动重试。";
        const wrapped = new Error(message);
        throw requestSent || responseReceived
          ? markMintUncertain(wrapped)
          : wrapped;
      } finally {
        clearTimeout(timer);
      }
    },
  });
}

export type PairStatus =
  | { state: "waiting" | "unavailable" }
  | { state: "used"; deviceId: string };

/** Read only the issued code. It must never be part of a URL or query cache key. */
export async function readPairStatus(
  code: string,
  signal?: AbortSignal,
  session?: PairingSession,
): Promise<PairStatus> {
  await verifyPairingSession(
    session,
    "暂时无法核对配对结果，请检查网络和登录状态。",
  );
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, STATUS_TIMEOUT_MS);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) abort();
    const response = await client("/api/devices/pair/status", {
      headers: pairingHeaders(session),
      method: "POST",
      body: { code },
      signal: controller.signal,
      fallback: "暂时无法核对配对结果。",
    });
    assertSessionCurrent(session);
    if (response.status === 200) {
      const data = (await response.json()) as {
        state?: unknown;
        deviceId?: unknown;
      } | null;
      assertSessionCurrent(session);
      if (data?.state === "waiting" || data?.state === "unavailable")
        return { state: data.state };
      if (
        data?.state === "used" &&
        typeof data.deviceId === "string" &&
        data.deviceId.trim()
      )
        return { state: "used", deviceId: data.deviceId };
    }
    throw new Error("暂时无法核对配对结果。");
  } catch (error) {
    if (isSessionChangedError(error)) {
      void checkSession();
      throw error;
    }
    if (error instanceof RequestError && error.status === 401) {
      checkSessionIfRefused(error);
      throw new RequestError(
        "登录状态已失效或账号已变化，暂时无法核对配对结果。",
        401,
      );
    }
    throw new Error("暂时无法核对配对结果。");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** Send the code in the authenticated body only. Never put a live code in a URL or a retry queue. */
export async function cancelPairCode(
  code: string,
  session?: PairingSession,
): Promise<void> {
  await verifyPairingSession(
    session,
    "没能核对登录状态，配对码在过期前可能仍然有效。请检查网络后重试。",
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CANCEL_TIMEOUT_MS);
  try {
    const response = await client("/api/devices/pair/cancel", {
      headers: pairingHeaders(session),
      method: "POST",
      body: { code },
      signal: controller.signal,
      fallback: "未能确认取消配对，配对码可能仍然有效。",
    });
    assertSessionCurrent(session);
    // An older deployment may answer an unknown route with the HTML app.
    if (response.status !== 204) {
      throw new Error(
        "当前服务版本暂不支持确认取消配对，这个配对码在过期前可能仍然有效。",
      );
    }
  } catch (error) {
    if (isSessionChangedError(error)) {
      void checkSession();
      throw error;
    }
    if (error instanceof RequestError) {
      if (error.status === 401) {
        checkSessionIfRefused(error);
        throw new RequestError(
          "登录状态已失效或账号已变化，未能确认取消配对，原配对码可能仍然有效。",
          401,
        );
      }
      if (error.status === 404 || error.status === 405) {
        throw new RequestError(
          "当前服务版本暂不支持确认取消配对，这个配对码在过期前可能仍然有效。",
          error.status,
        );
      }
      throw new RequestError(
        error.message.includes("暂不支持")
          ? error.message
          : "未能确认取消配对，配对码在过期前可能仍然有效。请稍后重试。",
        error.status,
      );
    }
    if (isTimeoutOrAbort(error, controller.signal)) {
      throw new Error("取消配对超时，配对码在过期前可能仍然有效。请稍后重试。");
    }
    if (error instanceof Error && error.message.includes("暂不支持")) {
      throw error;
    }
    throw new Error(
      !navigator.onLine
        ? "没有连上服务器，配对码在过期前可能仍然有效。请检查网络后重试。"
        : "和服务器的连接断了，未能确认取消配对，配对码在过期前可能仍然有效。请稍后重试。",
    );
  } finally {
    clearTimeout(timer);
  }
}

export type PendingPairCodes = {
  count: number;
  latestExpiresAt: string | null;
};

/**
 * Read the count and latest expiry of this account's own unused live pairing codes.
 * Returns null only when an older server does not expose this endpoint (404/405/HTML fallback).
 */
export async function readPendingPairCodes(
  signal?: AbortSignal,
  session?: PairingSession,
): Promise<PendingPairCodes | null> {
  await verifyPairingSession(
    session,
    "暂时无法确认是否还有未使用的待配对码，请检查网络和登录状态。",
  );
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, STATUS_TIMEOUT_MS);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) abort();
    const response = await client("/api/devices/pair/pending", {
      headers: pairingHeaders(session),
      method: "GET",
      signal: controller.signal,
      fallback: "暂时无法确认是否还有未使用的待配对码。",
    });
    assertSessionCurrent(session);
    if (response.headers.get("content-type")?.includes("text/html")) {
      return null;
    }
    const data = (await response.json().catch(() => null)) as {
      count?: unknown;
      latestExpiresAt?: unknown;
    } | null;
    assertSessionCurrent(session);
    if (
      !data ||
      typeof data !== "object" ||
      typeof data.count !== "number" ||
      !Number.isInteger(data.count) ||
      data.count < 0 ||
      !(
        data.latestExpiresAt === null ||
        typeof data.latestExpiresAt === "string"
      )
    ) {
      return null;
    }
    return {
      count: data.count,
      latestExpiresAt: data.count > 0 ? data.latestExpiresAt : null,
    };
  } catch (error) {
    if (isSessionChangedError(error)) {
      void checkSession();
      throw error;
    }
    if (error instanceof RequestError) {
      if (error.status === 404 || error.status === 405) return null;
      if (error.status === 401) {
        checkSessionIfRefused(error);
        throw new RequestError(
          "登录状态已失效或账号已变化，暂时无法确认是否还有未使用的待配对码。",
          401,
        );
      }
      throw new RequestError(
        "暂时无法确认是否还有未使用的待配对码。",
        error.status,
      );
    }
    if (isTimeoutOrAbort(error, controller.signal)) {
      throw new Error("确认待配对码超时，请检查网络后重试。");
    }
    throw new Error(
      !navigator.onLine
        ? "没有连上服务器，暂时无法确认是否还有未使用的待配对码。"
        : "暂时无法确认是否还有未使用的待配对码。",
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/**
 * Explicitly invalidate every unused live pairing code minted by this account in this tenant.
 * Never retries automatically, never runs on another account's session, and never exposes codes.
 */
export async function cancelAllPendingPairCodes(
  session?: PairingSession,
): Promise<{ cancelled: number }> {
  await verifyPairingSession(
    session,
    !navigator.onLine
      ? "没有连上服务器，未确认是否已取消。原有待配对码在过期前可能仍然有效。请检查网络后手动重试。"
      : "没能核对登录状态，原有待配对码在过期前可能仍然有效。请检查网络后手动重试。",
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CANCEL_TIMEOUT_MS);
  try {
    const response = await client("/api/devices/pair/cancel-pending", {
      headers: pairingHeaders(session),
      method: "POST",
      body: { confirmAll: true },
      signal: controller.signal,
      fallback: "未能确认取消全部待配对码，原有配对码在过期前可能仍然有效。",
    });
    assertSessionCurrent(session);
    if (response.headers.get("content-type")?.includes("text/html")) {
      throw new Error(
        "当前服务版本暂不支持取消全部待配对码，原有配对码在过期前可能仍然有效。",
      );
    }
    const data = (await response.json().catch(() => null)) as {
      cancelled?: unknown;
    } | null;
    assertSessionCurrent(session);
    if (
      !data ||
      typeof data !== "object" ||
      typeof data.cancelled !== "number" ||
      !Number.isInteger(data.cancelled) ||
      data.cancelled < 0
    ) {
      throw new Error(
        "未能确认取消全部待配对码，原有配对码在过期前可能仍然有效。请稍后重新核对。",
      );
    }
    return { cancelled: data.cancelled };
  } catch (error) {
    if (isSessionChangedError(error)) {
      void checkSession();
      throw error;
    }
    if (error instanceof RequestError) {
      if (error.status === 401) {
        checkSessionIfRefused(error);
        throw new RequestError(
          "登录状态已失效或账号已变化，未能确认是否已取消。原有待配对码在过期前可能仍然有效，请重新登录后再试。",
          401,
        );
      }
      if (error.status === 404 || error.status === 405) {
        throw new RequestError(
          "当前服务版本暂不支持取消全部待配对码，原有配对码在过期前可能仍然有效。",
          error.status,
        );
      }
      throw new RequestError(
        error.message.includes("暂不支持")
          ? error.message
          : "未能确认取消全部待配对码，原有配对码在过期前可能仍然有效。请稍后手动重试。",
        error.status,
      );
    }
    if (isTimeoutOrAbort(error, controller.signal)) {
      throw new Error(
        "取消全部待配对码超时，原有配对码在过期前可能仍然有效。请检查网络后重新核对或手动重试。",
      );
    }
    if (
      error instanceof Error &&
      (error.message.includes("暂不支持") ||
        error.message.includes("未能确认取消全部待配对码"))
    ) {
      throw error;
    }
    throw new Error(
      !navigator.onLine
        ? "没有连上服务器，未确认是否已取消。原有待配对码在过期前可能仍然有效。请检查网络后手动重试。"
        : "和服务器的连接断了，未能确认是否已取消。原有配对码在过期前可能仍然有效。请检查网络后重新核对或手动重试。",
    );
  } finally {
    clearTimeout(timer);
  }
}

/** 断网时浏览器自己的话是英文的（「Failed to fetch」），换成人看得懂的；服务器说的照原样。 */
const reached = async (path: string, options: ClientOptions) => {
  // 发出去以前就没有网。发出去以后才断的，服务器也许已经照办，不能说「什么都没有改」。
  const offline = !navigator.onLine;
  try {
    return await client(path, options);
  } catch (failed) {
    if (failed instanceof RequestError) throw failed;
    if (offline)
      throw new Error("没有连上服务器，什么都没有改。请看一下网络，再试一次。");
    throw failed instanceof Error && failed.name === "TimeoutError"
      ? new Error("服务器一直没有回应，不知道改过来没有。请再试一次。")
      : new Error("和服务器的连接断了，不知道改过来没有。请再试一次。");
  }
};

/** A card in a conversation that asks for a computer, as the server keeps it: see {@link sayOnCard}. */
type OnCard = { card: string; conversation?: string | undefined };

/** What is about to go on with its task, and on whose word. */
export type GoingOn = OnCard & {
  /**
   * Not the press itself but some time after one, now that the computer is there: only if that press is
   * still the last thing they said on the card, and the turn this page watched end is still the newest.
   */
  byItself: boolean;
  press?: number | undefined;
  after?: { threadId: string; runId: string } | undefined;
  /** They were told it may have gone on already, or this page itself has said so before: once more. */
  again?: boolean;
};

/**
 * From here on employees use this computer of the person's, and no other until they say so again or
 * remove it. Answered before anything is sent on their behalf, so the task goes to the one they meant.
 *
 * `going` names the card that is about to go on. Then the answer may be that nothing was changed and
 * nothing may be said: `gone`, the same card went on already, perhaps in another window (a browser and
 * the desktop client share no storage); `theirs`, it would go on by itself, and the person has moved on,
 * said no or chosen otherwise since they pressed, which this window has not read yet.
 */
export async function chooseDevice(
  id: string,
  going?: GoingOn,
): Promise<"yes" | "gone" | "theirs"> {
  const answer = await reached(`/api/devices/${encodeURIComponent(id)}/use`, {
    method: "POST",
    ...(going ? { body: going } : {}),
    signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    fallback: "没能换到这台电脑，请再试一次。",
  });
  if (answer.status === 204) return "yes";
  const said: unknown = await answer.json().catch(() => null);
  return (said as { not?: unknown } | null)?.not === "gone" ? "gone" : "theirs";
}

/**
 * A card says nothing and offers nothing while it waits for one of these, so none is waited for longer: a
 * request that never comes back would leave every card on the page without a button.
 */
const ANSWER_WITHIN_MS = 8_000;

/** One after another, so the last thing said is the last thing kept. */
let saying: Promise<unknown> = Promise.resolve();
/** Bumped when signing out or switching accounts so queued retries never replay under the next account. */
let sessionEpoch = 0;
rememberForSession(() => {
  sessionEpoch += 1;
});

/**
 * What the person pressed on a card that asks for a computer: not now, or connect one. Kept on the
 * server as well, for their other windows: only the one with the last word on a card may go on by itself
 * once a computer is there. `press` says which 「connect」 it was. Tried twice; a window that cannot reach
 * the server says so about everything else already.
 */
export function sayOnCard(
  said: OnCard & ({ said: "later" } | { said: "connect"; press: number }),
): void {
  const epoch = sessionEpoch;
  const tell = () =>
    epoch !== sessionEpoch
      ? undefined
      : client("/api/devices/cards", {
          method: "POST",
          body: said,
          signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
          fallback: "没能记下你的选择。",
        });
  saying = saying
    .then(tell)
    .catch(tell)
    .catch(() => undefined);
}

/** Once everything said on a card has reached the server, or could not. */
export const saidOnCards = (): Promise<unknown> => saying;

/** The list says which one is used, and the line under the message box names it. */
const refreshDevices = (queryClient: QueryClient) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
    queryClient.invalidateQueries({ queryKey: sidebarKeys.all }),
  ]);

/** 断网时马上说没有连上，不攒到有网以后再发：那时本人也许已经点了取消。 */
const NOT_LATER = { networkMode: "always" } as const;

export function chooseDeviceMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    ...NOT_LATER,
    mutationFn: async (id: string): Promise<void> => {
      await chooseDevice(id);
    },
    onSettled: () => refreshDevices(queryClient),
  });
}

export function removeDeviceMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    ...NOT_LATER,
    mutationFn: async (id: string): Promise<void> => {
      await reached(`/api/devices/${encodeURIComponent(id)}`, {
        method: "DELETE",
        fallback: "这台设备没能移除。",
      });
    },
    onSuccess: () => refreshDevices(queryClient),
  });
}

export function reviewDeviceActionMutationOptions(
  queryClient: QueryClient,
  id: string,
) {
  return mutationOptions({
    mutationFn: async (input: {
      key: string;
      resolution: "checked_executed" | "checked_not_executed";
      note: string;
      confirmedChecked: true;
    }) => {
      const response = await client(
        `/api/devices/${encodeURIComponent(id)}/actions/review`,
        {
          method: "POST",
          body: input,
          fallback: "核查结果未保存，请重新加载记录后确认。",
        },
      );
      return response.json() as Promise<{
        ok: true;
        uncertain: number;
        paused: boolean;
      }>;
    },
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
  });
}

/**
 * Whether a local app's「只读」claims are believed (the device MCP bridge). Off, every tool the app
 * offers asks first; on, a tool that calls itself read-only runs unasked. The app is named by its
 * opaque reference, never by a command or path.
 */
export function setDeviceAppTrustMutationOptions(
  queryClient: QueryClient,
  id: string,
) {
  return mutationOptions({
    mutationFn: async (input: { ref: string; trusted: boolean }) => {
      const response = await client(
        `/api/devices/${encodeURIComponent(id)}/apps/${encodeURIComponent(input.ref)}/trust`,
        {
          method: "PUT",
          body: { trusted: input.trusted },
          fallback: "没能保存这个本机应用的设置。",
        },
      );
      return response.json() as Promise<{
        app: { ref: string; name: string; trustReadOnly: boolean };
      }>;
    },
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
  });
}
