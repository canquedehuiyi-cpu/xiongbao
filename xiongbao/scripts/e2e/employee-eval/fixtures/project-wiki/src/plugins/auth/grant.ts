import { policyFor } from "./policy";

// 插件授权：用户点「允许」之后，给插件记下它被允许做哪些事。
const granted = new Map<string, Set<string>>();

export function grantPlugin(pluginId: string, wanted: string[]): string[] {
  const allowed = policyFor(pluginId).filter((item) => wanted.includes(item));
  granted.set(pluginId, new Set(allowed));
  return allowed;
}

export function isGranted(pluginId: string, permission: string): boolean {
  return granted.get(pluginId)?.has(permission) ?? false;
}

export function revokePlugin(pluginId: string): void {
  granted.delete(pluginId);
}
