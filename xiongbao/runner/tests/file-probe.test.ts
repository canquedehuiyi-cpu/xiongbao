import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_CHECK_READ_MAX_BYTES } from "../../shared/runner-actions";
import { createRunnerExecutor } from "../src/execute";
import { createRootRegistry } from "../src/roots";

/**
 * 路线图 T-03 设备端只读文件校验探针（`files.stat` / `files.read_bytes`）单测：
 * 覆盖工作区与只读/可写项目根目录、路径越界与符号链接逃逸拦截、字节上限裁剪与目录/缺失文件语义。
 */

const scratch = mkdtempSync(join(tmpdir(), "runner-file-probe-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function setup() {
  const dir = mkdtempSync(join(scratch, "case-"));
  const dataDir = join(dir, "data");
  const workspace = join(dataDir, "runner-workspace");
  const projectDir = join(dir, "project");
  const outsideFile = join(dir, "secret.txt");
  mkdirSync(join(workspace, "reports"), { recursive: true });
  mkdirSync(join(projectDir, "out"), { recursive: true });
  writeFileSync(outsideFile, "top-secret");
  writeFileSync(join(workspace, "reports", "summary.csv"), "a,b\n1,2\n");
  writeFileSync(join(workspace, "reports", "empty.csv"), "");
  writeFileSync(join(workspace, "reports", "big.bin"), Buffer.alloc(64, 0x41));
  symlinkSync(outsideFile, join(workspace, "reports", "escape.txt"));
  writeFileSync(join(projectDir, "out", "data.json"), '{"ok":true}');

  const registry = createRootRegistry({ dataDir, privatePaths: [dataDir] });
  const projectRoot = registry.add("项目目录", projectDir, "read");
  const execute = createRunnerExecutor(workspace, undefined, registry);
  return { execute, projectRoot, workspace };
}

describe("runner files.stat & files.read_bytes", () => {
  test("工作区文件与目录探测：存在、空文件、目录、缺失与越界路径", async () => {
    const { execute } = setup();

    expect(
      await execute({
        action: "files.stat",
        payload: { path: "reports/summary.csv" },
      }),
    ).toEqual({
      ok: true,
      output: { status: "ok", kind: "file", bytes: 8 },
    });

    expect(
      await execute({
        action: "files.stat",
        payload: { path: "reports/empty.csv" },
      }),
    ).toEqual({
      ok: true,
      output: { status: "ok", kind: "file", bytes: 0 },
    });

    expect(
      await execute({ action: "files.stat", payload: { path: "reports" } }),
    ).toMatchObject({
      ok: true,
      output: { status: "ok", kind: "folder" },
    });

    expect(
      await execute({
        action: "files.stat",
        payload: { path: "reports/missing.csv" },
      }),
    ).toEqual({
      ok: true,
      output: { status: "absent" },
    });

    // 路径穿越与指向工作区外部的符号链接必须统一收口为 absent，绝不泄露宿主机文件
    expect(
      await execute({
        action: "files.stat",
        payload: { path: "../../secret.txt" },
      }),
    ).toEqual({
      ok: true,
      output: { status: "absent" },
    });
    expect(
      await execute({
        action: "files.stat",
        payload: { path: "reports/escape.txt" },
      }),
    ).toEqual({
      ok: true,
      output: { status: "absent" },
    });
  });

  test("工作区只读字节读取：二进制无损 Base64、上限裁剪、目录与越界拦截", async () => {
    const { execute } = setup();

    const readOk = await execute({
      action: "files.read_bytes",
      payload: { path: "reports/summary.csv", maxBytes: 1024 },
    });
    expect(readOk).toEqual({
      ok: true,
      output: {
        status: "ok",
        bytes: 8,
        dataBase64: Buffer.from("a,b\n1,2\n").toString("base64"),
      },
    });

    const tooLarge = await execute({
      action: "files.read_bytes",
      payload: { path: "reports/big.bin", maxBytes: 16 },
    });
    expect(tooLarge).toEqual({
      ok: true,
      output: { status: "too-large", bytes: 64 },
    });

    // 超出硬上限 DEVICE_CHECK_READ_MAX_BYTES 的请求仍可安全钳制，小文件照常读出
    const clampedOk = await execute({
      action: "files.read_bytes",
      payload: {
        path: "reports/summary.csv",
        maxBytes: DEVICE_CHECK_READ_MAX_BYTES * 4,
      },
    });
    expect(clampedOk).toMatchObject({
      ok: true,
      output: { status: "ok", bytes: 8 },
    });

    // 非法 maxBytes 明确报错
    expect(
      await execute({
        action: "files.read_bytes",
        payload: { path: "reports/summary.csv", maxBytes: -1 },
      }),
    ).toEqual({
      ok: false,
      error: "maxBytes must be a non-negative number.",
    });

    // 目录、缺失与越界符号链接返回 absent
    for (const path of [
      "reports",
      "reports/missing.csv",
      "reports/escape.txt",
      "../secret.txt",
    ]) {
      expect(
        await execute({
          action: "files.read_bytes",
          payload: { path, maxBytes: 1024 },
        }),
      ).toEqual({
        ok: true,
        output: { status: "absent" },
      });
    }
  });

  test("只读项目根目录同样支持 files.stat 与 files.read_bytes，无需 writable 标志", async () => {
    const { execute, projectRoot } = setup();

    expect(
      await execute({
        action: "files.stat",
        payload: { path: "out/data.json", root: projectRoot.ref },
      }),
    ).toEqual({
      ok: true,
      output: { status: "ok", kind: "file", bytes: 11 },
    });

    expect(
      await execute({
        action: "files.read_bytes",
        payload: {
          path: "out/data.json",
          root: projectRoot.ref,
          maxBytes: 1024,
        },
      }),
    ).toEqual({
      ok: true,
      output: {
        status: "ok",
        bytes: 11,
        dataBase64: Buffer.from('{"ok":true}').toString("base64"),
      },
    });
  });

  test("生产分发器对 files.stat / files.read_bytes 旁路日志落盘，且直接调用 journal 也不留存 Base64 字节", async () => {
    const { Database } = await import("bun:sqlite");
    const { createRunnerDispatcher } = await import("../src/dispatch");
    const { createActionJournal } = await import("../src/journal");

    const { execute } = setup();
    const journalFile = join(
      mkdtempSync(join(scratch, "journal-")),
      "actions.sqlite",
    );
    const journal = createActionJournal(journalFile);
    const dispatch = createRunnerDispatcher(journal, execute);

    try {
      const sent: Record<string, unknown>[] = [];
      await dispatch(
        "tenant-1",
        {
          type: "action",
          id: "req-1",
          key: "probe-stat-1",
          action: "files.stat",
          payload: { path: "reports/summary.csv" },
        },
        (frame) => sent.push(frame),
      );
      await dispatch(
        "tenant-1",
        {
          type: "action",
          id: "req-2",
          key: "probe-read-1",
          action: "files.read_bytes",
          payload: { path: "reports/summary.csv", maxBytes: 1024 },
        },
        (frame) => sent.push(frame),
      );

      expect(sent).toHaveLength(2);
      expect(sent[0]).toMatchObject({
        type: "result",
        id: "req-1",
        ok: true,
        output: { status: "ok", kind: "file", bytes: 8 },
      });
      expect(sent[1]).toMatchObject({
        type: "result",
        id: "req-2",
        ok: true,
        output: {
          status: "ok",
          bytes: 8,
          dataBase64: Buffer.from("a,b\n1,2\n").toString("base64"),
        },
      });

      const ro = new Database(journalFile, { readonly: true });
      try {
        expect(
          ro
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM actions",
            )
            .get()?.count,
        ).toBe(0);
      } finally {
        ro.close();
      }

      // 纵深防御：即使直接经过 journal.execute，也不会将 dataBase64 写入 SQLite
      const directLive = await journal.execute(
        "tenant-1",
        "direct-read-1",
        {
          action: "files.read_bytes",
          payload: { path: "reports/summary.csv", maxBytes: 1024 },
        },
        execute,
      );
      expect(JSON.stringify(directLive)).toContain(
        Buffer.from("a,b\n1,2\n").toString("base64"),
      );

      const ro2 = new Database(journalFile, { readonly: true });
      try {
        const rows = ro2
          .query<{ outcome: string }, []>("SELECT outcome FROM actions")
          .all();
        expect(rows).toHaveLength(1);
        expect(rows[0]?.outcome).not.toContain("dataBase64");
        expect(rows[0]?.outcome).not.toContain(
          Buffer.from("a,b\n1,2\n").toString("base64"),
        );
      } finally {
        ro2.close();
      }

      const replayed = await journal.execute(
        "tenant-1",
        "direct-read-1",
        {
          action: "files.read_bytes",
          payload: { path: "reports/summary.csv", maxBytes: 1024 },
        },
        execute,
      );
      expect(replayed).toEqual({
        ok: false,
        error: "File probe bytes are not retained for replay.",
      });
    } finally {
      journal.close();
    }
  });
});
