import { useQuery } from "@tanstack/react-query";
import { planSummaryQueryOptions } from "@/lib/quota/queries";

/**
 * 套餐能连几台电脑，已经连满时才有数；没满、不限、还没读到，都是 null。
 *
 * 不在线的也占着位置：换了电脑的人，旧的那台不移除，新的就连不上。不先说清楚，他会在设备端里得到一句
 * 「配对失败」。真正说了算的是服务器（`POST /api/runner/register`），这里只决定画什么。
 */
export function useFullSeats(connected: number): number | null {
  const { data } = useQuery({
    ...planSummaryQueryOptions(),
    enabled: connected > 0,
    // 管理员换了套餐，切回来就能看到。
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
  const limit = data?.limits?.devices;
  return typeof limit === "number" && connected >= limit ? limit : null;
}
