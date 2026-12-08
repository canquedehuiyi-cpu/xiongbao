import { expect, test } from "bun:test";
import type { LanguageModel } from "ai";
import {
  PLATFORM_FLOW_MODEL_ID,
  WAKERFLOW_END,
  WAKERFLOW_PLAN_FORMAT_MESSAGE,
  WAKERFLOW_SUGGESTIONS,
  type WakerFlowPlan,
} from "../../shared/wakerflows";
import type { Database } from "../src/db/client";
import {
  createFlowGenerator,
  type FlowGenerateCall,
  FlowGenerationCancelledError,
  FlowGenerationRefusedError,
  FlowGenerationUncertainError,
  FlowPlanFormatError,
  firstJsonObject,
  flowCustomizationContext,
} from "../src/wakerflows/generator";
import {
  createFlowModelResolver,
  FlowModelUnavailableError,
} from "../src/wakerflows/model";

/**
 * WF-B (spec D10, stories WF2/WF3): the planning call and the model pick, with an injected fake in
 * place of the provider. Nothing here reaches a network or a database.
 */
const model = "fake/planner" as unknown as LanguageModel;
const members = [
  { agentId: "writer-1", name: "小记", role: "记录员" },
  { agentId: "reviewer-1", name: "小审", role: "复核员" },
];
const plan: WakerFlowPlan = {
  name: "会议纪要",
  description: "整理与复核",
  members: [
    { agentId: "writer-1", role: "记录员" },
    { agentId: "reviewer-1", role: "复核员" },
  ],
  inputs: [{ key: "notes", label: "会议内容", required: true }],
  steps: [
    {
      id: "draft",
      agentId: "writer-1",
      instruction: "整理纪要",
      inputKeys: ["notes"],
      outputKey: "summary",
    },
    {
      id: "review",
      agentId: "reviewer-1",
      instruction: "复核纪要",
      inputKeys: ["summary"],
      outputKey: "result",
    },
  ],
};

function answering(text: string) {
  const calls: Parameters<FlowGenerateCall>[0][] = [];
  const generate: FlowGenerateCall = async (input) => {
    calls.push(input);
    return { text };
  };
  return { calls, generate };
}

test("the one call carries the idea, every offered coworker and the chosen scenario", async () => {
  const fake = answering(
    `好的，这是计划：\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`\n祝顺利 {不是 JSON}`,
  );
  const generator = createFlowGenerator({ generate: fake.generate });
  const scenario = WAKERFLOW_SUGGESTIONS[1];
  const result = await generator.plan({
    model,
    idea: "整理每周例会",
    members,
    scenario,
  });
  expect(result).toEqual(plan);
  expect(fake.calls).toHaveLength(1);
  const [call] = fake.calls;
  expect(call?.model).toBe(model);
  expect(call?.abortSignal).toBeInstanceOf(AbortSignal);
  expect(call?.prompt).toContain("整理每周例会");
  expect(call?.prompt).toContain(scenario);
  for (const member of members) {
    expect(call?.prompt).toContain(member.agentId);
    expect(call?.prompt).toContain(member.name);
    expect(call?.prompt).toContain(member.role);
  }
  expect(call?.system).toContain("JSON");
});

test("an answer that is not a valid plan is a retryable format error, not the provider's words", async () => {
  for (const text of [
    "抱歉，我无法生成计划。",
    "{ 不完整的 JSON",
    JSON.stringify({ ...plan, steps: [] }),
    JSON.stringify({ ...plan, extra: true }),
    // A coworker nobody offered must not slip into the plan.
    JSON.stringify({
      ...plan,
      members: [{ agentId: "someone-else", role: "外人" }],
      steps: [{ ...plan.steps[0], agentId: "someone-else", inputKeys: [] }],
    }),
  ]) {
    const generator = createFlowGenerator({
      generate: answering(text).generate,
    });
    const failure = await generator
      .plan({ model, idea: "整理会议", members })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(FlowPlanFormatError);
    expect((failure as FlowPlanFormatError).retryable).toBeTrue();
    expect((failure as Error).message).toBe(WAKERFLOW_PLAN_FORMAT_MESSAGE);
    expect(WAKERFLOW_PLAN_FORMAT_MESSAGE).toContain("计划格式无效，请重试");
  }
});

test("aborting the caller's signal mid-call is a cancellation", async () => {
  const controller = new AbortController();
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const generator = createFlowGenerator({
    generate: (input) =>
      new Promise((_, reject) => {
        started();
        input.abortSignal.addEventListener("abort", () =>
          reject(new Error("synthetic socket closed")),
        );
      }),
  });
  const pending = generator.plan({
    model,
    idea: "整理会议",
    members,
    signal: controller.signal,
  });
  await running;
  controller.abort();
  await expect(pending).rejects.toBeInstanceOf(FlowGenerationCancelledError);

  let called = 0;
  const already = new AbortController();
  already.abort();
  await expect(
    createFlowGenerator({
      generate: async () => {
        called += 1;
        return { text: JSON.stringify(plan) };
      },
    }).plan({ model, idea: "整理会议", members, signal: already.signal }),
  ).rejects.toBeInstanceOf(FlowGenerationCancelledError);
  expect(called).toBe(0);
});

test("provider failures are classified without ever repeating the provider's text", async () => {
  const secret = "synthetic-secret-sk-123";
  const failing = (statusCode?: number) =>
    createFlowGenerator({
      generate: async () => {
        throw Object.assign(new Error(`upstream said ${secret}`), {
          statusCode,
          responseBody: secret,
        });
      },
    }).plan({ model, idea: "整理会议", members });
  for (const [status, kind] of [
    [401, FlowGenerationRefusedError],
    [429, FlowGenerationRefusedError],
    [503, FlowGenerationUncertainError],
    [408, FlowGenerationUncertainError],
    [undefined, FlowGenerationUncertainError],
  ] as const) {
    const error = await failing(status).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(kind);
    expect((error as Error).message).not.toContain(secret);
    expect((error as Error).message).not.toContain("upstream");
  }
  const timedOut = await createFlowGenerator({
    timeoutMs: 20,
    generate: (input) =>
      new Promise((_, reject) => {
        input.abortSignal.addEventListener("abort", () =>
          reject(new Error("aborted")),
        );
      }),
  })
    .plan({ model, idea: "整理会议", members })
    .then(
      () => null,
      (thrown: unknown) => thrown,
    );
  expect(timedOut).toBeInstanceOf(FlowGenerationUncertainError);
});

test("the first JSON object is found past prose and braces inside strings", () => {
  expect(
    firstJsonObject('前言 {"a": "}{", "b": {"c": 1}} 后记 {"d": 2}'),
  ).toEqual({ a: "}{", b: { c: 1 } });
  expect(firstJsonObject("没有对象")).toBeNull();
  expect(firstJsonObject('{"a": ')).toBeNull();
});

test("the platform model is off by default: neither accepted nor substituted, and checked before any query", async () => {
  // A database that fails every touch proves the refusals happen before any row is read.
  const untouchable = new Proxy(
    {},
    {
      get() {
        throw new Error("The resolver must not reach the database here.");
      },
    },
  ) as unknown as Database;
  const resolver = createFlowModelResolver({
    database: untouchable,
    encryptionKey: "",
    platform: { name: "custom/platform-plan", model: () => model },
  });
  for (const ref of [PLATFORM_FLOW_MODEL_ID, "not-a-uuid", "", null]) {
    const error = await resolver.resolve("tenant-a", ref).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(FlowModelUnavailableError);
    expect((error as FlowModelUnavailableError).status).toBe(400);
  }
  await expect(
    resolver.resolve("tenant-a", PLATFORM_FLOW_MODEL_ID),
  ).rejects.toThrow("未配置");

  const allowed = createFlowModelResolver({
    database: untouchable,
    encryptionKey: "",
    allowPlatformModel: true,
    platform: { name: "custom/platform-plan", model: () => model },
  });
  expect(
    await allowed.resolve("tenant-a", PLATFORM_FLOW_MODEL_ID),
  ).toMatchObject({
    modelRef: PLATFORM_FLOW_MODEL_ID,
    name: "custom/platform-plan",
    model,
  });
  // Allowed but not configured is still a refusal, never a silent default.
  await expect(
    createFlowModelResolver({
      database: untouchable,
      encryptionKey: "",
      allowPlatformModel: true,
    }).resolve("tenant-a", PLATFORM_FLOW_MODEL_ID),
  ).rejects.toThrow("未配置");
});

/**
 * v0.2.21 验收第 12 条（用例 60）：规划把条件分支和确认写成了员工的文字步骤。WF7 的 D9 修订后，规划可以产出这两种
 * 原生节点和向后的跳转；子流程（`flow`）和工具调用（`action`）仍由人在编辑器里加，模型给出来就是格式错误。
 */
const branching: WakerFlowPlan = {
  name: "发布检查",
  description: "检查后由人确认再发布",
  members: [
    { agentId: "writer-1", role: "检查员" },
    { agentId: "reviewer-1", role: "发布员" },
  ],
  inputs: [{ key: "change", label: "改动说明", required: true }],
  steps: [
    {
      id: "check",
      agentId: "writer-1",
      instruction: "检查改动，结论只写 GO 或 NO",
      inputKeys: ["change"],
      outputKey: "verdict",
    },
    {
      kind: "decision",
      id: "gate",
      inputKeys: ["verdict"],
      branches: [
        {
          label: "可以发布",
          when: 'outputs.verdict.contains("GO")',
          next: "ask",
        },
      ],
      otherwise: "fallback",
    },
    {
      kind: "confirm",
      id: "ask",
      question: "检查结论是 {{verdict}}，确认发布吗？",
      inputKeys: ["verdict"],
      outputKey: "answer",
      next: WAKERFLOW_END,
    },
    {
      id: "fallback",
      agentId: "reviewer-1",
      instruction: "写明不能发布的原因",
      inputKeys: ["verdict"],
      outputKey: "reason",
    },
  ],
};

test("a plan with a decision, a confirmation and forward jumps is accepted as generated", async () => {
  const fake = answering(JSON.stringify(branching));
  const generator = createFlowGenerator({ generate: fake.generate });
  const result = await generator.plan({ model, idea: "检查后发布", members });
  expect(result).toEqual(branching);
  // The model is told the two native kinds exist and how to write them.
  const [call] = fake.calls;
  expect(call?.system).toContain('"kind": "decision"');
  expect(call?.system).toContain('"kind": "confirm"');
  expect(call?.system).toContain(WAKERFLOW_END);
});

test("a nested Flow, a tool call or an unparsable condition is still a format error", async () => {
  const worker = branching.steps[0];
  const answers: WakerFlowPlan[] = [
    {
      ...branching,
      steps: [
        worker!,
        {
          kind: "flow",
          id: "child",
          targetFlowId: "00000000-0000-4000-8000-000000000001",
          targetRevision: 1,
          inputMap: { change: "change" },
          outputKey: "child_out",
        },
      ],
    },
    {
      ...branching,
      steps: [
        worker!,
        {
          kind: "action",
          id: "post",
          agentId: "writer-1",
          tool: "slack/send_message",
          args: { text: "{{verdict}}" },
          inputKeys: ["verdict"],
          outputKey: "posted",
        },
      ],
    },
    {
      ...branching,
      steps: branching.steps.map((step) =>
        step.kind === "decision"
          ? {
              ...step,
              branches: [
                { label: "可以发布", when: "outputs.verdict ==", next: "ask" },
              ],
            }
          : step,
      ),
    },
  ];
  for (const answer of answers) {
    const generator = createFlowGenerator({
      generate: answering(JSON.stringify(answer)).generate,
    });
    const failure = await generator
      .plan({ model, idea: "检查后发布", members })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(FlowPlanFormatError);
  }
});

test("a change request keeps decisions and confirmations, and names only the steps a person maintains", () => {
  const withNative = flowCustomizationContext({
    plan: branching,
    previous: [],
  });
  expect(withNative).not.toContain("由人在编辑器中维护");
  const withChild = flowCustomizationContext({
    plan: {
      ...branching,
      steps: [
        ...branching.steps.slice(0, 1),
        {
          kind: "flow",
          id: "child",
          targetFlowId: "00000000-0000-4000-8000-000000000001",
          targetRevision: 1,
          inputMap: { change: "change" },
          outputKey: "child_out",
        },
      ],
    },
    previous: [],
  });
  expect(withChild).toContain("子流程和工具调用步骤由人在编辑器中维护");
  expect(withChild).not.toContain("判断、子流程和工具调用步骤由人");
});

/*
 * A change request to a plan that holds a person's nested Flow or tool call (v0.2.21 report: a
 * customization dropped them). The model may carry those steps through as they are — moved, or
 * with another `next` — but cannot write a new one or change one.
 */
const keptChild = {
  kind: "flow" as const,
  id: "child",
  targetFlowId: "00000000-0000-4000-8000-000000000001",
  targetRevision: 3,
  inputMap: { change: "change" },
  outputKey: "child_out",
};
const keptPost = {
  kind: "action" as const,
  id: "post",
  agentId: "writer-1",
  tool: "slack/send_message",
  args: { text: "{{child_out}}" },
  inputKeys: ["child_out"],
  outputKey: "posted",
};
const withPersonSteps: WakerFlowPlan = {
  ...plan,
  inputs: [{ key: "change", label: "改动说明", required: true }],
  steps: [
    keptChild,
    keptPost,
    {
      id: "draft",
      agentId: "writer-1",
      instruction: "根据子流程结果写说明",
      inputKeys: ["child_out"],
      outputKey: "summary",
    },
  ],
};

async function customizing(answer: WakerFlowPlan) {
  const generator = createFlowGenerator({
    generate: answering(JSON.stringify(answer)).generate,
  });
  return generator
    .plan({
      model,
      idea: "最后加一步复核",
      members,
      context: flowCustomizationContext({
        plan: withPersonSteps,
        previous: [],
      }),
      kept: [keptChild, keptPost],
    })
    .then(
      (result) => result,
      (error: unknown) => error,
    );
}

test("a change request carries a person's nested Flow and tool call through, and later steps may read them", async () => {
  const answer: WakerFlowPlan = {
    ...withPersonSteps,
    steps: [
      ...withPersonSteps.steps,
      {
        id: "recheck",
        agentId: "reviewer-1",
        instruction: "复核说明",
        inputKeys: ["summary", "posted"],
        outputKey: "result",
      },
    ],
  };
  expect(await customizing(answer)).toEqual(answer);
});

test("a kept step may move, or jump elsewhere, as long as what it does is unchanged", async () => {
  const answer: WakerFlowPlan = {
    ...withPersonSteps,
    steps: [
      keptChild,
      {
        id: "draft",
        agentId: "writer-1",
        instruction: "根据子流程结果写说明",
        inputKeys: ["child_out"],
        outputKey: "summary",
      },
      { ...keptPost, next: WAKERFLOW_END },
    ],
  };
  expect(await customizing(answer)).toEqual(answer);
});

test("a kept step the model changed, or a nested Flow or tool call it wrote itself, is a format error", async () => {
  const answers: WakerFlowPlan[] = [
    // The tool call now posts something else.
    {
      ...withPersonSteps,
      steps: withPersonSteps.steps.map((step) =>
        step.id === "post" ? { ...keptPost, args: { text: "已完成" } } : step,
      ),
    },
    // The nested Flow now runs another revision.
    {
      ...withPersonSteps,
      steps: withPersonSteps.steps.map((step) =>
        step.id === "child" ? { ...keptChild, targetRevision: 4 } : step,
      ),
    },
    // A tool call nobody added in the editor.
    {
      ...withPersonSteps,
      steps: [
        ...withPersonSteps.steps,
        { ...keptPost, id: "post_again", outputKey: "posted_again" },
      ],
    },
  ];
  for (const answer of answers)
    expect(await customizing(answer)).toBeInstanceOf(FlowPlanFormatError);
});

test("dropping a kept step is the model's to do when asked, and leaves a plan that still checks", async () => {
  const answer: WakerFlowPlan = {
    ...withPersonSteps,
    steps: withPersonSteps.steps.filter((step) => step.id !== "post"),
  };
  expect(await customizing(answer)).toEqual(answer);
});

test("the change request tells the model to copy a person's steps as they are", () => {
  const text = flowCustomizationContext({
    plan: withPersonSteps,
    previous: [],
  });
  expect(text).toContain("逐字照抄");
  expect(text).toContain("不能修改");
});
