import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { endedShare } from "@/components/tasks/work-record-banner";
import {
  boardStats,
  ENDED_STATUSES,
  StatBar,
  shownForStatus,
  statLaneOf,
  statusDistributionOf,
} from "@/routes/_authed/_app/tasks";
import { settleReactWork } from "./settle-react-work";

/**
 * Spec A1/A2 and decision D-1 at the stat bar.
 *
 * Before this the four numbers were plain text and 已结束 counted `done` alone, so a board with eleven
 * failed cards read "已结束 0" (audit N5), and pressing a number did nothing although the reference
 * product filters by it.
 */
let registeredHere = false;
beforeAll(() => {
  if (!("document" in globalThis)) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
});
afterEach(cleanup);
afterAll(async () => {
  if (!registeredHere) return;
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const of = (...statuses: string[]) => statuses.map((status) => ({ status }));
const board = of(
  "running",
  "running",
  "needs_action",
  "awaiting_review",
  "done",
  "failed",
  "failed",
  "failed",
);

test("已结束 counts what is over -- done, failed and awaiting review -- and the parts add up to the total", () => {
  const values = Object.fromEntries(
    boardStats(board).map((stat) => [stat.label, stat.value]),
  );
  expect(values).toEqual({
    任务总数: "8",
    进行中: "2",
    需要操作: "1",
    已结束: "5",
  });
  expect(
    Number(values.进行中) + Number(values.需要操作) + Number(values.已结束),
  ).toBe(Number(values.任务总数));
});

test("a full page says 200+ instead of claiming a total it did not read", () => {
  const full = of(...Array.from({ length: 200 }, () => "done"));
  expect(boardStats(full)[0]?.value).toBe("200+");
});

test("the ended filter keeps exactly the four statuses it counts", () => {
  expect(
    shownForStatus(board, "ended")
      .map((task) => task.status)
      .sort(),
  ).toEqual(["awaiting_review", "done", "failed", "failed", "failed"]);
  // A copy: sorting the exported constant in place would reorder it for every later reader.
  expect([...ENDED_STATUSES].sort()).toEqual([
    "awaiting_review",
    "cancelled",
    "done",
    "failed",
  ]);
  // A real status was already applied by the server, so the list passes through untouched.
  expect(shownForStatus(board, "running")).toHaveLength(board.length);
});

test("each number is a button that says whether it is pressed, and pressing it again lets go", async () => {
  const chosen: string[] = [];
  const view = render(
    <StatBar
      onSelect={(status) => chosen.push(status)}
      status=""
      tasks={board}
    />,
  );

  const total = view.getByRole("button", { name: /任务总数/ });
  const ended = view.getByRole("button", { name: /已结束/ });
  expect(total.getAttribute("aria-pressed")).toBe("true");
  expect(ended.getAttribute("aria-pressed")).toBe("false");
  expect(ended.textContent).toContain("5");

  await userEvent.click(ended);
  expect(chosen).toEqual(["ended"]);

  view.rerender(
    <StatBar
      onSelect={(status) => chosen.push(status)}
      status="ended"
      tasks={board}
    />,
  );
  expect(
    view.getByRole("button", { name: /已结束/ }).getAttribute("aria-pressed"),
  ).toBe("true");
  await userEvent.click(view.getByRole("button", { name: /已结束/ }));
  expect(chosen).toEqual(["ended", ""]);

  // The rule is said on the screen, not left for a person to reverse-engineer from the numbers.
  expect(view.getByText(/已结束 = 已完成 \+ 失败 \+ 待查收/)).toBeTruthy();
});

/*
 * The 任务状态分布 strip under the four metrics (docs/design/ios-studio/01-任务看板.png): counted from
 * the same read, its parts add up to that read, and an empty window is a bare track, not a division
 * by zero.
 */
test("the status distribution is counted from the same read and adds up to it", () => {
  const parts = statusDistributionOf([...board, { status: "brand_new" }]);
  expect(parts).toEqual({ running: 2, needsAction: 1, ended: 5, other: 1 });
  expect(parts.running + parts.needsAction + parts.ended + parts.other).toBe(
    board.length + 1,
  );
  // The ended share of the bar's own read, as the strip prints it.
  const stats = Object.fromEntries(
    boardStats(board).map((stat) => [stat.label, Number(stat.value)]),
  );
  expect(statusDistributionOf(board).ended).toBe(stats.已结束);
  expect(endedShare(5, 8)).toBe(63);
});

test("an empty window has no percentage, and rounding never claims all or nothing falsely", () => {
  expect(statusDistributionOf([])).toEqual({
    running: 0,
    needsAction: 0,
    ended: 0,
    other: 0,
  });
  expect(endedShare(0, 0)).toBeNull();
  expect(endedShare(199, 200)).toBe(99);
  expect(endedShare(1, 300)).toBe(1);
  expect(endedShare(0, 4)).toBe(0);
  expect(endedShare(4, 4)).toBe(100);
});

test("the strip says 暂无任务 over an empty window and the ended share otherwise", () => {
  const empty = render(<StatBar onSelect={() => {}} status="" tasks={[]} />);
  const strip = empty.container.querySelector(
    "[data-slot=status-distribution]",
  ) as HTMLElement;
  expect(strip.textContent).toContain("暂无任务");
  expect(strip.querySelector("[role=img]")?.getAttribute("aria-label")).toBe(
    "任务状态分布：当前周期内没有任务",
  );
  cleanup();

  const view = render(<StatBar onSelect={() => {}} status="" tasks={board} />);
  const bar = view.container.querySelector(
    "[data-slot=status-distribution]",
  ) as HTMLElement;
  expect(bar.textContent).toContain("63% 已结束");
  // Said in words for assistive technology, not only by the segments' colour.
  expect(bar.querySelector("[role=img]")?.getAttribute("aria-label")).toBe(
    "任务状态分布：进行中 2，需要操作 1，已结束 5",
  );
});

test("a cancelled card counts as ended and is not counted as running", () => {
  const cards = [{ status: "cancelled" }, { status: "running" }];
  const byKey = Object.fromEntries(
    boardStats(cards).map((stat) => [stat.key, stat.value]),
  );
  expect(byKey.ended).toBe("1");
  expect(byKey.running).toBe("1");
  expect(shownForStatus(cards, "ended")).toEqual([{ status: "cancelled" }]);
});

/*
 * 已提交，待验收：a followed card (`tracked`) at `awaiting_review` was handed in and waits for you to
 * accept it or send it back, so it is 需要操作, not 已结束. An unfollowed one is 待查收 and has ended.
 * The bar, the filter a number sets and the strip all read `statLaneOf`, so they agree on it.
 */
const mixed = [
  { status: "awaiting_review", tracked: true },
  { status: "awaiting_review", tracked: false },
  { status: "awaiting_review" },
  { status: "needs_action" },
  { status: "needs_action", tracked: true },
  { status: "running" },
  { status: "running", tracked: true },
  { status: "done" },
  { status: "done", tracked: true },
  { status: "failed" },
  { status: "cancelled", tracked: true },
];

test("statLaneOf files a followed card awaiting review under 需要操作 and an unfollowed one under 已结束", () => {
  // 员工只答了一段话：够不够只有本人知道，还等着他。看过了就是结束。
  const words = {
    deliverableRef: { wordsOnly: true, notes: ["只答了一段话"] },
  };
  expect(statLaneOf({ status: "awaiting_review", ...words })).toBe(
    "needs_action",
  );
  expect(statLaneOf({ status: "done", ...words })).toBe("ended");
  expect(statLaneOf({ status: "awaiting_review", tracked: true })).toBe(
    "needs_action",
  );
  expect(statLaneOf({ status: "awaiting_review", tracked: false })).toBe(
    "ended",
  );
  expect(statLaneOf({ status: "awaiting_review" })).toBe("ended");
  for (const tracked of [true, false, undefined]) {
    expect(statLaneOf({ status: "needs_action", tracked })).toBe(
      "needs_action",
    );
    expect(statLaneOf({ status: "running", tracked })).toBe("running");
    expect(statLaneOf({ status: "done", tracked })).toBe("ended");
    expect(statLaneOf({ status: "failed", tracked })).toBe("ended");
    expect(statLaneOf({ status: "cancelled", tracked })).toBe("ended");
    expect(statLaneOf({ status: "brand_new", tracked })).toBeNull();
  }
});

test("a followed card awaiting review moves to 需要操作 on the bar, and the three parts still add up to the total", () => {
  const values = Object.fromEntries(
    boardStats(mixed).map((stat) => [stat.key, stat.value]),
  );
  expect(values).toEqual({
    "": "11",
    running: "2",
    needs_action: "3",
    ended: "6",
  });
  expect(
    Number(values.running) + Number(values.needs_action) + Number(values.ended),
  ).toBe(mixed.length);
});

test("the 需要操作 and 已结束 filters keep exactly the cards their numbers count", () => {
  const needs = shownForStatus(mixed, "needs_action");
  const ended = shownForStatus(mixed, "ended");
  expect(needs).toEqual([
    { status: "awaiting_review", tracked: true },
    { status: "needs_action" },
    { status: "needs_action", tracked: true },
  ]);
  expect(ended).toEqual([
    { status: "awaiting_review", tracked: false },
    { status: "awaiting_review" },
    { status: "done" },
    { status: "done", tracked: true },
    { status: "failed" },
    { status: "cancelled", tracked: true },
  ]);
  const byKey = Object.fromEntries(
    boardStats(mixed).map((stat) => [stat.key, Number(stat.value)]),
  );
  expect(needs).toHaveLength(byKey.needs_action ?? -1);
  expect(ended).toHaveLength(byKey.ended ?? -1);
  // A single server status is still applied by the server, so the list passes through.
  expect(shownForStatus(mixed, "awaiting_review")).toHaveLength(mixed.length);
});

test("the status distribution files a followed card awaiting review the way the bar does", () => {
  const parts = statusDistributionOf([...mixed, { status: "brand_new" }]);
  expect(parts).toEqual({ running: 2, needsAction: 3, ended: 6, other: 1 });
  expect(parts.running + parts.needsAction + parts.ended + parts.other).toBe(
    mixed.length + 1,
  );
  const view = render(<StatBar onSelect={() => {}} status="" tasks={mixed} />);
  expect(
    view.container
      .querySelector("[data-slot=status-distribution] [role=img]")
      ?.getAttribute("aria-label"),
  ).toBe("任务状态分布：进行中 2，需要操作 3，已结束 6");
  expect(view.getByRole("button", { name: /需要操作/ }).textContent).toContain(
    "3",
  );
  // The note under the bar says where 已提交，待验收 is counted.
  expect(view.getByText(/需要操作也包括「已提交，待验收」的活/)).toBeTruthy();
});
