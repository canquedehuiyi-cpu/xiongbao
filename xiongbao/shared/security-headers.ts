/**
 * 全站基础安全响应头的取值（交付前审计，2026-12-12），server 和安装版的 app/serve.ts 共用一份。
 *
 * - server：`server/src/security-headers.ts` 的中间件按这几个值补头，路由自己设过的不覆盖。
 * - 安装版、桌面版：`app/serve.ts` 自己给页面和静态文件，不经过 server 的中间件，在那里补上同样的头；
 *   `/api` 转发回来的响应原样交回，头由 server 加。
 */
export const NOSNIFF = "nosniff";
export const REFERRER_POLICY = "strict-origin-when-cross-origin";
/** 只许本站嵌入。旧浏览器看 X-Frame-Options，新浏览器以 CSP 的 frame-ancestors 为准。 */
export const FRAME_ANCESTORS_SELF = "frame-ancestors 'self'";
export const FRAME_OPTIONS = "SAMEORIGIN";

/** 没有路由自己策略时要补齐的全部四个头。 */
export const BASELINE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": NOSNIFF,
  "referrer-policy": REFERRER_POLICY,
  "content-security-policy": FRAME_ANCESTORS_SELF,
  "x-frame-options": FRAME_OPTIONS,
};
