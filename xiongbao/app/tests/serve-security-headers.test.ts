import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 安装版、桌面版的页面和静态文件由这个进程直接给，不经过 server 的安全头中间件
 * （server/src/security-headers.ts）。监听局域网地址时，没有防嵌入头的主站页面可以被别的网站嵌进 iframe
 * 做点击劫持，所以这里给页面和文件补上同样的头；/api 转发回来的响应原样交回，头由 server 自己加。
 */
async function probeAnswerHeaders(paths: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "xiongbao-serve-headers-"));
  const preload = join(directory, "probe.mjs");
  try {
    // 跑真实入口和请求处理函数；Bun.serve 和转发用的 fetch 都换成桩，不监听端口也不连 server。
    await writeFile(
      preload,
      `globalThis.fetch = async () => new Response("upstream", { headers: { "x-upstream": "1" } });
let probed = false;
Bun.serve = async (options) => {
  if (probed) return;
  probed = true;
  try {
    const answers = {};
    for (const path of ${JSON.stringify(paths)}) {
      const response = await options.fetch(new Request("http://localhost" + path), { timeout() {} });
      answers[path] = { status: response.status, headers: Object.fromEntries(response.headers) };
    }
    console.log("HEADERS_PROBE:" + JSON.stringify(answers));
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
};
`,
    );
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--no-env-file",
        "--preload",
        preload,
        "serve.ts",
      ],
      cwd: join(import.meta.dir, ".."),
      env: {},
      stdout: "pipe",
      stderr: "pipe",
    });
    const timeout = setTimeout(() => child.kill(), 5_000);
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      const line = stdout
        .split("\n")
        .find((entry) => entry.startsWith("HEADERS_PROBE:"));
      return JSON.parse(
        line?.slice("HEADERS_PROBE:".length) ?? "null",
      ) as Record<string, { status: number; headers: Record<string, string> }>;
    } finally {
      clearTimeout(timeout);
      child.kill();
      await child.exited;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("security headers on what this process answers itself", () => {
  test("the page, a client route and a missing file carry the baseline headers; an API answer is passed on as is", async () => {
    const answers = await probeAnswerHeaders([
      "/",
      "/channel/channel_1ed78a89",
      "/assets/missing-abc.js",
      "/api/me",
    ]);
    for (const path of [
      "/",
      "/channel/channel_1ed78a89",
      "/assets/missing-abc.js",
    ]) {
      expect({ path, headers: answers[path]?.headers }).toMatchObject({
        path,
        headers: {
          "x-content-type-options": "nosniff",
          "referrer-policy": "strict-origin-when-cross-origin",
          "content-security-policy": "frame-ancestors 'self'",
          "x-frame-options": "SAMEORIGIN",
        },
      });
    }
    expect(answers["/assets/missing-abc.js"]?.status).toBe(404);
    const api = answers["/api/me"]?.headers ?? {};
    expect(api["x-upstream"]).toBe("1");
    expect(api["x-frame-options"]).toBeUndefined();
    expect(api["content-security-policy"]).toBeUndefined();
  });
});
