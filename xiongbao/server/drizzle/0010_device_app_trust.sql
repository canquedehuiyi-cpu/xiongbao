/*
 * 本机应用的只读声明要本人信任才算数（0010）：`registered_devices.trusted_app_refs`。
 *
 * - 本机 MCP 工具自己声明的 `readOnlyHint` 是第三方的自述，写错就会让写操作免审批执行
 *   （同类问题见 passenger 0.5.7：智能体的「只读」数据库访问在多种数据库上并没有守住）。
 *   所以只读工具免审批多了一个前提：这个应用在本人的信任名单里。名单按应用引用（`app_…`）记，
 *   由本人在网页「设置 › 我的设备」里开关，心跳只改写 `apps`，不碰这一列。
 * - 新列默认空数组：已有的和新登记的本机应用一律先逐次审批，直到本人打开「只读免审」。
 * - 形状约束与 `apps` 相同：必须是数组，最多 50 项。
 * - 已有数据：不动（只加列，默认值是常量，不重写表）。
 *
 * 回滚：
 *   ALTER TABLE public.registered_devices DROP CONSTRAINT registered_devices_trusted_app_refs_shape;
 *   ALTER TABLE public.registered_devices DROP COLUMN trusted_app_refs;
 */
ALTER TABLE public.registered_devices ADD COLUMN trusted_app_refs jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE public.registered_devices ADD CONSTRAINT registered_devices_trusted_app_refs_shape CHECK (((jsonb_typeof(trusted_app_refs) = 'array'::text) AND (jsonb_array_length(trusted_app_refs) <= 50)));
