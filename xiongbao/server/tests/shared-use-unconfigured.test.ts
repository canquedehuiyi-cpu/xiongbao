import { describe, expect, test } from "bun:test";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { createPluginRoutes } from "../src/plugins/routes";
import { runAsTenant, withCapability } from "../src/tenant/context";

/**
 * 没配连接应用服务（没有 Composio、也没有 Arcade）时的共享使用读路由（终审 #53）。
 *
 * 原来这时共享使用路由整个不挂，前端读一位员工的团队账号记录拿到 Hono 的纯文本 404，只能写「读不到」。没有
 * broker 就没有 Shared 应用，也就没有记录：两条读路由回答空记录，收件箱仍只给持有能力的管理员。写路由照旧不挂。
 */

const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const MEMBER = "member-1";
const ADMIN = "admin-1";

function signedIn(
  actorId: string,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", {
      id: actorId,
      email: `${actorId}@xiongbao.test`,
      role: actorId === ADMIN ? "admin" : "user",
    } as never);
    await runAsTenant(actorId, () => next());
  };
}

/**
 * 管理员能力：真的 `adminCapability` 要读数据库里的角色，这里只按会话角色给。路由自己的判断
 * （`decisionRefusal`）照旧读请求帧里的能力。
 */
const adminScope = {
  adminCapability: (async (context, next) => {
    const actor = context.var.actor;
    if (actor?.role !== "admin") return next();
    await withCapability(actor.id, () => next());
  }) as MiddlewareHandler<{ Variables: AppVariables }>,
  adminActAsOwner: (async () => {
    throw new Error("这里用不到");
  }) as never,
  asAdminPlatform: (async () => {
    throw new Error("这里用不到");
  }) as never,
};

/** 不给第五个参数（`composio`）：这个部署没配连接应用服务。 */
function app(actorId: string) {
  return new Hono().route(
    "/api/plugins",
    createPluginRoutes(
      {} as never,
      signedIn(actorId),
      async () => true,
      {
        publicUrl: "https://xiongbao.example",
        appUrl: "https://app.example",
        encryptionKey: ENCRYPTION_KEY,
        personHasAccess: async () => true,
      },
      undefined,
      adminScope,
    ),
  );
}

describe("没配连接应用服务时，共享使用的读路由回答空记录", () => {
  test("一位员工的团队账号记录：空的应用和申请，不是 404", async () => {
    for (const actor of [MEMBER, ADMIN]) {
      const response = await app(actor).request(
        "/api/plugins/shared-use/bot/bot-1",
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
      expect(await response.json()).toEqual({ apps: [], pending: [] });
    }
  });

  test("收件箱：管理员得到空的申请列表", async () => {
    const response = await app(ADMIN).request("/api/plugins/shared-use");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ requests: [] });
  });

  test("收件箱仍只给持有能力的管理员：成员得到和配好时同一句拒绝", async () => {
    const response = await app(MEMBER).request("/api/plugins/shared-use");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "只有拥有插件管理权限的管理员可以处理访问申请。",
    });
  });

  test("写路由不挂：没有存储，申请和批准都无从谈起", async () => {
    const filed = await app(ADMIN).request("/api/plugins/shared-use", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        botId: "bot-1",
        serverId: "x",
        reason: "trigger",
      }),
    });
    expect(filed.status).toBe(404);
    const approved = await app(ADMIN).request(
      "/api/plugins/shared-use/r-1/approve",
      { method: "POST" },
    );
    expect(approved.status).toBe(404);
  });
});
