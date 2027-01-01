import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

/**
 * One of this tenant's own machines, as the server can currently see it.
 *
 * `online` is derived, not stored: it is how recently the runner spoke. That is the whole of presence,
 * which is why killing a runner needs no cleanup hook anywhere — the machine simply stops being seen.
 */
export type RegisteredDevice = {
  /** The row's own id, which is what removal addresses. */
  id: string;
  /** This machine's stable id, chosen by the runner and carried across restarts. */
  deviceId: string;
  name: string;
  platform: string | null;
  lastSeenAt: string | null;
  online: boolean;
  /** Actions parked while this machine was away. Only present when the deployment queues them. */
  queued?: number;
  /** Actions that may have run and require checking on the machine. Never automatically replayed. */
  uncertain?: number;
  /** The backlog is big enough that it is a decision, not a queue. */
  needsAttention?: boolean;
  /**
   * The read-only folders the machine offers its owner's 分身 (story F1, stage 2): an opaque
   * reference and the name the owner gave it on the machine. Never a path. Empty, or absent from an
   * older server, when it offers none.
   */
  roots?: { ref: string; name: string; mode?: "read" | "write" }[];
  /**
   * The local MCP apps the machine offers (the device MCP bridge): an opaque reference and the name the
   * owner gave each on the machine. Never a command, url or key. Absent from an older server.
   *
   * `trustReadOnly` is the owner's own say-so that this app's tools may run unasked when they call
   * themselves read-only. Until it is on, every tool the app offers asks first, whatever it claims.
   * Absent from an older server, which read it as on.
   */
  apps?: { ref: string; name: string; trustReadOnly?: boolean }[];
  /**
   * Who paired this machine (外部员工 spec §1): only a machine the signed-in person paired can take an
   * external employee. Null for a machine paired before this was recorded (「还没认主人」); absent from
   * an older server.
   */
  pairedByUserId?: string | null;
  /**
   * The one employees use, whether it is on or not. False on every one while the person has not said
   * which. Absent where each task has its own (device mode) and from an older server.
   */
  inUse?: boolean;
  /** When it was last paired: pairing the same machine again moves it. Absent from an older server. */
  pairedAt?: string;
};

export const deviceKeys = {
  all: ["devices"] as const,
  list: () => ["devices", "list"] as const,
  actions: (id: string) => ["devices", id, "actions"] as const,
  conversation: (id: string) => ["devices", "conversations", id] as const,
};

export type DeviceActionReview = {
  key: string;
  action: string;
  payload: unknown;
  createdAt: string;
  updatedAt: string;
  review: { at: string; by: string; resolution: string; note: string } | null;
};

export function deviceActionsQueryOptions(id: string) {
  return queryOptions({
    queryKey: deviceKeys.actions(id),
    queryFn: () =>
      client(`/api/devices/${encodeURIComponent(id)}/actions`, "actions", {
        fallback: "动作核查记录加载失败。",
      }) as Promise<DeviceActionReview[]>,
    refetchInterval: 10_000,
  });
}

/**
 * 新配对的在前。服务器按最近一次心跳排，几台都在线就隔几秒换一次位置：他正要点的按钮会在手底下换成另一台。
 */
const byPairing = (one: RegisteredDevice, other: RegisteredDevice) =>
  (other.pairedAt ?? "").localeCompare(one.pairedAt ?? "") ||
  one.id.localeCompare(other.id);

export function devicesQueryOptions() {
  return queryOptions({
    queryKey: deviceKeys.list(),
    queryFn: async () => {
      const devices = (await client("/api/devices", "devices", {
        fallback: "读不到你的设备。",
      })) as RegisteredDevice[];
      return devices.sort(byPairing);
    },
    // Presence is a fact about a machine that is not here, so the only way to learn it is to ask
    // again. Ten seconds is well inside the window that decides online or offline.
    refetchInterval: 10_000,
  });
}

/** 一段对话里的事在哪台电脑上做（还不知道就是 null），和在等每台电脑的有几步。都按电脑那一行的 id。 */
export type ConversationComputer = {
  uses: string | null;
  waiting: Record<string, number>;
};

/** 设备模式里员工各用各的电脑，卡片上要先说清楚换了会怎样。旧服务器没有这个接口，就不说。 */
export function conversationComputerQueryOptions(id: string) {
  return queryOptions({
    queryKey: deviceKeys.conversation(id),
    queryFn: async () =>
      (await (
        await client(
          `/api/devices/conversations/${encodeURIComponent(id)}`,
          // 卡片在等它，才给「接着做」的按钮。
          { signal: AbortSignal.timeout(8_000) },
        )
      ).json()) as ConversationComputer,
    retry: false,
    refetchInterval: 10_000,
  });
}

/**
 * 「我」菜单里「已配对 N 台」用的读数：与电脑与设备页同一个缓存项，读一次就够，不跟着设备页每十秒轮询
 * （菜单一直挂在列表栏，轮询会一直打接口）。设备页自己的观察者照常轮询。
 */
export function devicesSummaryQueryOptions() {
  return queryOptions({ ...devicesQueryOptions(), refetchInterval: false });
}
