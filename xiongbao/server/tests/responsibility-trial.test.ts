import { describe, expect, test } from "bun:test";
import {
  buildResponsibilityTurn,
  readResponsibilityTurn,
} from "@xiongbao/shared/responsibility-turn";
import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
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
    expect(tools.map((tool) => tool.ref)).toEqual(["linear/list_issues"]);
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
    expect(recorded).toEqual([expect.objectContaining({ complete: false })]);
    // A live run keeps them all.
    expect(responsibilityTools(options).map((tool) => tool.name)).toContain(
      "update_goal",
    );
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
