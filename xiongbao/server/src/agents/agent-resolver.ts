import type { AbstractAgent } from "@ag-ui/client";
import type { ComputerGuidance } from "@xiongbao/shared/bot-prompt";
import { toolsForSubagent } from "../../../shared/subagent";
import type { AuditInitiator } from "../audit";
import type { AgentFetch, StallGuard } from "../channels/stall-guard";
import {
  type HandoffForRun,
  type HoldsTools,
  type LoadAgentsForActor,
  type LoadAttachment,
  type LoadAvatarSources,
  type LoadCurrentProject,
  type LoadInstructions,
  type LoadToolsForBot,
  type MarkAttachmentsSent,
  onXiongBaoRunner,
  type PickedModel,
  type RecordToolLimitRefusal,
  type RuntimeModel,
  resolveRuntimeAgents,
  type SignRun,
  type ToolSelection,
} from "../copilot";
import {
  ImGroupContextMiddleware,
  isImGroupInitiator,
  withoutMemoryTools,
} from "../delivery/im-group";
import type { LoadPersonalMemory } from "../memory/tools";
import type { AgentModelResolver } from "../models/runtime-resolver";
import { NameContextMiddleware } from "../people/name-context";
import { isPhoneTaskInitiator } from "../phone-tasks/turn-scope";
import {
  isProactiveInitiator,
  isReadOnlyInitiator,
} from "../proactive/initiator";
import { computerGuidanceForRun } from "../proactive/restriction";
import type { RunCompaction } from "../threads/compaction";
import type { RecordContextBreakdown } from "../threads/context-usage";
import type { AgentActor } from "./profile-types";

export type AgentResolutionContext = {
  initiator?: AuditInitiator;
  depth?: number;
  /**
   * A subagent's run (agents/subagent.ts): the same Bot with no coordination at all, so it can
   * neither start a subagent of its own nor reach past itself to another Bot or a person.
   */
  subagent?: boolean;
  /**
   * Which runs on the Bots built may hold their tools. Absent means every run does. Set only for the
   * runtime's own map, which it also runs for itself (`isAskedRun` in copilot.ts).
   */
  holdsTools?: HoldsTools;
  /**
   * Only these of the Bot's tools, by name (a project wiki round, `project-wiki/turn-scope.ts`). Like a
   * subagent, it has no coordination either: no other Bot, no person, no subagent of its own.
   */
  toolAllowList?: ReadonlySet<string>;
  /**
   * The run is in a chat app group thread's own conversation (`delivery/im-group.ts`), whoever started
   * it: a follow-up the Bot scheduled, an approval carried on, a turn added in the browser. What it
   * writes there is the history the group's next reply is written from, so it is built as a turn asked
   * in the group is, without the person's private context. Set by the caller that knows the thread.
   */
  imThread?: boolean;
};

export class CoworkerUnavailableError extends Error {}

export type ActorAgentResolver = {
  resolveAgentsForActor(
    actor: AgentActor,
    context?: AgentResolutionContext,
  ): Promise<Record<string, AbstractAgent>>;
  resolveAgentForActor(
    actor: AgentActor,
    agentId: string,
    context?: AgentResolutionContext,
  ): Promise<AbstractAgent>;
};

export type ActorAgentResolverDependencies = {
  loadNameForActor?: (actorId: string) => Promise<string | null>;
  loadAgents: LoadAgentsForActor;
  model: RuntimeModel;
  resolveModelApiKey: () => Promise<string | null>;
  stallGuard?: StallGuard;
  loadToolsForActor?: (
    actorId: string,
    initiator?: AuditInitiator,
  ) => LoadToolsForBot;
  // M3: `loadAppsForActor` is not taken: This product's plugins directory has no `BotApp`
  // yet, so `copilot.ts` builds no Bot with its apps. See the note on its plugins imports.
  signRunForActor?: (
    actorId: string,
    initiator?: AuditInitiator,
    depth?: number,
  ) => SignRun;
  computerGuidance?: ComputerGuidance;
  loadVendors?: () => Promise<readonly string[]>;
  selectionForActor?: (actorId: string) => ToolSelection;
  agentFetch?: AgentFetch;
  /**
   * What a Bot may reach past itself for, resolved for whoever is asking.
   *
   * Per actor for the same reason the tools are: which Bots may be reached is decided against the
   * roster that person can see, so a Bot must never be able to address one they cannot.
   */
  handoffForActor?: (
    actorId: string,
    initiator?: AuditInitiator,
    depth?: number,
  ) => HandoffForRun;
  loadInstructionsForActor?: (actorId: string) => LoadInstructions;
  loadAttachmentForActor?: (actorId: string) => LoadAttachment;
  markAttachmentsSentForActor?: (actorId: string) => MarkAttachmentsSent;
  loadPersonalMemoryForActor?: (actorId: string) => LoadPersonalMemory;
  /**
   * The model a person picked for the conversation a run answers in. Absent, the deployment's. Given
   * what started the run, so a run nobody is watching can think harder (`runModeOf`).
   */
  pickedModelForActor?: (
    actorId: string,
    initiator?: AuditInitiator,
  ) => PickedModel;
  /** Writes the row for a run refused for sending more tools than its model accepts. */
  recordToolLimitRefusalForActor?: (
    actorId: string,
    initiator?: AuditInitiator,
  ) => RecordToolLimitRefusal;
  /**
   * Which model a built-in coworker was bound to in this tenant's model library. Not per actor: the
   * binding is the coworker's, and the request's row-level-security frame decides whose library the
   * read goes through.
   */
  resolveAgentModel?: AgentModelResolver;
  /** The information sources of the asker's 分身 (story F1), per actor. */
  loadAvatarSourcesForActor?: (actorId: string) => LoadAvatarSources;
  /** Each Bot's current project (story RES2), per actor. */
  loadCurrentProjectForActor?: (actorId: string) => LoadCurrentProject;
  /** 每次内置运行开始时记上下文分类比例，记在发起的人名下（对话侧栏）。 */
  recordContextBreakdownForActor?: (actorId: string) => RecordContextBreakdown;
  /** 压缩会话：内置员工每一轮开始前按需自动压缩、换上摘要，记录在发起的人名下。 */
  compactionForActor?: (actorId: string) => RunCompaction;
};

/**
 * Resolves the coworkers available to one XiongBao actor.
 *
 * Every surface enters through this boundary so it shares the same visibility, grants, assertions,
 * skill selection, and endpoint dial policy for a person.
 */
export function createActorAgentResolver(
  deps: ActorAgentResolverDependencies,
): ActorAgentResolver {
  const resolveRegisteredAgents = (
    actor: AgentActor,
    registered: Awaited<ReturnType<LoadAgentsForActor>>,
    /**
     * Build only this Bot, when the caller already knows which one it wants.
     *
     * The roster is still read in full, so a Bot this person cannot see is still absent. The others
     * are simply neither built nor asked what they hold, which is a query per Bot a headless turn
     * or a Slack thread has no use for.
     */
    onlyAgentId?: string,
    context?: AgentResolutionContext,
  ) => {
    /*
     * A CHECK-IN RUNS EVERY BOT ON XIONGBAO'S OWN RUNNER, and offers it everything it may read.
     *
     * A Bot on another framework is built as XiongBao would build it (`onXiongBaoRunner`), so its own
     * endpoint, and any tool that endpoint holds out of XiongBao's sight, is never called while nobody
     * is watching. And its tools are not narrowed by skill: narrowing picks tools from the latest
     * message, which for a check-in is XiongBao's own instruction, and its reads are already only what
     * the person connected (`proactive/scope.ts`), so a narrowing could only drop an app.
     */
    const checkIn = isProactiveInitiator(context?.initiator);
    /*
     * A goal on trial is held to reading as a check-in is, so it too never calls a Bot's own
     * endpoint, whose tools XiongBao cannot hold to reading. It is still offered its writes, each
     * refused (`restrictToolsForRun`), and narrowed by skill as the goal's real runs are, so what it
     * lists is what a real run would have reached for.
     */
    const readOnly = isReadOnlyInitiator(context?.initiator);
    /*
     * Asked in a chat app's group, or run in a group thread's own conversation, whose history the
     * group's replies are written from: no private memory in its context, no 分身 information sources
     * and no current project (`delivery/im-group.ts`), no memory tools, and told that the group reads
     * what it writes. A run asked in the group has its memory tools left out where its tools are
     * loaded (by its initiator); any other run in such a conversation has them left out here.
     */
    const askedInGroup = isImGroupInitiator(context?.initiator);
    const inGroup = askedInGroup || context?.imThread === true;
    /*
     * 熊宝手机端派来的一轮：要求里可能夹着别人的聊天内容，所以不带主人的记忆、分身信息来源和当前项目
     * （`phone-tasks/turn-scope.ts`）。工具已经由允许名单收成空的。
     */
    const impersonal = inGroup || isPhoneTaskInitiator(context?.initiator);
    const runnable = readOnly ? registered.map(onXiongBaoRunner) : registered;
    const loaded = deps.loadToolsForActor?.(actor.id, context?.initiator);
    const granted =
      loaded && inGroup && !askedInGroup ? withoutMemoryTools(loaded) : loaded;
    const allowed = context?.toolAllowList;
    /** No coordination: a subagent's run, and a run held to an allow-list. */
    const alone = context?.subagent || allowed !== undefined;
    return resolveRuntimeAgents(
      () => Promise.resolve(runnable),
      deps.model,
      deps.resolveModelApiKey,
      deps.stallGuard,
      /*
       * A subagent is the same Bot for one part of an answer, so it is offered what it works with and not
       * what belongs to the conversation (`SUBAGENT_WITHOUT_TOOLS`): every step it takes resends the
       * definitions, and the prompt's delivery rules go with the tools they are about. A run held to an
       * allow-list is offered only the Bot's tools named on it.
       */
      granted && alone
        ? async (botId) => {
            const held = await granted(botId);
            const kept = context?.subagent ? toolsForSubagent(held) : held;
            return allowed
              ? kept.filter((tool) => allowed.has(tool.name))
              : kept;
          }
        : granted,
      deps.signRunForActor?.(actor.id, context?.initiator, context?.depth),
      // A check-in has no computer, so it is not told it has one, nor how to search with its browser.
      isPhoneTaskInitiator(context?.initiator)
        ? undefined
        : computerGuidanceForRun(context?.initiator, deps.computerGuidance),
      deps.loadVendors,
      checkIn ? undefined : deps.selectionForActor?.(actor.id),
      deps.agentFetch,
      alone
        ? undefined
        : deps.handoffForActor?.(actor.id, context?.initiator, context?.depth),
      onlyAgentId,
      deps.loadInstructionsForActor?.(actor.id),
      context?.initiator,
      deps.loadAttachmentForActor?.(actor.id),
      deps.markAttachmentsSentForActor?.(actor.id),
      impersonal ? undefined : deps.loadPersonalMemoryForActor?.(actor.id),
      deps.recordToolLimitRefusalForActor?.(actor.id, context?.initiator),
      context?.holdsTools,
      deps.pickedModelForActor?.(actor.id, context?.initiator),
      deps.resolveAgentModel,
      impersonal ? undefined : deps.loadAvatarSourcesForActor?.(actor.id),
      impersonal ? undefined : deps.loadCurrentProjectForActor?.(actor.id),
      deps.recordContextBreakdownForActor?.(actor.id),
      // 子代理在自己的线程里跑一段，它的历史不压缩。
      context?.subagent ? undefined : deps.compactionForActor?.(actor.id),
    ).then((agents) => {
      if (inGroup) {
        for (const registeredAgent of runnable) {
          if (registeredAgent.type !== "built_in") continue;
          agents[registeredAgent.id]?.use(new ImGroupContextMiddleware());
        }
      }
      const loadName = deps.loadNameForActor;
      if (loadName) {
        for (const registeredAgent of runnable) {
          if (registeredAgent.type !== "built_in") continue;
          agents[registeredAgent.id]?.use(
            new NameContextMiddleware(() => loadName(actor.id)),
          );
        }
      }
      return agents;
    });
  };

  const resolveAgentsForActor = async (
    actor: AgentActor,
    context?: AgentResolutionContext,
  ) =>
    resolveRegisteredAgents(
      actor,
      await deps.loadAgents(actor),
      undefined,
      context,
    );

  return {
    resolveAgentsForActor,
    async resolveAgentForActor(actor, agentId, context) {
      const registered = await deps.loadAgents(actor);
      if (!registered.some((agent) => agent.id === agentId)) {
        throw new CoworkerUnavailableError(
          `Coworker ${agentId} is unavailable to this user.`,
        );
      }

      const agents = await resolveRegisteredAgents(
        actor,
        registered,
        agentId,
        context,
      );
      const agent = Object.hasOwn(agents, agentId)
        ? agents[agentId]
        : undefined;
      if (!agent) {
        throw new CoworkerUnavailableError(
          `Coworker ${agentId} is unavailable to this user.`,
        );
      }
      return agent;
    },
  };
}
