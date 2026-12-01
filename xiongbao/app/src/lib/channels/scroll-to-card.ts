import { useEffect } from "react";

/**
 * 地址里 `?card=<任务 id>`：打开对话后滚到那件活的交付卡（工作台首页「可验收」点进来，spec §5.7.4）。
 * 交付卡带 `data-delivery-task`（`skins/xiongbao/delivery-chat.tsx`）；同一件活交过几次时滚到最后一张。
 * 被盖住的卡（手机全屏侧栏打开时底下的对话设了 `inert`）不算。
 *
 * 卡在对话恢复历史、回放事件之后才画出来，所以先找一次，找不到就盯着页面变化，最多等 `GIVE_UP_MS`。
 * 卡在还没画出的更早的历史里时找不到，对话停在末尾。只滚一次，之后读的人自己滚。
 */
const GIVE_UP_MS = 10_000;

export function findDeliveryCard(taskId: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>("[data-delivery-task]")]
    .filter(
      (card) =>
        card.dataset.deliveryTask === taskId && !card.closest("[inert]"),
    )
    .at(-1);
}

export function useScrollToCard(taskId: string | undefined): void {
  useEffect(() => {
    if (!taskId) return;
    let frame = 0;
    const scroll = () => {
      const card = findDeliveryCard(taskId);
      if (!card) return false;
      // 下一帧再滚：对话自己在这一帧把读的人放回末尾。
      frame = window.requestAnimationFrame(() =>
        findDeliveryCard(taskId)?.scrollIntoView?.({ block: "center" }),
      );
      return true;
    };
    if (scroll()) return () => window.cancelAnimationFrame(frame);
    const observer = new MutationObserver(() => {
      if (scroll()) stop();
    });
    const timer = window.setTimeout(() => stop(), GIVE_UP_MS);
    function stop() {
      observer.disconnect();
      window.clearTimeout(timer);
    }
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      stop();
      window.cancelAnimationFrame(frame);
    };
  }, [taskId]);
}
