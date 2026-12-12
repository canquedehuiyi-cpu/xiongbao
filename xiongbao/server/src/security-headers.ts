import {
  FRAME_ANCESTORS_SELF,
  FRAME_OPTIONS,
  NOSNIFF,
  REFERRER_POLICY,
} from "@xiongbao/shared/security-headers";
import type { MiddlewareHandler } from "hono";

/**
 * 全站基础安全响应头（交付前审计，2026-12-12）：主站页面和 /api 原来一个都没有。
 *
 * - `X-Content-Type-Options: nosniff`：浏览器不猜类型。
 * - `Referrer-Policy: strict-origin-when-cross-origin`：跨站只带来源，不带路径和查询串。
 * - 只许本站嵌入：`X-Frame-Options: SAMEORIGIN` 加 `frame-ancestors 'self'`。本站页面在 iframe 里预览本站的
 *   文件照常可用；别的网站嵌不进来做点击劫持。
 *
 * 路由自己设过的不覆盖（附件、内容预览、本机浏览器登录页各有更严的 CSP）；它的 CSP 里已经写了
 * frame-ancestors 时，不再加 X-Frame-Options，免得两条规则打架。完整的 CSP（脚本、连接来源）要按前端
 * 实际加载的东西调，另做。取值在 shared/security-headers.ts，安装版的 app/serve.ts 给页面时也用同一份。WebSocket 握手（101）不加。写响应头时抛错的（按 Fetch 规范，`Response.redirect`、
 * `fetch` 回来的响应头是不可变的；Bun 里这两种其实能改，照常补上）原样放过，不让一个头把整个响应弄坏。
 */
export function securityHeaders(): MiddlewareHandler {
  return async (context, next) => {
    await next();
    const response = context.res;
    if (response.status === 101) return;
    try {
      const headers = response.headers;
      const setIfAbsent = (name: string, value: string) => {
        if (!headers.has(name)) headers.set(name, value);
      };
      setIfAbsent("x-content-type-options", NOSNIFF);
      setIfAbsent("referrer-policy", REFERRER_POLICY);
      const policy = headers.get("content-security-policy");
      if (policy === null) {
        headers.set("content-security-policy", FRAME_ANCESTORS_SELF);
        setIfAbsent("x-frame-options", FRAME_OPTIONS);
      } else if (!/frame-ancestors/i.test(policy)) {
        setIfAbsent("x-frame-options", FRAME_OPTIONS);
      }
    } catch {
      // 响应头不可变（写入抛 TypeError）：原样放过。
    }
  };
}
