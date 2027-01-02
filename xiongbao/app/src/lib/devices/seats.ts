import { useQuery } from "@tanstack/react-query";
import { planSummaryQueryOptions } from "@/lib/quota/queries";

export type DeviceSeats =
  | { state: "full"; limit: number }
  | { state: "open" }
  | { state: "unknown"; error: boolean; refetch: () => Promise<unknown> };

/**
 * 区分设备额度「已满」「仍有空位」与「尚未读到/读取失败」，避免额度未明时提前放行发码。
 */
export function useDeviceSeats(connected: number): DeviceSeats {
  const query = useQuery({
    ...planSummaryQueryOptions(),
    enabled: connected > 0,
    // 管理员换了套餐，切回来就能看到。
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
  if (connected === 0) return { state: "open" };
  if (query.data !== undefined) {
    const limit = query.data.limits?.devices;
    return typeof limit === "number" && connected >= limit
      ? { state: "full", limit }
      : { state: "open" };
  }
  return { state: "unknown", error: query.isError, refetch: query.refetch };
}

/**
 * 套餐能连几台电脑，已经连满时才有数；没满、不限、还没读到，都是 null。
 *
 * 不在线的也占着位置：换了电脑的人，旧的那台不移除，新的就连不上。不先说清楚，他会在设备端里得到一句
 * 「配对失败」。真正说了算的是服务器（`POST /api/runner/register`），这里只决定画什么。
 */
export function useFullSeats(connected: number): number | null {
  const seats = useDeviceSeats(connected);
  return seats.state === "full" ? seats.limit : null;
}
