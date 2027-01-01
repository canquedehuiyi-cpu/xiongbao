import { act } from "@testing-library/react";

/**
 * A browser whose network goes and comes back: `navigator.onLine` and the events that go with it, as
 * TanStack Query hears them, and requests that fail as a browser's do. `posts` are the writes that got out.
 */
export function networkOf(reaches: typeof fetch) {
  let there = true;
  const posts: string[] = [];
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => there,
  });
  const turn = (on: boolean) =>
    act(async () => {
      there = on;
      window.dispatchEvent(new Event(on ? "online" : "offline"));
    });
  return {
    posts,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!there) throw new TypeError("Failed to fetch");
      if (init?.method === "POST") posts.push(String(input));
      return reaches(input, init);
    }) as unknown as typeof fetch,
    goes: () => turn(false),
    /** Back again, and whatever was kept for this moment has had the time to go out. */
    isBack: async () => {
      await turn(true);
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    },
    /** As it was, whatever the test came to: the next one starts with a network. */
    restore: async () => {
      await turn(true);
      Reflect.deleteProperty(navigator, "onLine");
    },
  };
}
