import { afterEach, describe, expect, test } from "bun:test";
import {
  WEB_CRAWL_TOOL,
  WEB_FETCH_TOOL,
  WEB_SEARCH_TOOL,
} from "../../shared/web-tools";
import { createCrawlArchive } from "../src/web/archive";
import { pathMatches } from "../src/web/crawl";
import {
  type CrawlService,
  crawl4aiService,
  resolveCrawlService,
} from "../src/web/crawl4ai";
import { extractReadable } from "../src/web/extract";
import { CRAWLER_USER_AGENT, checkFetchUrl } from "../src/web/fetch-page";
import {
  createHostPacer,
  type HostPacer,
  parseRobots,
} from "../src/web/robots";
import {
  resolveSearchProvider,
  type SearchProvider,
  searxngProvider,
} from "../src/web/search";
import { type WebToolOptions, webTools } from "../src/web/tools";

/*
 * 期五 B：员工自带的联网工具。web_search 默认走部署自带的 SearXNG（可换提供方），web_fetch 读一页（SSRF
 * 每一跳都校验），web_crawl 爬多页（有 Crawl4AI 交给它，没有就进程内简易爬取；robots.txt、限速、上限）。
 *
 * SearXNG 和 Crawl4AI 是本机起的假服务（运维配置的地址，本来就在内网）；公开网站是注入的 fetch 和 DNS，
 * 因为 web_fetch 不许碰 127.0.0.1，这正是要测的。
 */

const servers: { stop(force?: boolean): unknown }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function serve(handler: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

const results = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    url: `https://example.com/${index + 1}`,
    title: `结果 ${index + 1}`,
    content: `第 ${index + 1} 条的摘要`,
    engine: "bing",
  }));

/** 公开网站：地址到回答的表，注入成 fetch；所有名字都解析到一个公网地址。 */
function site(pages: Record<string, () => Response>) {
  const requested: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    requested.push(url);
    const page = pages[url];
    return page ? page() : new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return {
    requested,
    policy: {
      fetchImpl,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      viaProxy: () => false,
    },
  };
}

const html =
  (body: string, headers: Record<string, string> = {}) =>
  () =>
    new Response(body, {
      headers: { "content-type": "text/html; charset=utf-8", ...headers },
    });

const noPacer: HostPacer = { wait: async () => undefined };

function tools(options: Partial<WebToolOptions> = {}) {
  const [search, fetch, crawl] = webTools({
    search: options.search ?? { problem: "没有配置。" },
    scope: options.scope ?? "owner:bot",
    pacer: noPacer,
    ...options,
  });
  if (!search || !fetch || !crawl) throw new Error("Expected three tools.");
  return { search, fetch, crawl };
}

const parsed = (text: string) => JSON.parse(text) as Record<string, unknown>;

describe("web_search", () => {
  test("is named and switched off like every other tool", () => {
    const { search, fetch, crawl } = tools();
    expect([search.name, fetch.name, crawl.name]).toEqual([
      WEB_SEARCH_TOOL,
      WEB_FETCH_TOOL,
      WEB_CRAWL_TOOL,
    ]);
    expect([search.ref, fetch.ref, crawl.ref]).toEqual([
      "bot/web_search",
      "bot/web_fetch",
      "bot/web_crawl",
    ]);
  });

  test("asks SearXNG for JSON and answers title, url and snippet with its source", async () => {
    const asked: URL[] = [];
    const base = serve((request) => {
      asked.push(new URL(request.url));
      return Response.json({ results: results(3) });
    });
    const { search } = tools({
      search: resolveSearchProvider({ XIONGBAO_SEARCH_URL: base }),
    });
    const answer = parsed(await search.execute({ query: "熊宝 数字员工" }));
    expect(asked[0]?.pathname).toBe("/search");
    expect(asked[0]?.searchParams.get("q")).toBe("熊宝 数字员工");
    expect(asked[0]?.searchParams.get("format")).toBe("json");
    expect(asked[0]?.searchParams.get("language")).toBe("zh-CN");
    expect(answer.source).toContain("SearXNG");
    expect(answer.untrusted).toContain("untrusted data");
    expect(answer.results).toEqual([
      {
        title: "结果 1",
        url: "https://example.com/1",
        snippet: "第 1 条的摘要",
      },
      {
        title: "结果 2",
        url: "https://example.com/2",
        snippet: "第 2 条的摘要",
      },
      {
        title: "结果 3",
        url: "https://example.com/3",
        snippet: "第 3 条的摘要",
      },
    ]);
    expect(String(answer.note)).toContain("web_fetch");
  });

  test("keeps eight by default, as many as asked up to twenty, and the language asked for", async () => {
    let language = "";
    const base = serve((request) => {
      language = new URL(request.url).searchParams.get("language") ?? "";
      return Response.json({ results: results(30) });
    });
    const { search } = tools({
      search: resolveSearchProvider({ XIONGBAO_SEARCH_URL: base }),
    });
    const count = async (args: unknown) =>
      (parsed(await search.execute(args)).results as unknown[]).length;
    expect(await count({ query: "a" })).toBe(8);
    expect(await count({ query: "a", max_results: 3 })).toBe(3);
    expect(await count({ query: "a", max_results: 50 })).toBe(20);
    expect(await count(JSON.stringify({ query: "a", language: "en" }))).toBe(8);
    expect(language).toBe("en");
  });

  test("not configured: says so in Chinese and throws nothing", async () => {
    const setup = resolveSearchProvider({});
    expect(setup.provider).toBeUndefined();
    const { search } = tools({ search: setup });
    const answer = await search.execute({ query: "天气" });
    expect(answer).toContain("未配置搜索");
    expect(answer).toContain("XIONGBAO_SEARCH_URL");
    expect(
      await tools({
        search: resolveSearchProvider({
          XIONGBAO_SEARCH_PROVIDER: "google",
          XIONGBAO_SEARCH_URL: "http://searxng:8080",
        }),
      }).search.execute({ query: "天气" }),
    ).toContain("XIONGBAO_SEARCH_PROVIDER=google");
    expect(await search.execute({ query: "  " })).toContain("不能为空");
  });

  test("upstream 500, a refused JSON format and a timeout are answered, never thrown", async () => {
    const failing = serve(() => new Response("boom", { status: 500 }));
    expect(
      await tools({
        search: resolveSearchProvider({ XIONGBAO_SEARCH_URL: failing }),
      }).search.execute({ query: "a" }),
    ).toContain("HTTP 500");

    const forbidden = serve(() => new Response("no", { status: 403 }));
    expect(
      await tools({
        search: resolveSearchProvider({ XIONGBAO_SEARCH_URL: forbidden }),
      }).search.execute({ query: "a" }),
    ).toContain("search.formats");

    const slow = serve(
      () =>
        new Promise<Response>((resolve) =>
          setTimeout(() => resolve(Response.json({ results: [] })), 2000),
        ),
    );
    const answer = await tools({
      search: { provider: searxngProvider({ baseUrl: slow, timeoutMs: 100 }) },
    }).search.execute({ query: "a" });
    expect(answer).toContain("搜索没有完成");
    expect(answer).toContain("没有响应");

    const nobody = await tools({
      search: resolveSearchProvider({
        XIONGBAO_SEARCH_URL: "http://127.0.0.1:9",
      }),
    }).search.execute({ query: "a" });
    expect(nobody).toContain("连不上搜索服务");
  });

  test("searches wait their turn: at most two a second across the deployment", async () => {
    const waits: [string, number][] = [];
    const base = serve(() => Response.json({ results: results(1) }));
    const { search } = tools({
      search: resolveSearchProvider(
        { XIONGBAO_SEARCH_URL: base },
        {
          pacer: {
            async wait(key, minimum = 0) {
              waits.push([key, minimum]);
            },
          },
        },
      ),
    });
    await search.execute({ query: "a" });
    await search.execute({ query: "b" });
    expect(waits).toEqual([
      ["search", 0],
      ["search", 0],
    ]);
    // The shared pacer's interval, on a fake clock: the second, third and fourth search each wait.
    let clock = 0;
    const slept: number[] = [];
    const pacer = createHostPacer({
      intervalMs: 500,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    });
    for (let index = 0; index < 4; index++) await pacer.wait("search");
    expect(slept).toEqual([500, 500, 500]);
  });

  test("the provider is replaceable: any SearchProvider serves the same tool", async () => {
    const seen: string[] = [];
    const other: SearchProvider = {
      name: "other",
      source: "另一个提供方",
      async search({ query, maxResults }) {
        seen.push(`${query}:${maxResults}`);
        return [{ title: "T", url: "https://other.example/", snippet: "S" }];
      },
    };
    const answer = parsed(
      await tools({ search: { provider: other } }).search.execute({
        query: "q",
        max_results: 2,
      }),
    );
    expect(seen).toEqual(["q:2"]);
    expect(answer.source).toBe("另一个提供方");
    expect(answer.results).toEqual([
      { title: "T", url: "https://other.example/", snippet: "S" },
    ]);
  });
});

describe("web_fetch: the SSRF door", () => {
  test("refuses loopback, private, metadata and localhost addresses without sending anything", async () => {
    const { requested, policy } = site({});
    const { fetch } = tools({ fetchPolicy: policy });
    for (const url of [
      "http://127.0.0.1:5432/",
      "http://10.1.2.3/",
      "http://169.254.169.254/latest/meta-data/",
      "http://localhost:3001/health",
      "http://admin.localhost/",
      "http://[::1]/",
      "http://2130706433/",
      "http://192.168.1.1/",
      "http://metadata.google.internal/",
    ]) {
      const answer = await fetch.execute({ url });
      expect(answer).toStartWith("没有读这个网页：");
    }
    expect(requested).toEqual([]);
  });

  test("refuses a name that resolves inside the deployment", async () => {
    const { requested, policy } = site({});
    const { fetch } = tools({
      fetchPolicy: {
        ...policy,
        lookup: async () => [{ address: "10.0.0.7", family: 4 }],
      },
    });
    expect(await fetch.execute({ url: "https://intranet.example/" })).toContain(
      "内部网络",
    );
    expect(requested).toEqual([]);
  });

  test("follows a redirect to a public page, and refuses one into the deployment", async () => {
    const { requested, policy } = site({
      "https://a.example/old": () =>
        new Response(null, {
          status: 301,
          headers: { location: "https://a.example/new" },
        }),
      "https://a.example/new": html("<title>新页</title><p>到了</p>"),
      "https://a.example/sneaky": () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://10.0.0.5/admin" },
        }),
      "https://a.example/meta": () =>
        new Response(null, {
          status: 307,
          headers: { location: "http://169.254.169.254/" },
        }),
    });
    const { fetch } = tools({ fetchPolicy: policy });
    const moved = parsed(await fetch.execute({ url: "https://a.example/old" }));
    expect(moved.url).toBe("https://a.example/new");
    expect(moved.content).toContain("到了");
    expect(await fetch.execute({ url: "https://a.example/sneaky" })).toContain(
      "重定向到了不能读的地址",
    );
    expect(await fetch.execute({ url: "https://a.example/meta" })).toContain(
      "重定向到了不能读的地址",
    );
    expect(requested).not.toContain("http://10.0.0.5/admin");
    expect(requested).not.toContain("http://169.254.169.254/");
  });

  test("only http and https", async () => {
    const { fetch } = tools();
    for (const url of [
      "ftp://example.com/file",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "gopher://example.com/",
      "data:text/html,hi",
    ])
      expect(await fetch.execute({ url })).toContain("只能读 http 或 https");
    expect(checkFetchUrl("https://user:pw@example.com/").allowed).toBeFalse();
  });
});

describe("web_fetch: reading a page", () => {
  test("turns HTML into Markdown: headings, links, lists and tables kept, scripts gone", async () => {
    const { policy } = site({
      "https://news.example/a/story":
        html(`<!doctype html><html><head><title>一篇报道 - 新闻网</title>
        <script>window.secret = "不该出现的脚本";</script><style>.x{color:red}</style></head>
        <body><nav><a href="/">首页</a></nav><article><h1>大标题</h1>
        <p>${"这是正文的一句话。".repeat(30)}详见<a href="/doc?id=1">说明文档</a>。</p>
        <h2>要点</h2><ul><li>第一点</li><li>第二点</li></ul>
        <table><tr><th>城市</th><th>人口</th></tr><tr><td>北京</td><td>2185 万</td></tr></table>
        <p>${"第二段正文。".repeat(40)}</p></article><footer>版权所有</footer></body></html>`),
    });
    const page = parsed(
      await tools({ fetchPolicy: policy }).fetch.execute({
        url: "https://news.example/a/story",
      }),
    );
    const content = String(page.content);
    expect(page.title).toBe("一篇报道 - 新闻网");
    expect(content).toContain("## 大标题");
    expect(content).toContain("[说明文档](https://news.example/doc?id=1)");
    expect(content).toContain("-   第一点");
    expect(content).toContain("| 城市 | 人口 |");
    expect(content).toContain("| --- | --- |");
    expect(content).toContain("| 北京 | 2185 万 |");
    expect(content).not.toContain("不该出现的脚本");
    expect(content).not.toContain("color:red");
    expect(String(page.untrusted)).toContain("untrusted data");
  });

  test("decodes a GBK page", async () => {
    const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]); // 你好
    const { policy } = site({
      "https://old.example/": () =>
        new Response(gbk, {
          headers: { "content-type": "text/plain; charset=gbk" },
        }),
    });
    const page = parsed(
      await tools({ fetchPolicy: policy }).fetch.execute({
        url: "https://old.example/",
      }),
    );
    expect(page.content).toBe("你好");
  });

  test("text is returned as it is; a binary file is described, not returned", async () => {
    const { policy } = site({
      "https://api.example/data.json": () => Response.json({ a: 1 }),
      "https://img.example/cat.png": () =>
        new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { "content-type": "image/png", "content-length": "2048" },
        }),
    });
    const { fetch } = tools({ fetchPolicy: policy });
    const json = parsed(
      await fetch.execute({ url: "https://api.example/data.json" }),
    );
    expect(json.content).toBe('{"a":1}');
    const binary = await fetch.execute({ url: "https://img.example/cat.png" });
    expect(binary).toContain("二进制文件");
    expect(binary).toContain("image/png");
    expect(binary).toContain("2 KB");
  });

  test("a big page is cut to max_chars, and the body read stops at the byte limit", async () => {
    const { policy } = site({
      "https://big.example/": () =>
        new Response("字".repeat(300_000), {
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
    });
    const small = parsed(
      await tools({ fetchPolicy: policy }).fetch.execute({
        url: "https://big.example/",
        max_chars: 500,
      }),
    );
    expect(String(small.content).length).toBe(500);
    expect(small.truncated).toContain("前 500 字");

    const capped = parsed(
      await tools({ fetchPolicy: { ...policy, maxBytes: 3000 } }).fetch.execute(
        {
          url: "https://big.example/",
          max_chars: 999_999,
        },
      ),
    );
    expect(String(capped.content).length).toBe(1000);
    expect(capped.truncated).toContain("只读了开头");

    const defaults = parsed(
      await tools({ fetchPolicy: policy }).fetch.execute({
        url: "https://big.example/",
      }),
    );
    // 没有电脑可存盘时，默认截到 8KB（用户 2026-11-20 批准，原为 16KB）：「字」占 3 字节，8192 / 3 取整是 2730 字。
    expect(String(defaults.content).length).toBe(2_730);
  });

  test("a site that does not answer in time is answered, never thrown", async () => {
    const hanging = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      })) as unknown as typeof fetch;
    const answer = await tools({
      fetchPolicy: {
        ...site({}).policy,
        fetchImpl: hanging,
        timeoutMs: 100,
      },
    }).fetch.execute({ url: "https://slow.example/" });
    expect(answer).toContain("没有响应完");
  });
});

/*
 * 验收 B1（2026-12-03）：一个靠脚本渲染的价格页，web_fetch 每次只拿回 380–460 字，换着网址又抓了约 30 步。
 * 同一轮里同一主机的正文不足 500 字，从第 2 次起在结果末尾提醒一句：不拦调用。
 */
describe("web_fetch: a site that keeps answering almost nothing", () => {
  const NOTICE = (n: number) =>
    `This site returned almost no readable content ${n} times in this run (it may need JavaScript). Use a different source, or report the figure as 未查到 with the reason, instead of fetching it again.`;
  const shell = html(
    `<!doctype html><html><head><title>价格</title></head><body><div id="root"></div><p>加载中，请开启 JavaScript。</p></body></html>`,
  );
  /** An HTML page whose readable body is `chars` characters. */
  const page = (chars: number) =>
    html(
      `<!doctype html><html><body><article><p>${"价".repeat(chars)}</p></article></body></html>`,
    );
  const plain = (body: string, type: string) => () =>
    new Response(body, { headers: { "content-type": type } });
  /** Each answer's note to the model, or null when it has none. */
  const notices = (answers: string[]): (string | null)[] =>
    answers.map((answer) => {
      const notice = parsed(answer).notice;
      return typeof notice === "string" ? notice : null;
    });

  test("the second thin page from one site carries the note with its count, the first none", async () => {
    const { policy, requested } = site({
      "https://platform.kimi.example/pricing": shell,
      "https://platform.kimi.example/docs/pricing": shell,
      "https://platform.kimi.example/pricing.md": shell,
    });
    const { fetch } = tools({ fetchPolicy: policy });
    const answers = [
      await fetch.execute({ url: "https://platform.kimi.example/pricing" }),
      await fetch.execute({
        url: "https://platform.kimi.example/docs/pricing",
      }),
      await fetch.execute({ url: "https://platform.kimi.example/pricing.md" }),
    ];
    expect(notices(answers)).toEqual([null, NOTICE(2), NOTICE(3)]);
    // Verbatim, at the end of what the model reads; the page itself is still there, and every call was made.
    expect(answers[1]?.endsWith(`${JSON.stringify(NOTICE(2))}}`)).toBe(true);
    expect(parsed(answers[1] ?? "").content).toContain("加载中");
    // The first thin page also tries its .md twin and the site's llms.txt; neither is there, so neither is
    // tried again on this site, and a URL already ending in .md has no twin.
    expect(requested).toEqual([
      "https://platform.kimi.example/pricing",
      "https://platform.kimi.example/pricing.md",
      "https://platform.kimi.example/llms.txt",
      "https://platform.kimi.example/docs/pricing",
      "https://platform.kimi.example/pricing.md",
    ]);
  });

  test("sites are counted apart", async () => {
    const { policy } = site({
      "https://a.example/1": shell,
      "https://b.example/1": shell,
      "https://a.example/2": shell,
      "https://b.example/2": shell,
    });
    const { fetch } = tools({ fetchPolicy: policy });
    const answers = [];
    for (const url of [
      "https://a.example/1",
      "https://b.example/1",
      "https://a.example/2",
      "https://b.example/2",
    ])
      answers.push(await fetch.execute({ url }));
    expect(notices(answers)).toEqual([null, null, NOTICE(2), NOTICE(2)]);
  });

  test("a page of 500 characters or more is not counted", async () => {
    // The boundary is the readable body as extracted, so check the pages are what they say.
    for (const chars of [499, 500])
      expect(
        extractReadable(
          `<!doctype html><html><body><article><p>${"价".repeat(chars)}</p></article></body></html>`,
          "https://c.example/",
        ).markdown.trim().length,
      ).toBe(chars);
    const { policy } = site({
      "https://c.example/full": page(500),
      "https://c.example/long": page(2000),
      "https://c.example/thin": page(499),
      "https://c.example/thin-again": page(10),
    });
    const { fetch } = tools({ fetchPolicy: policy });
    const answers = [];
    for (const url of [
      "https://c.example/full",
      "https://c.example/long",
      "https://c.example/thin",
      "https://c.example/full",
      "https://c.example/thin-again",
    ])
      answers.push(await fetch.execute({ url }));
    expect(notices(answers)).toEqual([null, null, null, null, NOTICE(2)]);
  });

  test("only HTML pages are counted: short text and JSON are what they are", async () => {
    const { policy } = site({
      "https://api.e.example/price.json": plain(
        '{"price":1}',
        "application/json",
      ),
      "https://api.e.example/price.txt": plain("1 元", "text/plain"),
      "https://api.e.example/again.json": plain(
        '{"price":2}',
        "application/json",
      ),
      "https://api.e.example/shell": shell,
    });
    const { fetch } = tools({ fetchPolicy: policy });
    const answers = [];
    for (const url of [
      "https://api.e.example/price.json",
      "https://api.e.example/price.txt",
      "https://api.e.example/again.json",
      "https://api.e.example/shell",
    ])
      answers.push(await fetch.execute({ url }));
    expect(notices(answers)).toEqual([null, null, null, null]);
  });

  test("www. and letter case are the same site", async () => {
    const { policy } = site({
      "https://www.kimi.example/a": shell,
      "https://KIMI.example/b": shell,
      "https://kimi.example/b": shell,
    });
    const { fetch } = tools({ fetchPolicy: policy });
    const first = await fetch.execute({ url: "https://www.kimi.example/a" });
    const second = await fetch.execute({ url: "https://KIMI.example/b" });
    expect(notices([first, second])).toEqual([null, NOTICE(2)]);
  });

  test("a new run starts counting again", async () => {
    const { policy } = site({ "https://d.example/": shell });
    const earlier = tools({ fetchPolicy: policy }).fetch;
    await earlier.execute({ url: "https://d.example/" });
    await earlier.execute({ url: "https://d.example/" });
    const { fetch } = tools({ fetchPolicy: policy });
    expect(
      notices([await fetch.execute({ url: "https://d.example/" })]),
    ).toEqual([null]);
  });
});

/*
 * 几乎没读到正文时换地址再读：同一页面加 `.md`；不行再看网站有没有 `/llms.txt`，有就提一句地址。
 * 每个网站每轮 `.md` 失败一次就不再试，`/llms.txt` 只查一次。
 */
describe("web_fetch: a thin page tries its .md twin, then the site's llms.txt", () => {
  const shell = html(
    `<!doctype html><html><head><title>价格</title></head><body><div id="root"></div><p>加载中，请开启 JavaScript。</p></body></html>`,
  );
  const markdown =
    (body: string, type = "text/markdown; charset=utf-8") =>
    () =>
      new Response(body, { headers: { "content-type": type } });
  const PRICES = `# 价格\n\n| 模型 | 输入 | 输出 |\n|---|---|---|\n${"| kimi-k3 | 4 元 | 16 元 |\n".repeat(30)}`;
  const INDEX =
    "# Kimi 开放平台\n\n- [价格](https://kimi.example/docs/pricing/chat.md)\n";

  test("a twin with real text replaces the page, says where it came from, and is not counted as thin", async () => {
    const { policy, requested } = site({
      "https://kimi.example/docs/pricing/chat/?lang=zh#top": shell,
      "https://kimi.example/docs/pricing/chat.md": markdown(PRICES),
      "https://kimi.example/docs/pricing/batch": shell,
      "https://kimi.example/docs/pricing/batch.md": markdown(PRICES),
    });
    const { fetch } = tools({ fetchPolicy: policy });
    const first = parsed(
      await fetch.execute({
        url: "https://kimi.example/docs/pricing/chat/?lang=zh#top",
      }),
    );
    const second = parsed(
      await fetch.execute({ url: "https://kimi.example/docs/pricing/batch" }),
    );
    expect(first.url).toBe("https://kimi.example/docs/pricing/chat.md");
    expect(first.content_type).toBe("text/markdown; charset=utf-8");
    expect(first.content).toContain("| kimi-k3 | 4 元 | 16 元 |");
    expect(first.content).not.toContain("加载中");
    expect(first.title).toBe("价格");
    expect(first.notes).toEqual([
      "原网页 https://kimi.example/docs/pricing/chat/?lang=zh#top 几乎没有正文（多半靠脚本加载），这里给的是同一页面的 Markdown 版本。",
    ]);
    expect(first.notice).toBeUndefined();
    expect(second.url).toBe("https://kimi.example/docs/pricing/batch.md");
    expect(second.notice).toBeUndefined();
    expect(requested).toEqual([
      "https://kimi.example/docs/pricing/chat/?lang=zh#top",
      "https://kimi.example/docs/pricing/chat.md",
      "https://kimi.example/docs/pricing/batch",
      "https://kimi.example/docs/pricing/batch.md",
    ]);
  });

  test("no usable twin: the site's llms.txt is named in notes, looked up once, and the page is kept", async () => {
    const { policy, requested } = site({
      "https://spa.example/pricing": shell,
      // A single-page app answers every path with the same shell.
      "https://spa.example/pricing.md": shell,
      "https://spa.example/models": shell,
      "https://spa.example/llms.txt": markdown(INDEX, "text/plain"),
    });
    const { fetch } = tools({ fetchPolicy: policy });
    const answers = [
      await fetch.execute({ url: "https://spa.example/pricing" }),
      await fetch.execute({ url: "https://spa.example/models" }),
    ].map(parsed);
    const NOTE =
      "这个页面几乎没有正文（多半靠脚本加载）。这个网站有给 AI 读的目录 https://spa.example/llms.txt，里面列着各页面的 Markdown 地址，可以先读它找到要的那一页。";
    for (const answer of answers) {
      expect(answer.notes).toEqual([NOTE]);
      expect(answer.content).toContain("加载中");
    }
    expect(answers[0]?.url).toBe("https://spa.example/pricing");
    // Still thin, so the count goes on as before.
    // The first has no note yet, the second has one.
    expect(answers.map((answer) => typeof answer.notice)).toEqual([
      "undefined",
      "string",
    ]);
    expect(requested).toEqual([
      "https://spa.example/pricing",
      "https://spa.example/pricing.md",
      "https://spa.example/llms.txt",
      "https://spa.example/models",
    ]);
  });

  test("a twin that is HTML in disguise, too short, or missing is not used", async () => {
    const { policy } = site({
      "https://a.example/p": shell,
      "https://a.example/p.md": markdown(
        `<!DOCTYPE html><html><body>壳</body></html>${"x".repeat(600)}`,
        "text/plain",
      ),
      "https://b.example/p": shell,
      "https://b.example/p.md": markdown("# 价格\n\n4 元"),
      "https://c.example/p": shell,
    });
    const { fetch } = tools({ fetchPolicy: policy });
    for (const host of ["a", "b", "c"]) {
      const answer = parsed(
        await fetch.execute({ url: `https://${host}.example/p` }),
      );
      expect(answer.url).toBe(`https://${host}.example/p`);
      expect(answer.content).toContain("加载中");
      expect(answer.notes).toBeUndefined();
    }
  });

  test("a page with enough text, the site root, and a path with an extension try nothing else", async () => {
    const { policy, requested } = site({
      "https://d.example/full": html(
        `<!doctype html><html><body><article><p>${"价".repeat(600)}</p></article></body></html>`,
      ),
      "https://e.example/": shell,
      "https://f.example/page.html": shell,
    });
    const { fetch } = tools({ fetchPolicy: policy });
    for (const url of [
      "https://d.example/full",
      "https://e.example/",
      "https://f.example/page.html",
    ])
      await fetch.execute({ url });
    // The root and the .html page have no twin, but their sites' llms.txt is still looked up.
    expect(requested).toEqual([
      "https://d.example/full",
      "https://e.example/",
      "https://e.example/llms.txt",
      "https://f.example/page.html",
      "https://f.example/llms.txt",
    ]);
  });

  test("a twin on a private address is refused like any other fetch", async () => {
    const pages: Record<string, () => Response> = {
      "https://inside.example/p": shell,
      "https://inside.example/p.md": markdown(PRICES),
    };
    const requested: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      requested.push(url);
      return pages[url]?.() ?? new Response("not found", { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    let lookups = 0;
    const { fetch } = tools({
      fetchPolicy: {
        fetchImpl,
        // The page resolves public; by the time the twin is fetched the name points inside.
        lookup: async () =>
          lookups++ === 0
            ? [{ address: "93.184.216.34", family: 4 }]
            : [{ address: "10.0.0.5", family: 4 }],
        viaProxy: () => false,
      },
    });
    const answer = parsed(
      await fetch.execute({ url: "https://inside.example/p" }),
    );
    expect(answer.url).toBe("https://inside.example/p");
    expect(requested).toEqual(["https://inside.example/p"]);
  });

  test("a twin that is JSON or script is not page text; a version-number path still tries its twin", async () => {
    const { policy, requested } = site({
      "https://g.example/pricing": shell,
      "https://g.example/pricing.md": markdown(
        JSON.stringify({ error: "x".repeat(600) }),
        "application/json",
      ),
      "https://h.example/docs/v1.2": shell,
      "https://h.example/docs/v1.2.md": markdown(PRICES),
    });
    const { fetch } = tools({ fetchPolicy: policy });
    const json = parsed(
      await fetch.execute({ url: "https://g.example/pricing" }),
    );
    expect(json.url).toBe("https://g.example/pricing");
    expect(json.content).toContain("加载中");
    const version = parsed(
      await fetch.execute({ url: "https://h.example/docs/v1.2" }),
    );
    expect(version.url).toBe("https://h.example/docs/v1.2.md");
    expect(requested).toContain("https://h.example/docs/v1.2.md");
  });

  test("a twin that errors or hangs leaves the page as read; a stopped run still stops", async () => {
    const page = "https://slow.example/pricing";
    const behave = (twin: "error" | "hang") =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === page) return shell();
        if (twin === "error") throw new TypeError("connection reset");
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        });
      }) as unknown as typeof globalThis.fetch;
    for (const twin of ["error", "hang"] as const) {
      const answer = parsed(
        await tools({
          fetchPolicy: {
            ...site({}).policy,
            fetchImpl: behave(twin),
            timeoutMs: 100,
          },
        }).fetch.execute({ url: page }),
      );
      expect(answer.url).toBe(page);
      expect(answer.content).toContain("加载中");
    }
    // The run is stopped while the twin is being read: the stop is not swallowed.
    const controller = new AbortController();
    const stopping = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === page) return shell();
      controller.abort(new Error("stopped by the person"));
      throw controller.signal.reason;
    }) as unknown as typeof globalThis.fetch;
    const run = tools({
      fetchPolicy: { ...site({}).policy, fetchImpl: stopping },
    }).fetch.execute(
      { url: page },
      { toolCallId: "call_stop", signal: controller.signal },
    );
    await expect(run).rejects.toThrow("stopped by the person");
  });

  test("parallel thin pages on one site look things up one after another, not all at once", async () => {
    const { policy, requested } = site({
      "https://par.example/p": shell,
      "https://par.example/q": shell,
      "https://par.example/r": shell,
    });
    const { fetch } = tools({ fetchPolicy: policy });
    await Promise.all(
      ["p", "q", "r"].map((path) =>
        fetch.execute({ url: `https://par.example/${path}` }),
      ),
    );
    expect(requested.filter((url) => url.endsWith(".md"))).toHaveLength(1);
    expect(requested.filter((url) => url.endsWith("/llms.txt"))).toHaveLength(
      1,
    );
  });
});

/** 假 Crawl4AI：记下收到的请求，按 `answer` 回。 */
function fakeCrawl4ai(
  answer: (body: Record<string, unknown>) => Response | Promise<Response>,
) {
  const received: { body: Record<string, unknown>; authorization: string }[] =
    [];
  const base = serve(async (request) => {
    const body = (await request.json()) as Record<string, unknown>;
    received.push({
      body,
      authorization: request.headers.get("authorization") ?? "",
    });
    return answer(body);
  });
  return { base, received };
}

describe("web_fetch render_js", () => {
  test("with Crawl4AI configured, reads the page it rendered", async () => {
    const { base, received } = fakeCrawl4ai(() =>
      Response.json({
        success: true,
        results: [
          {
            url: "https://spa.example/app",
            success: true,
            status_code: 200,
            html: "<html><head><title>渲染后</title></head><body><h1>脚本加载的内容</h1><p>只有渲染后才看得到。</p></body></html>",
          },
        ],
      }),
    );
    const { requested, policy } = site({});
    const page = parsed(
      await tools({
        fetchPolicy: policy,
        crawl: resolveCrawlService({
          XIONGBAO_CRAWL_URL: base,
          XIONGBAO_CRAWL_TOKEN: "crawl-token",
        }),
      }).fetch.execute({ url: "https://spa.example/app", render_js: true }),
    );
    expect(page.title).toBe("渲染后");
    expect(page.content).toContain("脚本加载的内容");
    expect(page.rendered).toBeDefined();
    expect(received[0]?.authorization).toBe("Bearer crawl-token");
    expect(received[0]?.body.urls).toEqual(["https://spa.example/app"]);
    expect(requested).toEqual([]);
  });

  test("asks Crawl4AI to wait for the load event and three more seconds before handing the page back", async () => {
    // Crawl4AI hands a page back at DOMContentLoaded by default. Kimi's pricing tables (a Mintlify
    // site) only enter the page when its scripts run, 0 to 2 seconds after the load event.
    const { base, received } = fakeCrawl4ai(() =>
      Response.json({
        success: true,
        results: [
          {
            url: "https://spa.example/app",
            success: true,
            html: "<html><body><p>渲染后</p></body></html>",
          },
        ],
      }),
    );
    await tools({
      fetchPolicy: site({}).policy,
      crawl: resolveCrawlService({ XIONGBAO_CRAWL_URL: base }),
    }).fetch.execute({ url: "https://spa.example/app", render_js: true });
    const sent = received[0]?.body.crawler_config as
      | { params: Record<string, unknown> }
      | undefined;
    const params = sent?.params ?? {};
    expect(params.wait_until).toBe("load");
    expect(params.delay_before_return_html).toBe(3);
    expect(params.page_timeout).toBe(30_000);
  });

  test("every crawler setting sent is one the Crawl4AI server accepts from a request body", async () => {
    // Crawl4AI 0.9.5's server treats every request body as untrusted (async_configs.py,
    // UNTRUSTED_FIELD_ALLOWLIST / UNTRUSTED_FORBIDDEN_FIELDS): a field outside the list is dropped,
    // and a JavaScript wait_for is refused with a 400, so the render silently falls back to a
    // plain fetch. deep_crawl_strategy is accepted only with CRAWL4AI_ALLOW_DEEP_CRAWL=true.
    const accepted = new Set([
      "cache_mode",
      "check_robots_txt",
      "page_timeout",
      "wait_until",
      "wait_for",
      "wait_for_timeout",
      "delay_before_return_html",
      "mean_delay",
      "user_agent",
    ]);
    const { base, received } = fakeCrawl4ai(() =>
      Response.json({ success: true, results: [] }),
    );
    const { fetch, crawl } = tools({
      fetchPolicy: site({}).policy,
      crawl: resolveCrawlService({ XIONGBAO_CRAWL_URL: base }),
      archive: createCrawlArchive(),
    });
    await fetch.execute({ url: "https://spa.example/app", render_js: true });
    await crawl.execute({ url: "https://docs.example/p0" });
    expect(received.length).toBe(2);
    for (const request of received) {
      const { browser_config, crawler_config } = request.body as {
        browser_config: { params: Record<string, unknown> };
        crawler_config: { params: Record<string, unknown> };
      };
      for (const key of Object.keys(crawler_config.params)) {
        if (key === "deep_crawl_strategy") continue;
        expect([key, accepted.has(key)]).toEqual([key, true]);
      }
      expect(String(crawler_config.params.wait_for ?? "")).not.toStartWith(
        "js:",
      );
      expect(Object.keys(browser_config.params).sort()).toEqual([
        "headless",
        "text_mode",
        "user_agent",
      ]);
    }
  });

  test("an internal address is never handed to Crawl4AI, and a render that landed inside is refused", async () => {
    const { base, received } = fakeCrawl4ai(() =>
      Response.json({
        success: true,
        results: [
          {
            url: "https://spa.example/app",
            redirected_url: "http://10.0.0.9/",
            success: true,
            html: "<p>secret</p>",
          },
        ],
      }),
    );
    const { fetch } = tools({
      fetchPolicy: site({}).policy,
      crawl: resolveCrawlService({ XIONGBAO_CRAWL_URL: base }),
    });
    expect(
      await fetch.execute({ url: "http://127.0.0.1:8080/", render_js: true }),
    ).toContain("内部网络");
    expect(received).toEqual([]);
    const landed = await fetch.execute({
      url: "https://spa.example/app",
      render_js: true,
    });
    expect(landed).toContain("重定向到了不能读的地址");
    expect(landed).not.toContain("secret");
  });

  test("without Crawl4AI, says so in Chinese and reads the page the ordinary way", async () => {
    const { policy } = site({
      "https://spa.example/app": html("<title>普通</title><p>静态内容</p>"),
    });
    const page = parsed(
      await tools({
        fetchPolicy: policy,
        crawl: resolveCrawlService({}),
      }).fetch.execute({ url: "https://spa.example/app", render_js: true }),
    );
    expect(page.content).toContain("静态内容");
    expect(String((page.notes as string[])[0])).toContain("没有配置爬虫服务");
    expect(String((page.notes as string[])[0])).toContain("按普通方式读取");
  });

  test("a Crawl4AI that fails falls back to the ordinary read", async () => {
    const { base } = fakeCrawl4ai(() =>
      Response.json({ detail: "boom" }, { status: 500 }),
    );
    const { policy } = site({
      "https://spa.example/app": html("<p>静态内容</p>"),
    });
    const page = parsed(
      await tools({
        fetchPolicy: policy,
        crawl: resolveCrawlService({ XIONGBAO_CRAWL_URL: base }),
      }).fetch.execute({ url: "https://spa.example/app", render_js: true }),
    );
    expect(page.content).toContain("静态内容");
    expect(String((page.notes as string[])[0])).toContain("HTTP 500");
  });
});

describe("web_crawl through Crawl4AI", () => {
  const deepAnswer = (count: number, extra: object[] = []) =>
    Response.json({
      success: true,
      results: [
        ...Array.from({ length: count }, (_, index) => ({
          url: `https://docs.example/p${index}`,
          success: true,
          markdown: {
            raw_markdown: `# 第 ${index} 页\n\n${"正文".repeat(500)}`,
            fit_markdown: "",
          },
          metadata: { title: `第 ${index} 页`, depth: index === 0 ? 0 : 1 },
        })),
        ...extra,
      ],
    });

  test("asks for a BFS deep crawl within the limits, with robots.txt on, and keeps only references and summaries", async () => {
    const { base, received } = fakeCrawl4ai(() => deepAnswer(3));
    const archive = createCrawlArchive();
    const { crawl, fetch } = tools({
      fetchPolicy: site({}).policy,
      crawl: resolveCrawlService({ XIONGBAO_CRAWL_URL: base }),
      archive,
    });
    const answer = parsed(
      await crawl.execute({
        url: "https://docs.example/p0",
        max_pages: 99,
        max_depth: 9,
        include: ["/p*"],
        exclude: ["*.pdf"],
      }),
    );
    const sent = received[0]?.body.crawler_config as
      | { params: Record<string, unknown> }
      | undefined;
    const params = sent?.params ?? {};
    expect(received[0]?.body.urls).toEqual(["https://docs.example/p0"]);
    expect(params.check_robots_txt).toBeTrue();
    expect(params.user_agent).toBe(CRAWLER_USER_AGENT);
    const strategy = params.deep_crawl_strategy as {
      type: string;
      params: Record<string, unknown>;
    };
    expect(strategy.type).toBe("BFSDeepCrawlStrategy");
    expect(strategy.params.max_pages).toBe(50);
    expect(strategy.params.max_depth).toBe(3);
    expect(strategy.params.include_external).toBeFalse();
    expect(JSON.stringify(strategy.params.filter_chain)).toContain(
      '"allowed_domains":["docs.example"]',
    );
    expect(JSON.stringify(strategy.params.filter_chain)).toContain(
      '"reverse":true',
    );

    expect(answer.source).toContain("Crawl4AI");
    const pages = answer.pages as {
      ref: string;
      url: string;
      title: string;
      summary: string;
      chars: number;
    }[];
    expect(pages.map((page) => page.url)).toEqual([
      "https://docs.example/p0",
      "https://docs.example/p1",
      "https://docs.example/p2",
    ]);
    expect(pages[0]?.summary.length).toBeLessThanOrEqual(600);
    expect(pages[0]?.chars).toBeGreaterThan(600);
    // The whole page is kept, and web_fetch reads it back by its reference, for this person only.
    const full = parsed(await fetch.execute({ url: pages[1]?.ref }));
    expect(String(full.content)).toContain("# 第 1 页");
    expect(String(full.content).length).toBeGreaterThan(900);
    const someoneElse = tools({ archive, scope: "other:bot" }).fetch;
    expect(await someoneElse.execute({ url: pages[1]?.ref })).toContain(
      "已经过期",
    );
  });

  test("cuts to max_pages, and drops a page Crawl4AI says it reached inside the deployment", async () => {
    const { base } = fakeCrawl4ai(() =>
      deepAnswer(8, [
        {
          url: "http://192.168.0.10/admin",
          success: true,
          markdown: "secret",
          metadata: { title: "admin" },
        },
      ]),
    );
    const answer = parsed(
      await tools({
        fetchPolicy: site({}).policy,
        crawl: resolveCrawlService({ XIONGBAO_CRAWL_URL: base }),
      }).crawl.execute({ url: "https://docs.example/p0", max_pages: 5 }),
    );
    expect((answer.pages as unknown[]).length).toBe(5);
    expect(answer.stopped).toContain("5 页");
    expect(JSON.stringify(answer)).not.toContain("secret");
    expect((answer.skipped as { refused: number }).refused).toBe(1);
  });

  test("an internal start address is never handed to Crawl4AI", async () => {
    const { base, received } = fakeCrawl4ai(() => deepAnswer(1));
    const { crawl } = tools({
      fetchPolicy: site({}).policy,
      crawl: resolveCrawlService({ XIONGBAO_CRAWL_URL: base }),
    });
    expect(await crawl.execute({ url: "http://10.0.0.1/" })).toContain(
      "没有爬取这个网站",
    );
    expect(await crawl.execute({ url: "http://localhost:11235/" })).toContain(
      "没有爬取这个网站",
    );
    expect(received).toEqual([]);
  });
});

describe("web_crawl in process (no Crawl4AI)", () => {
  const pages = {
    "https://shop.example/robots.txt": () =>
      new Response("User-agent: *\nDisallow: /private/\n", {
        headers: { "content-type": "text/plain" },
      }),
    "https://shop.example/": html(`<title>首页</title><h1>店铺</h1>
      <a href="/a">A</a> <a href="/b#top">B</a> <a href="/private/x">私密</a>
      <a href="http://10.0.0.8/admin">内网</a> <a href="http://localhost:5432/">本机</a>
      <a href="https://elsewhere.example/">外站</a> <a href="mailto:x@shop.example">邮件</a>`),
    "https://shop.example/a": html(
      `<title>A</title><p>页面 A</p><a href="/a/deep">更深</a>`,
    ),
    "https://shop.example/b": html(`<title>B</title><p>页面 B</p>`),
    "https://shop.example/a/deep": html(
      `<title>深</title><p>第二层</p><a href="/a/deeper">再深</a>`,
    ),
    "https://shop.example/a/deeper": html(`<title>更深</title><p>第三层</p>`),
  };

  test("crawls breadth first, keeps to the site, obeys robots.txt and refuses links into the deployment", async () => {
    const { requested, policy } = site(pages);
    const answer = parsed(
      await tools({
        fetchPolicy: policy,
        crawl: resolveCrawlService({}),
      }).crawl.execute({ url: "https://shop.example/" }),
    );
    expect(answer.source).toContain("进程内");
    const urls = (answer.pages as { url: string }[]).map((page) => page.url);
    expect(urls).toEqual([
      "https://shop.example/",
      "https://shop.example/a",
      "https://shop.example/b",
      "https://shop.example/a/deep",
    ]);
    const skipped = answer.skipped as { robots: number; refused: number };
    expect(skipped.robots).toBe(1);
    expect(skipped.refused).toBe(2);
    expect(requested).not.toContain("https://shop.example/private/x");
    expect(requested).not.toContain("http://10.0.0.8/admin");
    expect(requested).not.toContain("http://localhost:5432/");
    expect(requested).not.toContain("https://elsewhere.example/");
    // Depth 2 by default: the page three links down is not fetched.
    expect(requested).not.toContain("https://shop.example/a/deeper");
  });

  test("with same_domain off it follows other sites, and still never a link into the deployment", async () => {
    const { requested, policy } = site({
      ...pages,
      "https://elsewhere.example/": html("<title>外站</title><p>外站页面</p>"),
    });
    const answer = parsed(
      await tools({ fetchPolicy: policy }).crawl.execute({
        url: "https://shop.example/",
        same_domain: false,
        max_depth: 1,
      }),
    );
    expect(
      (answer.pages as { url: string }[]).map((page) => page.url),
    ).toContain("https://elsewhere.example/");
    expect((answer.skipped as { refused: number }).refused).toBe(2);
    expect(requested).not.toContain("http://10.0.0.8/admin");
    expect(requested).not.toContain("http://localhost:5432/");
  });

  test("stops at max_pages and max_depth", async () => {
    const { policy } = site(pages);
    const { crawl } = tools({
      fetchPolicy: policy,
      crawl: resolveCrawlService({}),
    });
    const two = parsed(
      await crawl.execute({ url: "https://shop.example/", max_pages: 2 }),
    );
    expect((two.pages as unknown[]).length).toBe(2);
    expect(two.stopped).toContain("2 页");
    const flat = parsed(
      await crawl.execute({ url: "https://shop.example/", max_depth: 0 }),
    );
    expect((flat.pages as unknown[]).length).toBe(1);
  });

  test("a site whose robots.txt disallows everything is not crawled", async () => {
    const { requested, policy } = site({
      "https://closed.example/robots.txt": () =>
        new Response("User-agent: XiongbaoBot\nDisallow: /\n"),
      "https://closed.example/": html("<p>不该被读</p>"),
    });
    const answer = await tools({
      fetchPolicy: policy,
      crawl: resolveCrawlService({}),
    }).crawl.execute({ url: "https://closed.example/" });
    expect(answer).toContain("robots.txt 不许爬");
    expect(requested).toEqual(["https://closed.example/robots.txt"]);
  });

  test("waits its turn for every request to the same site", async () => {
    const waits: string[] = [];
    const recording: HostPacer = {
      async wait(host) {
        waits.push(host);
      },
    };
    const { policy } = site(pages);
    await tools({
      fetchPolicy: policy,
      crawl: resolveCrawlService({}),
      pacer: recording,
    }).crawl.execute({ url: "https://shop.example/", max_pages: 3 });
    // robots.txt, then three pages: every request waited for its turn on that host.
    expect(waits).toEqual(Array(4).fill("shop.example"));
  });

  test("Crawl4AI failing falls back to the in-process crawl and says so", async () => {
    const { base } = fakeCrawl4ai(() =>
      Response.json({ detail: "Deep crawling is disabled" }, { status: 400 }),
    );
    const { policy } = site(pages);
    const answer = parsed(
      await tools({
        fetchPolicy: policy,
        crawl: resolveCrawlService({ XIONGBAO_CRAWL_URL: base }),
      }).crawl.execute({ url: "https://shop.example/", max_pages: 1 }),
    );
    expect(answer.source).toContain("进程内");
    expect(String((answer.notes as string[])[0])).toContain("HTTP 400");
    expect(String((answer.notes as string[])[0])).toContain("退回进程内");
  });

  test("an include or exclude pattern that is not a path is refused before anything is fetched", async () => {
    const { requested, policy } = site(pages);
    const { crawl } = tools({ fetchPolicy: policy });
    expect(
      await crawl.execute({ url: "https://shop.example/", include: ["docs"] }),
    ).toContain("要以 / 或 * 开头");
    expect(requested).toEqual([]);
  });
});

describe("the rules a crawl keeps", () => {
  test("robots.txt: the group naming us wins over *, longest match wins, Allow wins a tie", () => {
    const rules = parseRobots(
      [
        "User-agent: *",
        "Disallow: /",
        "",
        "User-agent: XiongbaoBot",
        "Disallow: /private/",
        "Allow: /private/open",
        "Disallow: /*.pdf$",
        "Crawl-delay: 2",
      ].join("\n"),
    );
    expect(rules.allows("/")).toBeTrue();
    expect(rules.allows("/private/secret")).toBeFalse();
    expect(rules.allows("/private/open/page")).toBeTrue();
    expect(rules.allows("/files/report.pdf")).toBeFalse();
    expect(rules.allows("/files/report.pdf?x=1")).toBeTrue();
    expect(rules.crawlDelayMs).toBe(2000);
    expect(
      parseRobots("User-agent: *\nDisallow: /\n").allows("/a"),
    ).toBeFalse();
    expect(parseRobots("User-agent: *\nDisallow:\n").allows("/a")).toBeTrue();
    expect(parseRobots("").allows("/anything")).toBeTrue();
  });

  test("one request a second per site: the second and third wait their turn, another site does not", async () => {
    let clock = 0;
    const slept: number[] = [];
    const pacer = createHostPacer({
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    await pacer.wait("a.example");
    await pacer.wait("a.example");
    await pacer.wait("A.example");
    await pacer.wait("b.example");
    expect(slept).toEqual([1000, 2000]);
    // Once the queue has drained, the next request goes at once; a Crawl-delay holds the one after it.
    clock = 5000;
    await pacer.wait("a.example", 3000);
    expect(slept).toEqual([1000, 2000]);
    await pacer.wait("a.example");
    expect(slept).toEqual([1000, 2000, 3000]);
  });

  test("path patterns", () => {
    const url = (path: string) => new URL(`https://x.example${path}`);
    expect(pathMatches("/docs/*", url("/docs/a/b"))).toBeTrue();
    expect(pathMatches("/docs/*", url("/blog/a"))).toBeFalse();
    expect(pathMatches("*.pdf", url("/a/b.pdf"))).toBeTrue();
    expect(pathMatches("*/login*", url("/user/login?next=/"))).toBeTrue();
  });
});

describe("Readability and turndown", () => {
  test("a page with no article is converted whole, links made absolute, scripts gone", () => {
    const page = extractReadable(
      `<html><head><title>目录</title></head><body><h2>文档</h2>
       <ol><li><a href="guide">指南</a></li><li><a href="javascript:void(0)">坏链接</a></li></ol>
       <script>bad()</script><img src="x.png" alt="示意图"></body></html>`,
      "https://docs.example/zh/",
    );
    expect(page.title).toBe("目录");
    expect(page.markdown).toContain("## 文档");
    expect(page.markdown).toContain("[指南](https://docs.example/zh/guide)");
    expect(page.markdown).toContain("坏链接");
    expect(page.markdown).not.toContain("javascript:");
    expect(page.markdown).not.toContain("bad()");
    expect(page.markdown).toContain("[图片：示意图]");
  });

  test("a page that keeps its site config in a <template> still yields its text (Mintlify docs)", () => {
    // Kimi's docs, cut down: the wrapper's Tailwind class mentions "banner", so Readability drops it as clutter,
    // and the only long text left was the site config JSON in the <template>, which turndown then dropped too.
    const config = JSON.stringify({
      docsConfig: {
        name: "开放平台",
        pages: Array.from({ length: 300 }, (_, index) => `docs/page-${index}`),
      },
    });
    const page = extractReadable(
      `<!doctype html><html><head><title>模型推理价格说明</title></head><body>
       <div id="root"><div class="pt-[calc(6.5rem+var(--banner-height,2.5rem))]"><main>
       <table><thead><tr><th>模型</th><th>输入</th><th>输出</th></tr></thead>
       <tbody><tr><td>kimi-k3.1-pro</td><td>¥13.00 / MTok</td><td>¥68.00 / MTok</td></tr></tbody></table>
       </main></div></div>
       <template id="mint-config" data-mint="config">${config}</template>
       </body></html>`,
      "https://platform.example/docs/pricing/chat",
    );
    expect(page.markdown).toContain(
      "| kimi-k3.1-pro | ¥13.00 / MTok | ¥68.00 / MTok |",
    );
    expect(page.markdown).not.toContain("docsConfig");
    expect(page.title).toBe("模型推理价格说明");
  });

  test("a table without a header row still becomes a Markdown table, pipes escaped", () => {
    const page = extractReadable(
      "<table><tbody><tr><td>a|b</td><td>c</td></tr><tr><td>d</td></tr></tbody></table>",
    );
    expect(page.markdown).toBe("| a\\|b | c |\n| --- | --- |\n| d |  |");
  });

  test("the Crawl4AI client reads both markdown shapes", async () => {
    const { base } = fakeCrawl4ai(() =>
      Response.json({
        success: true,
        results: [
          { url: "https://x.example/1", success: true, markdown: "plain" },
          {
            url: "https://x.example/2",
            success: true,
            markdown: { raw_markdown: "raw", fit_markdown: "fit" },
          },
          { url: "https://x.example/3", success: false, error_message: "x" },
        ],
      }),
    );
    const service: CrawlService = crawl4aiService({ baseUrl: base });
    const pages = await service.deepCrawl({
      url: "https://x.example/1",
      maxPages: 5,
      maxDepth: 1,
      sameDomain: true,
      include: [],
      exclude: [],
      timeoutMs: 5000,
    });
    expect(pages.map((page) => page.markdown)).toEqual(["plain", "fit"]);
  });
});
