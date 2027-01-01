/**
 * 一步答了「没成」，它到底开始过没有：只有我们自己的话说没开始的才算没做，停用又恢复后照旧请本人重新交代；别的一律先看看，包括
 * 谁也没见过的说法。话尽量由说它的那段代码来写，改了说法这里就不过。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  ALREADY_WAITING,
  CUT_OFF_BEFORE_START,
  CUT_OFF_BY_RESTART,
  CUT_OFF_BY_STOP,
  CUT_OFF_BY_TIME,
  DECLINED_BY_PERSON,
  NOT_DONE,
  NOT_RUN_WHILE_WAITING,
  notCarriedOut,
  notDoneOnRecheck,
  OUTCOME_UNKNOWN,
} from "@xiongbao/shared/approval-outcomes";
import { unfinishedFromLog } from "../../agent-computer/src/action-failure";
import { toolAnswer } from "../../agent-langgraph/src/tool-answer";
import {
  createComputerTransport,
  STILL_STARTING_MESSAGE,
} from "../src/computer/client";
import { DeviceActionError, DeviceOfflineError } from "../src/devices/channel";
import { actedInSteps } from "../src/tenant/acted-steps";
import { runAsTenant } from "../src/tenant/context";
import {
  database,
  setUp,
  tearDown,
  type World,
  world,
} from "./support/parked-world";
import { callOf, storeSteps } from "./support/stored-steps";

let w: World;
beforeAll(async () => {
  await setUp();
  w = await world();
});
afterAll(tearDown);

const failed = (error: string, more = {}) =>
  JSON.stringify({ ok: false, error, ...more });
/** 网页上的一步超时了，最后停在这一行上。 */
const stuck = (line: string) =>
  failed(
    unfinishedFromLog(
      `Timeout 5000ms exceeded.\n  - locator resolved to <button>\n  - ${line}`,
    )?.message ?? "",
  );
const callback = (status: number) =>
  toolAnswer(Response.json({ error: "没有这个工具" }, { status }));
/** 云电脑那头连不上时的说法。 */
const unreachable = async (code: string) => {
  const transport = createComputerTransport({
    token: "t",
    fetchImpl: (async () => {
      throw Object.assign(new Error("connect"), { code });
    }) as never,
  } as never);
  const error = await transport
    .call("http://127.0.0.1:1", { kind: "bot", id: "seat" } as never, "/click")
    .then(
      () => undefined,
      (error: Error & { outcomeUnknown?: boolean }) => error,
    );
  return failed(
    error?.message ?? "",
    error?.outcomeUnknown ? { outcomeUnknown: true } : {},
  );
};

const NEVER: [string, string, string | (() => Promise<string>)][] = [
  ["我们自己没让做", "calendar_create", "Refused. 员工没有这个工具的权限"],
  ["本人没同意", "calendar_create", failed(DECLINED_BY_PERSON)],
  ["停下时还没开始", "calendar_create", failed(CUT_OFF_BEFORE_START)],
  ["停下来等另一步", "calendar_create", failed(NOT_RUN_WHILE_WAITING)],
  ["做之前又核对了一遍，没让做", "calendar_create", failed(NOT_DONE)],
  [
    "同上，说了为什么",
    "calendar_create",
    failed(notDoneOnRecheck("规则删了。")),
  ],
  ["同样的一步已经在等本人", "calendar_create", failed(ALREADY_WAITING)],
  ["批准以后一直没能开始", "calendar_create", failed(notCarriedOut("504"))],
  [
    "同上，0.2.28 以前存下的",
    "calendar_create",
    failed(
      "This action could not be carried out: 504. It was not run by this recovery attempt.",
    ),
  ],
  [
    "云电脑还在启动",
    "computer_click",
    JSON.stringify({
      ok: false,
      starting: true,
      notPerformed: true,
      reason: STILL_STARTING_MESSAGE,
    }),
  ],
  ["框架员工的回调没让做（403）", "calendar_create", () => callback(403)],
  ["按钮被挡住", "computer_click", stuck("<div> intercepts pointer events")],
  ["按钮藏着", "computer_click", stuck("element is not visible")],
  ["按钮不能点", "computer_click", stuck("element is not enabled")],
  ["按钮一直在动", "computer_click", stuck("element is not stable")],
  ["这一格只能看", "computer_type", stuck("element is not editable")],
  ["云电脑没开", "computer_click", () => unreachable("ECONNREFUSED")],
  [
    "设备没连着",
    "computer_click",
    failed(new DeviceOfflineError("d1").message),
  ],
  ["图片的要求不对，没有提交", "generate_image", "没有生成：n 只能是 1 到 4。"],
  ["视频的要求不对，没有提交", "generate_video", "没有提交：prompt 不能为空。"],
  ["交的活没有收下", "deliver_task", failed("没有证据", { bounced: true })],
  [
    "子代理什么工具都还没用",
    "run_subagent",
    JSON.stringify({ error: "The subagent did not finish: boom", steps: 0 }),
  ],
];
const MAYBE: [string, string, string | (() => Promise<string>)][] = [
  ["做到一半服务重启", "calendar_create", failed(CUT_OFF_BY_RESTART)],
  ["做到一半本人按了停", "calendar_create", failed(CUT_OFF_BY_STOP)],
  ["做到一半时间到了", "calendar_create", failed(CUT_OFF_BY_TIME)],
  ["做了没记下结果", "calendar_create", failed(OUTCOME_UNKNOWN)],
  ["应用自己说没成", "mcp__mail__send", failed("已发出，没标记上")],
  ["应用的一句话，不是我们的格式", "mcp__mail__send", "出错了：上游超时"],
  ["框架员工的回调答 504", "calendar_create", () => callback(504)],
  ["框架员工的回调答 409", "calendar_create", () => callback(409)],
  [
    "点了以后页面还在加载",
    "computer_click",
    stuck("waiting for scheduled navigations to finish"),
  ],
  ["云电脑答到一半断了", "computer_click", () => unreachable("ECONNRESET")],
  [
    "设备收下以后没有答",
    "computer_click",
    failed(
      new DeviceActionError("The device did not answer in time.", true).message,
    ),
  ],
  [
    "本机文件夹：等过了时限",
    "host_run_command",
    "Refused. The native host approval expired before the operation finished.",
  ],
  [
    "本机文件夹：中途收回了",
    "host_write_file",
    "Refused. Host access was stopped.",
  ],
  ["图片生成了没存下", "generate_image", "图片生成失败：disk full"],
  ["外部员工的命令没成", "acp/execute", "失败。"],
  // 命令打印什么都有可能，和我们自己的说法一样也不算数。
  [
    "外部员工的命令自己打印了 Refused.",
    "acp/execute",
    "Refused. 1 of 3 recipients bounced; 2 sent",
  ],
  [
    "外部员工的命令自己打印了「没有做」",
    "acp/execute",
    failed("Not done: 2 of 3 mails were sent"),
  ],
  ["库里直接冒出来的错", "message_bot", failed("Failed query: insert into …")],
  ["从来没见过的说法", "calendar_create", failed("E_WHO_KNOWS")],
  // 几种说法只有说它的那个工具说了才算：别处的同一句话是别的意思。
  ["信发出去被退回了", "mcp__mail__send", failed("退信", { bounced: true })],
  ["应用里的步数是 0", "mcp__health__log", failed("没存全", { steps: 0 })],
  ["应用说没有执行", "mcp__mail__send", failed("x", { notPerformed: true })],
  ["应用说没有提交", "mcp__forms__submit", "没有提交：附件没传上"],
  [
    "子代理做了几步，最后一步没点上",
    "run_subagent",
    JSON.stringify({
      error: `The subagent did not finish: ${
        unfinishedFromLog(
          "Timeout 5000ms exceeded.\n  - locator resolved to <button>\n  - element is not enabled",
        )?.message
      }`,
      steps: 3,
    }),
  ],
];

async function actedAfter(
  tool: string,
  answer: string | (() => Promise<string>),
) {
  const runId = randomUUID();
  const said = typeof answer === "string" ? answer : await answer();
  await storeSteps(database, {
    person: w.id,
    bot: w.bot,
    threadId: `thread-${runId}`,
    runId,
    steps: callOf(tool, said),
  });
  const found = await runAsTenant(w.id, () =>
    actedInSteps(database, w.id, [runId]),
  );
  return { said, acted: found.has(runId) };
}

for (const [rows, acted] of [
  [NEVER, false],
  [MAYBE, true],
] as const)
  for (const [name, tool, answer] of rows)
    test(`${acted ? "先看看" : "没开始过"}：${name}`, async () => {
      expect(await actedAfter(tool, answer)).toEqual({
        said: expect.stringMatching(/./),
        acted,
      });
    });
