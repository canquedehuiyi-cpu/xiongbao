/**
 * 企业微信原生 IM 通道部署开关与固定出站地址（路线图 T-12）。
 *
 * - `WECOM_ENABLED` 默认关闭：仅当显式配置为 `true` / `1` / `on`（不分大小写）时启用，
 *   保证存量部署零行为变化，随时可一键回退。
 * - 出站地址固定为企业微信官方接口 `https://qyapi.weixin.qq.com`，不接受用户自定义出站域名，防 SSRF。
 * - 备注：企业微信自建应用接收消息需配置公网 HTTPS 回调地址与企业可信 IP（规格 docs/specs/2026-11-16-im-channels.md §7）。
 */

export const WECOM_ENABLED_ENV = "WECOM_ENABLED";
export const WECOM_API_ORIGIN = "https://qyapi.weixin.qq.com";

export function wecomEnabled(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "on";
}
