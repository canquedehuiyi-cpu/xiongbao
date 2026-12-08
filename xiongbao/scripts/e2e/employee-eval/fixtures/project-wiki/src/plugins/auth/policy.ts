// 插件授权的规则表：每个插件最多能申请哪些权限。
const limits: Record<string, string[]> = {
  "note-export": ["notes.read"],
  "tag-cloud": ["notes.read", "tags.read"],
  "sync-helper": ["notes.read", "notes.write", "network"],
};

const DEFAULT_LIMIT = ["notes.read"];

export function policyFor(pluginId: string): string[] {
  return limits[pluginId] ?? DEFAULT_LIMIT;
}
