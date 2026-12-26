import { describe, expect, test } from "bun:test";
import { withApprovalContext } from "@xiongbao/toolkit/continuation";
import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import { EMPTY } from "rxjs";
import { z } from "zod";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import {
  mintRunAssertion,
  readRunAssertion,
} from "../src/agents/callback-token";
import { personQuestionSchema } from "../src/approvals/questions";
import type { AuditInitiator } from "../src/audit";
import {
  IM_GROUP_CONTEXT,
  IM_GROUP_INITIATOR,
  ImGroupContextMiddleware,
  isImGroupInitiator,
  memoryRefusalForCallback,
  withoutMemoryInImGroup,
  withoutMemoryInImThread,
  withoutMemoryTools,
} from "../src/delivery/im-group";

/**
 * A person's turn asked in a chat app's group (a Feishu group they @-mentioned XiongBao in): the
 * reply is read by everyone there, so the run is given none of the person's private memory, and the
 * mark that says so survives wherever the run is written down and picked back up.
 */

function tool(ref: string): GrantedTool {
  return {
    name: ref.replace("/", "__"),
    ref,
    description: ref,
    parameters: z.object({}),
    execute: async () => ref,
  };
}

describe("a turn asked in a chat app's group", () => {
  test("is recognised by its initiator, and so is the work it hands on", () => {
    expect(isImGroupInitiator(IM_GROUP_INITIATOR)).toBe(true);
    expect(isImGroupInitiator({ kind: "person" })).toBe(false);
    expect(isImGroupInitiator(undefined)).toBe(false);
    expect(isImGroupInitiator({ kind: "routine", id: "r1" })).toBe(false);
    expect(
      isImGroupInitiator({
        kind: "handoff",
        id: "h1",
        origin: IM_GROUP_INITIATOR,
      }),
    ).toBe(true);
    expect(
      isImGroupInitiator({
        kind: "handoff",
        id: "h1",
        origin: { kind: "person" },
      }),
    ).toBe(false);
  });

  test("is offered no memory tools, and a person's own turn keeps them", async () => {
    const load = async () => [
      tool("memory/recall_personal_memory"),
      tool("memory/remember_personal_fact"),
      tool("linear/list_issues"),
    ];
    const inGroup = withoutMemoryInImGroup(IM_GROUP_INITIATOR, load);
    expect((await inGroup("bot")).map((item) => item.ref)).toEqual([
      "linear/list_issues",
    ]);
    expect(withoutMemoryInImGroup({ kind: "person" }, load)).toBe(load);
    expect(withoutMemoryInImGroup(undefined, load)).toBe(load);
  });

  test("a remote Bot calling a memory tool back in such a run is refused", async () => {
    expect(
      await memoryRefusalForCallback(
        "recall_personal_memory",
        IM_GROUP_INITIATOR,
        true,
      ),
    ).toStartWith("Refused.");
    expect(
      await memoryRefusalForCallback(
        "recall_personal_memory",
        { kind: "person" },
        true,
      ),
    ).toBeNull();
    expect(
      await memoryRefusalForCallback("linear__list", IM_GROUP_INITIATOR, false),
    ).toBeNull();
  });

  test("a remote Bot calling memory back in a group thread's conversation is refused, whoever started the run", async () => {
    // A follow-up the Bot scheduled, or an approval carried on: not asked in the group, but in its thread.
    const isImThread = async (threadId: string) => threadId === "group-thread";
    for (const initiator of [
      { kind: "routine", id: "follow-up:1" },
      { kind: "person" },
    ] as AuditInitiator[]) {
      expect(
        await memoryRefusalForCallback(
          "recall_personal_memory",
          initiator,
          true,
          "group-thread",
          isImThread,
        ),
      ).toStartWith("Refused.");
      expect(
        await memoryRefusalForCallback(
          "recall_personal_memory",
          initiator,
          true,
          "own-thread",
          isImThread,
        ),
      ).toBeNull();
    }
    expect(
      await memoryRefusalForCallback(
        "linear__list",
        { kind: "person" },
        false,
        "group-thread",
        isImThread,
      ),
    ).toBeNull();
  });

  test("is told the group reads the reply, as context, never in the person's message", () => {
    const middleware = new ImGroupContextMiddleware();
    let seen: { context: { description: string; value: string }[] } | undefined;
    const next = {
      run: (input: typeof seen) => {
        seen = input;
        return EMPTY;
      },
    };
    middleware
      .run(
        {
          threadId: "t",
          runId: "r",
          messages: [{ id: "m", role: "user", content: "查一下线上报错" }],
          tools: [],
          context: [{ description: IM_GROUP_CONTEXT, value: "stale" }],
          state: {},
          forwardedProps: {},
        } as never,
        next as never,
      )
      .subscribe();
    const entries = seen?.context.filter(
      (entry) => entry.description === IM_GROUP_CONTEXT,
    );
    expect(entries).toHaveLength(1);
    expect(entries?.[0]?.value).toContain("everyone in it reads them");
  });

  test("keeps its mark through the signed run assertion and a saved question", () => {
    const key = "a".repeat(44);
    const run = { botId: "bot", actorId: "person", runId: "run-1" };
    expect(
      readRunAssertion(
        mintRunAssertion({ ...run, initiator: IM_GROUP_INITIATOR }, key),
        key,
      )?.initiator,
    ).toEqual(IM_GROUP_INITIATOR);
    expect(
      readRunAssertion(
        mintRunAssertion({ ...run, initiator: { kind: "person" } }, key),
        key,
      )?.initiator,
    ).toEqual({ kind: "person" });
    const handed: AuditInitiator = {
      kind: "handoff",
      id: "h1",
      origin: IM_GROUP_INITIATOR,
    };
    expect(
      readRunAssertion(
        mintRunAssertion({ ...run, initiator: handed }, key),
        key,
      )?.initiator,
    ).toEqual(handed);
    // Also through a colleague it was handed to: their question's answer comes back to the group.
    for (const asked of [IM_GROUP_INITIATOR, handed]) {
      const saved: AuditInitiator | undefined =
        personQuestionSchema.shape.initiator.parse(asked);
      expect(saved).toEqual(asked);
    }
  });

  test("a group thread's own conversation is never given memory, whoever runs a turn there", async () => {
    const isImThread = async (threadId: string) => threadId === "group-thread";
    const load = withoutMemoryInImThread(
      async (_bot, _query, threadId) => `memory for ${threadId}`,
      isImThread,
    );
    expect(await load("bot", "q", "group-thread")).toBe("");
    expect(await load("bot", "q", "own-thread")).toBe("memory for own-thread");

    // A person's own turn there (the browser) keeps the memory tools listed, and each refuses there.
    const calls: string[] = [];
    const memoryTool: GrantedTool = {
      ...tool("memory/recall_personal_memory"),
      execute: async () => {
        calls.push("recall");
        return "remembered";
      },
    };
    const tools = await withoutMemoryInImGroup(
      { kind: "person" },
      async () => [memoryTool],
      isImThread,
    )("bot");
    const continuation = (threadId: string) => ({
      runId: "run",
      threadId,
      toolCallId: "call",
      toolName: "recall_personal_memory",
      args: {},
      messages: [],
      state: {},
      context: [],
      forwardedProps: undefined,
    });
    expect(
      await withApprovalContext(continuation("group-thread"), () =>
        tools[0]?.execute({}),
      ),
    ).toStartWith("Refused.");
    expect(
      await withApprovalContext(continuation("own-thread"), () =>
        tools[0]?.execute({}),
      ),
    ).toBe("remembered");
    expect(calls).toEqual(["recall"]);
  });

  test("is built without the person's memory, 分身 sources or current project", async () => {
    const loaded: string[] = [];
    const resolver = createActorAgentResolver({
      loadAgents: async () => [
        { id: "bot", name: "Bot", type: "built_in", systemPrompt: "Work." },
      ],
      model: { provider: "openai", defaultModel: "unused" },
      resolveModelApiKey: async () => "synthetic-key",
      loadPersonalMemoryForActor: (id) => {
        loaded.push(`memory:${id}`);
        return async () => "";
      },
      loadAvatarSourcesForActor: (id) => {
        loaded.push(`avatar:${id}`);
        return async () => [];
      },
      loadCurrentProjectForActor: (id) => {
        loaded.push(`project:${id}`);
        return async () => null;
      },
    });
    const actor = { id: "u1", role: "user" as const };
    await resolver.resolveAgentForActor(actor, "bot", {
      initiator: IM_GROUP_INITIATOR,
    });
    expect(loaded).toEqual([]);
    // Any run in a group thread's own conversation (a follow-up, an approval carried on) neither.
    await resolver.resolveAgentForActor(actor, "bot", {
      initiator: { kind: "routine", id: "follow-up:1" },
      imThread: true,
    });
    expect(loaded).toEqual([]);
    await resolver.resolveAgentForActor(actor, "bot", {
      initiator: { kind: "person" },
    });
    expect(loaded).toEqual(["memory:u1", "avatar:u1", "project:u1"]);
  });

  test("leaves out only XiongBao's own memory tools, by ref", async () => {
    const load = withoutMemoryTools(async () => [
      tool("memory/recall_personal_memory"),
      tool("linear/list_issues"),
    ]);
    expect((await load("bot")).map((item) => item.ref)).toEqual([
      "linear/list_issues",
    ]);
  });
});
