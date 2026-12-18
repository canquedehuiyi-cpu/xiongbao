import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AbstractAgent, HttpAgent, type RunAgentInput } from "@ag-ui/client";
import { type ChatCompletionRequest, LLMock } from "@copilotkit/aimock";
import { BuiltInAgent } from "@copilotkit/runtime/v2";
import { EMPTY } from "rxjs";
import { z } from "zod";
import { SUBAGENT_TOOL } from "../../shared/subagent";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import type { AuditInitiator } from "../src/audit";
import { standingRoleMessage } from "../src/copilot";
import {
  NameContextMiddleware,
  PROFILE_CONTEXT,
} from "../src/people/name-context";
import type { GrantedTool } from "../src/plugins/tools";
import {
  PROJECT_WIKI_ALLOWED_TOOLS,
  projectWikiInitiator,
} from "../src/project-wiki/turn-scope";

describe("actor-scoped agent resolver", () => {
  test("builds only the addressed coworker and carries the headless initiator and depth", async () => {
    const built: string[] = [];
    const contexts: unknown[] = [];
    const actor = { id: "u1", role: "admin" as const };
    const initiator: AuditInitiator = { kind: "routine", id: "routine-1" };
    const resolver = createActorAgentResolver({
      loadAgents: async (seenActor) => {
        expect(seenActor).toEqual(actor);
        return ["risk", "other"].map((id) => ({
          id,
          name: id,
          type: "built_in" as const,
          systemPrompt: "Work.",
        }));
      },
      model: { provider: "openai", defaultModel: "unused" },
      resolveModelApiKey: async () => "synthetic-key",
      loadToolsForActor: (id, cause) => {
        contexts.push(["tools", id, cause]);
        return async (botId) => {
          built.push(botId);
          return [];
        };
      },
      signRunForActor: (id, cause, depth) => {
        contexts.push(["sign", id, cause, depth]);
        return () => "synthetic-assertion";
      },
      handoffForActor: (id, cause, depth) => {
        contexts.push(["handoff", id, cause, depth]);
        return async () => [];
      },
      loadInstructionsForActor: (id) => async () => {
        contexts.push(["instructions", id]);
        return "Be precise.";
      },
    });
    await resolver.resolveAgentForActor(actor, "risk", { initiator, depth: 3 });
    expect(built).toEqual(["risk"]);
    expect(contexts).toEqual([
      ["tools", "u1", initiator],
      ["sign", "u1", initiator, 3],
      ["handoff", "u1", initiator, 3],
      ["instructions", "u1"],
    ]);
  });

  test("propagates construction failures instead of reporting an unavailable coworker", async () => {
    const failure = new Error("key store unavailable");
    const resolver = createActorAgentResolver({
      loadAgents: async () => [
        { id: "risk", name: "Risk", type: "built_in", systemPrompt: "Work." },
      ],
      model: { provider: "openai", defaultModel: "unused" },
      resolveModelApiKey: async () => {
        throw failure;
      },
    });
    await expect(
      resolver.resolveAgentForActor({ id: "u1", role: "user" }, "risk"),
    ).rejects.toBe(failure);
  });

  test("uses the same actor for web maps and individual agent resolution", async () => {
    const seenActorIds: string[] = [];
    const resolver = createActorAgentResolver({
      loadAgents: async (actor) => {
        seenActorIds.push(actor.id);
        return [
          {
            id: "risk",
            name: "Risk Analyst",
            type: "built_in" as const,
            systemPrompt: "Assess operational risk.",
          },
        ];
      },
      model: { provider: "openai", defaultModel: "gpt-5.6-terra" },
      resolveModelApiKey: async () => "openai-secret",
    });
    const actor = { id: "u1", role: "user" as const };

    const visibleAgents = await resolver.resolveAgentsForActor(actor);
    const risk = await resolver.resolveAgentForActor(actor, "risk");

    expect(seenActorIds).toEqual(["u1", "u1"]);
    expect(visibleAgents.risk).toBeInstanceOf(BuiltInAgent);
    expect(risk).toBeInstanceOf(BuiltInAgent);
  });

  test("rejects an agent absent from the actor's visible map", async () => {
    const resolver = createActorAgentResolver({
      loadAgents: async () => [
        {
          id: "risk",
          name: "Risk Analyst",
          type: "built_in" as const,
          systemPrompt: "Assess operational risk.",
        },
      ],
      model: { provider: "openai", defaultModel: "gpt-5.6-terra" },
      resolveModelApiKey: async () => "openai-secret",
    });

    let rejection: unknown;
    try {
      await resolver.resolveAgentForActor(
        { id: "u1", role: "user" },
        "private-risk",
      );
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe(
      "Coworker private-risk is unavailable to this user.",
    );
  });

  test("rejects an agent when the actor has no visible coworkers", async () => {
    const resolver = createActorAgentResolver({
      loadAgents: async () => [],
      model: { provider: "openai", defaultModel: "gpt-5.6-terra" },
      resolveModelApiKey: async () => "openai-secret",
    });

    expect(
      await rejectionMessage(() =>
        resolver.resolveAgentForActor(
          { id: "u1", role: "user" },
          "private-risk",
        ),
      ),
    ).toBe("Coworker private-risk is unavailable to this user.");
  });

  test("rejects inherited object keys as unavailable coworkers", async () => {
    const resolver = createActorAgentResolver({
      loadAgents: async () => [
        {
          id: "risk",
          name: "Risk Analyst",
          type: "built_in" as const,
          systemPrompt: "Assess operational risk.",
        },
      ],
      model: { provider: "openai", defaultModel: "gpt-5.6-terra" },
      resolveModelApiKey: async () => "openai-secret",
    });

    for (const agentId of ["constructor", "toString", "__proto__"]) {
      expect(
        await rejectionMessage(() =>
          resolver.resolveAgentForActor({ id: "u1", role: "user" }, agentId),
        ),
      ).toBe(`Coworker ${agentId} is unavailable to this user.`);
    }
  });
});

async function rejectionMessage(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error("Expected the run to reject.");
}

test("profile context is attached only to built-in agents for web and individual resolution", async () => {
  const use = spyOn(AbstractAgent.prototype, "use");
  try {
    const resolver = createActorAgentResolver({
      loadAgents: async () => [
        { id: "local", name: "Local", type: "built_in", systemPrompt: "Help." },
        {
          id: "custom",
          name: "Custom",
          type: "remote_ag_ui",
          endpoint: "https://custom.test/ag-ui",
          standingMessage: standingRoleMessage({
            id: "custom",
            name: "Custom",
            roleDescription: "Help with tasks.",
            title: "Custom agent",
          }),
        },
      ],
      model: { provider: "openai", defaultModel: "unused" },
      resolveModelApiKey: async () => "synthetic-key",
      loadNameForActor: async () => "Sam",
    });
    const actor = { id: "person", role: "user" as const };
    await resolver.resolveAgentsForActor(actor);
    expect(
      use.mock.calls.filter((call) =>
        call.some((middleware) => middleware instanceof NameContextMiddleware),
      ),
    ).toHaveLength(1);
    use.mockClear();
    await resolver.resolveAgentForActor(actor, "custom");
    expect(
      use.mock.calls
        .flat()
        .some((middleware) => middleware instanceof NameContextMiddleware),
    ).toBe(false);
    use.mockClear();
    await resolver.resolveAgentForActor(actor, "local");
    expect(
      use.mock.calls
        .flat()
        .filter((middleware) => middleware instanceof NameContextMiddleware),
    ).toHaveLength(1);
  } finally {
    use.mockRestore();
  }
});

test("runs carry the name only to built-in agents, including cloned agents", async () => {
  const captured: RunAgentInput[] = [];
  const capture = (input: RunAgentInput) => {
    captured.push(input);
    return EMPTY;
  };
  const builtIn = spyOn(BuiltInAgent.prototype, "run").mockImplementation(
    capture,
  );
  const remote = spyOn(HttpAgent.prototype, "run").mockImplementation(capture);
  const reads: string[] = [];
  try {
    const custom = {
      id: "custom",
      name: "Custom",
      type: "remote_ag_ui" as const,
      roleDescription: "Help with tasks.",
      title: "Custom agent",
    };
    const resolver = createActorAgentResolver({
      loadAgents: async () => [
        { id: "local", name: "Local", type: "built_in", systemPrompt: "Help." },
        {
          ...custom,
          endpoint: "https://custom.test/ag-ui",
          standingMessage: standingRoleMessage(custom),
        },
      ],
      model: { provider: "openai", defaultModel: "unused" },
      resolveModelApiKey: async () => "synthetic-key",
      loadNameForActor: async (id) => {
        reads.push(id);
        return "Sam";
      },
    });
    const actor = { id: "person", role: "user" as const };
    for (const agentId of ["local", "custom"]) {
      const agent = await resolver.resolveAgentForActor(actor, agentId);
      for (const instance of [agent, agent.clone()]) {
        instance.messages = [
          { id: "question", role: "user", content: "Hello" },
        ];
        await instance.runAgent();
      }
    }
    expect(captured).toHaveLength(4);
    for (const input of captured.slice(0, 2)) {
      expect(input.context).toContainEqual({
        description: PROFILE_CONTEXT,
        value: JSON.stringify({ name: "Sam" }),
      });
    }
    for (const input of captured.slice(2)) {
      expect(
        input.context.some((entry) => entry.description === PROFILE_CONTEXT),
      ).toBe(false);
    }
    expect(reads).toEqual(["person", "person"]);
  } finally {
    builtIn.mockRestore();
    remote.mockRestore();
  }
});

/*
 * 项目说明书的一轮（Task 4）：员工只带名单里的工具，也不带协作工具（找别的员工、找人、子代理），
 * 模型收到的工具就是名单和员工持有的交集。模型是本地的 aimock。
 */
describe("a tool allow-list", () => {
  let llm: LLMock;
  let requests: string[][];
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    llm = new LLMock({ host: "127.0.0.1", port: 0 });
    requests = [];
    llm.on({ predicate: () => true }, (request: ChatCompletionRequest) => {
      const body = request as unknown as {
        tools?: { function?: { name?: string } }[];
      };
      requests.push(
        (body.tools ?? []).map((tool) => tool.function?.name ?? ""),
      );
      return { content: "好了。" };
    });
    saved.OPENAI_BASE_URL = process.env.OPENAI_BASE_URL;
    saved.XIONGBAO_PROMPT_SLIM = process.env.XIONGBAO_PROMPT_SLIM;
    process.env.OPENAI_BASE_URL = `${await llm.start()}/v1`;
    // 瘦身关着：员工持有的工具全部发给模型，看得见名单留下了哪些。
    process.env.XIONGBAO_PROMPT_SLIM = "off";
  });

  afterEach(async () => {
    await llm.stop();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const stub = (name: string): GrantedTool => ({
    name,
    ref: `bot/${name}`,
    description: `The ${name} tool.`,
    parameters: z.object({}),
    execute: async () => "ok",
  });

  /** 这位员工一轮里模型收到的工具名。 */
  async function toolsSent(
    toolAllowList?: ReadonlySet<string>,
    held: string[] = ["computer_read_file", "save_memory", "search_knowledge"],
  ) {
    const resolver = createActorAgentResolver({
      loadAgents: async () => [
        { id: "bot", name: "员工", type: "built_in", systemPrompt: "做事。" },
      ],
      model: { provider: "openai", defaultModel: "gpt-5.5" },
      resolveModelApiKey: async () => "test-key",
      loadToolsForActor: () => async () => held.map(stub),
      handoffForActor: () => async () =>
        ["find_bot", "find_person", SUBAGENT_TOOL].map(stub),
    });
    const agent = await resolver.resolveAgentForActor(
      { id: "owner", role: "user" },
      "bot",
      // A wiki round carries its initiator and the allow-list together; a plain run neither.
      toolAllowList
        ? { initiator: projectWikiInitiator("job-1"), toolAllowList }
        : {},
    );
    const run = agent.clone();
    run.threadId = `thread-${toolAllowList ? "wiki" : "plain"}`;
    run.setMessages([{ id: "ask", role: "user", content: "写说明书。" }]);
    await run.runAgent({}, { onEvent: () => undefined });
    const seen = requests.at(-1);
    if (!seen) throw new Error("the model was never asked");
    return seen;
  }

  test("a tool allow-list narrows what the Bot holds", async () => {
    const plain = await toolsSent();
    for (const name of [
      "computer_read_file",
      "save_memory",
      "search_knowledge",
    ])
      expect(plain).toContain(name);
    const narrowed = await toolsSent(PROJECT_WIKI_ALLOWED_TOOLS);
    expect(narrowed).toContain("computer_read_file");
    expect(narrowed).not.toContain("save_memory");
    expect(narrowed).not.toContain("search_knowledge");
  });

  test("a project wiki round has no coordination or subagent tools", async () => {
    const plain = await toolsSent();
    for (const name of ["find_bot", "find_person", SUBAGENT_TOOL])
      expect(plain).toContain(name);
    const narrowed = await toolsSent(PROJECT_WIKI_ALLOWED_TOOLS);
    for (const name of ["find_bot", "find_person", SUBAGENT_TOOL])
      expect(narrowed).not.toContain(name);
  });

  test("with many tools and the default slimming, a wiki round is sent only the allow-list and the runtime's state tools", async () => {
    // Slimming as it is by default, with enough tools that a plain run puts some behind search_tools.
    delete process.env.XIONGBAO_PROMPT_SLIM;
    const many = [
      ...PROJECT_WIKI_ALLOWED_TOOLS,
      "save_memory",
      "search_knowledge",
      "web_crawl",
      ...Array.from({ length: 60 }, (_, index) => `app_tool_${index}`),
    ];
    const plain = await toolsSent(undefined, many);
    expect(plain).toContain("search_tools");
    const narrowed = await toolsSent(PROJECT_WIKI_ALLOWED_TOOLS, many);
    const runtime = new Set(["AGUISendStateSnapshot", "AGUISendStateDelta"]);
    for (const name of narrowed)
      expect(PROJECT_WIKI_ALLOWED_TOOLS.has(name) || runtime.has(name)).toBe(
        true,
      );
    expect(narrowed).not.toContain("search_tools");
    for (const name of ["find_bot", "find_person", SUBAGENT_TOOL])
      expect(narrowed).not.toContain(name);
    // What the Bot holds of the allow-list all reaches the model, none of it deferred.
    for (const name of PROJECT_WIKI_ALLOWED_TOOLS)
      expect(narrowed).toContain(name);
  });
});

/*
 * 群话题那段对话里跑的一轮，不管是谁发起的（员工自己约的跟进、接着跑的审批、网页里接着聊）：它写下的历史就是
 * 群里下一次回答依据的历史，所以和群里问的一轮一样，不给记忆工具，也带"群里人人看得见"的说明。模型是本地的 aimock。
 */
describe("a run in a chat app group thread's conversation", () => {
  let llm: LLMock;
  let bodies: { tools: string[]; text: string }[];
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    llm = new LLMock({ host: "127.0.0.1", port: 0 });
    bodies = [];
    llm.on({ predicate: () => true }, (request: ChatCompletionRequest) => {
      const body = request as unknown as {
        tools?: { function?: { name?: string } }[];
      };
      bodies.push({
        tools: (body.tools ?? []).map((tool) => tool.function?.name ?? ""),
        text: JSON.stringify(request),
      });
      return { content: "好了。" };
    });
    saved.OPENAI_BASE_URL = process.env.OPENAI_BASE_URL;
    saved.XIONGBAO_PROMPT_SLIM = process.env.XIONGBAO_PROMPT_SLIM;
    process.env.OPENAI_BASE_URL = `${await llm.start()}/v1`;
    process.env.XIONGBAO_PROMPT_SLIM = "off";
  });

  afterEach(async () => {
    await llm.stop();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const held = (ref: string): GrantedTool => ({
    name: ref.replace("/", "__"),
    ref,
    description: `The ${ref} tool.`,
    parameters: z.object({}),
    execute: async () => "ok",
  });

  async function sent(context: {
    initiator: AuditInitiator;
    imThread?: boolean;
  }) {
    const resolver = createActorAgentResolver({
      loadAgents: async () => [
        { id: "bot", name: "员工", type: "built_in", systemPrompt: "做事。" },
      ],
      model: { provider: "openai", defaultModel: "gpt-5.5" },
      resolveModelApiKey: async () => "test-key",
      loadToolsForActor: () => async () => [
        held("memory/recall_personal_memory"),
        held("linear/list_issues"),
      ],
    });
    const agent = await resolver.resolveAgentForActor(
      { id: "owner", role: "user" },
      "bot",
      context,
    );
    const run = agent.clone();
    run.threadId = "thread-group";
    run.setMessages([
      { id: "ask", role: "user", content: "到点了，跟进一下。" },
    ]);
    await run.runAgent({}, { onEvent: () => undefined });
    const seen = bodies.at(-1);
    if (!seen) throw new Error("the model was never asked");
    return seen;
  }

  test("is offered no memory tools and is told the group reads what it writes, whoever started it", async () => {
    const followUp: AuditInitiator = { kind: "routine", id: "follow-up:1" };
    const own = await sent({ initiator: followUp });
    expect(own.tools).toContain("memory__recall_personal_memory");
    expect(own.text).not.toContain("chat app group");

    const inThread = await sent({ initiator: followUp, imThread: true });
    expect(inThread.tools).not.toContain("memory__recall_personal_memory");
    expect(inThread.tools).toContain("linear__list_issues");
    expect(inThread.text).toContain(
      "This conversation belongs to a thread in a chat app group",
    );
  });
});
