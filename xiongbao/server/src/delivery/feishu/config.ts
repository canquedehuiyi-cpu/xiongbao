/**
 * 飞书原生 IM 通道部署开关与固定出站白名单（路线图 T-11）。
 *
 * - `FEISHU_ENABLED` 默认关闭：仅当显式配置为 `true` / `1` / `on`（不分大小写）时启用，
 *   保证存量部署零行为变化，随时可一键回退。
 * - 出站地址固定为国内飞书开放平台 `https://open.feishu.cn` 及其 `/callback/ws/endpoint` 返回的
 *   `wss://*.feishu.cn` 长连接地址，不接受用户自定义出站域名，防止 SSRF。
 */

export const FEISHU_ENABLED_ENV = "FEISHU_ENABLED";
export const FEISHU_API_ORIGIN = "https://open.feishu.cn";

export function feishuEnabled(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "on";
}

export function isAllowedFeishuWsUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "wss:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host === "open.feishu.cn" || host.endsWith(".feishu.cn");
}
