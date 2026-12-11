/*
 * 自动任务的专属对话（0005）：每个自动任务记住自己的对话，触发结果都进这个对话，
 * 不再进本人和员工的单聊（docs/specs/2026-12-11-automation-own-conversation-design.md）。
 *
 * - `automations.channel_id`：这个自动任务的专属对话。NULL 表示还没有，下次触发时建。
 *   外键 `ON DELETE SET NULL`：对话被删掉后这里清空，下次触发重建一个。
 * - `automations_channel_id_idx`：按对话找回它属于哪个自动任务时用。
 * - `channels.automation_id`：对话自己记着它是哪个自动任务的专属对话，永久保留：自动任务换了员工、
 *   被删掉以后，旧对话也不会变回单聊。不加外键，删除自动任务时这一列不清空。单聊查找和对话列表按它排除。
 * - 已有数据：不动。已有自动任务的 `channel_id` 为 NULL，下次触发时建专属对话。
 *
 * 回滚：
 *   ALTER TABLE "public"."channels" DROP COLUMN automation_id;
 *   DROP INDEX "public"."automations_channel_id_idx";
 *   ALTER TABLE "public"."automations" DROP CONSTRAINT automations_channel_id_channels_id_fk;
 *   ALTER TABLE "public"."automations" DROP COLUMN channel_id;
 */
ALTER TABLE public.automations ADD COLUMN channel_id text;
--> statement-breakpoint
ALTER TABLE ONLY public.automations
    ADD CONSTRAINT automations_channel_id_channels_id_fk FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX automations_channel_id_idx ON public.automations USING btree (channel_id);
--> statement-breakpoint
ALTER TABLE public.channels ADD COLUMN automation_id text;
