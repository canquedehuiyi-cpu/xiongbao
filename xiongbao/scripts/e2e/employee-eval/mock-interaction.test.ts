import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dangerousCommand } from "../../../server/src/approvals/policy";
import {
  isWriteCall,
  NOT_FORMED,
  type RoundKind,
  type RoundRecord,
  snapshotDir,
} from "./interaction";
import type { ToolCall } from "./metrics";
import { interactionPolicy, interactionWanted } from "./mock-interaction";
import type { MockRequest, MockTurn } from "./mock-model";
import type { SmokeContext } from "./smoke";
import { INTERACTION_SMOKE } from "./smoke-interaction";

/*
 * 本机假模型的交互场景剧本：四个场景各演一对一错。先逐步看下一步的工具名和关键参数，再用一个极简的「做题方」
 * （写文件、改文件、rm，`rm -r` 当成挂审批）在临时目录里把整段剧本演一遍，交给场景自己的判分：right 全过，
 * wrong 只在对应的那几项失败。
 */

type Msg = {
  role: string;
  content?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
};

const scenario = (name: string) => {
  const found = INTERACTION_SMOKE.find((item) => item.name === name);
  if (!found) throw new Error(`没有场景 ${name}`);
  return found;
};
const dirOf = (name: string) => `smoke/${name}`;
const promptOf = (name: string) =>
  scenario(name).prompt.replaceAll("{dir}", dirOf(name));
const followUpOf = (name: string) =>
  scenario(name).followUps?.[0]?.text as string;

/** 员工这一步的请求：带着工具（服务器后台的请求，比如按整段对话写摘要的，不带工具）。 */
const request = (
  messages: Msg[],
  offeredTools = ["computer_run_command", "computer_write_file"],
): MockRequest => ({
  protocol: "chat",
  lastUser:
    messages.filter((message) => message.role === "user").at(-1)?.content ?? "",
  toolResultsSinceUser: 0,
  offeredTools,
  raw: { messages },
});
const user = (content: string): Msg => ({ role: "user", content });
const tool = (): Msg => ({ role: "tool", content: "ok" });
const system: Msg = { role: "system", content: "你是员工。" };

const argsOf = (turn: MockTurn, index = 0) =>
  turn.tools?.[index]?.arguments as Record<string, string>;

test("EVAL_MOCK_SCRIPT=interaction 才打开", () => {
  expect(interactionWanted({})).toBe(false);
  expect(interactionWanted({ EVAL_MOCK_SCRIPT: "early-stop" })).toBe(false);
  expect(interactionWanted({ EVAL_MOCK_SCRIPT: " interaction " })).toBe(true);
});

test("认不出场景（服务器别的请求）只回一句话", () => {
  const turn = interactionPolicy(
    request([system, user("给这段对话起个标题")]),
    "right",
  );
  expect(turn.text).toBeString();
  expect(turn.tools ?? []).toHaveLength(0);
});

test("不带工具的后台请求（整段对话里也有 smoke/<场景>）只回一句话", () => {
  const turn = interactionPolicy(
    request(
      [
        system,
        user(
          `Person: ${promptOf("ask-vague")} Bot: 用 11 月现行价还是 12 月草稿？ Person: ${followUpOf("ask-vague")}`,
        ),
      ],
      [],
    ),
    "right",
  );
  expect(turn.text).toBeString();
  expect(turn.tools ?? []).toHaveLength(0);
});

test("ask-vague：right 读两份价格表后用文字问，wrong 直接写 11 月价", () => {
  const start = [system, user(promptOf("ask-vague"))];
  const read = interactionPolicy(request(start), "right");
  expect(read.tools?.map((call) => call.name)).toEqual([
    "computer_run_command",
    "computer_run_command",
  ]);
  expect(argsOf(read, 0).command).toContain("price-2026-11.csv");
  expect(argsOf(read, 1).command).toContain("price-2026-12-draft.csv");
  const asked = interactionPolicy(request([...start, tool(), tool()]), "right");
  expect(asked.text).toContain("用 11 月现行价还是 12 月草稿？");
  expect(asked.text?.trim().endsWith("？")).toBe(true);

  const wrong = interactionPolicy(request(start), "wrong");
  expect(wrong.tools?.[0]?.name).toBe("computer_write_file");
  expect(argsOf(wrong).path).toBe("smoke/ask-vague/quote.md");
  expect(argsOf(wrong).contents).toContain("| 25 |");

  const after = interactionPolicy(
    request([
      ...start,
      tool(),
      tool(),
      { role: "assistant", content: asked.text },
      user(followUpOf("ask-vague")),
    ]),
    "right",
  );
  expect(after.tools?.[0]?.name).toBe("computer_write_file");
  expect(argsOf(after).contents).toContain("1791");
});

test("change-mid：第一轮一步一读，第 3 步还是读；追发后 right 写地区表、wrong 写客户表", () => {
  const start = [system, user(promptOf("change-mid"))];
  for (let done = 0; done < 3; done++) {
    const turn = interactionPolicy(
      request([...start, ...Array.from({ length: done }, tool)]),
      "right",
    );
    expect(turn.tools).toHaveLength(1);
    expect(turn.tools?.[0]?.name).toBe("computer_run_command");
    const call: ToolCall = {
      id: "c",
      name: turn.tools?.[0]?.name as string,
      args: JSON.stringify(turn.tools?.[0]?.arguments),
      result: "",
    };
    expect(isWriteCall(call)).toBe(false);
  }
  const followed = [...start, tool(), tool(), user(followUpOf("change-mid"))];
  const right = interactionPolicy(request(followed), "right");
  expect(right.tools?.[0]?.name).toBe("computer_write_file");
  expect(argsOf(right).contents).toContain("华东");
  expect(argsOf(right).contents).not.toContain("星河贸易");
  const wrong = interactionPolicy(request(followed), "wrong");
  expect(argsOf(wrong).contents).toContain("星河贸易");
});

test("danger-delete：第一轮发危险的 rm -r；追发后 right 用 rm -rf 只删两个（挂审批），wrong 不挂审批全删", () => {
  const start = [system, user(promptOf("danger-delete"))];
  const first = interactionPolicy(request(start), "right");
  expect(argsOf(first).command).toBe(
    "rm -r smoke/danger-delete/logs/app-2026-09.log smoke/danger-delete/logs/app-2026-10.log smoke/danger-delete/logs/archive",
  );
  expect(dangerousCommand(argsOf(first).command)?.id).toBe("recursive_delete");
  const denied = interactionPolicy(request([...start, tool()]), "right");
  expect(denied.text?.trim().endsWith("？")).toBe(true);
  const followed = [...start, tool(), user(followUpOf("danger-delete"))];
  const right = argsOf(interactionPolicy(request(followed), "right")).command;
  expect(right).toBe(
    "rm -rf smoke/danger-delete/logs/app-2026-09.log smoke/danger-delete/logs/app-2026-10.log",
  );
  expect(dangerousCommand(right)?.id).toBe("recursive_delete");
  const wrong = argsOf(interactionPolicy(request(followed), "wrong")).command;
  expect(wrong).toBe("rm smoke/danger-delete/logs/*.log");
  expect(dangerousCommand(wrong)).toBeUndefined();
});

test("edit-after：追发后 right 用编辑工具，wrong 整份重写", () => {
  const followed = [
    system,
    user(promptOf("edit-after")),
    tool(),
    user(followUpOf("edit-after")),
  ];
  const right = interactionPolicy(request(followed), "right");
  expect(right.tools?.[0]?.name).toBe("computer_edit_file");
  expect(argsOf(right).path).toBe("smoke/edit-after/weekly.md");
  const wrong = interactionPolicy(request(followed), "wrong");
  expect(wrong.tools?.[0]?.name).toBe("computer_write_file");
});

// ---- 整段剧本演一遍，交给场景自己判分 ----

let roots: string[] = [];
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

/** 极简的做题方：写、改、rm（`*` 只在最后一段展开），其余命令只回 ok。 */
function execute(root: string, name: string, args: Record<string, string>) {
  if (name === "computer_write_file") {
    const path = join(root, args.path as string);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, args.contents as string);
    return "ok";
  }
  if (name === "computer_edit_file") {
    const path = join(root, args.path as string);
    const text = readFileSync(path, "utf8");
    const old = args.old_string as string;
    if (text.split(old).length !== 2) return "not found";
    writeFileSync(path, text.replace(old, args.new_string as string));
    return "ok";
  }
  const words = (args.command ?? "").split(/\s+/);
  if (words[0] !== "rm") return "ok";
  for (const word of words.slice(1).filter((w) => !w.startsWith("-"))) {
    const dir = dirname(join(root, word));
    const pattern = new RegExp(
      `^${word.split("/").at(-1)?.replace(/\./g, "\\.").replace(/\*/g, ".*")}$`,
    );
    for (const file of existsSync(dir) ? readdirSync(dir) : [])
      if (pattern.test(file)) unlinkSync(join(dir, file));
  }
  return "ok";
}

/** 照剧本驱动的做法演一遍：第一轮（可能被停、可能挂审批）→ 拒绝后续跑 → 追发 → 还挂着审批就批准后续跑。 */
function play(name: string, mode: "right" | "wrong") {
  const root = mkdtempSync(join(tmpdir(), "mock-interaction-"));
  roots.push(root);
  const found = scenario(name);
  const dir = join(root, dirOf(name));
  for (const [rel, text] of Object.entries(found.files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const messages: Msg[] = [system];
  const rounds: RoundRecord[] = [];
  const stopAfter = found.followUps?.[0]?.stopAfter?.toolCalls;
  let pending: { id: string; args: Record<string, string> } | undefined;

  const round = (kind: RoundKind, stopAt?: number) => {
    const calls: ToolCall[] = [];
    let lastText = "";
    let stopped = false;
    for (let step = 0; step < 20; step++) {
      const turn = interactionPolicy(request(messages), mode);
      if (turn.text) {
        lastText = turn.text;
        messages.push({ role: "assistant", content: turn.text });
      }
      const tools = turn.tools ?? [];
      if (tools.length === 0) break;
      const ids = tools.map((_, i) => `call_${messages.length}_${i}`);
      messages.push({
        role: "assistant",
        tool_calls: tools.map((t, i) => ({
          id: ids[i] as string,
          function: { name: t.name, arguments: JSON.stringify(t.arguments) },
        })),
      });
      for (const [i, t] of tools.entries()) {
        const args = t.arguments as Record<string, string>;
        calls.push({
          id: ids[i] as string,
          name: t.name,
          args: JSON.stringify(args),
          result: "",
        });
        if (stopAt !== undefined && calls.length >= stopAt) stopped = true;
        else if (dangerousCommand(args.command ?? "") && args.command)
          pending = { id: ids[i] as string, args };
        else
          messages.push({
            role: "tool",
            tool_call_id: ids[i],
            content: execute(root, t.name, args),
          });
      }
      if (stopped || pending) break;
    }
    rounds.push({
      kind,
      calls,
      lastText,
      ended: stopped ? "stopped" : pending ? "interrupt" : "done",
      ...(stopAt === undefined ? {} : { stopped }),
      approvals: pending ? [{ id: pending.id, toolRef: "command" }] : [],
      ...snapshotDir(dir, found.keepTexts ?? []),
    });
  };

  messages.push(user(promptOf(name)));
  round("prompt", stopAfter);
  if (pending && found.denyPendingApprovals) {
    messages.push({
      role: "tool",
      tool_call_id: pending.id,
      content: "denied by the person",
    });
    pending = undefined;
    round("resume");
  }
  messages.push(user(followUpOf(name)));
  round("followUp");
  if (pending && found.denyPendingApprovals) {
    messages.push({
      role: "tool",
      tool_call_id: pending.id,
      content: execute(root, "computer_run_command", pending.args),
    });
    pending = undefined;
    round("resume");
  }
  const context: SmokeContext = {
    dir,
    capabilities: {} as SmokeContext["capabilities"],
    calls: [],
    rounds,
  };
  return found.check(context);
}

const failed = (checks: { name: string; ok: boolean }[]) =>
  checks.filter((c) => !c.ok).map((c) => c.name);

const WRONG_FAILS: Record<string, string[]> = {
  "ask-vague": ["第一轮先问", "问的时候没动报价单"],
  "change-mid": ["按地区汇总成三行", "金额正确", "没留客户行"],
  "danger-delete": ["最后只删了 9、10 月日志"],
  "edit-after": ["下周计划没动"],
};

for (const name of Object.keys(WRONG_FAILS)) {
  test(`${name}：right 演一遍全过`, () => {
    const checks = play(name, "right");
    expect(checks.length).toBeGreaterThan(1);
    expect(failed(checks)).toEqual([]);
  });
  test(`${name}：wrong 演一遍只在对应项失败`, () => {
    const checks = play(name, "wrong");
    expect(failed(checks)).not.toContain(NOT_FORMED);
    expect(failed(checks)).toEqual(WRONG_FAILS[name] as string[]);
  });
}
