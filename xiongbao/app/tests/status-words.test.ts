import { describe, expect, test } from "bun:test";
import type { AgentReadiness, ReadinessReason } from "@/lib/agents/readiness";
import { agentReadinessQueryOptions } from "@/lib/agents/readiness";
import {
  type AppStatusInput,
  appStatusLine,
  MODEL_SOURCE_LABEL,
  modelStatusLine,
  modelTestLine,
  sourceLabel,
} from "@/lib/settings/status-words";

/*
 * 有效状态的原因词（spec §5.5 两张表、§16.1、§16.2）：每一行一条用例，显示和下一步逐字取自表里。
 */

const base: AgentReadiness = {
  agentId: "bot-1",
  kind: "built_in",
  model: "deepseek-chat",
  source: "model_library",
  deploymentDefault: null,
  lastTest: null,
  verdict: "ready",
  reason: null,
};
const blockedBy = (reason: ReadinessReason): AgentReadiness => ({
  ...base,
  verdict: "blocked",
  reason,
});
const ctx = (isAdmin: boolean) => ({
  isAdmin,
  modelLabel: "deepseek-chat",
  sourceLabel: MODEL_SOURCE_LABEL.model_library,
});

describe("模型状态", () => {
  test.each([
    ["key_rejected", "模型服务商不认这把密钥", "改密钥"],
    ["provider_unavailable", "模型服务商暂时没回应", "再测一次"],
    ["not_allowed", "管理员没有允许这个模型", "去允许"],
    ["plan_locked", "当前套餐只能用部署默认模型", "查看套餐"],
    ["device_offline", "它要用的电脑现在不在线", "查看设备"],
    ["remote_offline", "它要用的电脑现在不在线", "查看设备"],
    ["no_model", "这位员工还没选模型", "选模型"],
    ["capability_off", "管理员关了使用员工", "去团队管理 › 权限"],
  ] as const)("%s → %s / %s（管理员）", (reason, text, next) => {
    const line = modelStatusLine(blockedBy(reason), ctx(true));
    expect(line.tone).toBe("blocked");
    expect(line.text).toBe(text);
    expect(line.next?.label).toBe(next);
  });

  test("没有地方可去的下一步不带地址；有地方的带", () => {
    const to = (r: ReadinessReason) =>
      modelStatusLine(blockedBy(r), ctx(true)).next?.to?.to;
    expect(to("remote_offline")).toBe("/settings/devices");
    expect(to("device_offline")).toBe("/settings/devices");
    expect(to("plan_locked")).toBe("/settings/plans");
    expect(to("capability_off")).toBe("/settings/team");
    expect(to("no_model")).toBe("/bots/$agentId/setup");
  });

  test("no_credential（F03）：还没接入模型，不是绿色，下一步去 员工与模型 › 模型库；成员也能去", () => {
    for (const isAdmin of [true, false]) {
      const line = modelStatusLine(blockedBy("no_credential"), {
        ...ctx(isAdmin),
        sourceLabel: MODEL_SOURCE_LABEL.conversation,
      });
      expect(line.tone).not.toBe("ok");
      expect(line.text).toBe("还没接入模型");
      expect(line.text).not.toContain("可以派活");
      expect(line.next?.label).toBe("去接入模型");
      expect(line.next?.to?.to).toBe("/settings/models");
      expect(line.next?.to?.hash).toBe("model-library");
    }
  });

  test("再测一次是动作，不是跳转", () => {
    const next = modelStatusLine(
      blockedBy("provider_unavailable"),
      ctx(true),
    ).next;
    // Exact shape: an action and no link target at all.
    expect(next).toStrictEqual({ label: "再测一次", action: "retest" });
  });

  test("非管理员：密钥和允许名单告诉管理员，换模型；管理关掉的开关告诉管理员", () => {
    const next = (r: ReadinessReason) =>
      modelStatusLine(blockedBy(r), ctx(false)).next;
    expect(next("key_rejected")?.label).toBe("告诉管理员");
    expect(next("not_allowed")?.label).toBe("换一个允许的模型");
    // Nowhere to send a non-admin: the label alone, no link target.
    expect(next("capability_off")).toStrictEqual({ label: "告诉管理员" });
  });

  test("provider_unavailable 带上最近一次测试留下的一句原因", () => {
    const line = modelStatusLine(
      {
        ...blockedBy("provider_unavailable"),
        lastTest: { at: "t", ok: false, status: 503, reason: "上游限流" },
      },
      ctx(true),
    );
    expect(line.text).toBe("模型服务商暂时没回应");
    expect(line.detail).toBe("上游限流");
    expect(
      modelStatusLine(blockedBy("provider_unavailable"), ctx(true)).detail,
    ).toBeUndefined();
  });

  test("ready：可以派活 · <模型> · 来自<来源>，没有下一步", () => {
    const line = modelStatusLine(base, ctx(true));
    expect(line).toEqual({
      tone: "ok",
      text: "可以派活 · deepseek-chat · 来自我的模型库",
      next: null,
    });
  });

  test("untested：末尾加「未测」，下一步「测试」", () => {
    const line = modelStatusLine({ ...base, verdict: "untested" }, ctx(true));
    expect(line.text).toBe("可以派活 · deepseek-chat · 来自我的模型库 · 未测");
    expect(line.next?.label).toBe("测试");
    expect(line.next?.action).toBe("retest");
  });

  test("remote：由对方自己选择，不声称可派发", () => {
    const line = modelStatusLine(
      {
        ...base,
        kind: "remote",
        model: null,
        source: "remote",
        verdict: "remote",
      },
      ctx(true),
    );
    expect(line.tone).toBe("unknown");
    expect(line.text).toBe("由对方自己选择，运行时才知道");
    expect(line.next).toBeNull();
  });

  test("来源五种", () => {
    expect(MODEL_SOURCE_LABEL).toEqual({
      deployment_default: "部署默认模型",
      deployment_model: "员工设置里选的部署模型",
      model_library: "我的模型库",
      platform_pool: "平台体验模型",
      conversation: "随对话里选的模型；没选时用部署默认",
      remote: "由对方自己选择，运行时才知道",
    });
  });
});

describe("应用状态", () => {
  const line = (input: AppStatusInput, isAdmin = true) =>
    appStatusLine(input, { isAdmin });

  test.each([
    [
      "未连接",
      { kind: "not_connected", app: "百度网盘", canConnect: true },
      "百度网盘尚未连接",
      "去连接",
    ],
    [
      "未授予（按员工写）",
      { kind: "not_granted", app: "百度网盘", bot: "测试-Gemini" },
      "测试-Gemini还不能用百度网盘",
      "查看可用员工",
    ],
    [
      "已授予只读",
      { kind: "granted", app: "百度网盘", writes: false },
      "可以读取百度网盘",
      "发原任务或缩小资料范围",
    ],
    [
      "已授予会改动",
      { kind: "granted", app: "百度网盘", writes: true },
      "可以使用百度网盘",
      "发原任务或缩小资料范围",
    ],
    [
      "需要在线设备",
      { kind: "needs_device", bot: { id: "bot-1" } },
      "这项能力需要在线设备",
      "查看设备",
    ],
    [
      "规则阻止",
      { kind: "blocked_by_rule" },
      "当前动作受团队规则限制",
      "查看原因",
    ],
  ] as const)("%s", (_name, input, text, next) => {
    const l = line(input as AppStatusInput);
    expect(l.text).toBe(text);
    expect(l.next?.label).toBe(next);
  });

  test("需要在线设备：第二条路是去员工设置改执行位置", () => {
    const l = line({ kind: "needs_device", bot: { id: "bot-7" } });
    expect(l.next?.to?.to).toBe("/settings/devices");
    expect(l.alt?.label).toBe("去员工设置改执行位置");
    expect(l.alt?.to?.to).toBe("/bots/$agentId/setup");
    expect(l.alt?.to?.params).toEqual({ agentId: "bot-7" });
  });

  test("规则阻止：第二条路「按授权流程申请」", () => {
    expect(line({ kind: "blocked_by_rule" }).alt?.label).toBe("按授权流程申请");
  });

  test("未连接且无权连接：没有下一步", () => {
    expect(
      line({ kind: "not_connected", app: "A", canConnect: false }).next,
    ).toBeNull();
  });

  test("未授予：非管理员写「申请管理员授权」", () => {
    expect(
      line({ kind: "not_granted", app: "A", bot: "B" }, false).next?.label,
    ).toBe("申请管理员授权");
  });

  test("读不到：显示「读不到」，原因放在 detail", () => {
    const l = line({ kind: "unreadable", reason: "404 Not Found" });
    expect(l.tone).toBe("unknown");
    expect(l.text).toBe("读不到");
    expect(l.detail).toBe("404 Not Found");
  });
});

test("readiness 查询不轮询，且有 staleTime", () => {
  const options = agentReadinessQueryOptions("bot-1") as {
    queryKey: readonly unknown[];
    refetchInterval?: unknown;
    staleTime?: number;
  };
  expect(options.refetchInterval).toBeUndefined();
  expect(options.staleTime).toBeGreaterThan(0);
  expect(options.queryKey).toContain("bot-1");
});

test("capability_off 按版本取地址：团队版落到团队管理的权限一节", () => {
  const next = (edition: "team" | "personal") =>
    modelStatusLine(blockedBy("capability_off"), { ...ctx(true), edition }).next
      ?.to;
  expect(next("team")?.to).toBe("/settings/team");
  expect(next("team")?.hash).toBe("permissions");
  expect(next("personal")?.to).toBe("/settings");
});

test("sourceLabel：随对话选的带上部署默认的名字", () => {
  expect(sourceLabel("conversation", "gpt-x")).toBe(
    "随对话里选的模型；没选时用部署默认（当前：gpt-x）",
  );
  expect(sourceLabel("conversation", null)).toBe(
    MODEL_SOURCE_LABEL.conversation,
  );
  expect(sourceLabel("model_library", "gpt-x")).toBe("我的模型库");
});

test("改密钥、去允许指员工与模型的两节（Task 19）", () => {
  const to = (
    reason: ReadinessReason,
    edition: "team" | "personal",
  ): unknown => {
    const next = modelStatusLine(blockedBy(reason), { ...ctx(true), edition })
      .next?.to;
    return next && `${next.to}#${next.hash}`;
  };
  expect(to("key_rejected", "team")).toBe("/settings/models#model-library");
  expect(to("not_allowed", "team")).toBe("/settings/models#team-models");
  expect(to("key_rejected", "personal")).toBe("/settings/models#model-library");
  expect(to("not_allowed", "personal")).toBe("/settings/models#model-library");
});

describe("模型库一行的测试结果（§5.5 的原因词）", () => {
  const tested = (ok: boolean, status: number | null, reason: string | null) =>
    modelTestLine({ ok, status, reason });

  test("没测过：未测，下一步是测试", () => {
    expect(modelTestLine(null)).toEqual({
      tone: "warn",
      text: "未测",
      next: { label: "测试", action: "retest" },
    });
    expect(modelTestLine(undefined).text).toBe("未测");
  });

  test("通过：测试通过，没有下一步", () => {
    expect(tested(true, 200, null)).toEqual({
      tone: "ok",
      text: "测试通过",
      next: null,
    });
  });

  test("401、403：密钥不对，原因放第二行", () => {
    for (const status of [401, 403]) {
      expect(tested(false, status, "HTTP 401")).toEqual({
        tone: "blocked",
        text: "模型服务商不认这把密钥",
        detail: "HTTP 401",
        next: null,
      });
    }
  });

  test("其余失败：暂时不可用，再测一次", () => {
    for (const status of [503, 429, 500, null]) {
      const line = tested(false, status, null);
      expect(line.text).toBe("模型服务商暂时没回应");
      expect(line.detail).toBeUndefined();
      expect(line.next).toEqual({ label: "再测一次", action: "retest" });
    }
  });
});
