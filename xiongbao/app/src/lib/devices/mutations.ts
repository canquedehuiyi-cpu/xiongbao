import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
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

/**
 * From here on employees use this computer of the person's, and no other until they say so again or
 * remove it. Answered before anything is sent on their behalf, so the task goes to the one they meant.
 */
export async function chooseDevice(id: string): Promise<void> {
  await client(`/api/devices/${encodeURIComponent(id)}/use`, {
    method: "POST",
    fallback: "没能换到这台电脑，请再试一次。",
  });
}

/** The list says which one is used, and the line under the message box names it. */
const refreshDevices = (queryClient: QueryClient) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
    queryClient.invalidateQueries({ queryKey: sidebarKeys.all }),
  ]);

export function chooseDeviceMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: chooseDevice,
    onSettled: () => refreshDevices(queryClient),
  });
}

export function removeDeviceMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (id: string): Promise<void> => {
      await client(`/api/devices/${encodeURIComponent(id)}`, {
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
