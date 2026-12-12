import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkDatabaseCredential } from "../src/auth/role-writer-lifecycle";
import { loadConfig } from "../src/config";
import type { HostPacer } from "../src/web/robots";
import {
  bochaProvider,
  braveProvider,
  DEFAULT_BOCHA_URL,
  DEFAULT_BRAVE_URL,
  DEFAULT_TAVILY_URL,
  resolveSearchProvider,
  SEARCH_NOT_CONFIGURED,
  SearchFailedError,
  tavilyProvider,
} from "../src/web/search";

/**
 * 路线图 T-18 单元测试：
 * 1. Tavily / Bocha（博查）/ Brave 三个零运维轻量级 HTTP 搜索提供方的请求格式、结果归一化、去重截断与错误处理；
 * 2. 安全约束：凭据仅放请求头、`redirect: "manual"` 拒绝 3xx 跳转、报错信息绝不泄漏 API Key、不误读 SearXNG 默认地址；
 * 3. `Dockerfile` 的 `XIONGBAO_IMAGE_FLAVOR=full|standard` 精简规格分支及 `postgres-init.sh` 防误用校验；
 * 4. `docs/deployment/image-variants.md` 的 standard 启动示例照抄能过服务器的启动检查（防文档与代码漂移）。
 */

const noWaitPacer: HostPacer = {
  async wait() {},
};

const asFetch = (
  fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch => fn as unknown as typeof fetch;

const SECRET_KEY = "xb-secret-search-key-do-not-leak-9f8e7d";

describe("T-18 lightweight HTTP search providers", () => {
  test("tavilyProvider sends Bearer auth JSON POST with redirect:manual and normalizes results", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const mockFetch = asFetch(async (input, init) => {
      seenUrl = String(input);
      seenInit = init;
      return Response.json({
        results: [
          {
            title: "  熊宝  数字员工\n介绍 ",
            url: "https://example.com/a",
            content: `第一行\n\n${"摘要".repeat(300)}`,
          },
          {
            title: "重复地址应被去重",
            url: "https://example.com/a",
            content: "duplicate",
          },
          {
            title: "非法协议应被丢弃",
            url: "javascript:alert(1)",
            content: "bad",
          },
          {
            title: "",
            url: "https://example.com/b",
            content: "第二条有效结果",
          },
          {
            title: "超出条数应被截断",
            url: "https://example.com/c",
            content: "third",
          },
        ],
      });
    });

    const resolved = resolveSearchProvider(
      {
        XIONGBAO_SEARCH_PROVIDER: "tavily",
        XIONGBAO_SEARCH_API_KEY: SECRET_KEY,
        // 模拟 compose.delivery.yml 默认注入的 SearXNG 地址：绝不能拦截外部 API 提供方！
        XIONGBAO_SEARCH_URL: "http://searxng:8080",
      },
      { fetchImpl: mockFetch, pacer: noWaitPacer },
    );
    expect(resolved.problem).toBeUndefined();
    expect(resolved.provider?.name).toBe("tavily");

    const list = await resolved.provider!.search({
      query: "熊宝 路线图",
      maxResults: 2,
      language: "zh-CN",
    });

    expect(seenUrl).toBe(DEFAULT_TAVILY_URL);
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.redirect).toBe("manual");
    expect(
      (seenInit?.headers as Record<string, string> | undefined)?.authorization,
    ).toBe(`Bearer ${SECRET_KEY}`);
    expect(JSON.parse(String(seenInit?.body))).toEqual({
      query: "熊宝 路线图",
      max_results: 2,
      search_depth: "basic",
      include_answer: false,
    });
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual({
      title: "熊宝 数字员工 介绍",
      url: "https://example.com/a",
      snippet: list[0]!.snippet,
    });
    expect(list[0]!.snippet.length).toBeLessThanOrEqual(500);
    expect(list[1]).toEqual({
      title: "https://example.com/b",
      url: "https://example.com/b",
      snippet: "第二条有效结果",
    });
  });

  test("bochaProvider parses envelope results, supports custom API URL, and surfaces non-200 envelope code", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const mockFetch = asFetch(async (input, init) => {
      seenUrl = String(input);
      seenInit = init;
      return Response.json({
        code: 200,
        data: {
          webPages: {
            value: [
              {
                name: "博查检索文档",
                url: "https://bocha.example.cn/doc",
                snippet: "支持中文网页检索",
              },
              {
                name: "回退摘要字段",
                url: "https://bocha.example.cn/summary",
                summary: "来自 summary 字段",
              },
            ],
          },
        },
      });
    });

    const customUrl = "https://search-proxy.corp.internal/bocha/v1/web-search";
    const resolved = resolveSearchProvider(
      {
        XIONGBAO_SEARCH_PROVIDER: "BOCHA",
        XIONGBAO_SEARCH_API_KEY: SECRET_KEY,
        XIONGBAO_SEARCH_API_URL: customUrl,
      },
      { fetchImpl: mockFetch, pacer: noWaitPacer },
    );
    expect(resolved.provider?.name).toBe("bocha");
    const items = await resolved.provider!.search({
      query: "企业数字员工",
      maxResults: 5,
      language: "zh-CN",
    });
    expect(seenUrl).toBe(customUrl);
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.redirect).toBe("manual");
    expect(
      (seenInit?.headers as Record<string, string> | undefined)?.authorization,
    ).toBe(`Bearer ${SECRET_KEY}`);
    expect(items).toEqual([
      {
        title: "博查检索文档",
        url: "https://bocha.example.cn/doc",
        snippet: "支持中文网页检索",
      },
      {
        title: "回退摘要字段",
        url: "https://bocha.example.cn/summary",
        snippet: "来自 summary 字段",
      },
    ]);

    const errorProvider = bochaProvider({
      apiKey: SECRET_KEY,
      pacer: noWaitPacer,
      fetchImpl: asFetch(async () =>
        Response.json({
          code: 403,
          msg: `bad key ${SECRET_KEY}`,
        }),
      ),
    });
    let err: unknown;
    try {
      await errorProvider.search({
        query: "test",
        maxResults: 3,
        language: "zh-CN",
      });
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(SearchFailedError);
    expect((err as Error).message).toContain("code 403");
    expect((err as Error).message).not.toContain(SECRET_KEY);
  });

  test("braveProvider sends X-Subscription-Token header, clamps count to 20, and never puts key in URL", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const mockFetch = asFetch(async (input, init) => {
      seenUrl = String(input);
      seenInit = init;
      return Response.json({
        web: {
          results: [
            {
              title: "Brave Result",
              url: "https://brave.example.com/1",
              description: "Fast independent index",
            },
          ],
        },
      });
    });

    const resolved = resolveSearchProvider(
      {
        XIONGBAO_SEARCH_PROVIDER: "brave",
        XIONGBAO_SEARCH_API_KEY: SECRET_KEY,
      },
      { fetchImpl: mockFetch, pacer: noWaitPacer },
    );
    expect(resolved.provider?.name).toBe("brave");
    const items = await resolved.provider!.search({
      query: "xiongbao",
      maxResults: 99,
      language: "en",
    });

    const parsed = new URL(seenUrl);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(DEFAULT_BRAVE_URL);
    expect(parsed.searchParams.get("q")).toBe("xiongbao");
    expect(parsed.searchParams.get("count")).toBe("20");
    expect(seenUrl).not.toContain(SECRET_KEY);
    expect(seenInit?.method).toBe("GET");
    expect(seenInit?.redirect).toBe("manual");
    expect(
      (seenInit?.headers as Record<string, string> | undefined)?.[
        "x-subscription-token"
      ],
    ).toBe(SECRET_KEY);
    expect(items).toEqual([
      {
        title: "Brave Result",
        url: "https://brave.example.com/1",
        snippet: "Fast independent index",
      },
    ]);
  });

  test("rejects missing API key, invalid custom API URL, 3xx redirects, auth/rate/server errors, and never leaks API key", async () => {
    expect(SEARCH_NOT_CONFIGURED).toContain("未配置搜索");
    expect(SEARCH_NOT_CONFIGURED).toContain("XIONGBAO_SEARCH_URL");
    expect(SEARCH_NOT_CONFIGURED).toContain("XIONGBAO_SEARCH_API_KEY");

    for (const provider of ["tavily", "bocha", "brave"]) {
      const missing = resolveSearchProvider({
        XIONGBAO_SEARCH_PROVIDER: provider,
      });
      expect(missing.provider).toBeUndefined();
      expect(missing.problem).toContain("XIONGBAO_SEARCH_API_KEY");

      const badUrl = resolveSearchProvider({
        XIONGBAO_SEARCH_PROVIDER: provider,
        XIONGBAO_SEARCH_API_KEY: SECRET_KEY,
        XIONGBAO_SEARCH_API_URL: "ftp://invalid.example.com/search",
      });
      expect(badUrl.provider).toBeUndefined();
      expect(badUrl.problem).toContain("XIONGBAO_SEARCH_API_URL");
      expect(badUrl.problem).not.toContain(SECRET_KEY);
    }

    // 302 重定向、401 鉴权失败、429 限流、502 服务端错误、非法 JSON、超时均不得泄漏密钥
    const cases: Array<{
      label: string;
      fetchImpl: typeof fetch;
      expected: string;
    }> = [
      {
        label: "302 redirect",
        fetchImpl: asFetch(
          async () =>
            new Response("", {
              status: 302,
              headers: { location: "https://evil.example/steal" },
            }),
        ),
        expected: "重定向（HTTP 302）",
      },
      {
        label: "401 unauthorized",
        fetchImpl: asFetch(
          async () =>
            new Response(`invalid token ${SECRET_KEY}`, { status: 401 }),
        ),
        expected: "XIONGBAO_SEARCH_API_KEY",
      },
      {
        label: "429 rate limited",
        fetchImpl: asFetch(
          async () => new Response("rate limited", { status: 429 }),
        ),
        expected: "HTTP 429",
      },
      {
        label: "502 bad gateway",
        fetchImpl: asFetch(
          async () => new Response("bad gateway", { status: 502 }),
        ),
        expected: "HTTP 502",
      },
      {
        label: "non-json response",
        fetchImpl: asFetch(
          async () => new Response("<html>oops</html>", { status: 200 }),
        ),
        expected: "不是 JSON",
      },
    ];

    for (const c of cases) {
      const provider = tavilyProvider({
        apiKey: SECRET_KEY,
        pacer: noWaitPacer,
        fetchImpl: c.fetchImpl,
      });
      let caught: unknown;
      try {
        await provider.search({
          query: "test",
          maxResults: 3,
          language: "zh-CN",
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, c.label).toBeInstanceOf(SearchFailedError);
      const message = (caught as Error).message;
      expect(message, c.label).toContain(c.expected);
      expect(message, c.label).not.toContain(SECRET_KEY);
    }

    // 默认端点常量均为 HTTPS
    for (const url of [
      DEFAULT_TAVILY_URL,
      DEFAULT_BOCHA_URL,
      DEFAULT_BRAVE_URL,
    ]) {
      expect(new URL(url).protocol).toBe("https:");
    }

    // Brave 超时测试
    const slowBrave = braveProvider({
      apiKey: SECRET_KEY,
      timeoutMs: 30,
      pacer: noWaitPacer,
      fetchImpl: asFetch(
        async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(
                init.signal?.reason ??
                  new DOMException("aborted", "TimeoutError"),
              );
            });
          }),
      ),
    });
    await expect(
      slowBrave.search({ query: "slow", maxResults: 3, language: "en" }),
    ).rejects.toThrow("没有响应");
  });
});

describe("T-18 single-container Dockerfile flavor & embedded Postgres guard", () => {
  const repoRoot = join(import.meta.dir, "..", "..");

  test("Dockerfile defaults to XIONGBAO_IMAGE_FLAVOR=full and supports standard slim build without embedded Postgres or LibreOffice", () => {
    const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
    const finalStage = dockerfile.split(/^FROM\s.*$/m).pop() ?? "";
    expect(finalStage).toContain("ARG XIONGBAO_IMAGE_FLAVOR=full");
    expect(finalStage).toMatch(/case "\$\{XIONGBAO_IMAGE_FLAVOR\}" in/);
    expect(finalStage).toContain("standard)");
    expect(finalStage).toContain(
      "python3 /opt/docs-toolchain/selfcheck.py --require-pandoc --require-soffice",
    );
    expect(finalStage).toContain(
      "python3 /opt/docs-toolchain/selfcheck.py --require-pandoc \\",
    );
    expect(finalStage).toMatch(
      /Unsupported XIONGBAO_IMAGE_FLAVOR=\$\{XIONGBAO_IMAGE_FLAVOR\}/,
    );
  });

  test("postgres-init.sh fails fast with actionable message if EMBEDDED_POSTGRES=on runs on standard image", () => {
    const initScript = readFileSync(
      join(repoRoot, "docker/s6/scripts/postgres-init.sh"),
      "utf8",
    );
    expect(initScript).toContain('if [ ! -x "$BIN/initdb" ]; then');
    expect(initScript).toContain("XIONGBAO_IMAGE_FLAVOR=full");
  });
});

/*
 * 文档里 standard 的启动示例要能照抄：把示例写进 `.env.standard` 的变量、`docker run` 的 `-e`，加上镜像自带的
 * ENV 与 docker/defaults.env（env-defaults.sh 按 XIONGBAO_ 前缀写入），交给服务器真实的 loadConfig 与
 * index.ts 开头的必需变量检查。没跑 Docker：这里核的是配置层的启动检查，不是镜像本身。
 */
describe("T-18 standard 镜像文档的启动示例对得上服务器启动检查", () => {
  const repoRoot = join(import.meta.dir, "..", "..");
  const doc = readFileSync(
    join(repoRoot, "..", "docs/deployment/image-variants.md"),
    "utf8",
  );
  const block = (name: string): string =>
    new RegExp(
      `<!-- t18:${name}:begin -->([\\s\\S]*?)<!-- t18:${name}:end -->`,
    ).exec(doc)?.[1] ?? "";
  // 文档里的生成命令与 <占位> 换成形状正确的值；占位不会是公开的默认口令。
  const fill = (value: string): string =>
    value
      .replace(/^"(.*)"$/, "$1")
      .replace(/\$\(openssl rand -base64 32\)/g, () =>
        randomBytes(32).toString("base64"),
      )
      .replace(/\$\(openssl rand -hex 32\)/g, () =>
        randomBytes(32).toString("hex"),
      )
      .replace(/<[^<>]*>/g, "placeholder");

  /** 镜像自带的环境：最终阶段的 `ENV X=Y`，加 defaults.env 经 env-defaults.sh 写下的那些。 */
  const imageEnvironment = (): Record<string, string> => {
    const env: Record<string, string> = {};
    const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
    const finalStage = dockerfile.split(/^FROM\s.*$/m).pop() ?? "";
    for (const m of finalStage.matchAll(/^ENV ([A-Z][A-Z0-9_]*)=(\S+)$/gm)) {
      const [, name, value] = m;
      if (name && value && !value.includes("${")) env[name] = value;
    }
    let thirdParty = false;
    for (const raw of readFileSync(
      join(repoRoot, "docker/defaults.env"),
      "utf8",
    ).split("\n")) {
      const line = raw.trim();
      if (line === "#third-party") {
        thirdParty = true;
        continue;
      }
      if (!line || line.startsWith("#")) continue;
      const at = line.indexOf("=");
      if (at <= 0) continue;
      const name = thirdParty
        ? line.slice(0, at)
        : `XIONGBAO_${line.slice(0, at)}`;
      env[name] = line.slice(at + 1);
      thirdParty = false;
    }
    return env;
  };

  /** 文档让部署方设置的变量：`.env.standard` 的每一行，加 `docker run` 的 `-e`。 */
  const documentedEnvironment = (): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const raw of block("standard-env").split("\n")) {
      const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(raw.trim());
      if (m?.[1] && m[2] !== undefined) env[m[1]] = fill(m[2]);
    }
    for (const m of block("standard-run").matchAll(
      /-e\s+([A-Z][A-Z0-9_]*)=("[^"]*"|\S+)/g,
    )) {
      if (m[1] && m[2]) env[m[1]] = fill(m[2]);
    }
    return env;
  };

  test("启动命令用 standard 镜像，读 .env.standard，不挂内嵌数据库的卷", () => {
    const run = block("standard-run");
    expect(run).toContain("docker run");
    expect(run).toContain("xiongbao:standard");
    expect(run).not.toContain("/var/lib/postgresql");
    if (block("standard-env"))
      expect(run).toContain("--env-file .env.standard");
  });

  test("文档给出的变量过得了 loadConfig 与 index.ts 的必需变量检查", () => {
    const documented = documentedEnvironment();
    // index.ts:780 起：没有它服务器拒绝启动。
    expect(Object.keys(documented)).toContain("ROLE_WRITER_DATABASE_URL");
    expect(Object.keys(documented)).toContain("DATABASE_URL");
    expect(Object.keys(documented)).toContain("KEY_ENCRYPTION_KEY");
    // 认证：要么一整套登录配置，要么单用户（单用户不能配公网地址，由 loadConfig 判）。
    const signIn =
      Boolean(documented.BETTER_AUTH_SECRET) &&
      Boolean(documented.BETTER_AUTH_URL) &&
      Boolean(documented.INITIAL_ADMIN_EMAILS);
    expect(signIn || documented.XIONGBAO_SINGLE_USER === "true").toBe(true);

    const environment = { ...imageEnvironment(), ...documented };
    expect(environment.NODE_ENV).toBe("production");
    expect(() => loadConfig(environment)).not.toThrow();
    // 运行期连接用应用角色与角色写入角色，不是迁移 owner；口令不是公开默认值（生产模式下会拒绝启动）。
    expect(new URL(documented.DATABASE_URL ?? "").username).toBe(
      "xiongbao_app",
    );
    expect(new URL(documented.ROLE_WRITER_DATABASE_URL ?? "").username).toBe(
      "xiongbao_role_writer",
    );
    for (const variable of [
      "DATABASE_URL",
      "ROLE_WRITER_DATABASE_URL",
    ] as const) {
      expect(() =>
        checkDatabaseCredential({
          url: documented[variable],
          production: true,
          report: () => {},
          variable,
        }),
      ).not.toThrow();
    }
  });

  test("外接库先迁移、再给两个运行角色设口令；体积写实测值，写明正式发布只有 full", () => {
    const migrate = block("standard-migrate");
    expect(migrate).toContain("--entrypoint /bin/sh");
    expect(migrate).toContain("xiongbao:standard");
    expect(migrate).toContain("scripts/migrate.ts");
    const roles = block("standard-roles");
    expect(roles).toContain(
      "ALTER ROLE xiongbao_app WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD",
    );
    expect(roles).toContain(
      "ALTER ROLE xiongbao_role_writer WITH LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS PASSWORD",
    );
    expect(doc).not.toContain("1.8–2.0 GB");
    expect(doc).toContain("3,025,744,384");
    expect(doc).toContain("3,766,200,832");
    expect(doc).toContain("当前正式发布只提供 full 镜像，standard 需自行构建");
  });
});
