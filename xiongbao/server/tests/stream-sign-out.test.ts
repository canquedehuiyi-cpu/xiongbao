import { expect, test } from "bun:test";
import { endOnSignOut } from "../src/threads/stream-sign-out";

/** 登录被收回时，正在往页面写的回答停在那里（`threads/stream-sign-out.ts`）。 */

const encoder = new TextEncoder();

function answer(contentType = "text/event-stream") {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const state = { cancelled: false, watching: 0 };
  let signOut = () => {};
  const upstream = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
      cancel() {
        state.cancelled = true;
      },
    }),
    { status: 200, headers: { "content-type": contentType, "x-kept": "yes" } },
  );
  const response = endOnSignOut(upstream, (close) => {
    state.watching += 1;
    signOut = close;
    return () => {
      state.watching -= 1;
    };
  });
  return {
    upstream,
    response,
    state,
    write: (text: string) => source.enqueue(encoder.encode(text)),
    end: () => source.close(),
    fail: () => source.error(new Error("model gone")),
    signOut: () => signOut(),
  };
}

test("平时一字不差地传过去，写完就不再等登录被收回", async () => {
  const run = answer();
  expect(run.response.headers.get("x-kept")).toBe("yes");
  run.write("data: 1\n\n");
  run.write("data: 2\n\n");
  run.end();
  expect(await run.response.text()).toBe("data: 1\n\ndata: 2\n\n");
  expect(run.state).toEqual({ cancelled: false, watching: 0 });
  // 写完以后才收回的，什么都不用做。
  run.signOut();
});

test("登录被收回：后面的一个字也不再给，来源那头松开", async () => {
  const run = answer();
  const page = (run.response.body as ReadableStream<Uint8Array>).getReader();
  run.write("data: 1\n\n");
  expect((await page.read()).done).toBe(false);
  const next = page.read();
  run.signOut();
  expect((await next).done).toBe(true);
  expect(run.state).toEqual({ cancelled: true, watching: 0 });
});

test("页面自己走了，或者来源出错了，都不再等登录被收回", async () => {
  const left = answer();
  await left.response.body?.cancel();
  expect(left.state).toEqual({ cancelled: true, watching: 0 });

  const failed = answer();
  const page = (failed.response.body as ReadableStream<Uint8Array>).getReader();
  failed.fail();
  await expect(page.read()).rejects.toThrow("model gone");
  expect(failed.state.watching).toBe(0);
});

test("不是边写边给的响应，原样还回去", () => {
  const plain = answer("application/json");
  expect(plain.response).toBe(plain.upstream);
  expect(plain.state.watching).toBe(0);
});
