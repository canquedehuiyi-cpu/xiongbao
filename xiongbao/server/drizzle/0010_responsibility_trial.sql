/*
 * 长期职责的试运行档（0010，借鉴 DeepSeek super-agent 的观察模式）：`responsibilities` 加一列。
 *
 * - `trial`（boolean，非空，默认 false）：为 true 时这条长期职责的运行只读（与主动巡检同一套只读限制），
 *   每次运行列出「本来会做的事」，不真动手。新建的长期职责由应用层默认设为 true。
 * - 已有数据：取默认值 false，即照旧真动手，行为不变。
 * - 授权：表级的增删改查授权已覆盖新列，行级安全策略按行生效，无需另写 GRANT 或 POLICY。
 *
 * 回滚：
 *   ALTER TABLE "public"."responsibilities" DROP COLUMN "trial";
 */
ALTER TABLE "public"."responsibilities" ADD COLUMN "trial" boolean DEFAULT false NOT NULL;
