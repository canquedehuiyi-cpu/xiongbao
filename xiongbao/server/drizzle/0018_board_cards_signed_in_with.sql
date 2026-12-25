/*
 * 只断开熊宝账号时，看板上派给岗位的卡也按来源停（0018）。
 *
 * - `board_cards` 加 `signed_in_with`：放卡时是凭哪种登录，意思和 0015 在例行任务上的一样。
 * - 加 `account_paused_at`：熊宝账号断开时停的，本人用原来的登录复核后清空。已经领走的也记，领它的那一轮没做成、放
 *   回来时就直接停着。
 * - `status` 多一种 `paused`：停着的卡。旧程序只领 `open` 的，退回旧程序以后也领不走它。
 * - 已有数据：留空，一律当看不出。只改撤过这条迁移时放起来的卡（见下）。
 * - 授权：表级授权已覆盖新列，行级安全策略按行生效，无需另写 GRANT 或 POLICY。
 *
 * 撤掉时停着的卡放成「已领走」，领走时间记成 9999 年：没有停着这个状态以后，旧程序既不会领，也不会当成卡死的放回来。
 * 再执行这条迁移时认出它们，照旧停着。
 *
 * 回滚：
 *   SELECT set_config('app.tenant_id', 'platform', true);
 *   UPDATE public.board_cards SET status = 'claimed', claimed_at = '9999-01-01Z' WHERE status = 'paused';
 *   ALTER TABLE public.board_cards DROP CONSTRAINT board_cards_status, ADD CONSTRAINT board_cards_status CHECK (status IN ('open', 'claimed'));
 *   ALTER TABLE public.board_cards DROP CONSTRAINT board_cards_claimed, ADD CONSTRAINT board_cards_claimed CHECK (status = 'open' OR claimed_at IS NOT NULL);
 *   ALTER TABLE public.board_cards DROP COLUMN signed_in_with;
 *   ALTER TABLE public.board_cards DROP COLUMN account_paused_at;
 */
ALTER TABLE public.board_cards ADD COLUMN signed_in_with text;
--> statement-breakpoint
ALTER TABLE public.board_cards ADD COLUMN account_paused_at timestamptz;
--> statement-breakpoint
ALTER TABLE public.board_cards
  DROP CONSTRAINT board_cards_status,
  ADD CONSTRAINT board_cards_status CHECK (status IN ('open', 'claimed', 'paused')),
  DROP CONSTRAINT board_cards_claimed,
  ADD CONSTRAINT board_cards_claimed CHECK (status <> 'claimed' OR claimed_at IS NOT NULL);
--> statement-breakpoint
SELECT set_config('app.tenant_id', 'platform', true);
--> statement-breakpoint
UPDATE public.board_cards
  SET status = 'paused', claimed_at = NULL, account_paused_at = now()
  WHERE status = 'claimed' AND claimed_at = '9999-01-01Z';
