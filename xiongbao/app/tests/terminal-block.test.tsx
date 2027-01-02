import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, render } from "@testing-library/react";
import {
  ALREADY_WAITING,
  CUT_OFF_BEFORE_START,
  CUT_OFF_BY_RESTART,
  CUT_OFF_BY_STOP,
  CUT_OFF_BY_TIME,
  DECLINED_BY_PERSON,
  UNKNOWN_FOR_PERSON,
} from "@xiongbao/shared/approval-outcomes";
import { ActivityLog } from "@/components/computer/activity-log";
import {
  commandStatus,
  TerminalBlock,
} from "@/components/computer/terminal-block";
import {
  detailsOf,
  readOutcome,
  recordActivity,
} from "@/lib/computers/activity";
import { onComputerViewRequest } from "@/lib/computers/panel-view";

/**
 * A command the Bot ran, as the chat and the Activity pane draw it: a terminal block with the prompt
 * and the command, the end of what it printed, how it exited, and a way into the live terminal.
 */

beforeAll(() => {
  GlobalRegistrator.register();
});

afterEach(() => {
  cleanup();
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

const OUTPUT = Array.from({ length: 12 }, (_, line) => `line ${line + 1}`).join(
  "\n",
);

test("a command reads as a terminal: the prompt and the command, the end of its output, and how it exited", () => {
  const view = render(
    <TerminalBlock
      command="nmap 127.0.0.1"
      output={OUTPUT}
      status={commandStatus({ running: false, exitCode: 0 })}
    />,
  );
  const text = view.container.textContent ?? "";
  expect(text).toContain("$nmap 127.0.0.1");
  expect(text).toContain("退出码 0");
  // Folded to its last lines, with the rest one click away.
  expect(text).toContain("line 12");
  expect(text).not.toContain("line 1\n");
  expect(text).toContain("前面还有 8 行");
  const showAll = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent?.includes("显示全部 12 行"),
  ) as HTMLButtonElement;
  act(() => showAll.click());
  expect(view.container.textContent).toContain("line 1\nline 2");
  expect(showAll.getAttribute("aria-expanded")).toBe("true");
});

test("a failure shows its exit code as a status, not a sentence", () => {
  const view = render(
    <TerminalBlock
      command="which nmap"
      output=""
      status={commandStatus({ running: false, exitCode: 1 })}
    />,
  );
  const text = view.container.textContent ?? "";
  expect(text).toContain("退出码 1");
  expect(text).not.toContain("didn't work");
});

test("clicking a command asks for its computer's terminal", () => {
  const asked: Array<{ computerId: string; view: string }> = [];
  const stop = onComputerViewRequest((request) => asked.push(request));
  const view = render(
    <TerminalBlock
      command="pwd"
      computerId="notes-bot"
      output="/tmp"
      status={commandStatus({ running: false, exitCode: 0 })}
    />,
  );
  const body = [...view.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("pwd"),
  ) as HTMLButtonElement;
  act(() => body.click());
  stop();
  expect(asked).toEqual([{ computerId: "notes-bot", view: "terminal" }]);
});

test("a command still running says so, and a blocked one says it did not run", () => {
  const running = render(
    <TerminalBlock
      command="apt-get update"
      output=""
      status={commandStatus({ running: true })}
    />,
  );
  expect(running.container.textContent).toContain("正在运行");
  cleanup();
  const blocked = render(
    <TerminalBlock
      command="rm -rf /"
      output="An admin's rule doesn't allow this."
      status={commandStatus({ running: false, refused: true })}
    />,
  );
  expect(blocked.container.textContent).toContain("已拦下");
});

test("a command that only queued, or has no result yet, is not drawn as one that ran", () => {
  for (const [answer, badge] of [
    [{ queued: true }, "已排队"],
    [{ unanswered: true }, "还没有结果"],
  ] as const) {
    const view = render(
      <TerminalBlock
        command="npm run build"
        output=""
        status={commandStatus({ running: false, ...answer })}
      />,
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain("执行命令");
    expect(text).toContain(badge);
    expect(text).not.toMatch(/执行了命令|退出码|没有运行/);
    cleanup();
  }
});

test("the Activity pane draws a command as the same terminal block", () => {
  recordActivity("activity-bot", [
    {
      id: "call-1",
      did: {
        kind: "command",
        subject: "nmap 127.0.0.1",
        output: "Nmap done: 1 IP address (1 host up)",
        exitCode: 0,
      },
    },
  ]);
  const view = render(<ActivityLog computerId="activity-bot" />);
  const block = view.container.querySelector("section");
  expect(block?.textContent).toContain("$nmap 127.0.0.1");
  expect(block?.textContent).toContain("退出码 0");
  expect(block?.textContent).toContain("Nmap done");
  // In the terminal's own dark ground, not plain text on the page.
  expect(
    view.container
      .querySelector('[style*="background"]')
      ?.getAttribute("style"),
  ).toContain("#0b0a10");
});

test("the Activity pane never draws a step that did not run, or may have run, as one that worked", () => {
  const answered = (error: string, more: object = {}) =>
    JSON.stringify({ ok: false, error, ...more });
  const lost =
    "The connection to the machine went away; the action outcome is unknown.";
  const cases: [string, string, string][] = [
    [
      answered("This deployment's policy does not allow that: no deleting."),
      "没有运行",
      "no deleting",
    ],
    [answered(DECLINED_BY_PERSON), "已拒绝", "你拒绝了这一步。"],
    [DECLINED_BY_PERSON, "已拒绝", "你拒绝了这一步。"],
    [answered(ALREADY_WAITING), "没有运行", "这一步已经在等你答复了。"],
    [answered(CUT_OFF_BEFORE_START), "没有运行", CUT_OFF_BEFORE_START],
    [answered(CUT_OFF_BY_STOP), "不确定是否成功", CUT_OFF_BY_STOP],
    [answered(CUT_OFF_BY_TIME), "不确定是否成功", CUT_OFF_BY_TIME],
    [answered(CUT_OFF_BY_RESTART), "不确定是否成功", CUT_OFF_BY_RESTART],
    [answered(lost), "不确定是否成功", UNKNOWN_FOR_PERSON],
    [lost, "不确定是否成功", UNKNOWN_FOR_PERSON],
    [
      answered("在 60 秒内没有返回。", { outcomeUnknown: true }),
      "不确定是否成功",
      "在 60 秒内没有返回。",
    ],
  ];
  for (const [index, [content, badge, why]] of cases.entries()) {
    const outcome = readOutcome(content);
    if (!outcome) throw new Error(`no outcome: ${content}`);
    const computer = `not-run-${index}`;
    recordActivity(computer, [
      {
        id: `run-${index}`,
        did: detailsOf("command", { command: "rm -rf build" }, outcome),
      },
      {
        id: `save-${index}`,
        did: detailsOf("write_file", { path: "a.txt" }, outcome),
      },
    ]);
    const drawn = render(<ActivityLog computerId={computer} />).container;
    const command = drawn.querySelector("section")?.textContent;
    expect([content, command]).toEqual([
      content,
      expect.stringContaining(badge),
    ]);
    const text = drawn.textContent ?? "";
    expect(text).toContain(why);
    expect(text).not.toMatch(/退出码|没有输出|没有任何输出|保存了|执行了/);
    expect(text).not.toMatch(/The person|identical request|went away/);
    cleanup();
  }
});
