/*
 * 任务是凭哪种登录安排的（0015）：五张表各加一列 `signed_in_with`。
 *
 * - `sessions`：这次登录是原来的方式（`own`）、熊宝账号（`xiongbao`），还是看不出（`unknown`）。
 * - `routines`、`automations`、`responsibilities`、`group_task_runs`：新建和重新打开时的登录。
 *   绑定用户的熊宝账号停用或注销时，只有 `own` 的照跑。
 * - 已有数据：不动，留空。留空的按时间认：绑定熊宝账号以前就有的算 `own`，以后的算 `unknown`。
 *   退回旧程序时写的行也留空，同样处理。
 * - 授权：表级授权已覆盖新列，行级安全策略按行生效，无需另写 GRANT 或 POLICY。
 *
 * 回滚：
 *   ALTER TABLE public.sessions DROP COLUMN signed_in_with;
 *   ALTER TABLE public.routines DROP COLUMN signed_in_with;
 *   ALTER TABLE public.automations DROP COLUMN signed_in_with;
 *   ALTER TABLE public.responsibilities DROP COLUMN signed_in_with;
 *   ALTER TABLE public.group_task_runs DROP COLUMN signed_in_with;
 */
ALTER TABLE public.sessions ADD COLUMN signed_in_with text;
--> statement-breakpoint
ALTER TABLE public.routines ADD COLUMN signed_in_with text;
--> statement-breakpoint
ALTER TABLE public.automations ADD COLUMN signed_in_with text;
--> statement-breakpoint
ALTER TABLE public.responsibilities ADD COLUMN signed_in_with text;
--> statement-breakpoint
ALTER TABLE public.group_task_runs ADD COLUMN signed_in_with text;
