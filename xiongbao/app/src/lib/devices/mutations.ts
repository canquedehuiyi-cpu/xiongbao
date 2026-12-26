import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client, RequestError } from "@/lib/client";
import { sidebarKeys } from "@/lib/threads/sidebar";
import { deviceKeys } from "./queries";

/** A code the person types into the runner's command line. It is good for one machine, once. */
export type PairingCode = {
  code: string;
  expiresAt: string;
};

export function mintPairCodeMutationOptions() {
  return mutationOptions({
    mutationFn: (): Promise<PairingCode> =>
      client("/api/devices/pair", {
        method: "POST",
        fallback: "没能生成配对码。",
      }).then(async (response) => {
        const body = (await response.json()) as {
          code: string;
          expiresAt: string;
        };
        return { code: body.code, expiresAt: body.expiresAt };
      }),
  });
}

/** 断网时浏览器自己的话是英文的（「Failed to fetch」），换成人看得懂的；服务器说的照原样。 */
const reached = (failed: unknown): never => {
  throw failed instanceof RequestError
    ? failed
    : new Error("没有连上服务器，什么都没有改。请看一下网络，再试一次。");
};

/**
 * From here on employees use this computer of the person's, and no other until they say so again or
 * remove it. Answered before anything is sent on their behalf, so the task goes to the one they meant.
 *
 * `going` names the card in a conversation that is about to go on with its task, and whether anybody
 * pressed for it. False when nobody did and the same card has gone on in another window (a browser and
 * the desktop client share no storage): nothing was changed, and nothing may be said again.
 */
export async function chooseDevice(
  id: string,
  going?: { card: string; byItself: boolean },
): Promise<boolean> {
  const answer = await client(`/api/devices/${encodeURIComponent(id)}/use`, {
    method: "POST",
    ...(going ? { body: going } : {}),
    fallback: "没能换到这台电脑，请再试一次。",
  }).catch(reached);
  if (answer.status === 204) return true;
  const said: unknown = await answer.json().catch(() => null);
  return (said as { elsewhere?: unknown } | null)?.elsewhere !== true;
}

/** The list says which one is used, and the line under the message box names it. */
const refreshDevices = (queryClient: QueryClient) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
    queryClient.invalidateQueries({ queryKey: sidebarKeys.all }),
  ]);

export function chooseDeviceMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (id: string) => chooseDevice(id),
    onSettled: () => refreshDevices(queryClient),
  });
}

export function removeDeviceMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (id: string): Promise<void> => {
      await client(`/api/devices/${encodeURIComponent(id)}`, {
        method: "DELETE",
        fallback: "这台设备没能移除。",
      }).catch(reached);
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
