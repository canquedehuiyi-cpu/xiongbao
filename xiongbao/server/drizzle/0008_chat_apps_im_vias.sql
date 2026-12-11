/*
 * 扩展审批来源约束以支持企业微信与钉钉原生 IM 通道（0008，路线图 T-12）：
 *
 * - 复用 0007 已建立的 `chat_connections` / `chat_identities` / `chat_link_codes` 表（平台约束已含
 *   `feishu` / `wecom` / `dingtalk`）与 `credential_kind = 'chat_app'` 保险库凭据。
 * - 将 `approval_requests.approval_decided_via_check` 扩展为包含 `wecom` 与 `dingtalk`，
 *   使企业微信模板卡片与钉钉 Stream 交互卡片的一键审批能够准确落库审计来源。
 *
 * 回滚：
 *   SELECT set_config('app.tenant_id', 'platform', true);
 *   UPDATE "public"."approval_requests" SET decided_via = 'web' WHERE decided_via IN ('wecom', 'dingtalk');
 *   ALTER TABLE "public"."approval_requests" DROP CONSTRAINT "approval_decided_via_check";
 *   ALTER TABLE "public"."approval_requests" ADD CONSTRAINT "approval_decided_via_check" CHECK ((decided_via = ANY (ARRAY['web'::text, 'wechat'::text, 'slack'::text, 'teams'::text, 'feishu'::text])));
 */
ALTER TABLE public.approval_requests DROP CONSTRAINT IF EXISTS approval_decided_via_check;
--> statement-breakpoint
ALTER TABLE public.approval_requests ADD CONSTRAINT approval_decided_via_check CHECK ((decided_via = ANY (ARRAY['web'::text, 'wechat'::text, 'slack'::text, 'teams'::text, 'feishu'::text, 'wecom'::text, 'dingtalk'::text])));
