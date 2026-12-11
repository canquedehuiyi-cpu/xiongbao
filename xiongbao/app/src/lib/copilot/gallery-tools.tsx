import {
  useCopilotKit as useChatRuntime,
  useFrontendTool,
} from "@copilotkit/react-core/v2";
import {
  QueryClientContext,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { NOT_SHOWN, NOT_SHOWN_TAIL } from "@xiongbao/shared/component-markers";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  FailedCard,
  UNREADABLE,
  WENT_WRONG,
} from "@/components/gallery/failed";
import { RefusedCard } from "@/components/gallery/refused";
import {
  ArgumentsArrivingContext,
  GalleryDecidedContext,
  GalleryStreamingContext,
  TurnInFlightContext,
} from "@/components/gallery/streaming";
import {
  approvalInboxOptions,
  HELD_BY_SYSTEM_APPROVAL,
  systemApprovalHolding,
} from "@/lib/approvals";
import {
  agentComponentsQueryOptions,
  announceGallery,
  componentKeys,
  decideComponent,
  type GrantedComponent,
} from "@/lib/components/queries";
import {
  type ToolCallContext,
  useBotOfCall,
  useDeclaredBotId,
} from "@/lib/copilot/active-bot";
import { heldComponent, useOfferedTo } from "@/lib/copilot/bot-offer";
import {
  GALLERY_COMPONENTS,
  type GalleryComponent,
  galleryManifest,
} from "@/lib/copilot/gallery-registry";
import {
  COULDNT_CHECK,
  cardState,
  createGrantStore,
  type GrantStore,
  grantsFrom,
} from "@/lib/copilot/grant-store";
import { settledArgs } from "@/lib/copilot/settled-args";
import { browserCallFailed } from "@/lib/plugins/tool-result";

/**
 * Register compiled gallery components once per name. Which run is offered which is decided per run,
 * for the Bot whose run it is (`bot-offer.ts`), never by the screen. Handlers still recheck grants at
 * call time because a run's offered tool list is only a snapshot, and they recheck them for the Bot
 * that made the call.
 */
export function GalleryTools() {
  const queryClient = useQueryClient();
  useEffect(() => {
    void announceGallery(galleryManifest()).then((added) => {
      if (added.length > 0) {
        void queryClient.invalidateQueries({ queryKey: componentKeys.all });
      }
    });
  }, [queryClient]);

  // Each one offered to a Bot holding it, in its published words.
  const offered = useMemo(
    () =>
      Object.fromEntries(
        GALLERY_COMPONENTS.map((spec) => [spec.name, heldComponent]),
      ),
    [],
  );
  useOfferedTo(offered);

  /*
   * The grants of the Bot on screen, for the cards drawn in its conversation. See sandboxed-tools:
   * the placeholder Bot is not fetchable, so the grant query waits for a surface to declare a real
   * one.
   */
  const declared = useDeclaredBotId();
  const grantsQuery = useQuery(agentComponentsQueryOptions(declared));
  const granted = grantsQuery.data;
  // One store per mount; every card reads its grants from here (see `grant-store.ts`).
  const [store] = useState(createGrantStore);
  useEffect(() => {
    store.set({
      grants: grantsFrom({
        data: granted,
        isError: grantsQuery.isError,
        enabled: declared !== undefined,
      }),
    });
  }, [store, granted, grantsQuery.isError, declared]);
  const held = useMemo(
    () =>
      new Map(
        (granted ?? []).map((component: GrantedComponent) => [
          component.name,
          component.description,
        ]),
      ),
    [granted],
  );

  return (
    <>
      {GALLERY_COMPONENTS.map((spec) =>
        spec.kind === "decision" ? (
          <GrantedDecision
            held={held}
            key={spec.name}
            spec={spec}
            store={store}
          />
        ) : (
          <GrantedTool held={held} key={spec.name} spec={spec} store={store} />
        ),
      )}
    </>
  );
}

function GrantedTool({
  spec,
  held,
  store,
}: {
  spec: GalleryComponent;
  held: Map<string, string>;
  store: GrantStore;
}) {
  const description = held.get(spec.name);
  // Created ONCE: the SDK rebuilds a card whenever this identity changes. See `makeGalleryRender`.
  const [render] = useState(() => makeGalleryRender(spec, store));
  const botOf = useBotOfCall();

  useFrontendTool({
    name: spec.name,
    // Published descriptions are model-facing runtime behavior. A run is given its own Bot's.
    description: description ?? spec.description,
    parameters: spec.parameters,
    handler: (args: Record<string, unknown>, context: ToolCallContext = {}) =>
      answerGalleryCall(
        spec,
        args,
        /*
         * Asked about the Bot that drew it, which is not always the one on screen: a turn carries on
         * after its person leaves the conversation. See `botOfCall`.
         */
        (reads) => decideComponent(spec.name, botOf(context?.agent), reads),
        (reason) => {
          const id = context?.toolCall?.id;
          if (!id) return;
          store.set({
            refusals: new Map(store.get().refusals).set(id, reason),
          });
        },
      ),
    render,
  });

  return null;
}

/**
 * What a gallery tool call answers the model.
 *
 * Its arguments are checked against the component's schema first. The chat runtime only JSON-parses them,
 * so a call with the wrong shape (a `columns` string instead of a list, say) used to be told "It is
 * now on screen" while its card showed that the data could not be read, and the model never tried
 * again. Such a call now fails, naming what is wrong, the way the server's headless path answers it
 * (`server/src/components/headless.ts`). The chat runtime turns the thrown error into the result
 * `Error: …`, which `galleryCallFailure` draws as the unreadable-data card, live and reloaded.
 */
export async function answerGalleryCall(
  spec: GalleryComponent,
  args: Record<string, unknown> | undefined,
  decide: (
    reads: readonly string[],
  ) => Promise<{ allowed: boolean; reason?: string }>,
  onRefused: (reason: string) => void = () => {},
): Promise<string> {
  const problems = argumentProblems(spec, args);
  if (problems)
    throw new Error(
      `The ${spec.name} call's arguments do not match its declared shape: ${problems}. Nothing was displayed; call ${spec.name} again with arguments that match its parameters.`,
    );
  const decision = await decide(spec.reads?.(args ?? {}) ?? []);
  if (!decision.allowed) {
    const reason = decision.reason ?? "That component is not allowed here.";
    onRefused(reason);
    // Led with the same words the card shows, so the transcript and the card agree.
    return `${NOT_SHOWN}${spec.title}. ${reason}${NOT_SHOWN_TAIL}`;
  }
  return spec.confirmation ?? "It is now on screen for the person.";
}

/** What is wrong with a call's arguments, one line per issue, or `undefined` when they fit. */
function argumentProblems(
  spec: GalleryComponent,
  args: unknown,
): string | undefined {
  const verdict = spec.parameters?.["~standard"]?.validate(args ?? {});
  // A schema that cannot answer at once is left to the card, as before.
  if (!verdict || verdict instanceof Promise || !verdict.issues)
    return undefined;
  return verdict.issues
    .slice(0, 5)
    .map((issue) => {
      const path = (issue.path ?? [])
        .map((part) =>
          typeof part === "object" && part !== null && "key" in part
            ? String(part.key)
            : String(part),
        )
        .join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

/**
 * The card a gallery tool call draws, made once per component.
 *
 * ONCE, AND THAT IS THE POINT. The SDK hands this function to `ToolCallRenderer` as the component
 * type, and remounts the card whenever it changes identity. It used to be a `useCallback` over the
 * grants, so grants arriving (they start unknown on every channel) rebuilt every card: drawn as the
 * refusal, then torn down and drawn again as the component. Now it reads the grants from the store
 * and only re-renders. Exported for its tests.
 */
export function makeGalleryRender(spec: GalleryComponent, store: GrantStore) {
  const Component = spec.Component;
  return function GalleryRender(props: {
    toolCallId?: string;
    args?: Record<string, unknown>;
    result?: string;
    status?: string;
  }) {
    const snapshot = useSyncExternalStore(
      store.subscribe,
      store.get,
      store.get,
    );
    const arriving = useContext(ArgumentsArrivingContext);
    const turnRunning = useContext(TurnInFlightContext);
    const refusal = props.toolCallId
      ? snapshot.refusals.get(props.toolCallId)
      : undefined;
    if (refusal) {
      return <RefusedCard reason={refusal} title={spec.title} />;
    }
    /*
     * A stored refusal. The in-memory map above is gone once the page reloads, and a headless turn
     * never had one: the server answered the call itself (`server/src/components/headless.ts`).
     * The result is what survives, so a call that drew nothing is drawn as the refusal it was.
     */
    if (props.result?.startsWith(NOT_SHOWN)) {
      const lead = `${NOT_SHOWN}${spec.title}. `;
      const reason = (
        props.result.startsWith(lead)
          ? props.result.slice(lead.length)
          : props.result.slice(NOT_SHOWN.length)
      ).replace(NOT_SHOWN_TAIL, "");
      return <RefusedCard reason={reason} title={spec.title} />;
    }
    /*
     * A call that failed drew nothing, and what failed is often its arguments: Claude Code refuses
     * arguments that aren't JSON before the browser ever runs the call. Drawn from those arguments,
     * a table waited "for complete table data" for good, and again after a reload. The result says
     * it failed, and the result is what a reload keeps. See `galleryCallFailure`.
     */
    const failure = galleryCallFailure(spec, props);
    if (failure) {
      return <FailedCard reason={failure} title={spec.title} />;
    }
    // From the polled grants, so a revocation shows before a new call starts. Unknown draws.
    const state = cardState(snapshot, spec.name, spec.title, props.toolCallId);
    if (typeof state === "object") {
      return <RefusedCard reason={state.refused} title={spec.title} />;
    }
    /*
     * A number, link or colour still arriving is held back; see `settledArgs`. Only while the
     * arguments are streaming (`inProgress`, not `executing`) in a row that can still receive them.
     */
    const complete = !(arriving && props.status === "inProgress");
    // Still being decided: the call has no answer yet in a turn that is still running.
    const decided = !(turnRunning && props.status !== "complete");
    return (
      <GalleryStreamingContext.Provider value={!complete}>
        <GalleryDecidedContext.Provider value={decided}>
          <Component {...settledArgs(props.args ?? {}, complete)} />
        </GalleryDecidedContext.Provider>
      </GalleryStreamingContext.Provider>
    );
  };
}

/**
 * 一次已经结束的 gallery 调用为什么什么都没画出来；它不是这种情况就是 undefined。
 *
 * 失败的常常是参数：Claude Code 会在浏览器执行调用之前拒绝不是合法 JSON 的参数。照那些参数去画，
 * 表格就一直「正在等待完整的表格数据…」，重新打开对话也一样。结果说它失败了，而结果正是重新打开时
 * 保留下来的东西。还在流式输出或执行中的调用不算。
 *
 * 决策类组件只在参数读不懂时才算：等待时被停掉的决策也会以失败结果结束，但它的参数没问题，
 * 卡片上那个问题仍然是主人被问到的问题，照常画。
 */
export function galleryCallFailure(
  spec: GalleryComponent,
  call: { status?: unknown; args?: unknown; result?: unknown },
): string | undefined {
  if (call.status !== "complete") return undefined;
  /*
   * 假设：卡片类调用成功时的结果（`spec.confirmation` 或默认确认）和拒绝（`NOT_SHOWN` 开头）都不以
   * `Error: ` 开头。`browserCallFailed` 把 `Error: ` 开头的结果算作运行时库跑不了的调用；哪天某个
   * 组件的确认文案以它开头，这里就会把成功画成「没能显示」。
   */
  if (
    !browserCallFailed(
      typeof call.result === "string" ? call.result : undefined,
    )
  )
    return undefined;
  const fit = argumentsFit(spec, call.args);
  if (spec.kind === "decision") return fit === false ? UNREADABLE : undefined;
  return fit === false ? UNREADABLE : WENT_WRONG;
}

/**
 * Whether a call's arguments are what the component takes, or `undefined` when its schema can't say
 * at once. Asked only of a call that is over, to say why it drew nothing.
 */
function argumentsFit(
  spec: GalleryComponent,
  args: unknown,
): boolean | undefined {
  const verdict = spec.parameters?.["~standard"]?.validate(args ?? {});
  if (!verdict || verdict instanceof Promise) return undefined;
  return !verdict.issues;
}

function GrantedDecision({
  spec,
  held,
  store,
}: {
  spec: GalleryComponent;
  held: Map<string, string>;
  store: GrantStore;
}) {
  useDecisionTool(spec, store, held);
  return null;
}

type FrontendTool = Parameters<typeof useFrontendTool>[0];

/**
 * The removal the SDK's `useHumanInTheLoop` does on unmount, which `useDecisionTool` copies the rest
 * of: without it a decision's renderer stayed registered after the gallery tools went away, drawing
 * from a grant store nobody updated any more.
 */
export function useForgetRenderOnUnmount(
  name: string,
  core: { removeHookRenderToolCall(name: string, agentId?: string): void },
) {
  useLayoutEffect(
    () => () => core.removeHookRenderToolCall(name),
    [core, name],
  );
}

/** `useFrontendTool`, and its renderer removed again on unmount, as `useHumanInTheLoop` does. */
function useHumanInTheLoopTool(tool: FrontendTool) {
  const { copilotkit: copilotCore } = useChatRuntime();
  useFrontendTool(tool);
  useForgetRenderOnUnmount(tool.name, copilotCore);
}

/**
 * A decision tool: the run waits until the person answers on the card.
 *
 * REGISTERED THROUGH `useFrontendTool`, NOT `useHumanInTheLoop`, AND THAT IS THE FIX. The SDK's
 * human-in-the-loop hook wraps the render in a component of its own that is rebuilt whenever the
 * tool's description changes (1.83.0: a `useCallback` over `tool.description`). Ours changes from
 * the built-in words to the published ones exactly when the grants load, so a decision on screen was
 * torn down at that moment, and again on a revoke. This is that hook's answer-and-wait handler, with
 * our render created once.
 *
 * ONE WAITING CALL PER TOOL CALL, NOT ONE PER TOOL. The SDK's hook keeps a single answer slot, which
 * is enough while only the conversation on screen is offered a decision. Every run of a Bot holding
 * it is offered one now (`bot-offer.ts`), on screen or not, so two can wait at once: a second call
 * took the slot, the first never heard back, and the answer given on one card went to whichever call
 * had asked last, which could be another conversation's. Each call waits under its own id, and each
 * card answers its own.
 *
 * `register` is the SDK hook (with its unmount cleanup) in the app and a recorder in the tests. Exported for its tests.
 */
export function useDecisionTool(
  spec: GalleryComponent,
  store: GrantStore,
  held: Map<string, string>,
  register: (tool: FrontendTool) => void = useHumanInTheLoopTool,
) {
  const description = held.get(spec.name);
  // Absent in tests that register a decision on its own; then nothing is held back.
  const queryClient = useContext(QueryClientContext);
  // The calls waiting for an answer, by tool call id: how to answer each, and how to stop listening.
  const waitingRef = useRef(
    new Map<string, { resolve: (result: unknown) => void; stop: () => void }>(),
  );

  const respond = useCallback(async (result: unknown, toolCallId = "") => {
    const waiting = waitingRef.current.get(toolCallId);
    if (!waiting) return;
    waitingRef.current.delete(toolCallId);
    waiting.stop();
    waiting.resolve(result);
  }, []);

  /*
   * 员工的「向你确认」卡：同一个动作已经在等系统审批时不画，也不挂起，直接回给员工固定的那句话
   * （spec §5.6、§14 问题 4）。先看审批收件箱查询的缓存；缓存没有，照常等回答，同时再读一次最新的收件箱
   * （它每 10 秒才轮询一次，同一条消息里刚被拦下的那一步多半还没读到），读到了且这张卡还没人回答，就回
   * 那句话。读不到收件箱就照常画卡。只看这一条，不看参数里的 `command`（计划「自定」）。
   */
  const gated = spec.name === "askApproval" ? queryClient : null;
  const handler = useCallback(
    async (_args: unknown, context: ToolCallContext = {}) => {
      const holding = gated ? heldBySystemApproval(context) : undefined;
      const cached = gated?.getQueryData(approvalInboxOptions().queryKey);
      if (holding?.(cached)) return HELD_BY_SYSTEM_APPROVAL;
      return new Promise<unknown>((resolve, reject) => {
        const signal = context.signal;
        if (signal?.aborted) {
          reject(new Error("Human-in-the-loop interaction aborted"));
          return;
        }
        const id = context.toolCall?.id ?? "";
        const onAbort = () => {
          if (waitingRef.current.get(id)?.resolve === resolve)
            waitingRef.current.delete(id);
          reject(new Error("Human-in-the-loop interaction aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const stop = () => signal?.removeEventListener("abort", onAbort);
        waitingRef.current.set(id, { resolve, stop });
        if (!gated || !holding) return;
        void gated
          .fetchQuery({ ...approvalInboxOptions(), staleTime: 0 })
          .then((inbox) => {
            if (!holding(inbox)) return;
            if (waitingRef.current.get(id)?.resolve !== resolve) return;
            waitingRef.current.delete(id);
            stop();
            resolve(HELD_BY_SYSTEM_APPROVAL);
          })
          .catch(() => undefined);
      });
    },
    [gated],
  );

  // Created once, for the same reason as `makeGalleryRender`.
  const [Render] = useState(() => makeDecisionRender(spec, store, respond));

  register({
    name: spec.name,
    description: description ?? spec.description,
    parameters: spec.parameters,
    type: "human-in-the-loop",
    handler,
    render: Render,
  } as FrontendTool);
}

/**
 * 这次调用所在的对话和同一条助手消息里的工具调用，交给 `systemApprovalHolding` 判定；拿不到对话就是
 * undefined（不判定，照常画卡）。
 *
 * 都取自 SDK 交给处理函数的运行时 agent（`ToolCallContext.agent`，即 ag-ui 的 `AbstractAgent`）：
 * `agent.threadId` 是对话，系统审批的 `action.threadId` 记的就是它（`approval-context.ts` 送审时用的同一个
 * 值）；`agent.messages` 里 `toolCalls` 含这次调用 id 的那条助手消息，它的全部 `toolCalls` 就是兄弟调用。
 * 找不到那条消息时只用这次调用自己的 id。
 */
function heldBySystemApproval(context: ToolCallContext) {
  const threadId = context.agent?.threadId;
  const id = context.toolCall?.id;
  if (!threadId || !id) return undefined;
  const message = context.agent?.messages?.find(
    (candidate) =>
      candidate.role === "assistant" &&
      candidate.toolCalls?.some((call) => call.id === id),
  );
  const calls =
    message?.role === "assistant" && message.toolCalls
      ? message.toolCalls.map((call) => call.id)
      : [id];
  return (inbox: Parameters<typeof systemApprovalHolding>[0]) =>
    systemApprovalHolding(inbox, threadId, calls);
}

/**
 * The card a decision draws, made once per component.
 *
 * It can answer only while the call is executing, as the SDK's own decisions do. While the grants
 * are unknown it draws without `respond`, which the decision components read as "not yet": the
 * person sees what is being asked and cannot answer until the Bot is known to be allowed to ask.
 * Then the same card enables in place. Exported for its tests.
 */
export function makeDecisionRender(
  spec: GalleryComponent,
  store: GrantStore,
  respond: (result: unknown, toolCallId?: string) => Promise<void>,
) {
  const Component = spec.Component;
  return function DecisionRender(props: Record<string, unknown>) {
    const snapshot = useSyncExternalStore(
      store.subscribe,
      store.get,
      store.get,
    );
    // This card answers its own call, and only that one.
    const toolCallId =
      typeof props.toolCallId === "string" ? props.toolCallId : "";
    const answerThisCall = useCallback(
      (result: unknown) => respond(result, toolCallId),
      [toolCallId],
    );
    const answer = props.status === "executing" ? answerThisCall : undefined;
    /*
     * Failed on arguments it can't be drawn from: an empty question with its buttons off, for good.
     * Only then. A decision stopped while it waited also ends in a failed result, and its card,
     * drawn from arguments that were fine, is still what the person was asked.
     */
    const failure = galleryCallFailure(spec, props);
    if (failure) return <FailedCard reason={failure} title={spec.title} />;
    const state = cardState(snapshot, spec.name, spec.title);
    if (state === "draw") return <Component {...props} respond={answer} />;
    if (state === "wait-for-grant") {
      return <Component {...props} respond={undefined} />;
    }
    return (
      <RefusedDecision
        {...(snapshot.grants.status === "failed"
          ? { reason: COULDNT_CHECK(spec.title) }
          : {})}
        respond={answer}
        title={spec.title}
      />
    );
  };
}

/**
 * A decision the Bot was not allowed to ask for.
 *
 * Decision tools suspend the run, so a refusal must also answer the tool call.
 */
function RefusedDecision({
  title,
  respond,
  reason = `${title} is not available to this Bot at the moment, so the person was not asked. An administrator grants components per Bot, and can unpublish one for every Bot at once.`,
}: {
  title: string;
  respond?: (result: unknown) => Promise<void>;
  reason?: string;
}) {
  useEffect(() => {
    if (!respond) return;
    void respond(reason).catch(() => {
      // The run being gone is not a failure worth reporting: there is nothing left to answer.
    });
  }, [respond, reason]);

  return <RefusedCard reason={reason} title={title} />;
}
