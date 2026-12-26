/*
 * 只断开熊宝账号时替本人暂停的任务，记下是什么时候停的（0016）：三张表各加一列 `account_paused_at`。
 *
 * - 有值而且还关着的，是熊宝账号断开时停的，不是本人自己关的；复核恢复的列表靠它认。重新打开就清空。
 * - 已有数据：不动，留空。
 * - 更正 0015 的说明：`signed_in_with` 留空的一律当看不出，不再按时间认；早先建的也可能后来用别的登录改过，绑定
 *   也可以换。
 * - 授权：表级授权已覆盖新列，行级安全策略按行生效，无需另写 GRANT 或 POLICY。
 *
 * 回滚：
 *   ALTER TABLE public.routines DROP COLUMN account_paused_at;
 *   ALTER TABLE public.automations DROP COLUMN account_paused_at;
 *   ALTER TABLE public.responsibilities DROP COLUMN account_paused_at;
 */
ALTER TABLE public.routines ADD COLUMN account_paused_at timestamptz;
--> statement-breakpoint
ALTER TABLE public.automations ADD COLUMN account_paused_at timestamptz;
--> statement-breakpoint
ALTER TABLE public.responsibilities ADD COLUMN account_paused_at timestamptz;
