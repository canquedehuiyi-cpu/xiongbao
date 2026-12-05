import { isGranted } from "../../plugins/auth/grant";

// 插件调用接口时，检查它有没有被授权做这件事；没有就拒绝。
export function pluginGuard(pluginId: string, permission: string): void {
  if (!isGranted(pluginId, permission)) {
    throw new Error(`插件 ${pluginId} 没有被授权：${permission}`);
  }
}
