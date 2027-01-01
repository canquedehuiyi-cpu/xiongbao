import { type MouseEvent, type ReactNode, useState } from "react";
import { hasFileVersion, withoutFileVersion } from "@/lib/computers/artifact";

/*
 * 点开一个指明版本的文件链接（审计 F05）。
 *
 * 旧消息里「保存了文件」那一行、本轮产物清单和交付卡里的「下载」，都带着当时那一版的摘要（`?sha256=`）。
 * 服务器核对：一样就给文件；改过答 409，不在了答 410，一个字节也不给。浏览器直接跟着一个下载链接走，
 * 遇到这种回答只会存下一份错误或者一声不响，所以这种链接由页面自己去取：取到文件就照常存下来，
 * 取不到就在链接下面说清楚是怎么回事，改过的再给一个明说「当前版本」的下载。
 *
 * 不带版本的链接不经过这里，和以前一样由浏览器直接下载。
 *
 * 为什么内容没变（200）时也由页面存，而不是放给浏览器直接下载：浏览器直接跟链接走时，页面拿不到回答，
 * 认不出 409/410；先发一次「只核对」再让浏览器下载，要多问一次电脑、多记一条下载审计，而第二次点击同样
 * 发生在等待之后，并不比现在更靠近用户手势，两次之间文件还可能被换掉。存 blob 用的是带 `download` 的
 * 链接点击，不是弹窗，等待之后点也不会被拦；Safari/iOS 的问题在于收回 blob 地址太早，见
 * {@link BLOB_REVOKE_DELAY_MS}。
 */

export type VersionedDownloadState =
  | "idle"
  | "loading"
  | "changed"
  | "missing"
  | "failed";

/**
 * 服务器的回答对应哪种情形：以回答里的 `version` 为准。别的原因的 409（有人接管着电脑、设备没回音）
 * 不是「改过」，算没取成。
 */
export function versionStateOf(
  status: number,
  body?: unknown,
): VersionedDownloadState {
  const version =
    body && typeof body === "object" && "version" in body
      ? (body as { version?: unknown }).version
      : undefined;
  if (status === 409 && version === "changed") return "changed";
  if (status === 410 && version === "missing") return "missing";
  return "failed";
}

/**
 * 取回的 blob 地址过多久才收回。Safari/iOS 在 click 返回之后才异步去读这个地址，收回早了下载就失败
 * （WebKitBlobResource 错误或存出空文件）；FileSaver.js 为此等 40 秒，这里一样。
 */
export const BLOB_REVOKE_DELAY_MS = 40_000;

/**
 * 存下取回的文件：名字用文件自己的名字（和路由的 Content-Disposition 一致）。
 *
 * 收回地址的计时挂在模块上，不跟着组件：那一行被卸载（换了对话、列表重画）时浏览器可能还在读，
 * 不能因此提前收回。地址最多多留 {@link BLOB_REVOKE_DELAY_MS}，之后一定收回。
 */
export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), BLOB_REVOKE_DELAY_MS);
}

/** 链接下面那一句：改过、不在了、没取成。 */
export function VersionNotice({
  state,
  currentHref,
}: {
  state: VersionedDownloadState;
  currentHref: string;
}): ReactNode {
  if (state === "idle" || state === "loading") return null;
  return (
    <div
      className="my-1 flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[13px] text-amber-700 dark:text-amber-500"
      data-file-version={state}
      role="status"
    >
      <span className="min-w-0">
        {state === "changed"
          ? "这个文件后来改过，现在的内容和当时保存的不一样。"
          : state === "missing"
            ? "这个文件已经不在了，可能被删除或改了名。"
            : "没能下载这个文件，请稍后重试。"}
      </span>
      {state === "changed" ? (
        <a
          className="shrink-0 text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          download=""
          href={currentHref}
          rel="noopener"
        >
          下载当前版本
        </a>
      ) : null}
    </div>
  );
}

/**
 * 给一个文件链接用：指明了版本时，点击由页面自己取（见上），`notice` 是要画在链接下面的那一句；
 * 没指明版本时 `onClick` 为 undefined，链接照旧由浏览器下载。
 */
export function useVersionedDownload(
  href: string | undefined,
  name: string,
): {
  onClick: ((event: MouseEvent<HTMLAnchorElement>) => void) | undefined;
  notice: ReactNode;
} {
  const [state, setState] = useState<VersionedDownloadState>("idle");
  if (href === undefined || !hasFileVersion(href))
    return { onClick: undefined, notice: null };
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    if (state === "loading") return;
    setState("loading");
    void (async () => {
      try {
        const response = await fetch(href, { credentials: "same-origin" });
        if (!response.ok) {
          const body: unknown = await response.json().catch(() => undefined);
          setState(versionStateOf(response.status, body));
          return;
        }
        saveBlob(await response.blob(), name);
        setState("idle");
      } catch {
        setState("failed");
      }
    })();
  };
  return {
    onClick,
    notice: (
      <VersionNotice currentHref={withoutFileVersion(href)} state={state} />
    ),
  };
}
