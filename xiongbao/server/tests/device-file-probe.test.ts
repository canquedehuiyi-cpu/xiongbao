import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { createRunnerExecutor } from "../../runner/src/execute";
import { createRootRegistry } from "../../runner/src/roots";
import {
  changesNothing,
  DEVICE_CHECK_READ_MAX_BYTES,
} from "../../shared/runner-actions";
import type { AuditStore } from "../src/audit";
import { botSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import type { ActionPolicy } from "../src/computer/policy";
import type { ComputerProvider } from "../src/computer/provider";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDeviceChannel } from "../src/devices/channel";
import {
  CHECK_READ_MAX,
  checkWorkspaceFiles,
  createGatewayFileReader,
  verifyWorkspaceFiles,
} from "../src/tasks/file-evidence";

/**
 * 路线图 T-03 配对个人电脑端只读文件校验探针端到端测试：
 * 串联真实 `createRunnerExecutor` → `DeviceChannel` → `createRunnerTransport` →
 * `createComputerGateway` → `verifyWorkspaceFiles` / `checkWorkspaceFiles` / `createGatewayFileReader`，
 * 验证：
 * 1. 默认 `statFile` / `readForCheck`（不带 `allowDevice`）仍返回 null 且不发帧，保障复跑门与内容页兼容；
 * 2. 显式 `allowDevice: true` 时可实时核验配对设备工作区与绑定项目目录中的真实 CSV / JSON / XLSX 文件；
 * 3. 设备离线或旧版 Runner 不支持探针时以 `durable: false` 优雅降级为 `unverified`，绝不排队或暂停设备。
 */

const scratch = mkdtempSync(join(tmpdir(), "xiongbao-device-probe-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const utf8 = (text: string) => new TextEncoder().encode(text);

function buildZip(entries: Record<string, string | Uint8Array>): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = utf8(name);
    const raw = typeof content === "string" ? utf8(content) : content;
    const compressed = deflateRawSync(raw);
    const checksum = crc32(raw) >>> 0;

    const local = new Uint8Array(30 + nameBytes.length + compressed.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(compressed, 30 + nameBytes.length);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.length;
  }

  const cdSize = cdParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, Object.keys(entries).length, true);
  ev.setUint16(10, Object.keys(entries).length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.length);
  let cursor = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

const VALID_XLSX = buildZip({
  "[Content_Types].xml":
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  "xl/workbook.xml":
    '<?xml version="1.0" encoding="UTF-8"?><workbook><sheets><sheet name="Sheet1" sheetId="1"/></sheets></workbook>',
  "xl/worksheets/sheet1.xml":
    '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>季度营收</t></is></c></row></sheetData></worksheet>',
});

const BROKEN_XLSX = utf8("not a zip archive at all");

const PERMISSIVE: ActionPolicy = {
  mode: "enforce",
  deny: [],
  allow: ["true"],
};

const noopAudit: AuditStore = {
  insert: async () => {},
};

const unusedProvider: ComputerProvider = {
  name: "unused",
  isolation: "per-person",
  locate: async () => {
    throw new Error("device mode must not locate container provider");
  },
  status: async (seat) => ({ botId: seat.botId, state: "ready" }),
  stop: async () => ({ wasRunning: false }),
  reset: async () => ({ cleared: false }),
  list: async () => [],
};

function wireDeviceFixture(options?: {
  online?: boolean;
  legacyRunner?: boolean;
  withProject?: boolean;
}) {
  const dir = mkdtempSync(join(scratch, "e2e-"));
  const dataDir = join(dir, "data");
  const workspace = join(dataDir, "runner-workspace");
  const projectDir = join(dir, "project");
  mkdirSync(join(workspace, "out"), { recursive: true });
  mkdirSync(join(projectDir, "deliverables"), { recursive: true });

  const registry = createRootRegistry({ dataDir, privatePaths: [dataDir] });
  const projectRoot = registry.add("项目仓库", projectDir, "write");
  const executor = createRunnerExecutor(workspace, undefined, registry);

  const target = { tenantId: "tenant-1", deviceId: "mac-1" };
  const dispatchedFrames: Record<string, unknown>[] = [];
  const channel = createDeviceChannel();

  if (options?.online !== false) {
    channel.attach(target, {
      send(raw: string) {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        dispatchedFrames.push(frame);
        if (frame.type !== "action") return;
        const id = String(frame.id);
        const action = String(frame.action);
        const payload = frame.payload;
        if (options?.legacyRunner) {
          queueMicrotask(() => {
            channel.settle(target, {
              type: "result",
              id,
              ok: false,
              error: `Nothing on this machine handles "${action}".`,
            });
          });
          return;
        }
        void executor({ action, payload }).then((outcome) => {
          channel.settle(target, {
            type: "result",
            id,
            ok: outcome.ok,
            ...(outcome.ok
              ? { output: outcome.output }
              : { error: outcome.error }),
          });
        });
      },
    });
  }

  const transport = createRunnerTransport(channel);
  const gateway = createComputerGateway({
    provider: unusedProvider,
    transport,
    auditStore: noopAudit,
    policy: () => PERMISSIVE,
    resolveDevice: async () => target,
    ...(options?.withProject
      ? {
          projects: {
            resolve: async () => ({
              ok: true as const,
              projectId: "proj-1",
              rootRef: projectRoot.ref,
              writable: true,
            }),
          },
        }
      : {}),
  });

  return {
    gateway,
    workspace,
    projectDir,
    dispatchedFrames,
    seat: botSeat("bot-1"),
  };
}

describe("T-03 paired-device read-only file verification probe", () => {
  test("files.stat 与 files.read_bytes 登记为只读无副作用动作", () => {
    expect(changesNothing("files.stat")).toBe(true);
    expect(changesNothing("files.read_bytes")).toBe(true);
  });

  test("不带 allowDevice 时保持既有契约（返回 null 且零发帧），避免影响复跑门与内容页", async () => {
    const { gateway, workspace, dispatchedFrames, seat } = wireDeviceFixture();
    writeFileSync(join(workspace, "out", "ok.csv"), "a,b\n1,2\n");

    expect(await gateway.statFile(seat, { path: "out/ok.csv" })).toBeNull();
    expect(
      await gateway.readForCheck(seat, { path: "out/ok.csv", maxBytes: 1024 }),
    ).toBeNull();
    expect(dispatchedFrames).toHaveLength(0);
  });

  test("配对设备在线时，证据门完整核验真实文件（合法 XLSX/CSV 通过，损坏 XLSX、空文件与缺失文件被拦截）", async () => {
    const { gateway, workspace, dispatchedFrames } = wireDeviceFixture();
    writeFileSync(join(workspace, "out", "valid.xlsx"), VALID_XLSX);
    writeFileSync(join(workspace, "out", "broken.xlsx"), BROKEN_XLSX);
    writeFileSync(join(workspace, "out", "empty.csv"), "");
    writeFileSync(
      join(workspace, "out", "good.csv"),
      "姓名,销售额\n张三,100\n",
    );
    writeFileSync(join(workspace, "out", "bad.json"), '{"broken": [1, 2');

    const verify = await verifyWorkspaceFiles({
      tenantId: "tenant-1",
      agentId: "bot-1",
      paths: [
        "out/valid.xlsx",
        "out/broken.xlsx",
        "out/empty.csv",
        "out/missing.docx",
      ],
      probe: async ({ tenantId, agentId, path }) =>
        gateway.statFile(await gateway.seatFor(agentId, tenantId), {
          path,
          allowDevice: true,
        }),
      reader: createGatewayFileReader(gateway),
    });

    expect(verify.unverified).toEqual([]);
    expect(verify.failures).toEqual([
      expect.objectContaining({ path: "out/broken.xlsx", reason: "invalid" }),
      { path: "out/empty.csv", reason: "empty" },
      { path: "out/missing.docx", reason: "missing" },
    ]);

    const formatCheck = await checkWorkspaceFiles({
      tenantId: "tenant-1",
      agentId: "bot-1",
      files: ["out/good.csv", "out/bad.json"],
      summaries: [],
      skip: new Set(),
      reader: async ({ tenantId, agentId, path, signal }) =>
        gateway.readForCheck(
          await gateway.seatFor(agentId, tenantId),
          { path, maxBytes: CHECK_READ_MAX, allowDevice: true },
          signal,
        ),
    });

    expect(formatCheck.refusal?.path).toBe("out/bad.json");
    expect(
      dispatchedFrames.some((frame) => frame.action === "files.stat"),
    ).toBe(true);
    expect(
      dispatchedFrames.some((frame) => frame.action === "files.read_bytes"),
    ).toBe(true);
  });

  test("绑定项目目录时探针指向项目根而非默认工作区", async () => {
    const { gateway, projectDir } = wireDeviceFixture({ withProject: true });
    writeFileSync(join(projectDir, "deliverables", "report.xlsx"), VALID_XLSX);

    const verify = await verifyWorkspaceFiles({
      tenantId: "tenant-1",
      agentId: "bot-1",
      paths: ["deliverables/report.xlsx"],
      probe: async ({ tenantId, agentId, path }) =>
        gateway.statFile(await gateway.seatFor(agentId, tenantId), {
          path,
          allowDevice: true,
        }),
      reader: createGatewayFileReader(gateway),
    });

    expect(verify).toEqual({ failures: [], unverified: [] });
  });

  test("设备离线或运行旧版 Runner 时优雅降级为 unverified，绝不误判为缺失", async () => {
    for (const fixture of [
      wireDeviceFixture({ online: false }),
      wireDeviceFixture({ legacyRunner: true }),
    ]) {
      const verify = await verifyWorkspaceFiles({
        tenantId: "tenant-1",
        agentId: "bot-1",
        paths: ["out/report.xlsx"],
        probe: async ({ tenantId, agentId, path }) =>
          fixture.gateway.statFile(
            await fixture.gateway.seatFor(agentId, tenantId),
            {
              path,
              allowDevice: true,
            },
          ),
        reader: createGatewayFileReader(fixture.gateway),
      });
      expect(verify).toEqual({ failures: [], unverified: ["out/report.xlsx"] });
    }
  });

  test("超过 maxBytes 返回 too-large，而超出设备单帧 5 MB 上限但未超调用方 20 MB 上限时降级为 null（unverified）", async () => {
    const { gateway, workspace, seat } = wireDeviceFixture();
    writeFileSync(join(workspace, "out", "medium.bin"), Buffer.alloc(128, 1));

    expect(
      await gateway.readForCheck(seat, {
        path: "out/medium.bin",
        maxBytes: 64,
        allowDevice: true,
      }),
    ).toBe("too-large");

    // 模拟大于 5 MiB、小于 20 MiB 的文件（无需实际写 6 MB 到磁盘，通过 transport 响应验证语义）
    const fakeGateway = createComputerGateway({
      provider: unusedProvider,
      transport: {
        call: async () => {
          throw new Error("unused");
        },
        post: async () =>
          ({
            status: "too-large",
            bytes: DEVICE_CHECK_READ_MAX_BYTES + 1024,
          }) as never,
        navigate: async () => {
          throw new Error("unused");
        },
        download: async () => {
          throw new Error("unused");
        },
      },
      auditStore: noopAudit,
      policy: () => PERMISSIVE,
      resolveDevice: async () => ({ tenantId: "tenant-1", deviceId: "mac-1" }),
    });

    expect(
      await fakeGateway.readForCheck(seat, {
        path: "out/deck.pptx",
        maxBytes: 20 * 1024 * 1024,
        allowDevice: true,
      }),
    ).toBeNull();
  });

  test("调用方 AbortSignal 已取消时保留超时错误语义而不吞为 null", async () => {
    const { gateway, seat } = wireDeviceFixture({ online: false });
    const ac = new AbortController();
    ac.abort(new Error("timeout"));
    await expect(
      gateway.readForCheck(
        seat,
        { path: "out/a.csv", maxBytes: 1024, allowDevice: true },
        ac.signal,
      ),
    ).rejects.toThrow();
  });
});
