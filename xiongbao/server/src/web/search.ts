/**
 * 员工的联网搜索从哪里来：一个可以换的提供方。
 *
 * 默认是部署里自带的 SearXNG（自建的元搜索，免费，不要 key；2026-11-19 用户选定「免费的渠道」）。
 * 单镜像部署若不想额外部署 SearXNG 容器，可直接通过 `XIONGBAO_SEARCH_PROVIDER` 切换为轻量级 HTTP API
 * 提供方（`tavily`、`bocha`、`brave`），仅需填入 `XIONGBAO_SEARCH_API_KEY` 即可开箱联网搜索（路线图 T-18）。
 *
 * 地址由运维配置（`XIONGBAO_SEARCH_URL` / `XIONGBAO_SEARCH_API_URL`），模型改不了，所以这里不走 web_fetch
 * 那道 SSRF 校验：compose 里 SearXNG 就在内网（`http://searxng:8080`），那正是运维要它去的地方。
 *
 * 出错从不抛给运行：没配置、提供方不认识、上游 500、超时，都变成一句中文说明交给模型（见 `tools.ts`）。
 * API Key 仅通过请求头发送、禁用自动重定向且绝不出现在报错信息中。
 */

import { createHostPacer, type HostPacer } from "./robots";

/** 一条搜索结果，交给模型的样子。 */
export type SearchResult = { title: string; url: string; snippet: string };

export type SearchRequest = {
  query: string;
  /** 最多要几条，已经按上限截过。 */
  maxResults: number;
  /** 搜索语言，例如 `zh-CN`。 */
  language: string;
  signal?: AbortSignal;
};

/** 一个搜索提供方。失败时抛 {@link SearchFailedError}，或任何错误，由工具统一说成中文。 */
export interface SearchProvider {
  /** 配置里的名字，例如 `searxng`、`tavily`、`bocha`、`brave`。 */
  readonly name: string;
  /** 给模型看的来源说明，例如「SearXNG（本部署自建的元搜索）」。 */
  readonly source: string;
  search(request: SearchRequest): Promise<SearchResult[]>;
}

/** 提供方没能给出结果，`message` 是给模型看的中文原因。 */
export class SearchFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchFailedError";
  }
}

/** 一次搜索最多等多久。SearXNG 自己对每个引擎有 3 到 10 秒的超时，这里再留一些余量。 */
export const SEARCH_TIMEOUT_MS = 15_000;

/**
 * 全部署的搜索频率：两次搜索之间至少隔 500 毫秒（每秒最多两次）。SearXNG 再转给各家搜索引擎，搜得太密
 * 会被它们限流或弹验证码，整个部署一起搜不了；云端 API 也借此平滑突发配额消耗。
 */
export const searchPacer: HostPacer = createHostPacer({ intervalMs: 500 });

/** 单条摘要的最长字数：搜索引擎偶尔把整段正文塞进摘要。 */
const SNIPPET_MAX = 500;

/** 三个零运维 HTTP 搜索提供方的官方默认端点（均可通过 `XIONGBAO_SEARCH_API_URL` 指向企业代理）。 */
export const DEFAULT_TAVILY_URL = "https://api.tavily.com/search";
export const DEFAULT_BOCHA_URL = "https://api.bochaai.com/v1/web-search";
export const DEFAULT_BRAVE_URL =
  "https://api.search.brave.com/res/v1/web/search";

/** 已支持的全部搜索提供方名称。 */
export const SUPPORTED_SEARCH_PROVIDERS = [
  "searxng",
  "tavily",
  "bocha",
  "brave",
] as const;

export type SearchProviderName = (typeof SUPPORTED_SEARCH_PROVIDERS)[number];

export type ApiSearchProviderOptions = {
  apiKey: string;
  /** 可选自定义端点（企业内网代理 / 网关），不填时使用官方 HTTPS 端点。 */
  endpoint?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  pacer?: HostPacer;
};

/**
 * SearXNG：`GET <地址>/search?q=…&format=json`。
 *
 * 要求实例打开 json 格式（`search.formats` 里有 `json`，见 `docker/searxng/settings.yml`）；没打开时
 * SearXNG 回 403，这里说清是哪个设置。
 */
export function searxngProvider(options: {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  pacer?: HostPacer;
}): SearchProvider {
  const base = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? SEARCH_TIMEOUT_MS;
  const pacer = options.pacer ?? searchPacer;
  return {
    name: "searxng",
    source: "SearXNG（本部署自建的元搜索）",
    async search({ query, maxResults, language, signal }) {
      await pacer.wait("search", 0, signal);
      const url = new URL(`${base}/search`);
      url.searchParams.set("q", query);
      url.searchParams.set("format", "json");
      url.searchParams.set("language", language);
      url.searchParams.set("safesearch", "1");
      const signals = [AbortSignal.timeout(timeoutMs), signal].filter(
        (value): value is AbortSignal => value !== undefined,
      );
      let response: Response;
      try {
        response = await fetchImpl(url, {
          headers: { accept: "application/json" },
          signal: AbortSignal.any(signals),
        });
      } catch (error) {
        if (isTimeout(error))
          throw new SearchFailedError(
            `搜索服务 ${timeoutMs / 1000} 秒内没有响应。`,
          );
        throw new SearchFailedError("连不上搜索服务。");
      }
      if (response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw new SearchFailedError(
          "搜索服务拒绝了 JSON 格式的请求（HTTP 403）：SearXNG 的 settings.yml 里 search.formats 要包含 json。",
        );
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new SearchFailedError(
          `搜索服务出错了（HTTP ${response.status}）。`,
        );
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        if (isTimeout(error))
          throw new SearchFailedError(
            `搜索服务 ${timeoutMs / 1000} 秒内没有响应。`,
          );
        throw new SearchFailedError("搜索服务返回的不是 JSON。");
      }
      return readSearxngResults(body).slice(0, clampMaxResults(maxResults));
    },
  };
}

/**
 * Tavily Search API：`POST <endpoint>`，凭据仅放 `Authorization: Bearer <key>`。
 * 适合单镜像零运维联网搜索（无需自建 SearXNG 容器）。
 */
export function tavilyProvider(
  options: ApiSearchProviderOptions,
): SearchProvider {
  const endpoint = (options.endpoint ?? DEFAULT_TAVILY_URL).trim();
  const apiKey = options.apiKey.trim();
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? SEARCH_TIMEOUT_MS;
  const pacer = options.pacer ?? searchPacer;
  return {
    name: "tavily",
    source: "Tavily（外部搜索 API）",
    async search({ query, maxResults, signal }) {
      const limit = clampMaxResults(maxResults);
      const body = await executeApiSearchJson({
        label: "Tavily 搜索服务",
        url: new URL(endpoint),
        init: {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            query,
            max_results: limit,
            search_depth: "basic",
            include_answer: false,
          }),
        },
        fetchImpl,
        timeoutMs,
        pacer,
        signal,
      });
      return normalizeSearchEntries(
        body && typeof body === "object"
          ? (body as { results?: unknown }).results
          : undefined,
        (entry) => ({
          url: entry.url,
          title: entry.title,
          snippet: entry.content,
        }),
      ).slice(0, limit);
    },
  };
}

/**
 * Bocha（博查）Web Search API：`POST <endpoint>`，凭据仅放 `Authorization: Bearer <key>`。
 * 适合中国大陆网络环境的单镜像零运维联网搜索。
 */
export function bochaProvider(
  options: ApiSearchProviderOptions,
): SearchProvider {
  const endpoint = (options.endpoint ?? DEFAULT_BOCHA_URL).trim();
  const apiKey = options.apiKey.trim();
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? SEARCH_TIMEOUT_MS;
  const pacer = options.pacer ?? searchPacer;
  return {
    name: "bocha",
    source: "博查（Bocha 外部搜索 API）",
    async search({ query, maxResults, signal }) {
      const limit = clampMaxResults(maxResults);
      const body = await executeApiSearchJson({
        label: "博查搜索服务",
        url: new URL(endpoint),
        init: {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            query,
            count: limit,
            summary: false,
          }),
        },
        fetchImpl,
        timeoutMs,
        pacer,
        signal,
      });
      if (body && typeof body === "object") {
        const envelope = body as {
          code?: unknown;
          data?: { webPages?: { value?: unknown } };
          webPages?: { value?: unknown };
        };
        if (typeof envelope.code === "number" && envelope.code !== 200) {
          throw new SearchFailedError(
            `博查搜索服务返回错误（code ${envelope.code}）。`,
          );
        }
        const rawList =
          envelope.data?.webPages?.value ?? envelope.webPages?.value;
        return normalizeSearchEntries(rawList, (entry) => ({
          url: entry.url,
          title: entry.name ?? entry.title,
          snippet: entry.snippet ?? entry.summary,
        })).slice(0, limit);
      }
      return [];
    },
  };
}

/**
 * Brave Web Search API：`GET <endpoint>?q=…&count=…`，凭据仅放 `X-Subscription-Token: <key>`。
 */
export function braveProvider(
  options: ApiSearchProviderOptions,
): SearchProvider {
  const endpoint = (options.endpoint ?? DEFAULT_BRAVE_URL).trim();
  const apiKey = options.apiKey.trim();
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? SEARCH_TIMEOUT_MS;
  const pacer = options.pacer ?? searchPacer;
  return {
    name: "brave",
    source: "Brave Search（外部搜索 API）",
    async search({ query, maxResults, signal }) {
      const limit = clampMaxResults(maxResults);
      const url = new URL(endpoint);
      url.searchParams.set("q", query);
      url.searchParams.set("count", String(limit));
      const body = await executeApiSearchJson({
        label: "Brave 搜索服务",
        url,
        init: {
          method: "GET",
          headers: {
            accept: "application/json",
            "x-subscription-token": apiKey,
          },
        },
        fetchImpl,
        timeoutMs,
        pacer,
        signal,
      });
      const rawList =
        body && typeof body === "object"
          ? (body as { web?: { results?: unknown } }).web?.results
          : undefined;
      return normalizeSearchEntries(rawList, (entry) => ({
        url: entry.url,
        title: entry.title,
        snippet: entry.description,
      })).slice(0, limit);
    },
  };
}

/**
 * 执行带凭据头的外部搜索 HTTP 请求：
 * - 统一走全局限速器与超时取消信号；
 * - 强制 `redirect: "manual"`，拒绝 3xx 自动跳转，避免向第三方域转发 API Key；
 * - 错误提示一律使用固定中文模板，绝不回显 API Key 或上游原始响应体。
 */
async function executeApiSearchJson(params: {
  label: string;
  url: URL;
  init: RequestInit;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  pacer: HostPacer;
  signal?: AbortSignal;
}): Promise<unknown> {
  const { label, url, init, fetchImpl, timeoutMs, pacer, signal } = params;
  await pacer.wait("search", 0, signal);
  const signals = [AbortSignal.timeout(timeoutMs), signal].filter(
    (value): value is AbortSignal => value !== undefined,
  );
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.any(signals),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isTimeout(error))
      throw new SearchFailedError(
        `${label} ${timeoutMs / 1000} 秒内没有响应。`,
      );
    throw new SearchFailedError(`连不上${label}。`);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new SearchFailedError(
      `${label}返回了重定向（HTTP ${response.status}），为避免凭据外泄已拒绝自动跳转。`,
    );
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    throw new SearchFailedError(
      `${label}拒绝了请求（HTTP ${response.status}）：请管理员检查 XIONGBAO_SEARCH_API_KEY 是否有效。`,
    );
  }
  if (response.status === 429) {
    await response.body?.cancel().catch(() => undefined);
    throw new SearchFailedError(
      `${label}触发了限流（HTTP 429），请稍后再试或检查搜索配额。`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new SearchFailedError(`${label}出错了（HTTP ${response.status}）。`);
  }
  try {
    return await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isTimeout(error))
      throw new SearchFailedError(
        `${label} ${timeoutMs / 1000} 秒内没有响应。`,
      );
    throw new SearchFailedError(`${label}返回的不是 JSON。`);
  }
}

/** 通用结果归一化：仅保留 http(s) 链接、按 URL 去重、单行化并截断摘要上限。 */
function normalizeSearchEntries(
  raw: unknown,
  pick: (entry: Record<string, unknown>) => {
    url: unknown;
    title: unknown;
    snippet: unknown;
  },
): SearchResult[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const results: SearchResult[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { url, title, snippet } = pick(entry as Record<string, unknown>);
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    results.push({
      title: oneLine(typeof title === "string" ? title : "") || url,
      url,
      snippet: oneLine(typeof snippet === "string" ? snippet : "").slice(
        0,
        SNIPPET_MAX,
      ),
    });
  }
  return results;
}

/** SearXNG 的 `results` 读成 {@link SearchResult}：没有地址的丢掉，同一地址只留一条。 */
function readSearxngResults(body: unknown): SearchResult[] {
  const raw =
    body && typeof body === "object"
      ? (body as { results?: unknown }).results
      : undefined;
  return normalizeSearchEntries(raw, (entry) => ({
    url: entry.url,
    title: entry.title,
    snippet: entry.content,
  }));
}

function clampMaxResults(maxResults: number): number {
  if (!Number.isFinite(maxResults)) return 8;
  return Math.max(1, Math.min(20, Math.floor(maxResults)));
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 这个部署的搜索提供方，读自环境变量。
 *
 * - `XIONGBAO_SEARCH_PROVIDER`：提供方名称，支持 `searxng`（默认）、`tavily`、`bocha`、`brave`。
 * - `XIONGBAO_SEARCH_URL`：SearXNG 的地址。compose 部署默认指向自带的 `searxng` 服务；单镜像部署默认没有。
 * - `XIONGBAO_SEARCH_API_KEY`：`tavily` / `bocha` / `brave` 的 API Key（与 `XIONGBAO_SEARCH_URL` 解耦，避免误将密钥发往默认 SearXNG 地址）。
 * - `XIONGBAO_SEARCH_API_URL`：可选，覆盖外部 API 提供方的默认 HTTPS 端点（供企业内网代理使用）。
 *
 * 新变量只认 `XIONGBAO_` 名字（逐步重写的规矩）。没配好时 `provider` 为空，`problem` 是交给模型的中文说明。
 */
export function resolveSearchProvider(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { fetchImpl?: typeof fetch; pacer?: HostPacer } = {},
):
  | { provider: SearchProvider; problem?: undefined }
  | {
      provider?: undefined;
      problem: string;
    } {
  const name = (env.XIONGBAO_SEARCH_PROVIDER ?? "").trim().toLowerCase();
  const shared = {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.pacer ? { pacer: options.pacer } : {}),
  };

  if (name === "" || name === "searxng") {
    const baseUrl = (env.XIONGBAO_SEARCH_URL ?? "").trim();
    if (baseUrl === "") return { problem: SEARCH_NOT_CONFIGURED };
    if (!isValidHttpUrl(baseUrl)) {
      return {
        problem:
          "本部署配置的搜索服务地址 XIONGBAO_SEARCH_URL 不是有效的 http 或 https 地址，所以联网搜索用不了。",
      };
    }
    return {
      provider: searxngProvider({ baseUrl, ...shared }),
    };
  }

  if (name === "tavily" || name === "bocha" || name === "brave") {
    const apiKey = (env.XIONGBAO_SEARCH_API_KEY ?? "").trim();
    if (apiKey === "") {
      return {
        problem: `本部署已选择搜索提供方 XIONGBAO_SEARCH_PROVIDER=${name}，但未配置 XIONGBAO_SEARCH_API_KEY，所以联网搜索用不了。`,
      };
    }
    const customEndpoint = (env.XIONGBAO_SEARCH_API_URL ?? "").trim();
    if (customEndpoint !== "" && !isValidHttpUrl(customEndpoint)) {
      return {
        problem:
          "本部署配置的搜索 API 地址 XIONGBAO_SEARCH_API_URL 不是有效的 http 或 https 地址，所以联网搜索用不了。",
      };
    }
    const apiOptions: ApiSearchProviderOptions = {
      apiKey,
      ...(customEndpoint !== "" ? { endpoint: customEndpoint } : {}),
      ...shared,
    };
    if (name === "tavily") return { provider: tavilyProvider(apiOptions) };
    if (name === "bocha") return { provider: bochaProvider(apiOptions) };
    return { provider: braveProvider(apiOptions) };
  }

  return {
    problem: `本部署的搜索提供方 XIONGBAO_SEARCH_PROVIDER=${name} 不认识（目前支持 searxng、tavily、bocha、brave），所以联网搜索用不了。`,
  };
}

/** 没配搜索服务时交给模型的话。单镜像部署默认就是这样。 */
export const SEARCH_NOT_CONFIGURED =
  "本部署没有配置搜索服务（未配置搜索），所以联网搜索用不了。管理员可以部署 SearXNG 并设置 XIONGBAO_SEARCH_URL，或设置 XIONGBAO_SEARCH_PROVIDER（tavily / bocha / brave）与 XIONGBAO_SEARCH_API_KEY 打开它。";
