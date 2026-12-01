import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { useAnchorScroll } from "@/lib/settings/use-anchor-scroll";
import { spyScrollIntoView } from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/** 锚点滚动：节晚到也滚、从不出现不报错、已在就立刻滚、同一个锚点只滚一次。 */

let spy: ReturnType<typeof spyScrollIntoView>;
let scrolled: string[] = [];
let showLater: (() => void) | undefined;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
});
beforeEach(() => {
  spy = spyScrollIntoView();
  scrolled = spy.scrolled;
});
afterEach(() => {
  cleanup();
  spy.restore();
  showLater = undefined;
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function Page({ initiallyShown }: { initiallyShown: boolean }) {
  const [shown, setShown] = useState(initiallyShown);
  showLater = () => setShown(true);
  useAnchorScroll(true);
  return <div>{shown ? <section id="late">晚到的节</section> : null}</div>;
}

function draw(hash: string, initiallyShown: boolean) {
  const root = createRootRoute({
    component: () => <Page initiallyShown={initiallyShown} />,
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: [`/#${hash}`] }),
  });
  return render(<RouterProvider router={router as never} />);
}

test("节在 ready 时已经在，立刻滚一次", async () => {
  draw("late", true);
  await waitFor(() => expect(scrolled).toEqual(["late"]));
});

test("节要等数据来了才画：出现之后滚一次，之后再变也不重复滚", async () => {
  draw("late", false);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(scrolled).toEqual([]);
  act(() => showLater?.());
  await waitFor(() => expect(scrolled).toEqual(["late"]));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(scrolled).toEqual(["late"]);
});

test("锚点从不出现：不滚，也不报错", async () => {
  draw("nowhere", false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  act(() => showLater?.());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(scrolled).toEqual([]);
});
