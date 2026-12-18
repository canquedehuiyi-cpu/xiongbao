/*
 * 聊天应用群聊话题的专属对话（0011，借鉴 DeepSeek super-agent 的群聊准入）：`channels` 加一列。
 *
 * - `im_thread`（text，可空）：这段对话是哪个群聊话题的专属对话，格式
 *   `feishu:<连接>:<群>:<话题根消息>`；每人每位员工一段（`ChannelStore.forImThread`）。
 *   这段对话的回复会发回群里，所以「本人与这位员工的私聊」（`direct`）永远不选它，
 *   员工列表也不把它当成与这位员工的对话。
 * - 已有数据：全部为 NULL，行为不变。
 * - 索引：按话题查找只发生在群里有人 @ 机器人时，并且先按成员和员工收窄；只给非空行建部分索引。
 * - 授权：表级的增删改查授权已覆盖新列，行级安全策略按行生效，无需另写 GRANT 或 POLICY。
 *
 * 回滚：
 *   DROP INDEX IF EXISTS "public"."channels_im_thread_idx";
 *   ALTER TABLE "public"."channels" DROP COLUMN "im_thread";
 */
ALTER TABLE "public"."channels" ADD COLUMN "im_thread" text;
--> statement-breakpoint
CREATE INDEX "channels_im_thread_idx" ON "public"."channels" USING btree ("im_thread") WHERE "im_thread" IS NOT NULL;
