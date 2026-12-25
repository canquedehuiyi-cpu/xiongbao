/*
 * 只断开熊宝账号时，看板上派给岗位的卡也按来源停（0018）。
 *
 * - `board_cards` 加 `signed_in_with`：放卡时是凭哪种登录，意思和 0015 在例行任务上的一样。
 * - 加 `account_paused_at`：熊宝账号断开时停的，没人再来领；本人用原来的登录复核后清空。已经领走的也记，领它的那一轮
 *   没做成、放回来以后就不会又被领走。
 * - 已有数据：不动，留空，一律当看不出。
 * - 授权：表级授权已覆盖新列，行级安全策略按行生效，无需另写 GRANT 或 POLICY。
 *
 * 回滚：
 *   ALTER TABLE public.board_cards DROP COLUMN signed_in_with;
 *   ALTER TABLE public.board_cards DROP COLUMN account_paused_at;
 */
ALTER TABLE public.board_cards ADD COLUMN signed_in_with text;
--> statement-breakpoint
ALTER TABLE public.board_cards ADD COLUMN account_paused_at timestamptz;
