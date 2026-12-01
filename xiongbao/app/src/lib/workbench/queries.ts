import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { type TodayTask, WORKBENCH_STATUSES } from "./today";

/**
 * 工作台首页从任务看板读的卡：本人员工（`executors=`）做完了的两种（今日完成、今日动态、可验收）和正在做的
 * （正在运行），按全部时间读（`period=all`）。看板的时间窗按建卡时间算，月初建、今天做完的卡不能被它挡在
 * 外面。服务端一次最多给最近更新的 200 张，所以每种状态各读一次：工作区里别人的卡、别的状态的卡挤不掉这几种。
 * 一个人的员工一种状态超过 200 张才会少数。
 *
 * 键在 `["tasks"]` 下面：看板和对话里的交付卡改了卡（验收、退回、归档）时一起刷新，首页的数跟着变。
 */
export const workbenchTasksQueryOptions = (employees: readonly string[]) =>
  queryOptions({
    queryKey: ["tasks", "workbench", employees],
    queryFn: async () => {
      if (employees.length === 0) return [];
      const executors = employees.map(encodeURIComponent).join(",");
      const pages = await Promise.all(
        WORKBENCH_STATUSES.map((status) =>
          client<TodayTask[]>(
            `/api/tasks?period=all&status=${status}&executors=${executors}`,
            "tasks",
            { fallback: "读不到今天的任务。" },
          ),
        ),
      );
      // 两次读之间卡换了状态时可能两边都有，按 id 只留一张。
      return [...new Map(pages.flat().map((task) => [task.id, task])).values()];
    },
    refetchInterval: 30_000,
  });
