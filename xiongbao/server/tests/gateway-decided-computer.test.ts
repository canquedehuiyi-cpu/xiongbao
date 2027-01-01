import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { AuditStore } from "../src/audit";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import type { ActionPolicy } from "../src/computer/policy";
import { createDeviceComputerProvider } from "../src/devices/selection";
import { runAsTenant } from "../src/tenant/context";

/*
 * 下载和预览只去这一步定下来的那台电脑：审批放行的时候本人改用了另一台，也不再找一次、不去另一台。预览还要先核对
 * 版本，核对、转换、取回都在同一台。
 */
const OWNER = "owner-1";
const BOT = "bot-1";
const ENFORCE: ActionPolicy = { mode: "enforce", deny: [], allow: ["true"] };
const bytes = new TextEncoder().encode("甲");
const sha256 = createHash("sha256").update(bytes).digest("hex");

function gatewayThatMoves() {
  const went: string[] = [];
  let moved = false;
  const gateway = createComputerGateway({
    provider: createDeviceComputerProvider(),
    auditStore: { insert: async () => undefined } as unknown as AuditStore,
    policy: () => ENFORCE,
    resolveDevice: async () => ({
      tenantId: OWNER,
      deviceId: moved ? "desktop" : "laptop",
    }),
    // 审批放行的时候本人改用了另一台。
    approvalGate: async () => {
      moved = true;
      return undefined;
    },
    transport: {
      post: async (base: string, _seat: unknown, path: string) => {
        went.push(`${base} ${path}`);
        return { path: ".xb-preview/0123456789abcdef-1.pdf" };
      },
      download: async (base: string, ...rest: unknown[]) => {
        went.push(
          `${base} ${rest.find((each) => String(each).startsWith("/files"))}`,
        );
        return { body: new Blob([bytes]).stream(), bytes: bytes.byteLength };
      },
    } as never,
  } as never);
  return { gateway, went };
}
const seat = personSeat(OWNER, BOT);
const actor = { id: OWNER, userId: OWNER };

test("下载：批准以后换了电脑，只去定下来的那台", () =>
  runAsTenant(OWNER, async () => {
    const { gateway, went } = gatewayThatMoves();
    await gateway
      .downloadFile(seat, actor, { path: "a.txt" })
      .catch((error) => went.push(`出错 ${error}`));
    expect(went.length).toBeGreaterThan(0);
    expect(went.every((each) => each.includes("laptop"))).toBe(true);
  }));

test("预览：核对版本、转换、再核对、取回，都在定下来的那台", () =>
  runAsTenant(OWNER, async () => {
    const { gateway, went } = gatewayThatMoves();
    await gateway
      .previewPdf(seat, actor, { path: "a.docx", version: sha256 })
      .catch((error) => went.push(`出错 ${error}`));
    expect(went.length).toBeGreaterThan(0);
    expect(went.every((each) => each.includes("laptop"))).toBe(true);
  }));
