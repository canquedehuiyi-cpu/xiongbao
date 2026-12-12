import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { securityHeaders } from "../src/security-headers";
import { testEnvironment } from "./support/environment";

/*
 * 交付前审计（Antigravity P1-1，2026-12-12）：主站页面和 /api 没有任何安全响应头——可以被别的网站嵌进 iframe
 * 做点击劫持，也没有 nosniff、Referrer-Policy。全局补上；路由自己设过的（附件、内容预览的 CSP）不覆盖。
 */
function app() {
  const args: never[] = Array.from({ length: 18 }) as never[];
  args[0] = loadConfig(testEnvironment()) as never;
  args[1] = {
    handler: () => new Response(null, { status: 204 }),
    api: { getSession: async () => null },
  } as never;
  args[2] = { rolesForUser: async () => [] } as never;
  return createApp(...(args as unknown as Parameters<typeof createApp>));
}

describe("security headers", () => {
  test("API answers carry the baseline headers", async () => {
    const response = await app().request("http://xiongbao.test/api/me");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(response.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'self'",
    );
  });

  test("a route's own policy is kept, and its framing rule is not doubled", async () => {
    const own = new Hono();
    own.use("*", securityHeaders());
    own.get("/file", (context) => {
      context.header(
        "content-security-policy",
        "default-src 'none'; frame-ancestors 'none'",
      );
      context.header("referrer-policy", "no-referrer");
      return context.text("x");
    });
    own.get("/plain", (context) => context.text("x"));
    const file = await own.request("http://xiongbao.test/file");
    expect(file.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(file.headers.get("referrer-policy")).toBe("no-referrer");
    expect(file.headers.get("x-frame-options")).toBeNull();
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    const plain = await own.request("http://xiongbao.test/plain");
    expect(plain.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });

  /*
   * Bun 里 `Response.redirect`、`fetch` 回来的响应头其实都能改，拿它们测不到放过的分支。这里把响应的
   * headers 换成写入就抛错的 Headers，和真正不可变的头（比如别的运行时里的 Response.redirect）表现一致。
   */
  test("a response whose headers cannot be changed is passed through untouched", async () => {
    class FrozenHeaders extends Headers {
      override set(): never {
        throw new TypeError("immutable headers");
      }
      override append(): never {
        throw new TypeError("immutable headers");
      }
    }
    const own = new Hono();
    own.use("*", securityHeaders());
    own.get("/frozen", () => {
      const response = new Response(null, {
        status: 302,
        headers: { location: "http://xiongbao.test/x" },
      });
      const frozen = new FrozenHeaders(response.headers);
      Object.defineProperty(response, "headers", { value: frozen });
      return response;
    });
    const response = await own.request("http://xiongbao.test/frozen");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("http://xiongbao.test/x");
    expect(response.headers.get("x-frame-options")).toBeNull();
  });
});
