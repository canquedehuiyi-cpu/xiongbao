/**
 * A Bot's goal tools in a conversation, served by the builtin Routines transport beside the routine
 * and trigger tools (`plugins/builtin-routines.ts`), so every Bot holds them as it holds Routines and
 * the write tools are classified as writes there.
 *
 * FOUND ON WINDOWS: asked in a conversation for a goal, the Personal Assistant said it had no goals
 * tool and set up a routine instead. A goal's tools were only ever handed to a goal's own run
 * (`tools.ts`), while the trigger tools a conversation does hold asked for a goal's id "from
 * list_goals", a tool no conversation had. A goal made from New goal on the Bot's page worked; one
 * asked for in words could not be made at all.
 *
 * Owner and Bot come from the signed run's connection, never from arguments, as for routines and
 * triggers, and each call runs through the same tool a goal's own run holds, so a goal made here is
 * held to the same rules. Not `report_goal_progress`: progress is recorded by the run working on a
 * goal, against that run.
 */
import { currentApprovalContext } from "@xiongbao/toolkit/continuation";
import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import type { AuditInitiator } from "../audit";
import type { ResponsibilityEngine } from "./engine";
import {
  A_RUN_STARTS_NO_RUN,
  ONLY_THE_PERSON_RESUMES,
  ONLY_THE_PERSON_TURNS_ON,
  responsibilityTools,
} from "./tools";
import { type ResponsibilityStore, responsibilitySources } from "./types";

type McpToolShape = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type GoalToolDeps = {
  store: ResponsibilityStore;
  engine: Pick<ResponsibilityEngine, "ingest">;
  /**
   * The conversation a new goal reports into: the one named, when the owner and this Bot share it;
   * else the one the request was made in; else the only one they share. Refuses with the choices
   * when that is not one conversation (`RoutineStore.conversationFor`, the rule a routine follows).
   */
  conversationFor(
    ownerUserId: string,
    agentId: string,
    wanted: { channelId?: string; threadId?: string },
  ): Promise<string>;
  /**
   * Record that a routine runs this goal, when the routine's firing ran it and it records none yet
   * (`RoutineStore.linkGoal`). Absent, nothing is recorded.
   */
  linkRoutine?(
    ownerUserId: string,
    agentId: string,
    routineId: string,
    goalId: string,
  ): Promise<boolean>;
};

let installed: GoalToolDeps | null = null;
/** Called once by the server assembly, like `useTriggerTools`. */
export function useGoalTools(deps: GoalToolDeps | null) {
  installed = deps;
}

/*
 * Written out rather than generated from the goal store's schemas, as the routine and trigger
 * schemas are, so a field the model leaves blank is not refused before it arrives. FOUND LIVE: a
 * model sent `channelId: ""` for "this conversation" three times, and each was refused by the run
 * for a minimum length before the tool was reached. A blank is dropped below, and what is left is
 * checked by the goal store's own schemas.
 */
const goalFields = {
  title: { type: "string", description: "A short name for the goal." },
  instruction: {
    type: "string",
    description: "What to do each time the goal runs, in the imperative.",
  },
  successCriteria: {
    type: "string",
    description: "When the goal is met, in terms that can be checked.",
  },
  subscriptions: {
    type: "array",
    description:
      "Events that wake the goal, such as GitHub's `issues.opened`. Usually empty.",
    items: {
      type: "object",
      properties: {
        source: { type: "string", enum: [...responsibilitySources] },
        eventType: { type: "string" },
      },
      required: ["source", "eventType"],
    },
  },
  recurring: {
    type: "boolean",
    description:
      "True when the person wants it done again and again, such as every morning or each time something happens. Its runs never complete it.",
  },
  trial: {
    type: "boolean",
    description:
      "On trial, its runs only read and end with what they would have done, so the person can check before it acts. A new goal starts on trial; set false only when the person says to skip the trial or to turn the goal on for real.",
  },
} as const;
const goalId = {
  type: "object",
  properties: {
    id: { type: "string", description: "The goal's id, from list_goals." },
  },
  required: ["id"],
};

/** The tools as listed, in the words a conversation needs: what a goal is, beside a routine. */
export const GOAL_TOOLS: readonly McpToolShape[] = Object.freeze([
  {
    name: "create_goal",
    description: [
      "Set up a goal for the person you are talking to: lasting work toward an outcome they name, which",
      "you carry on with over time and report on in a conversation. Use it whenever they ask for a goal.",
      "",
      "A goal has no schedule of its own. It runs when somebody asks (Run now on its card on the Bot's",
      "Goals page, or `run_goal`) and when an event wakes it: a trigger you add with `create_trigger`, or",
      "one of its `subscriptions`. Work done at set times is a routine (`create_routine`); a goal and a",
      "routine can work together. Say which it is when you tell the person what you set up.",
      "",
      "Give a short `title`, the `instruction` for one run, and `successCriteria` that say when it is",
      "met. Leave `subscriptions` empty unless the person names an event.",
      "",
      "Set `recurring` when the person wants it done again and again: every morning, each time something",
      "happens. A goal that repeats, because it is `recurring`, a routine runs it or an event wakes it, is",
      "never completed by one of its runs. Each run reports its result, and only the person ends it.",
      "",
      "A new goal starts on trial: its runs read but change nothing, and each lists what it would have",
      "done. Tell the person, and that once the lists look right they can turn it on for real (on its",
      "card, or by asking you: `update_goal` with `trial` false). Set `trial` false when creating only if",
      "they ask to skip the trial.",
      "",
      "Its runs post into this conversation. Leave `channelId` out, or empty, for this conversation, and",
      "pass one only when the person asks for a different conversation you share. It takes no owner and",
      "no Bot: the goal is the person's, and you carry it out.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        ...goalFields,
        channelId: {
          type: "string",
          description:
            "The id of another conversation its runs post into. Empty, or left out, is this conversation.",
        },
      },
      required: ["title", "instruction", "successCriteria"],
    },
  },
  {
    name: "list_goals",
    description: [
      "List the person's goals that you carry out: each one's id, title, status, whether it is recurring or on trial,",
      "progress, last result and conversation. Take the id from here before changing, running, pausing,",
      "resuming or completing one, or adding a trigger to it.",
    ].join("\n"),
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "update_goal",
    description:
      "Change one of the person's goals that you carry out: its title, instruction, success criteria, event subscriptions, whether it is recurring, or whether it is on trial (`trial` false turns it on for real; do that only when the person asks). Give the id from `list_goals` and, in `patch`, only what changes; an empty field is left as it is.",
    inputSchema: {
      type: "object",
      properties: {
        id: goalId.properties.id,
        patch: { type: "object", properties: goalFields },
      },
      required: ["id", "patch"],
    },
  },
  {
    name: "run_goal",
    description:
      "Start one of the person's active goals now. It runs on its own, without the person's browser, and posts what it did into the goal's conversation. A completed or paused goal doesn't run, and you are told so.",
    inputSchema: goalId,
  },
  {
    name: "pause_goal",
    description:
      "Pause one of the person's goals. It does not run, when asked or on an event, until it is resumed.",
    inputSchema: goalId,
  },
  {
    name: "resume_goal",
    description:
      "Resume one of the person's paused goals, when the person asks you to. A turn the person did not start (a routine, a follow-up, another Bot) can't resume one.",
    inputSchema: goalId,
  },
  {
    name: "complete_goal",
    description:
      "End one of the person's goals for good, when the person says it is done, or when a one-off goal's success criteria are met. A goal that repeats (recurring, run by a routine or woken by an event) ends only when the person asks: one good run doesn't finish it. A completed goal can't be resumed.",
    inputSchema: goalId,
  },
]);

export const GOAL_WRITE_TOOLS = [
  "create_goal",
  "update_goal",
  "run_goal",
  "pause_goal",
  "resume_goal",
  "complete_goal",
] as const;

export const isGoalTool = (name: string) =>
  GOAL_TOOLS.some((tool) => tool.name === name);

/** The key of XiongBao's own Routines app, which serves these (`ALWAYS_ON_APP`). */
const ROUTINES_APP = "routines";

/**
 * A Bot's tools for a run, less the Routines app's goal tools when the run is a goal's own.
 *
 * A goal's run is handed the goal's own tools (`tools.ts`: `create_goal` and the rest, bound to that
 * goal's conversation, and `report_goal_progress` for its run), and every Bot also holds these copies
 * through Routines. Both reached the model, so it saw `create_goal` beside
 * `mcp__routines__create_goal`: two tools for each job, under two names and two descriptions. The
 * run keeps its own, which are the ones its turn names, and these leave it. Every other run, a
 * conversation above all, keeps them: they are the only goal tools it has.
 */
export function withoutGoalCopiesInGoalRun(
  initiator: AuditInitiator | undefined,
  load: (botId: string) => Promise<GrantedTool[]>,
): (botId: string) => Promise<GrantedTool[]> {
  if (initiator?.kind !== "responsibility") return load;
  return async (botId) =>
    (await load(botId)).filter((tool) => {
      const [app, name] = tool.ref.split("/");
      return !(app === ROUTINES_APP && name !== undefined && isGoalTool(name));
    });
}

/** The fields that were given. A blank string is not a value, as for a routine's arguments. */
function given(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([, field]) => !(typeof field === "string" && field.trim() === ""),
    ),
  );
}

/** A goal tool's answer for the model; a refusal starts "Refused.", as a goal's own run is told. */
export async function callGoalTool(
  connection: { ownerUserId: string; agentId: string; threadId?: string },
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const deps = installed;
  if (!deps) return "Refused. Goals are not available in this deployment.";
  const { ownerUserId, agentId } = connection;
  let input = given(args);
  if (name === "update_goal" && "patch" in input)
    input = { ...input, patch: given(input.patch) };
  /*
   * Making a goal work for real, or taking one off trial, is the person's: refused in a turn that
   * someone else started (a routine, a goal's run, another Bot), which could be steered into it by
   * what it read. Only a call made inside a turn may do it, and only one that turn's initiator says
   * is a person's (none named is a person's, as everywhere: `readInitiator`). A call with no turn
   * around it at all cannot say whose it is, so it is refused too; the person still has the card.
   */
  const context = currentApprovalContext();
  const initiator = context?.initiator;
  const notThePersons =
    !context || (initiator !== undefined && initiator.kind !== "person");
  const forReal =
    name === "create_goal"
      ? input.trial === false
      : name === "update_goal" &&
        (input.patch as { trial?: unknown } | undefined)?.trial === false;
  if (forReal && notThePersons) return `Refused. ${ONLY_THE_PERSON_TURNS_ON}`;
  /*
   * Resuming a paused goal is the person's on the same terms: pausing is how they stop it running,
   * and a routine's firing, a follow-up or another Bot could otherwise start it again on words the
   * person never wrote. Pausing stays open to every turn; it only ever stops something.
   */
  if (name === "resume_goal" && notThePersons)
    return `Refused. ${ONLY_THE_PERSON_RESUMES}`;
  /*
   * A goal's run starts no goal's run here either. Its own turn is not offered these copies
   * (`withoutGoalCopiesInGoalRun`), but a Bot it handed work to is, and that Bot's goal could hand
   * back: goal A's run asks Bot B, B runs its goal, that run asks A, A runs goal A. The hop carries
   * the goal as its origin (`handoffInitiator`), so it is refused by that.
   */
  const fromAGoal =
    initiator?.kind === "responsibility" ||
    (initiator?.kind === "handoff" &&
      initiator.origin?.kind === "responsibility");
  if (name === "run_goal" && fromAGoal)
    return `Refused. ${A_RUN_STARTS_NO_RUN}`;
  let channelId = "";
  if (name === "create_goal") {
    const { channelId: wanted, ...rest } = input;
    channelId = await deps.conversationFor(ownerUserId, agentId, {
      ...(typeof wanted === "string" ? { channelId: wanted.trim() } : {}),
      ...(connection.threadId ? { threadId: connection.threadId } : {}),
    });
    input = rest;
  }
  const tool = responsibilityTools({
    store: deps.store,
    engine: deps.engine,
    ownerUserId,
    agentId,
    channelId,
  }).find((candidate) => candidate.name === name);
  if (!tool || name === "report_goal_progress")
    return `Refused. ${name} is not a goal tool here.`;
  const answer = String(await tool.execute(input));
  /*
   * A routine's firing that runs a goal is that goal's routine. One made before routines recorded
   * their goal, or made without `goalId`, is linked here the first time it runs one.
   */
  if (
    name === "run_goal" &&
    !answer.startsWith("Refused.") &&
    initiator?.kind === "routine" &&
    initiator.id &&
    typeof input.id === "string"
  )
    await deps.linkRoutine?.(ownerUserId, agentId, initiator.id, input.id);
  if (name !== "create_goal" || answer.startsWith("Refused.")) return answer;
  const trial = (() => {
    try {
      return (JSON.parse(answer) as { trial?: unknown }).trial === true;
    } catch {
      return false;
    }
  })();
  return `That goal is set. It runs when asked, or when an event wakes it; it has no schedule of its own.${trial ? " It starts on trial: its runs only read and list what they would have done, until the person turns it on for real." : ""}\n${answer}`;
}
