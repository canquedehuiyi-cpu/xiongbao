/**
 * 一条正在往页面写的回答，登录被收回时就停在那里。
 *
 * 回答是一个一直开着的响应，打开以后不再看会话：不断开的话，已经退出登录的页面还会把这一轮收完。断的只是页面这头，
 * 跟关掉页面一样；这一轮自己跑完、照样存下（`postgres-runner.ts`），本人重新登录就看得到。
 *
 * `watch` 登记「登录没了就叫这个」，答「不用管了」。不是事件流的响应原样还回去。
 */
export function endOnSignOut(
  response: Response,
  watch: (close: () => void) => () => void,
): Response {
  if (
    !response.body ||
    !response.headers.get("content-type")?.includes("text/event-stream")
  )
    return response;

  const reader = response.body.getReader();
  let open = true;
  let unwatch = () => {};
  const settle = () => {
    open = false;
    unwatch();
  };

  const body = new ReadableStream<Uint8Array>({
    start(page) {
      unwatch = watch(() => {
        if (!open) return;
        settle();
        page.close();
        void reader.cancel().catch(() => {});
      });
    },
    async pull(page) {
      try {
        const next = await reader.read();
        if (!open) return;
        if (next.done) {
          settle();
          page.close();
        } else page.enqueue(next.value);
      } catch (error) {
        if (!open) return;
        settle();
        page.error(error);
      }
    },
    async cancel(reason) {
      settle();
      await reader.cancel(reason);
    },
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
