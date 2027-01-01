import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type Middleware,
  type MiddlewareFunction,
  type RunAgentInput,
} from "@ag-ui/client";
import {
  BuiltInAgent,
  type BuiltInAgentConfiguration,
  CopilotKitIntelligence as IntelligencePlatform,
} from "@copilotkit/runtime/v2";
import {
  concatMap,
  defer,
  finalize,
  from,
  map,
  type Observable,
  of,
  Subject,
  switchMap,
  takeUntil,
} from "rxjs";
import { sanitizeSeededHistory } from "../history-sanitize";
import {
  type NativeRunScope,
  nativeApprovalRun,
  nativeRunScope,
  withinNativeRun,
} from "../native-approval";
import { modelNetRetryOn } from "../network-error";
import { historyOrEmpty } from "../thread-history";
import { withoutToolBlobs } from "../tool-result-blobs";
import { plainToolResults } from "../tool-result-text";
import {
  answered,
  askPlatform,
  bodyOf,
  expectedRefusal,
} from "./expected-answers";
import { firingChecklist } from "./firing-checklist";
import {
  answersOnLastStep,
  foldingEarlyResults,
  type RunSteps,
  replayingReasoning,
  retryingDroppedConnection,
  STEP_LIMIT_EVENT,
  type StepLimitPayload,
  startRun,
} from "./last-step";
import { reasoningByToolCall } from "./replayed-reasoning";
import {
  FOLD_BUDGET_ENV,
  FOLD_REGROW_ENV,
  foldBudgetFrom,
  foldRegrowFrom,
} from "./turn-folding";

/**
 * The agents XiongBao runs its Bots as: a built-in Bot that will not send a broken
 * conversation, one whose tools are chosen when its run starts, a remote Bot that survives being
 * cloned, a Bot that is no longer there, and the platform client with its expected answers kept quiet.
 *
 * Moved out of the server's copilot.ts. What the server does around a run — inlining attachments,
 * watching the model connection — comes in as {@link BuiltInAgentHooks}, so nothing here imports it.
 */

/**
 * The reason a finished run's build is aborted with, so a pending model call can tell a run that
 * ended normally from one somebody stopped. Read by the server's plan model.
 */
export const PLAN_RUN_COMPLETED = Symbol("plan-run-completed");

/** The RUN_ERROR code of a built-in run refused before its model call by `admitTools`. */
export const TOOL_LIMIT_EXCEEDED = "XIONGBAO_TOOL_LIMIT_EXCEEDED";

type AgentHeaders = Record<string, string>;
type HeaderBearingAgent = AbstractAgent & { headers?: AgentHeaders };

/** What the host does around a built-in Bot's run. */
export type BuiltInAgentHooks = {
  /**
   * Replace a person's attached files with their bytes, given the run's conversation. Absent, the
   * conversation goes up as it is, without deferring the run.
   */
  inline?: (messages: Message[], threadId: string) => Promise<Message[]>;
  /**
   * Put the pictures a tool handed back in front of the model, as messages of their own. Only in the
   * copy that goes to the model, after every pass that reads roles: a picture has to be a `user`
   * message, and the approval continuation, the gates that read a turn from the person's latest
   * message, and the stored thread must never hold one the person did not send. Absent, a tool's
   * picture stays the text it came as.
   */
  pictures?: (messages: Message[]) => Promise<Message[]>;
  /**
   * Watch the model connection, for a host that reports when it fails. Handed the run's input as
   * well, for a host that keys what it watches by the run (the server meters tokens per run).
   */
  observe: (
    run: Observable<BaseEvent>,
    input: RunAgentInput,
  ) => Observable<BaseEvent>;
  /**
   * Decide, before the model is called, whether a run that would send these tools may go ahead.
   * A sentence refuses it: the run ends with that sentence as its RUN_ERROR and no provider is
   * called. Absent, every run goes ahead. See {@link toolNamesSent} for what the names are.
   */
  admitTools?: (toolNames: readonly string[]) => string | undefined;
  /** The configured tools that wait behind tool search, which {@link toolNamesSent} leaves out. */
  waiting?: ReadonlySet<string>;
  /**
   * Say whose words each message is, where the role alone would say it wrong: another Bot's answer
   * stored in this Bot's thread as an assistant message. The last thing done to the history before
   * the provider, after the sanitiser and the attachments, so neither of those reads a re-roled
   * message as something the person said. Absent, the history goes up as those two left it.
   */
  attribute?: (messages: Message[]) => Message[];
  /**
   * Nobody is watching this run: a routine's firing or a check-in. It gets the step budget of work
   * that has to finish on its own (`UNATTENDED_STEPS`) rather than chat's. Absent, a person is.
   */
  unattended?: boolean;
  /**
   * How many more steps a run a person is watching gets, once, when it is still calling tools on
   * its last (`answersOnLastStep`). Ignored for an unattended run. Absent, none: the run answers on
   * its last step as configured, and says nothing about it.
   */
  extension?: number;
  /**
   * `false`: an answer that would end a turn is held to the plan this run wrote, not the whole turn's
   * (the old reading). Absent, the whole turn's, so a plan written in an earlier run of the same turn
   * still holds. Deployment switch `XIONGBAO_NUDGE_WHOLE_TURN=off`. See `answersOnLastStep`.
   */
  planAcrossRuns?: boolean;
  /**
   * `false`: never send an answer back for changing files without checking them. Absent, it is sent
   * back once. Deployment switch `XIONGBAO_VERIFY_NUDGE=off`. See `answersOnLastStep`.
   */
  verifyChanges?: boolean;
  /**
   * `true`: this run is a board card's work, to be handed in with `deliver_task`; an answer that would
   * end the turn without an accepted hand-in is sent back once. Absent, never. See `answersOnLastStep`.
   */
  deliveryDue?: boolean;
  /**
   * The check commands the skill this run follows brought with it: running one counts as having
   * checked what the run changed. Absent, only the commands that look like a check count. See
   * `answersOnLastStep`.
   */
  skillChecks?: readonly string[];
  /**
   * Which tool results end the turn: the step after one of them is not asked of the model. The server
   * gives it for an accepted `deliver_task`. Absent, none do. Deployment switch
   * `XIONGBAO_DELIVER_ENDS_TURN=off`. See `answersOnLastStep`.
   */
  endsTurnAfter?: (toolName: string, result: string) => boolean;
  /**
   * Which tool results are a question that reached the person: the step after one of them is answered
   * with tools off, and the turn ends there. The server gives it for `ask_person` put to somebody.
   * Absent, none are. Deployment switch `XIONGBAO_ASK_ENDS_TURN=off`. See `answersOnLastStep`.
   */
  answersAfter?: (toolName: string, result: string) => boolean;
  /**
   * Whether a run is closed in on once three quarters of its steps are used and its deliverable was
   * written well before: from then on each step is offered only the tools that read, change files and
   * hand in. Ignored for an unattended run. Deployment switch `XIONGBAO_WRAP_UP=off`. See
   * `answersOnLastStep` and `wrap-up.ts`.
   */
  wrapUp?: boolean;
  /**
   * Put back, on every step, what the model thought before each tool call the conversation already
   * holds (期三). The runtime drops `reasoning` messages on the way to the model; a provider that
   * wants them back (DeepSeek's thinking mode) gets them from here. Only for such a provider: another
   * may refuse a reasoning part it did not sign. See `replayed-reasoning.ts`.
   */
  replayReasoning?: boolean;
  /**
   * Whether this run is one round of a turn the host carries on between runs (it runs the tool
   * calls itself and starts the Bot again with their results). Then the step budget is the turn's:
   * counted from the person's message, so it is not spent afresh by every round. Absent, a run
   * counts from where it starts.
   */
  wholeTurn?: (input: RunAgentInput) => boolean;
  /**
   * 一轮之内的压缩（期七，`turn-folding.ts`）：这个模型的上下文窗口（token）。读不到就按保守的默认值。
   * 越过窗口的 70% 时，较早的工具结果在发给模型的那一份里折成摘要。
   */
  contextWindowFor?: (
    provider: string,
    modelId: string,
  ) => number | undefined | Promise<number | undefined>;
  /** `false` 关掉一轮内的压缩。不写就是开。 */
  foldResults?: boolean;
  /**
   * 一轮内压缩的绝对预算（估算 token）：估算超过它就折叠，不管窗口多大（`turn-folding.ts` 的 `FOLD_BUDGET_TOKENS`）。
   * 不写就读环境变量 `XIONGBAO_TURN_FOLD_BUDGET_TOKENS`，再没有用默认值；0 关掉。
   */
  foldBudgetTokens?: number;
  /**
   * 绝对预算生效时的回涨比例（正数，`turn-folding.ts` 的 `FOLD_REGROW_OF_BUDGET`）。
   * 不写就读环境变量 `XIONGBAO_TURN_FOLD_REGROW_OF_BUDGET`，再没有用默认值。
   */
  foldRegrowOfBudget?: number;
};

/**
 * The tools `BuiltInAgent.run` adds to every run, whatever it was configured with.
 *
 * Copied from `@copilotkit/runtime`'s agent (`dist/agent/index.mjs`, where `run` spreads them into
 * `streamTextParams.tools`), because a count that leaves them out is two short of what the provider
 * is sent, and a limit is exactly where two matters.
 */
export const RUNTIME_STATE_TOOLS = [
  "AGUISendStateSnapshot",
  "AGUISendStateDelta",
] as const;

/**
 * The names of the tools a built-in run will send its model provider on its first step, before
 * anything is sent.
 *
 * The same union `BuiltInAgent.run` makes: the client's tools from the request, the configured
 * tools over them (by name, so a client tool the Bot also holds is one tool, not two), and the
 * runtime's own state tools. Less whatever waits behind tool search, which is registered with the
 * runtime and not sent until a search finds it, and then only into the room left under the limit.
 * Counting it would refuse exactly the runs search exists to let through. A factory configuration
 * declares no tools here.
 */
export function toolNamesSent(
  configuration: BuiltInAgentConfiguration,
  input: Pick<RunAgentInput, "tools">,
  waiting: ReadonlySet<string> = new Set(),
): string[] {
  const configured =
    "tools" in configuration ? (configuration.tools ?? []) : [];
  return [
    ...new Set([
      ...(input.tools ?? []).map((tool) => tool.name),
      ...configured.map((tool) => tool.name),
      ...RUNTIME_STATE_TOOLS,
    ]),
  ].filter((name) => !waiting.has(name));
}

export class CloningRemoteAgent extends AbstractAgent {
  headers?: AgentHeaders;
  private readonly remote: HeaderBearingAgent;
  private extraMiddleware: (Middleware | MiddlewareFunction)[] = [];
  private captureExtraMiddleware = false;

  override use(...middleware: (Middleware | MiddlewareFunction)[]): this {
    super.use(...middleware);
    if (this.captureExtraMiddleware) this.extraMiddleware.push(...middleware);
    return this;
  }

  constructor(
    remote: AbstractAgent,
    private readonly attachXiongBaoMiddleware: (target: AbstractAgent) => void,
  ) {
    super({
      agentId: remote.agentId,
      description: remote.description,
      threadId: remote.threadId,
      initialMessages: remote.messages,
      initialState: remote.state,
      debug: remote.debug,
    });
    this.remote = remote as HeaderBearingAgent;
    if (this.remote.headers) {
      this.headers = { ...this.remote.headers };
    }
    this.attachXiongBaoMiddleware(this);
    this.captureExtraMiddleware = true;
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    if (this.headers) {
      this.remote.headers = { ...this.headers };
    }
    return this.remote.run(input);
  }

  async getCapabilities() {
    return this.remote.getCapabilities?.() ?? {};
  }

  abortRun(): void {
    this.remote.abortRun();
    super.abortRun();
  }

  clone() {
    const clonedRemote = this.remote.clone() as AbstractAgent;
    const clone = new CloningRemoteAgent(
      clonedRemote,
      this.attachXiongBaoMiddleware,
    );
    clone.use(...this.extraMiddleware);
    if (this.headers) {
      clone.headers = { ...this.headers };
    }
    return clone;
  }
}

/**
 * A built-in Bot that will not hand the model provider a conversation it is going to refuse.
 *
 * FOUND LIVE, ON CHAT. One person's next three messages each failed with
 * `AI_MissingToolResultsError: Tool result is missing for tool call chatcmpl-tool-8dd56dc7497c5ea9`,
 * thrown out of the AI SDK's `convertToLanguageModelPrompt`. A frontend tool handler had been torn
 * down while its call was open, so the agent's live messages in the browser carried an assistant
 * message whose tool call never got a result. The durable store did not have it, nothing was going
 * to answer it, and every retry sent it straight back up as `input.messages`. The conversation was
 * finished until the person worked out for themselves to start another one.
 *
 * The guard has to be on this side of `run`. `BuiltInAgent.run` converts `input.messages` itself,
 * with no seam in between, so wrapping the agent is the only place left to stand. The reasoning for
 * why a dangling call is DROPPED rather than repaired, and why ids are never changed, is in
 * `toolkit/history-sanitize.ts`, where the routines path found the same failure first.
 *
 * A RESUMED CALL IS NOT A DANGLE. `run` appends a tool result for each `input.resume` entry by
 * `interruptId` AFTER converting the messages, so a call that a resume is about to answer must
 * survive this pass or the appended result lands on nothing.
 */
export class BuiltInAgentWithSaneHistory extends BuiltInAgent {
  /**
   * The configuration, held a second time because the base class keeps its own copy private and
   * {@link clone} has to build another one of THIS class rather than of the base.
   */
  private readonly configuration: BuiltInAgentConfiguration;
  /**
   * What the host does around a run: how it inlines a person's attached files, and how it watches
   * the model connection. Held for the same reason {@link configuration} is: {@link clone} builds
   * another one of THIS class, and a seam lost in a clone is a seam that never runs.
   */
  private readonly hooks: BuiltInAgentHooks;
  /**
   * The run this agent is in, which its tools re-enter when the AI SDK calls them. One per agent,
   * and so one per clone: the runtime clones before every run. See `NativeRunScope`.
   */
  private readonly scope: NativeRunScope;
  /** Where this run's steps began, so its last one is sent without tools. See `answersOnLastStep`. */
  private readonly steps: RunSteps;

  constructor(
    configuration: BuiltInAgentConfiguration,
    hooks: BuiltInAgentHooks,
  ) {
    const scope = nativeRunScope();
    const steps: RunSteps = {};
    /*
     * 模型连接瞬时断开（还没吐出任何内容）时，这一步的模型调用再试一次，包在最里面，所有路径的每一步都覆盖。
     * 无人值守的运行（看板卡、例行）把思考部件先扣住，到第一个正文或工具部件才放出，所以只吐了思考就断也能重试；
     * 有人看的聊天保持思考实时显示，只在一个字都没吐时重试。
     * 部署开关 `XIONGBAO_MODEL_NET_RETRY=off` 关掉。见 `retryingDroppedConnection`。
     */
    const answering = answersOnLastStep(
      modelNetRetryOn()
        ? retryingDroppedConnection(configuration, {
            steps,
            holdThinking: hooks.unattended === true,
          })
        : configuration,
      steps,
      {
        unattended: hooks.unattended === true,
        ...(hooks.extension ? { extension: hooks.extension } : {}),
        ...(hooks.planAcrossRuns === false ? { planAcrossRuns: false } : {}),
        ...(hooks.verifyChanges === false ? { verifyChanges: false } : {}),
        ...(hooks.deliveryDue === true ? { deliveryDue: true } : {}),
        ...(hooks.skillChecks?.length
          ? { skillChecks: hooks.skillChecks }
          : {}),
        ...(hooks.endsTurnAfter ? { endsTurnAfter: hooks.endsTurnAfter } : {}),
        ...(hooks.answersAfter ? { answersAfter: hooks.answersAfter } : {}),
        ...(hooks.wrapUp === true ? { wrapUp: true } : {}),
      },
    );
    // 绝对预算及回涨比例：这一次运行的设置优先，其次是部署的环境变量，都没有就用默认值。
    const foldBudget =
      hooks.foldBudgetTokens ?? foldBudgetFrom(process.env[FOLD_BUDGET_ENV]);
    const foldRegrowOfBudget =
      hooks.foldRegrowOfBudget ?? foldRegrowFrom(process.env[FOLD_REGROW_ENV]);
    super(
      toolsWithin(
        /*
         * 思考回放包在最外面，不论员工有没有自己授予的工具都做（服务器执行单聊的工具全靠 `input.tools`，
         * `answersOnLastStep` 在那种配置下早退）。见 `replayingReasoning`。
         */
        replayingReasoning(
          /*
           * 期七：一轮里越过窗口的 70%（或绝对预算）就折叠较早的工具结果，包在最外面，让里面的包装看到折叠后的提示。
           * `foldResults: false` 关掉（部署开关 `XIONGBAO_TURN_FOLD=off`）。
           */
          hooks.foldResults === false
            ? answering
            : foldingEarlyResults(answering, {
                ...(hooks.contextWindowFor
                  ? { windowFor: hooks.contextWindowFor }
                  : {}),
                ...(foldBudget === undefined ? {} : { budget: foldBudget }),
                ...(foldRegrowOfBudget === undefined
                  ? {}
                  : { regrowOfBudget: foldRegrowOfBudget }),
              }),
          steps,
        ),
        scope,
      ),
    );
    this.configuration = configuration;
    this.hooks = hooks;
    this.scope = scope;
    this.steps = steps;
    /*
     * The runtime names where a model is hosted from its name, for its own telemetry, and a model
     * handed over already wrapped has no name to read. Named from the configuration it was given.
     */
    if (!("factory" in configuration))
      (this as { modelHostClass: string }).modelHostClass = new BuiltInAgent({
        model: configuration.model,
      }).modelHostClass;
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    /*
     * FIRST, before the history is touched or an attachment is stamped as sent. A run refused here
     * never started, and nothing downstream should record it as though it had.
     */
    const refusal = this.hooks.admitTools?.(
      toolNamesSent(this.configuration, input, this.hooks.waiting),
    );
    if (refusal !== undefined)
      return of(
        {
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent,
        {
          type: EventType.RUN_ERROR,
          message: refusal,
          code: TOOL_LIMIT_EXCEEDED,
        } as BaseEvent,
      );
    const answeredByResume = new Set(
      (input.resume ?? []).map((entry) => entry.interruptId),
    );
    // A string tool result is stored quoted (the runtime serializes it); the model is handed it as the tool returned it.
    const history = plainToolResults(
      sanitizeSeededHistory(input.messages, answeredByResume),
    );
    // A routine's firing carries the checklist it has to close. See `firingChecklist`.
    const checklist = firingChecklist(history);
    // A new run counts its steps from where it starts, never from where an earlier run stopped.
    startRun(
      this.steps,
      checklist.parts,
      this.hooks.replayReasoning ? reasoningByToolCall(history) : undefined,
      this.hooks.wholeTurn?.(input) === true,
    );
    this.steps.runId = input.runId;
    const { inline, observe, attribute, pictures } = this.hooks;
    /*
     * Last, after both passes that read roles, and only on the way to the model. The approval
     * continuation keeps the conversation as the thread holds it, and is attributed again when it
     * resumes. See `BuiltInAgentHooks.attribute`.
     */
    /*
     * A tool result's picture data (a screenshot's `base64`) never goes to the model as text: the stored
     * conversation and the screen keep it, this copy says where it went. See `tool-result-blobs.ts`.
     */
    const send = (messages: Message[]) =>
      stampingTiming(
        sayingStepLimit(
          observe(
            super.run({
              ...input,
              messages: checklist.toModel(withoutToolBlobs(messages)),
            }),
            input,
          ),
          this.steps,
        ),
      );
    const toModel = (messages: Message[]) => {
      const said = attribute ? attribute(messages) : messages;
      return pictures
        ? defer(() => from(pictures(said))).pipe(switchMap(send))
        : send(said);
    };
    /*
     * ALONGSIDE THE GUARD ABOVE, NOT INSTEAD OF IT. One drops a conversation the model provider is
     * going to refuse; this replaces the stored reference a person's attachment arrives as with the
     * bytes themselves, because `BuiltInAgent.run` converts `input.messages` with no seam in
     * between and a `/api/attachments/<id>` URL is not something a model provider will go and fetch.
     *
     * Nothing to load means nothing to inline, and the run goes up exactly as it did before any of
     * this existed.
     */
    if (!inline)
      return nativeApprovalRun(
        { ...input, messages: history },
        () => toModel(history),
        this.scope,
      );
    /*
     * Deferred, because `run` has to answer with a stream straight away and reading the bytes is a
     * database round trip. `defer` puts that read on the subscription, which is where the run
     * actually begins, so nothing is fetched until somebody is listening.
     */
    return defer(() =>
      from(
        // The run's own conversation, not the actor's channels at large.
        inline(history, input.threadId),
      ).pipe(
        switchMap((messages) =>
          nativeApprovalRun(
            { ...input, messages },
            () => toModel(messages),
            this.scope,
          ),
        ),
      ),
    );
  }

  override abortRun(): void {
    super.abortRun();
    // A suspension already stopped the provider. Stop must also close its tool-settlement wait,
    // even when a tool is still finishing work that does not observe the provider's abort signal.
    this.scope.run?.abort();
  }

  /**
   * Carried by hand, for the same reason {@link RunBuiltAgent.clone} is.
   *
   * The runtime clones an agent before every run, and the base class's clone hard-codes
   * `new BuiltInAgent(this.config)`: inherited unchanged, the very first message anybody sends
   * would go through an agent that does none of the above. The middleware list is copied because
   * the base clone copies it, and it is reached through a cast because `AbstractAgent` declares it
   * private. Nothing registers middleware on a built-in Bot today, and this is here so that the day
   * something does, it is not lost in a clone.
   */
  clone(): BuiltInAgentWithSaneHistory {
    const cloned = new BuiltInAgentWithSaneHistory(
      this.configuration,
      this.hooks,
    );
    type WithMiddlewares = { middlewares: unknown[] };
    (cloned as unknown as WithMiddlewares).middlewares = [
      ...(this as unknown as WithMiddlewares).middlewares,
    ];
    return cloned;
  }
}

/**
 * The run's stream, with {@link STEP_LIMIT_EVENT} just before its `RUN_FINISHED` when the run used
 * up its steps and was made to answer with its tools off (`RunSteps.limited`). Inside the run, not
 * after it, so the runner that stores a run's events keeps it with the run's own: it is in the live
 * conversation and in the stored one.
 *
 * Outside the host's `observe`, not under it: the server drops a `step-limit` from any agent's own
 * stream as a forgery (`isServerOnlyEvent` in the server's `threads/run-side-events.ts`), since an
 * endpoint or an external employee can send any event it likes. Added here, after that filter, the
 * only one that reaches the person is the one this run's own step count said.
 */
function sayingStepLimit(
  run: Observable<BaseEvent>,
  steps: RunSteps,
): Observable<BaseEvent> {
  return run.pipe(
    concatMap((event) => {
      if (event.type !== EventType.RUN_FINISHED || steps.limited === undefined)
        return of(event);
      const value: StepLimitPayload = { steps: steps.limited };
      return of(
        { type: EventType.CUSTOM, name: STEP_LIMIT_EVENT, value } as BaseEvent,
        event,
      );
    }),
  );
}

/** The reasoning and tool-call lifecycle events stamped with epoch ms when emitted bare. */
export const STAMPED_TIMING_EVENTS: ReadonlySet<string> = new Set([
  EventType.REASONING_START,
  EventType.REASONING_MESSAGE_START,
  EventType.REASONING_MESSAGE_END,
  EventType.REASONING_END,
  EventType.TOOL_CALL_START,
  EventType.TOOL_CALL_CHUNK,
  EventType.TOOL_CALL_END,
  EventType.TOOL_CALL_RESULT,
]);

/**
 * Return `event` with epoch-millisecond `timestamp` filled in when it is a reasoning or tool-call
 * boundary emitted without one. Events that already carry a timestamp keep it untouched.
 */
export function stampTimingEvent(
  event: BaseEvent,
  now: () => number = Date.now,
): BaseEvent {
  return STAMPED_TIMING_EVENTS.has(event.type) && event.timestamp === undefined
    ? ({ ...event, timestamp: now() } as BaseEvent)
    : event;
}

/**
 * The run's stream, with the moment each reasoning block and tool call boundary went out (the
 * event's own `timestamp`, milliseconds since the epoch) (期三, T-06).
 *
 * The runtime sends them bare, so a conversation opened later lacked thinking durations and tool
 * wall-clock spans (`scripts/e2e/employee-eval/wall-split.ts` showed `—`). Stamped here as events
 * stream out — before batching or persistence — replays keep accurate durations, while any event
 * that already carries a timestamp keeps it.
 */
function stampingTiming(run: Observable<BaseEvent>): Observable<BaseEvent> {
  return run.pipe(map((event) => stampTimingEvent(event)));
}

/**
 * The configuration with each tool's execute re-entering the agent's run, so a tool the AI SDK calls
 * from a stream that lost its async context still asks in the conversation that called it. A factory
 * configuration builds its own tools and has none here.
 */
function toolsWithin(
  configuration: BuiltInAgentConfiguration,
  scope: NativeRunScope,
): BuiltInAgentConfiguration {
  if ("factory" in configuration || !configuration.tools) return configuration;
  return {
    ...configuration,
    tools: configuration.tools.map((tool) =>
      tool.execute
        ? { ...tool, execute: withinNativeRun(scope, tool.execute) }
        : tool,
    ),
  };
}

/**
 * An agent whose stream is let go of before it is stopped. A later message in the conversation stops the
 * run too, and an external employee's work on its person's computer goes on all the same: it tells that by
 * its stream being gone.
 */
export type LetGoFirst = { readonly letGoFirst?: boolean };

/**
 * An agent whose tools are decided when the run starts, because that is the first moment anybody
 * knows what the run is about, and who is asking on whose behalf.
 *
 * WHY A WRAPPER AND NOT A NARROWER `loadTools`. Tools are resolved per request, and a request is
 * earlier than a run: at that point there is a Bot and a person and no message, so there is nothing
 * to select against. `run(input)` is the first place the message exists. Both underlying agents take
 * their tools at construction — a built-in one in its configuration, a remote one in the middleware
 * that sends them — so the only way to hand either a set chosen from the message is to build it
 * after the message arrives. That is all this does: it defers `build` to the first subscription and
 * then gets out of the way.
 *
 * The deferral is per subscription, so a retried run reselects rather than reusing a decision made
 * for a message that is no longer the last one.
 */
export class RunBuiltAgent extends AbstractAgent {
  /**
   * Stop must reach the pending build as well as the eventual model. Keep both in one per-run
   * record so a late build or teardown cannot replace the next run's cancellation target.
   */
  private active?: {
    controller: AbortController;
    inner?: AbstractAgent & LetGoFirst;
    /** Ends the stream, once the agent inside it has been stopped. */
    cut: Subject<void>;
  };
  /** The same Bot with nothing narrowed, kept to answer questions that are not about one run. */
  private whole: AbstractAgent;
  private build: (
    input: RunAgentInput,
    signal: AbortSignal,
  ) => Promise<AbstractAgent>;

  constructor(
    identity: { agentId: string; description: string },
    whole: AbstractAgent,
    build: (
      input: RunAgentInput,
      signal: AbortSignal,
    ) => Promise<AbstractAgent>,
  ) {
    super(identity);
    this.whole = whole;
    this.build = build;
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return defer(() => {
      const active: NonNullable<RunBuiltAgent["active"]> = {
        controller: new AbortController(),
        cut: new Subject(),
      };
      this.active = active;
      const { signal } = active.controller;
      return defer(() => this.build(input, signal)).pipe(
        switchMap((agent) => {
          signal.throwIfAborted();
          active.inner = agent;
          return agent.run(input);
        }),
        // Settle Stop even if a collaborator ignores the signal or rejects after cancellation.
        takeUntil(active.cut),
        finalize(() => {
          if (this.active === active) this.active = undefined;
          active.controller.abort(PLAN_RUN_COMPLETED);
        }),
      );
    });
  }

  /**
   * What the Bot can do, answered from the un-narrowed agent.
   *
   * Capabilities are asked for outside a run, where there is no message and so nothing to select
   * against. They are also a fact about the Bot rather than about one turn: a deployment that
   * narrowed this run to three tools has not stopped supporting whatever the underlying agent
   * supports.
   */
  getCapabilities() {
    return this.whole.getCapabilities?.() ?? Promise.resolve({});
  }

  /**
   * Carried by hand, because `AbstractAgent.clone` does not know this class exists.
   *
   * It builds a bare object on the prototype and copies a fixed list of base fields onto it, so
   * every field declared here arrives `undefined`. The runtime clones an agent before every run
   * (`agents[agentId].clone()`), which means the omission is not a corner case: without this, the
   * first message anybody sends fails on a `build` that is not a function.
   */
  clone(): RunBuiltAgent {
    const cloned = super.clone() as RunBuiltAgent;
    cloned.whole = this.whole;
    cloned.build = this.build;
    // A clone owns its cancellation state, including while its build is pending.
    cloned.active = undefined;
    return cloned;
  }

  abortRun(): void {
    const active = this.active;
    // 先记上是被停下的，不是做完的（`PLAN_RUN_COMPLETED`）。
    active?.controller.abort();
    if (active?.inner?.letGoFirst) active.cut.next();
    try {
      // 流还开着时叫里面停：等本人时做完的几步由它这一刻说出来（`native-approval.ts` 的 `abort`）。
      active?.inner?.abortRun();
    } finally {
      active?.cut.next();
    }
    super.abortRun();
  }
}

export class UnavailableAgent extends AbstractAgent {
  private reason: string;

  constructor(agent: { id: string; name: string; reason: string }) {
    super({ agentId: agent.id, description: agent.name });
    this.reason = agent.reason;
  }

  clone(): UnavailableAgent {
    const cloned = super.clone() as UnavailableAgent;
    // The runtime clones before running; the base clone only carries base-class fields.
    cloned.reason = this.reason;
    return cloned;
  }

  // Refused here rather than at the endpoint: a deleted coworker has no endpoint worth contacting,
  // and the person is owed the reason rather than a transport error.
  run(): never {
    throw new Error(this.reason);
  }
}

/**
 * The platform client, with one answer corrected.
 *
 * A subclass rather than a wrapper. The runtime is handed this object and calls many methods on it,
 * and the base class keeps its state in `#private` fields. Extending keeps every other method on
 * the instance that owns those fields. The authentication observer separately binds methods to
 * that original instance, so it preserves this override and its private-field receiver.
 *
 * `getThreadMessages` is one override. `handleGetThreadMessages` in the runtime calls it and
 * returns `Response.json` of whatever comes back, so an empty history here is the `{ messages: [] }`
 * the browser expects and a 200 instead of a 500.
 *
 * `getThread`, `getThreadMessages` and `ɵacquireThreadLock` also ask without the base client's
 * print for the one answer each is expected to get (see expected-answers.ts). A conversation is
 * opened before its thread exists, so the browser's history read and Learning's "is this thread
 * new?" both get a 404 on every new conversation, and the base client printed each as
 * `Intelligence platform request failed`. And a Bot's answer to another Bot goes into a
 * conversation whose own run is often still finishing, so its lock is refused with a 409 the hop
 * waits out (handoff-delivery.ts), which printed the same way. The 404 and the 409 are still the
 * client's own `PlatformRequestError` (or, for the history, the empty one), just not printed;
 * every other answer is the base client's to give and to print.
 *
 * `ɵgetClientWsUrl` is corrected too, and only when `browserWsUrl` is given. That address is the one
 * the runtime sends the browser in `/info`, and the browser opens it itself, so it has to be the
 * gateway as the browser can reach it. A server in a container reaches local Intelligence at
 * `host.docker.internal`, which a browser on the host cannot resolve, while the browser's
 * `localhost` is, inside the container, the container. Everything the server opens itself, the
 * runner and channel sockets, stays on `wsUrl`.
 *
 * `browserWsUrl` may be a path, where the server carries the socket on its own address and has no
 * public URL to write before it: the page resolves a path against itself.
 */
export class IntelligenceKnowingANewThread extends IntelligencePlatform {
  readonly #browserClientWsUrl: string | undefined;
  readonly #lockConflictWaitMs: number;

  constructor(
    config: ConstructorParameters<typeof IntelligencePlatform>[0] & {
      browserWsUrl?: string;
      /** How long a lock refused as retryable is asked for again. See `LOCK_CONFLICT_WAIT_MS`. */
      lockConflictWaitMs?: number;
    },
  ) {
    const { browserWsUrl, lockConflictWaitMs, ...platform } = config;
    super(platform);
    const browser = browserWsUrl?.trim();
    this.#browserClientWsUrl = browser ? clientSocket(browser) : undefined;
    this.#lockConflictWaitMs = lockConflictWaitMs ?? LOCK_CONFLICT_WAIT_MS;
  }

  override ɵgetClientWsUrl(): string {
    return this.#browserClientWsUrl ?? super.ɵgetClientWsUrl();
  }

  /** A thread, or the client's 404 for one nobody has run yet, unprinted. */
  override async getThread(
    params: Parameters<IntelligencePlatform["getThread"]>[0],
  ): ReturnType<IntelligencePlatform["getThread"]> {
    const answer = await askPlatform(this, {
      method: "GET",
      path: `/api/threads/${encodeURIComponent(params.threadId)}?${new URLSearchParams({ userId: params.userId })}`,
    });
    if (answer?.status === 404) throw expectedRefusal(answer);
    if (answered(answer))
      return bodyOf<{
        thread: Awaited<ReturnType<IntelligencePlatform["getThread"]>>;
      }>(answer).thread;
    return super.getThread(params);
  }

  /** A thread's history, and none at all for a thread nobody has run yet, without printing its 404. */
  override async getThreadMessages(
    params: Parameters<IntelligencePlatform["getThreadMessages"]>[0],
  ): ReturnType<IntelligencePlatform["getThreadMessages"]> {
    const answer = await askPlatform(this, {
      method: "GET",
      path: `/api/threads/${encodeURIComponent(params.threadId)}/messages?${new URLSearchParams({ userId: params.userId })}`,
      ...(params.channelDeliveryId
        ? {
            headers: { "X-Cpki-Channel-Delivery-Id": params.channelDeliveryId },
          }
        : {}),
    });
    if (answer?.status === 404) return { messages: [] };
    if (answered(answer))
      return bodyOf<
        Awaited<ReturnType<IntelligencePlatform["getThreadMessages"]>>
      >(answer);
    return historyOrEmpty(() => super.getThreadMessages(params), {
      messages: [],
    });
  }

  /**
   * A conversation's run lock, or the client's 409 for one somebody is running in, unprinted.
   *
   * The body is the base client's, field for field: what the runtime's own runs send and what a
   * hop sends must be the same request, and a test sends both and compares them.
   *
   * A REFUSAL THE PLATFORM CALLS RETRYABLE IS ASKED AGAIN, for a few seconds, before it is given
   * back. A Bot's computer tools run in the browser, so each command ends the run and the browser
   * starts the next one with the result at once, while the platform is still letting go of the
   * run before: that follow-up was refused (THREAD_LOCK_FAILED, retryable), the runtime answered
   * the browser 409, and the browser stopped there, a command short and with no answer. The base
   * client gives the refusal back at once and always did; the run before usually let go in time.
   */
  override async ɵacquireThreadLock(
    params: Parameters<IntelligencePlatform["ɵacquireThreadLock"]>[0],
  ): ReturnType<IntelligencePlatform["ɵacquireThreadLock"]> {
    const giveUpAt = Date.now() + this.#lockConflictWaitMs;
    let delayMs = LOCK_CONFLICT_RETRY_FIRST_MS;
    for (;;) {
      const answer = await this.#askForLock(params);
      if (answer?.status === 409) {
        const left = giveUpAt - Date.now();
        const refusal = expectedRefusal(answer);
        if (refusal.retryable !== true || left <= 0) throw refusal;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(delayMs, left)),
        );
        delayMs = Math.min(delayMs * 2, LOCK_CONFLICT_RETRY_MAX_MS);
        continue;
      }
      if (answered(answer))
        return bodyOf<
          Awaited<ReturnType<IntelligencePlatform["ɵacquireThreadLock"]>>
        >(answer);
      return super.ɵacquireThreadLock(params);
    }
  }

  /** The base client's lock request, unprinted. */
  #askForLock(
    params: Parameters<IntelligencePlatform["ɵacquireThreadLock"]>[0],
  ) {
    return askPlatform(this, {
      method: "POST",
      path: `/api/threads/${encodeURIComponent(params.threadId)}/lock`,
      body: {
        runId: params.runId,
        userId: params.userId,
        agentId: params.agentId,
        ...(params.supportsBackendThreadId === undefined
          ? {}
          : { supportsBackendThreadId: params.supportsBackendThreadId }),
        ...(params.learningContainerId !== undefined
          ? { learningContainerId: params.learningContainerId }
          : {}),
        ...(params.requestId !== undefined
          ? { requestId: params.requestId }
          : {}),
        ...(params.lockKeyPrefix !== undefined
          ? { lockKeyPrefix: params.lockKeyPrefix }
          : {}),
        ...(params.ttlSeconds !== undefined
          ? { ttlSeconds: params.ttlSeconds }
          : {}),
      },
      ...(params.channelDeliveryId
        ? {
            headers: { "X-Cpki-Channel-Delivery-Id": params.channelDeliveryId },
          }
        : {}),
    });
  }
}

/**
 * How long a lock refused as retryable is asked for again before the refusal is given back.
 *
 * Long enough for the platform to let go of the run before (well under a second when it was seen),
 * short enough that a conversation somebody is genuinely running in is refused about as promptly as
 * before. The first look again is quick, then doubling to the cap.
 */
const LOCK_CONFLICT_WAIT_MS = 5_000;
const LOCK_CONFLICT_RETRY_FIRST_MS = 100;
const LOCK_CONFLICT_RETRY_MAX_MS = 1_000;

/**
 * The gateway's client socket, from any of the three addresses the platform names it by.
 *
 * The rule the runtime applies to `wsUrl` (`deriveClientWsUrl`, which it does not export), so a
 * browser address written the way the server's is lands on the same path.
 */
function clientSocket(wsUrl: string): string {
  const base = wsUrl.replace(/\/$/, "");
  for (const socket of ["/client", "/runner", "/channels"]) {
    if (base.endsWith(socket)) return `${base.slice(0, -socket.length)}/client`;
  }
  return `${base}/client`;
}
