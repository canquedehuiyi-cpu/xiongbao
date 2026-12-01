import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render, waitFor } from "@testing-library/react";
import { useScrollToCard } from "@/lib/channels/scroll-to-card";
import { Route as GroupRoute } from "@/routes/_authed/_app/group/$channelId";
import { Route as ChannelRoute } from "@/routes/_authed/_app/channel/$channelId";
import { settleReactWork } from "./settle-react-work";

/*
 * 工作台首页「可验收」点进对话（设置整理 Task 33，spec §5.7.4）：地址带 `?card=<任务 id>`，对话画出那件活的
 * 交付卡后滚过去。卡常在对话恢复历史之后才出现，所以要等它。
 */

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function Probe({ card }: { card: string | undefined }) {
  useScrollToCard(card);
  return null;
}

/** 一张交付卡；`scrolled` 记下它被滚过去几次。 */
function deliveryCard(taskId: string, parent: HTMLElement = document.body) {
  const element = document.createElement("fieldset");
  element.dataset.deliveryTask = taskId;
  const scrolled = mock(() => {});
  element.scrollIntoView = scrolled;
  parent.append(element);
  return { element, scrolled };
}

describe("useScrollToCard", () => {
  test("卡已经在：滚到同一件活的最后一张（退回后再交的那张）", async () => {
    const older = deliveryCard("t1");
    const newer = deliveryCard("t1");
    const other = deliveryCard("t2");
    render(<Probe card="t1" />);
    await waitFor(() => expect(newer.scrolled).toHaveBeenCalledTimes(1));
    expect(older.scrolled).not.toHaveBeenCalled();
    expect(other.scrolled).not.toHaveBeenCalled();
  });

  test("卡后来才画出来：等到它再滚，只滚一次", async () => {
    render(<Probe card="t1" />);
    const late = deliveryCard("t1");
    await waitFor(() => expect(late.scrolled).toHaveBeenCalledTimes(1));
    // 之后再有页面变化（新消息）不再拉回去。
    document.body.append(document.createElement("p"));
    await settleReactWork();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(late.scrolled).toHaveBeenCalledTimes(1);
  });

  test("被盖住的卡（inert）不算；没给 card 时什么都不做", async () => {
    const cover = document.createElement("div");
    cover.setAttribute("inert", "");
    document.body.append(cover);
    const hidden = deliveryCard("t1", cover);
    const plain = deliveryCard("t3");
    render(
      <>
        <Probe card="t1" />
        <Probe card={undefined} />
      </>,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(hidden.scrolled).not.toHaveBeenCalled();
    expect(plain.scrolled).not.toHaveBeenCalled();
  });
});

describe("对话地址认 `?card=`", () => {
  // 单聊的校验是 zod 的 schema，群聊的是一个函数。
  const channelSchema = ChannelRoute.options.validateSearch as unknown as {
    parse: (search: Record<string, unknown>) => Record<string, unknown>;
  };
  const channelSearch = (search: Record<string, unknown>) =>
    channelSchema.parse(search);
  const groupSearch = GroupRoute.options.validateSearch as unknown as (
    search: Record<string, unknown>,
  ) => Record<string, unknown>;

  test("单聊和群聊都留下 card，坏值读成没有", () => {
    expect(channelSearch({ card: "t1" }).card).toBe("t1");
    expect(groupSearch({ card: "t1" }).card).toBe("t1");
    for (const bad of [123, "", true]) {
      expect("card" in groupSearch({ card: bad })).toBe(false);
      expect(channelSearch({ card: bad }).card).toBeUndefined();
    }
  });
});
