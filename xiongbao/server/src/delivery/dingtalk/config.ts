/**
 * 钉钉 Stream 原生 IM 通道部署开关与固定出站白名单（路线图 T-12）。
 *
 * - `DINGTALK_ENABLED` 默认关闭：仅当显式配置为 `true` / `1` / `on`（不分大小写）时启用，
 *   保证存量部署零行为变化，随时可一键回退。
 * - 出站地址固定为钉钉开放平台 `https://api.dingtalk.com`、`https://oapi.dingtalk.com`
 *   以及 Stream 建连接口返回的 `wss://*.dingtalk.com` 长连接地址，不接受用户自定义域名，防 SSRF。
 */

export const DINGTALK_ENABLED_ENV = "DINGTALK_ENABLED";
export const DINGTALK_API_ORIGIN = "https://api.dingtalk.com";
export const DINGTALK_OAPI_ORIGIN = "https://oapi.dingtalk.com";

export function dingtalkEnabled(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "on";
}

export function isAllowedDingTalkWsUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "wss:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host === "dingtalk.com" || host.endsWith(".dingtalk.com");
}
