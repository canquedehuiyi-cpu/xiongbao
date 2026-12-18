import { describe, expect, test } from "bun:test";
import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import { z } from "zod";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import {
  mintRunAssertion,
  readRunAssertion,
} from "../src/agents/callback-token";
import { personQuestionSchema } from "../src/approvals/questions";
import type { AuditInitiator } from "../src/audit";
import {
  framedForImGroup,
  IM_GROUP_INITIATOR,
  isImGroupInitiator,
  withoutMemoryInImGroup,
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

  test("is told the group reads the reply, before what the person wrote", () => {
    const framed = framedForImGroup("查一下线上报错");
    expect(framed.endsWith("\n\n查一下线上报错")).toBe(true);
    expect(framed).toContain("everyone in it reads it");
    expect(framed).toContain("privately");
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
    expect(
      personQuestionSchema.shape.initiator.parse(IM_GROUP_INITIATOR),
    ).toEqual(IM_GROUP_INITIATOR);
  });

  test("is built without the person's memory or 分身 sources", async () => {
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
    });
    const actor = { id: "u1", role: "user" as const };
    await resolver.resolveAgentForActor(actor, "bot", {
      initiator: IM_GROUP_INITIATOR,
    });
    expect(loaded).toEqual([]);
    await resolver.resolveAgentForActor(actor, "bot", {
      initiator: { kind: "person" },
    });
    expect(loaded).toEqual(["memory:u1", "avatar:u1"]);
  });
});
