import { describe, expect, test } from "bun:test";
import type { ApprovalInboxData } from "@/lib/approvals";
import {
  greetingFor,
  headlineCounts,
  type TodayTask,
  todayFeed,
  todayStats,
  tonightEnds,
} from "@/lib/workbench/today";

/*
 * 工作台首页的今日口径（聊天工作台 Task 10）：全按浏览器本地时区。日期都用本地时间的构造函数写，所以
 * 不管跑测试的机器在哪个时区，零点和早上 6 点都落在同一处。
 */

/** 本地时间 2026-11-<day> hh:mm。 */
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 10, day, hour, minute);

let serial = 0;
function task(overrides: Partial<TodayTask>): TodayTask {
  serial += 1;
  return {
    id: `t${serial}`,
    title: `任务 ${serial}`,
    executorAgentId: "a1",
    status: "done",
    updatedAt: at(14, 10).toISOString(),
    ...overrides,
  };
}

const stats = (
  input: Partial<Parameters<typeof todayStats>[0]> & { now: Date },
) =>
  todayStats({
    tasks: [],
    autonomous: [],
    // 默认本人有一位员工 a1（`task()` 默认是它做的）。
    employees: ["a1"],
    ...input,
  });

describe("todayStats", () => {
  test("在岗员工是本人员工的人数", () => {
    const result = stats({
      employees: ["a1", "a2", "a3", "a4", "a5"],
      now: at(14, 15),
    });
    expect(result.onDuty).toBe(5);
    // 「等你确认」并进了前三格的「等你处理」（A10），这里不再有它。
    expect(Object.keys(result).sort()).toEqual([
      "doneToday",
      "onDuty",
      "tonight",
    ]);
  });

  test("今日完成：今天更新、状态是做完了的（待查收、已完成）才算", () => {
    const now = at(14, 15);
    const result = stats({
      now,
      tasks: [
        task({ status: "done", updatedAt: at(14, 9).toISOString() }),
        // 员工做完、等你查收，也是今天做完的。
        task({
          status: "awaiting_review",
          updatedAt: at(14, 11).toISOString(),
        }),
        task({ status: "running", updatedAt: at(14, 12).toISOString() }),
        task({ status: "failed", updatedAt: at(14, 12).toISOString() }),
        task({ status: "needs_action", updatedAt: at(14, 12).toISOString() }),
        // 昨天做完的不算。
        task({ status: "done", updatedAt: at(13, 22).toISOString() }),
      ],
    });
    expect(result.doneToday).toBe(2);
  });

  test("员工只答了一段话就交了的：等你查收以前不算做完，动态里也不写，查收了才算", () => {
    const now = at(14, 15);
    const words = {
      kind: "deliverable",
      wordsOnly: true,
      notes: ["员工接着做的这一轮只答了一段话，没有动手，也没有交文件。"],
    };
    const tasks = [
      task({ status: "awaiting_review", deliverableRef: words }),
      task({ status: "done", deliverableRef: words, title: "查收了的" }),
      task({
        status: "awaiting_review",
        title: "有结论的",
        deliverableRef: { kind: "deliverable", notes: ["结论"] },
      }),
    ];
    expect(stats({ now, tasks }).doneToday).toBe(2);
    expect(todayFeed(tasks, ["a1"], now).map(({ title }) => title)).toEqual([
      "查收了的",
      "有结论的",
    ]);
  });

  test("今日完成跨零点：23:59 完成的算昨天，00:00 完成的算今天", () => {
    const now = at(14, 0, 30);
    const result = stats({
      now,
      tasks: [
        task({ updatedAt: at(13, 23, 59).toISOString() }),
        task({ updatedAt: at(14, 0, 0).toISOString() }),
      ],
    });
    expect(result.doneToday).toBe(1);
  });

  test("今日完成只数本人的员工做完的，和「在岗员工」是同一群人", () => {
    const result = stats({
      now: at(14, 15),
      employees: ["a1", "a2"],
      tasks: [
        task({ executorAgentId: "a1" }),
        task({ executorAgentId: "a2" }),
        // 工作区里别人的员工做完的、没有执行员工的，都不算进这个人的今日完成。
        task({ executorAgentId: "teammate-bot" }),
        task({ executorAgentId: null }),
      ],
    });
    expect(result.onDuty).toBe(2);
    expect(result.doneToday).toBe(2);
  });

  test("今日完成不算归档了的卡（归档会把更新时间刷成归档那一刻）", () => {
    const result = stats({
      now: at(14, 15),
      tasks: [
        task({ id: "kept", updatedAt: at(14, 9).toISOString() }),
        task({
          id: "filed",
          updatedAt: at(14, 14).toISOString(),
          archivedAt: at(14, 14).toISOString(),
        }),
        // 没归档（服务端给 null）和老服务端不带这一项的，照常算。
        task({ id: "open", archivedAt: null }),
      ],
    });
    expect(result.doneToday).toBe(2);
  });

  test("今晚定时任务：现在到次日 06:00 之间要跑的才算", () => {
    const now = at(14, 20);
    const result = stats({
      now,
      autonomous: [
        { nextRunAt: at(14, 21).toISOString() },
        { nextRunAt: at(15, 5, 59).toISOString() },
        // 06:00 整点不算今晚。
        { nextRunAt: at(15, 6).toISOString() },
        { nextRunAt: at(15, 9).toISOString() },
        // 已经过去的、没排上的都不算。
        { nextRunAt: at(14, 19).toISOString() },
        { nextRunAt: null },
        { nextRunAt: "不是时间" },
      ],
    });
    expect(result.tonight).toBe(2);
  });

  test("今晚定时任务跨零点：凌晨时今晚到当天 06:00 为止", () => {
    const now = at(15, 1);
    const result = stats({
      now,
      autonomous: [
        { nextRunAt: at(15, 2).toISOString() },
        { nextRunAt: at(15, 7).toISOString() },
        { nextRunAt: at(16, 2).toISOString() },
      ],
    });
    expect(result.tonight).toBe(1);
  });
});

describe("tonightEnds", () => {
  test("早上 6 点以后，今晚到次日 06:00", () => {
    expect(tonightEnds(at(14, 6))).toEqual(at(15, 6));
    expect(tonightEnds(at(14, 23, 59))).toEqual(at(15, 6));
  });

  test("早上 6 点以前，今晚到当天 06:00", () => {
    expect(tonightEnds(at(15, 0))).toEqual(at(15, 6));
    expect(tonightEnds(at(15, 5, 59))).toEqual(at(15, 6));
  });
});

describe("todayFeed", () => {
  test("今天做完的任务按时间倒序，最多 10 条", () => {
    const now = at(14, 20);
    const tasks = [
      ...Array.from({ length: 12 }, (_, index) =>
        task({
          id: `done-${index}`,
          updatedAt: at(14, 8 + index).toISOString(),
        }),
      ),
      task({ id: "running", status: "running" }),
      task({ id: "yesterday", updatedAt: at(13, 23).toISOString() }),
    ];
    const feed = todayFeed(tasks, ["a1"], now);
    expect(feed.map((item) => item.id)).toEqual([
      "done-11",
      "done-10",
      "done-9",
      "done-8",
      "done-7",
      "done-6",
      "done-5",
      "done-4",
      "done-3",
      "done-2",
    ]);
  });

  test("口径和今日完成一样：别人的员工做完的、归档了的都不进今日动态", () => {
    const feed = todayFeed(
      [
        task({ id: "mine", executorAgentId: "a1" }),
        task({ id: "theirs", executorAgentId: "teammate-bot" }),
        task({ id: "nobody", executorAgentId: null }),
        task({
          id: "filed",
          executorAgentId: "a1",
          updatedAt: at(14, 19).toISOString(),
          archivedAt: at(14, 19).toISOString(),
        }),
      ],
      ["a1"],
      at(14, 20),
    );
    expect(feed.map((item) => item.id)).toEqual(["mine"]);
  });

  test("跨零点：昨天 23:59 的不进今日动态", () => {
    const feed = todayFeed(
      [
        task({ id: "late", updatedAt: at(13, 23, 59).toISOString() }),
        task({ id: "early", updatedAt: at(14, 0, 1).toISOString() }),
      ],
      ["a1"],
      at(14, 0, 5),
    );
    expect(feed.map((item) => item.id)).toEqual(["early"]);
  });
});

describe("greetingFor", () => {
  test.each([
    [5, "早上好"],
    [11, "早上好"],
    [12, "下午好"],
    [17, "下午好"],
    [18, "晚上好"],
    [23, "晚上好"],
    [0, "晚上好"],
    [4, "晚上好"],
  ] as const)("%i 点是「%s」", (hour, expected) => {
    expect(greetingFor(at(14, hour, 30))).toBe(expected);
  });
});

/** 收件箱：`pending` 的是还在等的系统审批，别的状态已经有了结果。 */
function inbox(statuses: readonly string[], questions = 0): ApprovalInboxData {
  return {
    enabled: true,
    rules: [],
    teamRules: [],
    requests: statuses.map((status, index) => ({
      id: `r${index}`,
      status,
      createdAt: at(14, 9).toISOString(),
      action: {
        botId: "a1",
        toolRef: "gmail/send",
        effect: "send",
        scope: "gmail",
        threadId: "th1",
        args: {},
        target: null,
      },
    })),
    questions: Array.from({ length: questions }, (_, index) => ({
      id: `q${index}`,
      botId: "a1",
      threadId: "th1",
      question: "用哪个模板？",
      createdAt: at(14, 9).toISOString(),
    })),
  };
}

const headline = (input: Partial<Parameters<typeof headlineCounts>[0]>) =>
  headlineCounts({
    inbox: inbox([]),
    attention: [],
    tasks: [],
    deliveries: [],
    running: [],
    ...input,
  });

describe("headlineCounts", () => {
  test("等你处理 = 待审批 + 员工提问；员工确认卡只算一次，不进待审批", () => {
    const result = headline({
      // 两条还在等的系统审批，一条已经批过。收件箱里那条员工提问和下面 a1 的提问是同一件。
      inbox: inbox(["pending", "pending", "approved"], 1),
      attention: [
        // a1：一个员工提问、一张员工确认卡，都在 questions（Task 13）。approvals 是收件箱里同一批系统审批，不再加。
        { approvals: 2, questions: 2 },
        // a2：一张员工确认卡。
        { approvals: 0, questions: 1 },
      ],
    });
    expect(result.waiting).toBe(5);
  });

  test("交活中途员工提问时，首页等你处理计入，且不与审批重复", () => {
    // 「你的任务」t1 的对话（线程 th1）里：员工问了一个问题，还有一条系统审批。attention 不数这两样（服务端
    // `inListedTask`），任务变成 needs_input。收件箱里那条审批的线程是 th1。
    // 任务 t3 的对话（th3）里只有员工的一个提问。另有一条不在任务里的系统审批（线程 th-other），和一件不在
    // 等你的任务。
    const box = inbox(["pending", "pending"]);
    const [inTask, outside] = box.requests;
    if (!inTask || !outside) throw new Error("两条审批");
    inTask.action.threadId = "th1";
    outside.action.threadId = "th-other";
    const result = headline({
      inbox: box,
      attention: [{ approvals: 1, questions: 0 }],
      tasks: [
        { status: "needs_input", threadId: "th1" },
        { status: "working", threadId: "th2" },
        { status: "needs_input", threadId: "th3" },
      ],
    });
    // 任务两件 + 任务外的审批一条 = 3；任务里的审批和提问都算在那件任务上，不再单算（单算是 4，不补任务是 2）。
    expect(result.waiting).toBe(3);
  });

  test("在等你的任务对话没了（线程是 null）时照样算一件，收件箱的审批照常算", () => {
    const result = headline({
      inbox: inbox(["pending"]),
      tasks: [{ status: "needs_input", threadId: null }],
    });
    expect(result.waiting).toBe(2);
  });

  test("可验收只数等你验收的交付，正在运行数给它的任务", () => {
    const result = headline({
      deliveries: [
        { status: "awaiting_review" },
        { status: "awaiting_review" },
        { status: "done" },
        { status: "running" },
      ],
      running: [{}, {}, {}],
    });
    expect(result.toAccept).toBe(2);
    expect(result.running).toBe(3);
  });

  test("一个都没有时是 0，不是 null", () => {
    expect(headline({})).toEqual({ waiting: 0, toAccept: 0, running: 0 });
  });

  test("读不到的来源给 null：等你处理缺收件箱或缺员工提问都算读不到", () => {
    expect(headline({ inbox: undefined }).waiting).toBeNull();
    expect(headline({ attention: undefined }).waiting).toBeNull();
    expect(headline({ deliveries: undefined }).toAccept).toBeNull();
    expect(headline({ running: undefined }).running).toBeNull();
    expect(headline({ tasks: undefined }).waiting).toBeNull();
    // 别的格子不受牵连。
    expect(headline({ inbox: undefined }).toAccept).toBe(0);
  });
});
