/*
 * 只断开熊宝账号时，主动巡检也按来源停；停着等本人决定的流程记下断开过（0017）。
 *
 * - `proactive_settings` 加 `signed_in_with` 和 `account_paused_at`，意思和 0015、0016 在例行任务上的一样。
 * - `group_task_runs` 加 `account_paused_at`：断开时停着等本人决定的运行。恢复或换绑以后，仍要本人用原来的登录
 *   来决定才接着跑；复核过就清空。
 * - 员工心跳的来源和暂停时间跟它的设置一起存在 `agents.configuration.heartbeat` 里，自己安排的跟进存在
 *   `work_items.payload` 里，都不用加列。
 * - 已有数据：不动，留空，一律当看不出。
 * - 授权：表级授权已覆盖新列，行级安全策略按行生效，无需另写 GRANT 或 POLICY。
 *
 * 回滚：
 *   ALTER TABLE public.proactive_settings DROP COLUMN signed_in_with;
 *   ALTER TABLE public.proactive_settings DROP COLUMN account_paused_at;
 *   ALTER TABLE public.group_task_runs DROP COLUMN account_paused_at;
 */
ALTER TABLE public.proactive_settings ADD COLUMN signed_in_with text;
--> statement-breakpoint
ALTER TABLE public.proactive_settings ADD COLUMN account_paused_at timestamptz;
--> statement-breakpoint
ALTER TABLE public.group_task_runs ADD COLUMN account_paused_at timestamptz;
