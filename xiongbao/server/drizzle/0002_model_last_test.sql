/*
 * 模型最近一次测试结果（0002，设置整合 PR3 · 服务器例外 2）：`model_registry` 加四列，页面不必重新探测就能显示。
 *
 * - `last_test_at`（timestamptz，可空）：最近一次测试的时间；从没测过为空。
 * - `last_test_ok`（boolean，可空）：通过与否。
 * - `last_test_status`（integer，可空）：提供方回的 HTTP 状态；没有回应（吊销、被拒、连不上）为空。
 * - `last_test_reason`（text，可空）：失败时的一句话原因，至多 200 字（CHECK）；从不存响应正文或密钥。
 * - 已有数据：不回填，旧的行四列都为空，即「没测过」。
 * - 授权：表级的增删改查授权已覆盖新列，无需另写 GRANT。
 *
 * 回滚：
 *   ALTER TABLE "public"."model_registry" DROP CONSTRAINT "model_registry_last_test_reason_short";
 *   ALTER TABLE "public"."model_registry" DROP COLUMN "last_test_reason";
 *   ALTER TABLE "public"."model_registry" DROP COLUMN "last_test_status";
 *   ALTER TABLE "public"."model_registry" DROP COLUMN "last_test_ok";
 *   ALTER TABLE "public"."model_registry" DROP COLUMN "last_test_at";
 */
ALTER TABLE "public"."model_registry" ADD COLUMN "last_test_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "public"."model_registry" ADD COLUMN "last_test_ok" boolean;
--> statement-breakpoint
ALTER TABLE "public"."model_registry" ADD COLUMN "last_test_status" integer;
--> statement-breakpoint
ALTER TABLE "public"."model_registry" ADD COLUMN "last_test_reason" text;
--> statement-breakpoint
ALTER TABLE "public"."model_registry" ADD CONSTRAINT "model_registry_last_test_reason_short" CHECK (char_length("last_test_reason") <= 200);
