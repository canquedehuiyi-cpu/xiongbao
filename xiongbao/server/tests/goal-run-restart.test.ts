import { describe, expect, test } from "bun:test";
import { withApprovalContext } from "@xiongbao/toolkit/continuation";
import type { AuditInitiator } from "../src/audit";
import { callGoalTool, useGoalTools } from "../src/responsibilities/chat-tools";
import { responsibilityTools } from "../src/responsibilities/tools";
import type {
  Responsibility,
  ResponsibilityStore,
} from "../src/responsibilities/types";

/**
 * A goal's run may not keep its goal going on its own (借鉴 agent-autoloop 的跳数熔断与「暂停只认本人」):
 * it starts no goal's run, its own or another's, and only the person resumes a paused goal.
 */

function fixture(status: Responsibility["status"] = "active") {
  const ingested: unknown[] = [];
  const transitions: string[] = [];
  const goal = {
    id: "goal-1",
    agentId: "bot",
    ownerUserId: "person",
    title: "Triage",
    status,
  } as Responsibility;
  const store = {
    get: async () => goal,
    repeats: async () => null,
    transition: async (_owner: string, _id: string, next: string) => {
      transitions.push(next);
      return { ...goal, status: next };
    },
  } as unknown as ResponsibilityStore;
  const engine = {
    ingest: async (event: unknown) => {
      ingested.push(event);
      return { eventId: "e", duplicate: false, runIds: ["r"] };
    },
  };
  return { store, engine, ingested, transitions };
}

const call = (tools: ReturnType<typeof responsibilityTools>, name: string) =>
  tools.find((tool) => tool.name === name)?.execute({ id: "goal-1" });

describe("a goal's own run", () => {
  test("starts no goal's run, its own or another's", async () => {
    const { store, engine, ingested } = fixture();
    const base = {
      store,
      engine,
      ownerUserId: "person",
      agentId: "bot",
      channelId: "channel",
    };
    for (const inRun of [
      responsibilityTools({ ...base, responsibilityRunId: "run-1" }),
      // Nor the turn that carries on after the person answers the goal's question.
      responsibilityTools({ ...base, inGoalRun: true }),
    ])
      expect(await call(inRun, "run_goal")).toStartWith(
        "Refused. A goal's run can't start a goal's run",
      );
    expect(ingested).toEqual([]);
    // A conversation still runs one: that is a person asking.
    expect(await call(responsibilityTools(base), "run_goal")).not.toStartWith(
      "Refused.",
    );
    expect(ingested).toHaveLength(1);
  });

  test("may pause a goal but not resume one", async () => {
    const { store, engine, transitions } = fixture("paused");
    const run = responsibilityTools({
      store,
      engine,
      ownerUserId: "person",
      agentId: "bot",
      channelId: "channel",
      responsibilityRunId: "run-1",
    });
    expect(await call(run, "resume_goal")).toStartWith(
      "Refused. Only the person resumes a paused goal",
    );
    expect(transitions).toEqual([]);
    expect(await call(run, "pause_goal")).not.toStartWith("Refused.");
    expect(transitions).toEqual(["paused"]);
  });

  test("a paused goal asked to run says only the person resumes it", async () => {
    const { store, engine, ingested } = fixture("paused");
    const answer = await call(
      responsibilityTools({
        store,
        engine,
        ownerUserId: "person",
        agentId: "bot",
        channelId: "channel",
      }),
      "run_goal",
    );
    expect(answer).toStartWith('Refused. "Triage" is paused');
    expect(answer).toContain("Only the person resumes a paused goal");
    expect(ingested).toEqual([]);
  });
});

describe("in a conversation", () => {
  test("only a turn the person started may resume a goal; any turn may pause one", async () => {
    const { store, engine, transitions } = fixture("paused");
    useGoalTools({ store, engine, conversationFor: async () => "channel" });
    try {
      const ask = (name: string) =>
        callGoalTool({ ownerUserId: "person", agentId: "bot" }, name, {
          id: "goal-1",
        });
      const asIf = (name: string, initiator: AuditInitiator | undefined) =>
        withApprovalContext(
          {
            runId: "r",
            threadId: "t",
            toolCallId: "c",
            toolName: name,
            args: {},
            messages: [],
            state: {},
            context: [],
            forwardedProps: {},
            ...(initiator ? { initiator } : {}),
          },
          () => ask(name),
        );
      for (const steered of [
        // A routine's firing, and a follow-up, which runs as one.
        { kind: "routine", id: "morning" },
        { kind: "responsibility", id: "goal-2" },
        { kind: "handoff", id: "h" },
        { kind: "memory", id: "nightly" },
      ] satisfies AuditInitiator[])
        expect(await asIf("resume_goal", steered)).toStartWith(
          "Refused. Only the person resumes a paused goal",
        );
      // A call with no turn around it cannot say whose it is.
      expect(await ask("resume_goal")).toStartWith(
        "Refused. Only the person resumes",
      );
      expect(transitions).toEqual([]);
      expect(await asIf("resume_goal", { kind: "person" })).not.toStartWith(
        "Refused.",
      );
      // A turn that names no initiator is a person's, as everywhere.
      expect(await asIf("resume_goal", undefined)).not.toStartWith("Refused.");
      expect(transitions).toEqual(["active", "active"]);
      // Pausing only ever stops something, so a routine may still do it.
      expect(
        await asIf("pause_goal", { kind: "routine", id: "morning" }),
      ).not.toStartWith("Refused.");
      expect(transitions).toEqual(["active", "active", "paused"]);
    } finally {
      useGoalTools(null);
    }
  });

  test("a goal's run, or a Bot it handed work to, starts no goal's run", async () => {
    const { store, engine, ingested } = fixture();
    useGoalTools({ store, engine, conversationFor: async () => "channel" });
    try {
      const asIf = (initiator: AuditInitiator) =>
        withApprovalContext(
          {
            runId: "r",
            threadId: "t",
            toolCallId: "c",
            toolName: "run_goal",
            args: {},
            messages: [],
            state: {},
            context: [],
            forwardedProps: {},
            initiator,
          },
          () =>
            callGoalTool(
              { ownerUserId: "person", agentId: "bot" },
              "run_goal",
              { id: "goal-1" },
            ),
        );
      for (const fromAGoal of [
        { kind: "responsibility", id: "goal-2" },
        {
          kind: "handoff",
          id: "other-bot",
          origin: { kind: "responsibility", id: "goal-2" },
        },
      ] satisfies AuditInitiator[])
        expect(await asIf(fromAGoal)).toStartWith(
          "Refused. A goal's run can't start a goal's run",
        );
      expect(ingested).toEqual([]);
      // A hop a person started still may.
      expect(
        await asIf({
          kind: "handoff",
          id: "other-bot",
          origin: { kind: "person" },
        }),
      ).not.toStartWith("Refused.");
      expect(ingested).toHaveLength(1);
    } finally {
      useGoalTools(null);
    }
  });

  test("a routine's firing still runs an active goal", async () => {
    const { store, engine, ingested } = fixture();
    useGoalTools({ store, engine, conversationFor: async () => "channel" });
    try {
      const answer = await withApprovalContext(
        {
          runId: "r",
          threadId: "t",
          toolCallId: "c",
          toolName: "run_goal",
          args: {},
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
          initiator: { kind: "routine", id: "morning" },
        },
        () =>
          callGoalTool({ ownerUserId: "person", agentId: "bot" }, "run_goal", {
            id: "goal-1",
          }),
      );
      expect(answer).not.toStartWith("Refused.");
      expect(ingested).toHaveLength(1);
    } finally {
      useGoalTools(null);
    }
  });
});
