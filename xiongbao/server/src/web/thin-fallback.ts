/**
 * 网页几乎没有正文时（靠脚本渲染的空壳页），替员工换个地址再读一次。
 *
 * 验收 C1–C6（2026-12-03）：部署没配搜索和渲染服务时，Kimi、DeepSeek 的价格页 web_fetch 只回几百字；同一页面
 * 地址后加 `.md` 就是 Markdown 原文（不少文档站这样给 AI 读）。想到这一点的那次调研 49 万 token，没想到的两次
 * 绕去命令行 curl 反复拆页面，170–200 万 token。
 *
 * 顺序：先试同一页面加 `.md`；不行再看网站有没有 `/llms.txt`（给 AI 读的目录），有就提一句地址，不把目录当正文给。
 * 两样都是每个网站每轮最多试一次失败：同一网站 `.md` 失败过就不再试，`/llms.txt` 有没有记下来；同一网站的
 * 几次并行调用排着队查，免得一起重复请求。只读公开地址，走和 web_fetch 一样的出站校验，每个备用地址最多等
 * {@link ALTERNATE_TIMEOUT_MS}。
 */
import {
  decodeBody,
  type FetchedPage,
  fetchPublicPage,
  type WebFetchPolicy,
} from "./fetch-page";

/** 换到的地址也至少要有这么多字，才算比原页面好。与 `THIN_PAGE_CHARS` 同一个数。 */
export const ALTERNATE_MIN_CHARS = 500;

/** 每个备用地址最多等这么久：原页面已经读到了，不为找替代再耗满 20 秒。 */
export const ALTERNATE_TIMEOUT_MS = 5_000;

/** 备用地址只收这几种类型（或者没报类型）：JSON、脚本这些「文本」不是页面正文。 */
const PLAIN_TYPES = new Set(["text/markdown", "text/x-markdown", "text/plain"]);

export type ThinAlternate =
  /** 同一页面的 Markdown 版本，直接当正文给。 */
  | { kind: "markdown"; url: string; page: FetchedPage; text: string }
  /** 网站有 `/llms.txt`，只提它的地址。 */
  | { kind: "index"; url: string };

/**
 * 页面地址对应的 `.md` 地址：去掉查询串和锚点、去掉末尾的 `/`，再加 `.md`。根路径、最后一段已经带扩展名
 * （`.md`、`.html`、`.json` 这一类，扩展名以字母开头）的不试，答 undefined；`/docs/v1.2` 这种版本号照试。
 */
export function markdownTwin(pageUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "") return undefined;
  const last = path.slice(path.lastIndexOf("/") + 1);
  if (/\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(last)) return undefined;
  return `${url.origin}${path}.md`;
}

function siteOf(url: string): string | undefined {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return undefined;
  }
}

/** 读到的是不是一份像样的文本：类型是 Markdown 或纯文本（或没报），开头不像 HTML，去掉空白后够长。 */
async function readText(
  url: string,
  policy: WebFetchPolicy,
  signal: AbortSignal | undefined,
  minChars: number,
): Promise<{ page: FetchedPage; text: string } | undefined> {
  let page: FetchedPage;
  try {
    page = await fetchPublicPage(
      url,
      {
        ...policy,
        timeoutMs: Math.min(
          policy.timeoutMs ?? ALTERNATE_TIMEOUT_MS,
          ALTERNATE_TIMEOUT_MS,
        ),
      },
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
  if (page.status >= 400) return undefined;
  const type = (page.contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (type !== "" && !PLAIN_TYPES.has(type)) return undefined;
  if (page.body.subarray(0, 1024).includes(0)) return undefined;
  const text = decodeBody(page.body, page.contentType, false);
  // 有的站对任何地址都回同一个空壳，只是类型写成了 text/plain：开头像 HTML 的不算。
  if (/^\s*<(!doctype|html|head|body)\b/i.test(text)) return undefined;
  if (text.trim().length < minChars) return undefined;
  return { page, text };
}

/**
 * 一轮一份：记着哪些网站 `.md` 试过不行、哪些网站有没有 `/llms.txt`。`find` 给几乎没读到正文的页面找替代，
 * 找不到答 undefined。停止信号触发时照常抛出，交给调用方。
 */
export function createThinFallback(policy: WebFetchPolicy) {
  const noTwin = new Set<string>();
  const index = new Map<string, string | null>();
  /** 每个网站最后一次查找：下一次排在它后面，读得到前一次记下的结果。 */
  const queues = new Map<string, Promise<unknown>>();
  const findNow = async (
    site: string,
    pageUrl: string,
    signal: AbortSignal | undefined,
  ): Promise<ThinAlternate | undefined> => {
    const twin = markdownTwin(pageUrl);
    if (twin && !noTwin.has(site)) {
      const got = await readText(twin, policy, signal, ALTERNATE_MIN_CHARS);
      if (got)
        return {
          kind: "markdown",
          url: got.page.url,
          page: got.page,
          text: got.text,
        };
      noTwin.add(site);
    }
    if (!index.has(site)) {
      const url = `${site}/llms.txt`;
      const got = await readText(url, policy, signal, 1);
      index.set(site, got ? url : null);
    }
    const known = index.get(site);
    return known ? { kind: "index", url: known } : undefined;
  };
  return {
    find(
      pageUrl: string,
      signal?: AbortSignal,
    ): Promise<ThinAlternate | undefined> {
      const site = siteOf(pageUrl);
      if (!site) return Promise.resolve(undefined);
      const run = (queues.get(site) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => findNow(site, pageUrl, signal));
      queues.set(
        site,
        run.catch(() => undefined),
      );
      return run;
    },
  };
}

/** 换成 `.md` 版本时，结果里给模型的说明。 */
export function markdownTwinNote(originalUrl: string): string {
  return `原网页 ${originalUrl} 几乎没有正文（多半靠脚本加载），这里给的是同一页面的 Markdown 版本。`;
}

/** 网站有 `/llms.txt` 时，结果里给模型的说明。 */
export function llmsIndexNote(indexUrl: string): string {
  return `这个页面几乎没有正文（多半靠脚本加载）。这个网站有给 AI 读的目录 ${indexUrl}，里面列着各页面的 Markdown 地址，可以先读它找到要的那一页。`;
}
