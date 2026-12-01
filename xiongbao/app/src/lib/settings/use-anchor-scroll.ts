import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";

/** 锚点对应的节最晚多久之内出现就还滚过去；过了就放弃，落在页顶。 */
export const ANCHOR_WAIT_MS = 5000;

/**
 * 话题页内容渲染完（`ready`）后，按地址里的 `#锚点` 找同名 `id` 滚过去。节可能晚到（要等读取结束才画），
 * 所以找不到时盯着文档的变化，出现了就滚一次；超过 `ANCHOR_WAIT_MS` 还没有就放弃，不报错。
 * 旧地址的锚点对这个人可能根本不画（受众受限的节），落在页顶即可。同一个锚点只滚一次，换了锚点重新找。
 */
export function useAnchorScroll(ready: boolean): void {
  const hash = useRouterState({ select: (state) => state.location.hash });
  useEffect(() => {
    if (!ready || !hash) return;
    let id = hash.replace(/^#/, "");
    try {
      id = decodeURIComponent(id);
    } catch {
      // 坏的转义按原样找
    }
    const scrollIfPresent = (): boolean => {
      const target = document.getElementById(id);
      if (!target) return false;
      target.scrollIntoView({ block: "start" });
      return true;
    };
    if (scrollIfPresent()) return;
    const observer = new MutationObserver(() => {
      if (scrollIfPresent()) stop();
    });
    const timer = setTimeout(() => stop(), ANCHOR_WAIT_MS);
    function stop() {
      observer.disconnect();
      clearTimeout(timer);
    }
    observer.observe(document.body, { childList: true, subtree: true });
    return stop;
  }, [ready, hash]);
}
