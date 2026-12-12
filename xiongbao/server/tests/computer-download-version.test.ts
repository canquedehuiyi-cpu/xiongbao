import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import { personSeat } from "../src/computer/computer-key";
import type { ComputerGateway } from "../src/computer/gateway";
import { WorkspaceNotFoundError } from "../src/computer/gateway";
import type { PolicyStore } from "../src/computer/policy-store";
import { createComputerRoutes } from "../src/computer/routes";

/*
 * 审计 F05：旧消息里的文件链接点开，拿到的是工作区里「现在」的那一份，哪怕它在保存之后被换过。
 *
 * 链接带上它指的那一版（`sha256`）时，下载路由先核对：内容一样才给；被改过（不论大小变没变）、
 * 被删了，都如实说出来，不悄悄给新的一版。没带版本的链接还是「当前版本」，行为不变。
 */

const member: AuthenticatedActor = {
  id: "user-1",
  email: "member@xiongbao.test",
  role: "user",
};

function asActor(): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", member);
    await next();
  };
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const encode = (text: string) => new TextEncoder().encode(text);

/** 交付核验.csv 的两版：一样 68 字节，内容不同（审计复现用的就是这种同大小改写）。 */
const FIRST = encode(
  "编号,项目,结果\n1,格式检查,通过\n2,核算,通过\n3,签字,待办\n",
);
const SECOND = encode(
  "编号,项目,结果\n1,格式检查,失败\n2,核算,失败\n3,签字,待办\n",
);
const LONGER = encode(
  "编号,项目,结果\n1,格式检查,通过\n2,核算,通过\n3,签字,已签字完成\n",
);

function gatewayServing(answer: () => Uint8Array) {
  const calls: string[] = [];
  const gateway = {
    seatFor: async (botId: string, personId: string) =>
      personSeat(personId, botId),
    downloadFile: async (
      _seat: unknown,
      _actor: unknown,
      input: { path: string },
    ) => {
      calls.push(input.path);
      const bytes = answer();
      return {
        body: new Blob([bytes as Uint8Array<ArrayBuffer>]).stream(),
        bytes: bytes.byteLength,
        name: input.path.split("/").pop() ?? "download",
      };
    },
  } as unknown as ComputerGateway;
  return { gateway, calls };
}

const app = (gateway: ComputerGateway) =>
  createComputerRoutes(gateway, {} as PolicyStore, asActor(), async () => true);

const linkFor = (version: string) =>
  `http://xiongbao.test/bot-17/files/download?path=${encodeURIComponent("交付核验.csv")}&sha256=${version}`;

describe("a download link that names the version it was made for", () => {
  test("the two fixtures are the audit's case: same size, different bytes", () => {
    expect(FIRST.byteLength).toBe(SECOND.byteLength);
    expect(sha256(FIRST)).not.toBe(sha256(SECOND));
  });

  test("unchanged file: downloads as before", async () => {
    const { gateway } = gatewayServing(() => FIRST);
    const response = await app(gateway).request(linkFor(sha256(FIRST)));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(response.headers.get("content-length")).toBe(
      String(FIRST.byteLength),
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(FIRST);
  });

  test("same-size rewrite: refuses with 'changed' and never sends the new bytes", async () => {
    const { gateway } = gatewayServing(() => SECOND);
    const response = await app(gateway).request(linkFor(sha256(FIRST)));

    expect(response.status).toBe(409);
    expect(response.headers.get("content-disposition")).toBeNull();
    await expect(response.json()).resolves.toMatchObject({
      version: "changed",
    });
  });

  test("replaced by different content of another size: refuses with 'changed'", async () => {
    const { gateway } = gatewayServing(() => LONGER);
    const response = await app(gateway).request(linkFor(sha256(FIRST)));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      version: "changed",
    });
  });

  test("deleted file: says it is gone, not a generic not-found", async () => {
    const gateway = {
      seatFor: async (botId: string, personId: string) =>
        personSeat(personId, botId),
      downloadFile: async () => {
        throw new WorkspaceNotFoundError("There is no file at 交付核验.csv.");
      },
    } as unknown as ComputerGateway;
    const response = await app(gateway).request(linkFor(sha256(FIRST)));

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({
      version: "missing",
    });
  });

  test("a link without a version is the current version, as before", async () => {
    const { gateway } = gatewayServing(() => SECOND);
    const response = await app(gateway).request(
      `http://xiongbao.test/bot-17/files/download?path=${encodeURIComponent("交付核验.csv")}`,
    );

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(SECOND);
  });

  test("a malformed version is refused before the computer is asked", async () => {
    const { gateway, calls } = gatewayServing(() => FIRST);
    const response = await app(gateway).request(linkFor("not-a-digest"));

    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
