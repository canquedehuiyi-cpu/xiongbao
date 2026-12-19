/*
 * 同一对象的事件合并成一轮（0013，借鉴 agent-autoloop「同一事项排队时新来的事件并进这一轮」）：两列。
 *
 * - `responsibility_events.subject`（text，可空）：事件说的是哪件事，GitHub 是 `owner/repo#编号`，
 *   Slack 是 `频道:线程`。由服务端从整份投递里读出，只含标识符字符；为空的事件从不合并。
 * - `responsibility_runs.merged_event_ids`（jsonb 数组，非空，默认 []）：这一轮还在排队时，
 *   同一长期职责、同一对象后来的事件并进这一轮，按到达先后记在这里，不再各开一轮。最多 9 项
 *   （连同 `event_id` 共 10 个事件），与应用层上限一致。
 * - 已有数据：不动（只加列，默认值是常量，不重写表）；旧事件 subject 为空，照旧一事件一轮。
 * - 授权：表级授权已覆盖新列，行级安全策略按行生效，无需另写 GRANT 或 POLICY。
 *
 * 回滚：
 *   ALTER TABLE public.responsibility_runs DROP CONSTRAINT responsibility_runs_merged_event_ids_shape;
 *   ALTER TABLE public.responsibility_runs DROP COLUMN merged_event_ids;
 *   ALTER TABLE public.responsibility_events DROP COLUMN subject;
 */
ALTER TABLE public.responsibility_events ADD COLUMN subject text;
--> statement-breakpoint
ALTER TABLE public.responsibility_runs ADD COLUMN merged_event_ids jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE public.responsibility_runs ADD CONSTRAINT responsibility_runs_merged_event_ids_shape CHECK (((jsonb_typeof(merged_event_ids) = 'array'::text) AND (jsonb_array_length(merged_event_ids) <= 9)));
