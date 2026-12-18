import { describe, expect, test } from "bun:test";
import {
  buildResponsibilityTurn,
  readResponsibilityTurn,
} from "@xiongbao/shared/responsibility-turn";
import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import { withApprovalContext } from "@xiongbao/toolkit/continuation";
import { z } from "zod";
import {
  mintRunAssertion,
  readRunAssertion,
} from "../src/agents/callback-token";
import { personQuestionSchema } from "../src/approvals/questions";
import {
  computerGuidanceForRun,
  guardProactiveCallback,
  isProactiveInitiator,
  isReadOnlyInitiator,
  isTrialInitiator,
  restrictCoordinationForRun,
  restrictToolsForRun,
} from "../src/proactive/restriction";
import { createCheckInScope } from "../src/proactive/scope";
import { callGoalTool, useGoalTools } from "../src/responsibilities/chat-tools";
import { responsibilityTools } from "../src/responsibilities/tools";
import {
  parseResponsibilityInput,
  parseResponsibilityPatch,
  type Responsibility,
  type ResponsibilityStore,
} from "../src/responsibilities/types";

/**
 * A goal on trial (借鉴 DeepSeek super-agent 的观察模式): its runs are held to reading by the same
 * doors as a check-in, and list what they would have done.
 */
const TRIAL = { kind: "responsibility", id: "goal-1", trial: true } as const;
const LIVE = { kind: "responsibility", id: "goal-1" } as const;

const scope = createCheckInScope({
  catalogue: {
    listServers: async () => [
      {
        id: "linear",
        title: "Linear",
        ownCredential: true,
        tools: [
          { ref: "linear/list_issues", labelledRead: true },
          { ref: "linear/create_issue", labelledRead: false },
        ],
      },
    ],
  },
  ownConnections: async () => new Set(["linear"]),
});

function granted(ref: string, calls: string[]): GrantedTool {
  return {
    name: `mcp__${ref.replace("/", "__")}`,
    ref,
    description: ref,
    parameters: z.object({}),
    execute: async () => {
      calls.push(ref);
      return `${ref} ran`;
    },
  };
}

describe("a goal on trial is held to reading", () => {
  test("only a trial goal's initiator is read-only, and it is not a check-in", () => {
    expect(isTrialInitiator(TRIAL)).toBe(true);
    expect(isReadOnlyInitiator(TRIAL)).toBe(true);
    // Not a check-in: no light model, no check-in ledger.
    expect(isProactiveInitiator(TRIAL)).toBe(false);
    for (const other of [
      LIVE,
      { kind: "person" } as const,
      { kind: "routine", id: "goal-1" } as const,
      undefined,
      null,
    ]) {
      expect(isTrialInitiator(other)).toBe(false);
      expect(isReadOnlyInitiator(other)).toBe(false);
    }
  });

  test("a trial run is offered only reads, refused writes in its own words, and no coordination or computer", async () => {
    const calls: string[] = [];
    const load = async () => [
      granted("linear/list_issues", calls),
      granted("linear/create_issue", calls),
    ];
    const tools = await restrictToolsForRun(
      TRIAL,
      "person",
      load,
      scope,
    )("bot");
    // Offered its writes too, so it can name what it would have used, but none of them runs.
    expect(tools.map((tool) => tool.ref)).toEqual([
      "linear/list_issues",
      "linear/create_issue",
    ]);
    const write = await tools[1]?.execute({ title: "Bug" });
    expect(write).toStartWith("Refused.");
    expect(write).toContain("on trial");
    expect(await tools[0]?.execute({})).toBe("linear/list_issues ran");
    expect(calls).toEqual(["linear/list_issues"]);
    calls.length = 0;
    // XiongBao's own reads (skills, attachments, a web search) run on trial, as a real run would use
    // them. Fetching a page does not: a URL the event names could carry out what the run read. A
    // check-in has none of them.
    const own = (name: string): GrantedTool => ({
      ...granted(`bot/${name}`, calls),
      name,
    });
    const withOwn = async () => [
      own("read_skill"),
      own("web_search"),
      own("web_fetch"),
    ];
    const onTrial = await restrictToolsForRun(
      TRIAL,
      "person",
      withOwn,
      scope,
    )("bot");
    expect(await onTrial[0]?.execute({})).toBe("bot/read_skill ran");
    expect(await onTrial[1]?.execute({})).toBe("bot/web_search ran");
    expect(await onTrial[2]?.execute({})).toStartWith("Refused.");
    expect(
      await restrictToolsForRun(
        { kind: "routine", id: "proactive:r" },
        "person",
        withOwn,
        scope,
      )("bot"),
    ).toEqual([]);
    calls.length = 0;
    // A live goal keeps everything, as before.
    expect(restrictToolsForRun(LIVE, "person", load, scope)).toBe(load);

    const coordination = async () => ["message_bot"];
    expect(await restrictCoordinationForRun(TRIAL, coordination)()).toEqual([]);
    expect(await restrictCoordinationForRun(LIVE, coordination)()).toEqual([
      "message_bot",
    ]);
    expect(computerGuidanceForRun(TRIAL, "guidance")).toBeUndefined();
    expect(computerGuidanceForRun(LIVE, "guidance")).toBe("guidance");

    const refusal = await guardProactiveCallback(
      {
        name: "linear/create_issue",
        botId: "bot",
        actorId: "person",
        run: { initiator: TRIAL },
      },
      scope,
    );
    expect(refusal?.text).toStartWith("Refused.");
    expect(refusal?.text).toContain("on trial");
    expect(
      await guardProactiveCallback(
        {
          name: "linear/list_issues",
          botId: "bot",
          actorId: "person",
          run: { initiator: TRIAL },
        },
        scope,
      ),
    ).toBeNull();
    expect(calls).toEqual([]);
  });

  test("the mark survives the signed run assertion and a saved question", () => {
    const key = "a".repeat(44);
    const run = { botId: "bot", actorId: "person", runId: "run-1" };
    expect(
      readRunAssertion(mintRunAssertion({ ...run, initiator: TRIAL }, key), key)
        ?.initiator,
    ).toEqual(TRIAL);
    expect(
      readRunAssertion(mintRunAssertion({ ...run, initiator: LIVE }, key), key)
        ?.initiator,
    ).toEqual(LIVE);
    const parsed = personQuestionSchema.shape.initiator.parse(TRIAL);
    expect(parsed).toEqual(TRIAL);
  });
});

describe("a goal's trial setting", () => {
  test("a new goal starts on trial, and the person can turn it off", () => {
    const fields = {
      agentId: "bot",
      channelId: "channel",
      title: "Triage",
      instruction: "Label new issues",
      successCriteria: "Every new issue has a label",
    };
    expect(parseResponsibilityInput(fields).trial).toBe(true);
    expect(parseResponsibilityInput({ ...fields, trial: false }).trial).toBe(
      false,
    );
    expect(parseResponsibilityPatch({ trial: false })).toEqual({
      trial: false,
    });
  });

  test("a trial run keeps only the goal tools that read or record, and never completes the goal", async () => {
    const recorded: unknown[] = [];
    const goal = {
      id: "goal-1",
      agentId: "bot",
      ownerUserId: "person",
    } as Responsibility;
    const store = {
      get: async () => goal,
      repeats: async () => null,
      recordProgress: async (
        _owner: string,
        _id: string,
        input: { complete?: boolean },
      ) => {
        recorded.push(input);
        return goal;
      },
    } as unknown as ResponsibilityStore;
    const options = {
      store,
      engine: {
        ingest: async () => ({ eventId: "e", duplicate: false, runIds: [] }),
      },
      ownerUserId: "person",
      agentId: "bot",
      channelId: "channel",
      responsibilityRunId: "run-1",
    };
    const trial = responsibilityTools({ ...options, trial: true });
    expect(trial.map((tool) => tool.name).sort()).toEqual([
      "list_goals",
      "report_goal_progress",
    ]);
    const answer = await trial
      .find((tool) => tool.name === "report_goal_progress")
      ?.execute({
        id: "goal-1",
        summary: "Would label #12 bug",
        complete: true,
      });
    expect(answer).toContain("on trial");
    // What it would have done is not progress: the first real run would read it as done.
    expect(recorded).toEqual([]);
    // A live run keeps them all, but may not turn a goal on for real: that is the person's.
    const live = responsibilityTools(options);
    expect(live.map((tool) => tool.name)).toContain("update_goal");
    expect(
      await live
        .find((tool) => tool.name === "update_goal")
        ?.execute({ id: "goal-1", patch: { trial: false } }),
    ).toStartWith("Refused. Only the person turns a goal on for real");
    expect(
      await live
        .find((tool) => tool.name === "create_goal")
        ?.execute({
          title: "Another",
          instruction: "Do it",
          successCriteria: "Done",
          trial: false,
        }),
    ).toStartWith("Refused. Only the person turns a goal on for real");
    // Nor may the turn that carries on after the person answers the goal's question.
    const answering = responsibilityTools({
      ...options,
      responsibilityRunId: undefined,
      inGoalRun: true,
    });
    expect(
      await answering
        .find((tool) => tool.name === "update_goal")
        ?.execute({ id: "goal-1", patch: { trial: false } }),
    ).toStartWith("Refused. Only the person turns a goal on for real");
  });

  test("in a conversation, only a turn the person started may take a goal off trial", async () => {
    const updated: unknown[] = [];
    const goal = { id: "goal-1", agentId: "bot" } as Responsibility;
    useGoalTools({
      store: {
        get: async () => goal,
        update: async (_owner: string, _id: string, patch: unknown) => {
          updated.push(patch);
          return goal;
        },
      } as unknown as ResponsibilityStore,
      engine: { ingest: async () => ({}) as never },
      conversationFor: async () => "channel",
    });
    try {
      const ask = () =>
        callGoalTool({ ownerUserId: "person", agentId: "bot" }, "update_goal", {
          id: "goal-1",
          patch: { trial: false },
        });
      const asIf = (initiator: Parameters<typeof isTrialInitiator>[0]) =>
        withApprovalContext(
          {
            runId: "r",
            threadId: "t",
            toolCallId: "c",
            toolName: "update_goal",
            args: {},
            messages: [],
            state: {},
            context: [],
            forwardedProps: {},
            ...(initiator ? { initiator } : {}),
          },
          ask,
        );
      for (const steered of [
        { kind: "routine", id: "morning" } as const,
        LIVE,
        { kind: "handoff", id: "h" } as const,
      ])
        expect(await asIf(steered)).toStartWith("Refused. Only the person");
      // A call with no turn around it cannot say whose it is.
      expect(await ask()).toStartWith("Refused. Only the person");
      expect(updated).toEqual([]);
      expect(await asIf({ kind: "person" })).not.toStartWith("Refused.");
      // A turn that names no initiator is a person's, as everywhere.
      expect(await asIf(undefined)).not.toStartWith("Refused.");
      expect(updated).toEqual([{ trial: false }, { trial: false }]);
    } finally {
      useGoalTools(null);
    }
  });

  test("a trial turn tells the model to list what it would have done, and still reads back as the goal's turn", () => {
    const parts = {
      instruction: "Label new issues",
      successCriteria: "Every new issue has a label",
      progress: "",
      trigger: { source: "github", type: "issues.opened" },
      eventData: "{}",
      responsibilityId: "goal-1",
    };
    const trial = buildResponsibilityTurn({ ...parts, trial: true });
    expect(trial).toContain("This goal is on trial.");
    expect(trial).toContain("What I would have done");
    expect(buildResponsibilityTurn(parts)).not.toContain("on trial");
    expect(readResponsibilityTurn(trial)).toEqual({
      instruction: "Label new issues",
      trigger: "github/issues.opened",
      responsibilityId: "goal-1",
    });
  });
});
