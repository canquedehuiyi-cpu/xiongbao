import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { NextStepEnding } from "@xiongbao/shared/next-steps";
import { connectorName } from "@xiongbao/shared/tool-name";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Streamdown } from "streamdown";
import { ExternalMark } from "@/components/agents/external/external-marks";
import {
  answerIdOf,
  isAnswerId,
  QuestionNotice,
  questionAnsweredBefore,
  type WaitingQuestion,
} from "@/components/approvals/question-notice";
import { GroupTurnArtifacts } from "@/components/channels/turn-artifacts";
import {
  BearMascot,
  WorkbenchEmpty,
} from "@/components/layout/workbench-empty";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import {
  MessageContent,
  MessageHeader,
  Message as MessageRow,
} from "@/components/ui/message";
import type { AcpHarness } from "@/lib/agents/external";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  type ApprovalInboxData,
  answerPersonQuestionMutationOptions,
  approvalInboxOptions,
} from "@/lib/approvals";
import { usePageAccount } from "@/lib/auth/page-account";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { ConversationWorkingContext } from "@/lib/channels/conversation-working";
import { requestNextStepsMutationOptions } from "@/lib/channels/mutations";
import {
  addressedNextSteps,
  endingOf,
  nextStepsAreCurrent,
} from "@/lib/channels/next-step-ending";
import { nextStepsQueryOptions } from "@/lib/channels/queries";
import { CONTINUE_TEXT } from "@/lib/channels/step-limit";
import {
  newUnsent,
  type Sending,
  type Settled,
  sendUnsent,
  type UnsentMessage,
  type UnsentPlace,
} from "@/lib/channels/unsent";
import { useUnsent } from "@/lib/channels/use-unsent";
import { RequestError } from "@/lib/client";
import {
  type GroupMessage,
  groupKeys,
  groupQueryOptions,
  sendGroupMessageMutationOptions,
} from "@/lib/groups";
import {
  markdownComponents,
  markdownPlugins,
  replyRemarkPlugins,
} from "@/lib/markdown";
import { newId } from "@/lib/new-id";
import { startRunMutationOptions } from "@/lib/pipelines/mutations";
import { pipelineTemplatesQueryOptions } from "@/lib/pipelines/queries";
import { useUserPreferences } from "@/lib/settings/message-list";
import { type DeliveryMark, readDeliveryMark } from "@/lib/tasks/delivery-chat";
import { wakerGroupsQueryOptions } from "@/lib/waker-groups/queries";
import {
  DeliveryChatCards,
  GroupDeliveryMark,
} from "@/skins/xiongbao/delivery-chat";
import { AcpGroupPermissionLine } from "./acp-group-line";
import { ChannelAvatar } from "./avatar";
import { Queued, WorkingSpinner } from "./chat-transcript";
import {
  Composer,
  type ComposerFill,
  type CrewOption,
  toAgentOptions,
  toGroupOptions,
  withGroupMembers,
} from "./composer";
import { saveReturnPoint, takeReturnPoint } from "./composer/draft";
import { NextStepChips } from "./composer/next-step-chips";
import { SendFailureError } from "./composer/queue-recovery";
import { GroupPlans } from "./pinned-plans";
import { StepLimitNote } from "./step-limit-note";
import { TeamBotConsentCard } from "./team-bot-consent";
import { ThinkingBlock } from "./thinking-block";

/** 启动流程没有编号可问，断在路上时只能请人自己去看一眼。 */
const CREW_UNCLEAR =
  "说不准流程开始了没有。先到「组团流程」里看一眼有没有新的一次运行，再决定要不要重新发送。";

/** Whether `groupId` is the group this channel is the chat of. */
function isThisChat(
  crews: readonly { id: string; channelId?: string | null }[] | undefined,
  groupId: string,
  channelId: string,
) {
  return (
    crews?.some(
      (crew) => crew.id === groupId && crew.channelId === channelId,
    ) ?? false
  );
}

/**
 * One conversation with several Bots, read from the server's shared transcript.
 *
 * Not the agent SDK chat. Each Bot answers in a thread of its own on the server, so there is no one
 * agent for a browser run to bind to; the person posts a message, the server runs every addressed
 * Bot through the ordinary headless AG-UI path, and this draws what each of them said, attributed.
 * `@Name` in the composer addresses one Bot; otherwise every Bot answers, one after another.
 *
 * A Bot here can ask the person something (`ask_person`), as it can in a conversation of its own.
 * The question waits above the composer, and what the person sends while it does is their answer,
 * unless they address another Bot. The server puts the answer in the transcript and runs the Bot
 * that asked on it (`approvals/questions.ts`).
 */
export function GroupChat({ channelId }: { channelId: string }) {
  const queryClient = useQueryClient();
  const group = useQuery(groupQueryOptions(channelId));
  const me = useQuery(currentUserQueryOptions()).data;
  /*
   * The crews this person can start a flow from, as `@` options.
   *
   * One entry per template rather than per crew, because a crew with three flows is three different
   * answers to "@组" and picking one should not be a guess. The name carries the flow only when the
   * crew has more than one, so the common single-flow crew stays as short as the coworker beside it.
   */
  const crews = useQuery(wakerGroupsQueryOptions());
  const templates = useQuery(pipelineTemplatesQueryOptions());
  const startRun = useMutation(startRunMutationOptions(queryClient));
  /*
   * The flow this person just started from here, until they dismiss it or say something else.
   *
   * Starting a crew posts nothing into this transcript — the steps are not lines in this conversation —
   * and without this the composer simply empties, which reads exactly like a message that was lost.
   */
  const [started, setStarted] = useState<{
    label: string;
    runId: string;
  } | null>(null);
  const crewOptions: CrewOption[] = [...(templates.data ?? [])]
    // This chat's own group first: it is the one a person here means by 「@组」.
    .sort(
      (a, b) =>
        Number(isThisChat(crews.data, b.groupId, channelId)) -
        Number(isThisChat(crews.data, a.groupId, channelId)),
    )
    .flatMap((template) => {
      const crew = (crews.data ?? []).find(
        (entry) => entry.id === template.groupId,
      );
      if (!crew) return [];
      const siblings = (templates.data ?? []).filter(
        (other) => other.groupId === template.groupId,
      ).length;
      return [
        {
          templateId: template.id,
          label: siblings > 1 ? `${crew.name} · ${template.name}` : crew.name,
          description: `启动流程 · ${template.steps.length} 步`,
        },
      ];
    });
  const send = useMutation(
    sendGroupMessageMutationOptions(queryClient, channelId),
  );
  const bots = group.data?.bots ?? [];
  const roster = toAgentOptions(bots);
  const names = new Map(bots.map((bot) => [bot.id, bot.name]));
  // A colleague's line is signed with the name the group already lists for them.
  const people = new Map(
    (group.data?.people ?? []).map((person) => [
      person.userId,
      person.name ?? person.email,
    ]),
  );
  const messages = group.data?.messages ?? [];
  const deliveryOf = groupDeliveryCards(messages);
  const working = messages.some(
    (message) => message.status === "running" || message.status === "queued",
  );
  /*
   * 最后一轮里有员工跑满了步数被收尾（期一）：末尾一行「已用完 N 步 · 继续」，按下就按群里点名的方式发给它。
   * 按下就收起（记下是哪一行触的顶），没发出去时放回；新的一轮一开始它本来就不会再出现。
   */
  const stepLimit = groupStepLimit(messages);

  /*
   * 下一步提示欠不欠这一轮（见下面 `offerNextSteps`）：这一轮是本标签页看着跑的，才在它走完时要一次。两种
   * 看着：这里发出了一句（发送、按「继续」、回答问题），或者打开后读到了员工在跑。
   *
   * 发出那一刻就记，不等发送成功：发送的收尾会把群重读一遍，那一遍里这一轮可能已经出错收尾了，员工在跑的样子
   * 一次也没读到；等成功了再记，那一遍早已画完，就再没有机会要。所以同时记下发出时群里的最后一行
   * （`watchedAfter`）：最后一行还是它，读到的就还是上一轮，不算这一轮走完。发送失败就不欠了。
   */
  const watchedTurn = useRef(false);
  const watchedAfter = useRef<string | null>(null);
  const watchFromHere = () => {
    watchedTurn.current = true;
    watchedAfter.current = messages.at(-1)?.id ?? null;
  };
  const unwatch = () => {
    watchedTurn.current = false;
    watchedAfter.current = null;
  };

  const [continuedFrom, setContinuedFrom] = useState<string | null>(null);
  const continueAfterLimit = (limit: GroupStepLimit) => {
    setContinuedFrom(limit.messageId);
    const name = names.get(limit.agentId) ?? "";
    watchFromHere();
    const go = newUnsent({
      text: name ? `@${name} ${CONTINUE_TEXT}` : CONTINUE_TEXT,
      agentId: limit.agentId,
    });
    void post(go, async ({ id }) => {
      await send.mutateAsync({ id, text: go.text, agentId: limit.agentId });
    }).catch(() => setContinuedFrom(null));
  };

  const inbox = useQuery(approvalInboxOptions());
  const question = groupQuestion(inbox.data, channelId);
  // The Bot whose conversation it is: for a hand-off, the one that handed the work on.
  const askerId = question?.conversationBotId ?? question?.botId;
  const asker = useQuery(agentListQueryOptions()).data?.find(
    (bot) => bot.id === askerId,
  );
  const answer = useMutation(answerPersonQuestionMutationOptions(queryClient));
  const answerTo = async (
    text: string,
    asked: WaitingQuestion,
    sending: Sending,
  ) => {
    sending.as(answerIdOf(asked));
    watchFromHere();
    await answer.mutateAsync({ id: asked.id, response: text });
    // The answer is in the transcript now, and the Bot's turn on it is queued.
    await queryClient.invalidateQueries({
      queryKey: groupKeys.detail(channelId),
    });
  };

  /** 一句话怎么发：启动流程、回答员工的提问、或者发到群里。从输入框来的、本人按了重新发送的都走这里。 */
  const dispatch = async (
    {
      text,
      agentId,
      crewTemplateId,
    }: Pick<UnsentMessage, "text" | "agentId" | "crewTemplateId">,
    sending: Sending,
  ) => {
    /*
     * A crew answers nothing on its own, so this is not a turn: the words become the task the
     * flow runs with, the crew's own steps decide who speaks, and nothing is posted into this
     * transcript as a reply to this message. The mention is cut out by its exact label because
     * a crew or flow name may contain a space, which no prefix pattern could strip safely.
     */
    if (crewTemplateId) {
      const option = crewOptions.find(
        (entry) => entry.templateId === crewTemplateId,
      );
      const run = await startRun
        .mutateAsync({
          templateId: crewTemplateId,
          task: option ? text.replace(`@${option.label}`, "").trim() : text,
        })
        .catch((error: unknown) => {
          if (error instanceof RequestError) throw error;
          // It answered, and the answer was cut short: the flow may well have started.
          throw new SendFailureError(CREW_UNCLEAR, {
            outcome: "unknown",
          });
        });
      setStarted({ label: option?.label ?? "群组", runId: run.runId });
      return;
    }
    setStarted(null);
    const again = sending.before.some(isAnswerId);
    const asked = again
      ? questionAnsweredBefore(
          await queryClient
            .fetchQuery({ ...approvalInboxOptions(), staleTime: 0 })
            .catch(() => inbox.data),
          channelId,
          sending.before,
        )
      : !agentId || agentId === askerId
        ? question
        : undefined;
    if (asked) {
      await answerTo(text, asked, sending);
      return;
    }
    // An answer whose question is over goes as a message of its own, under an id of its own.
    const id = isAnswerId(sending.id) ? newId() : sending.id;
    sending.as(id);
    watchFromHere();
    await send.mutateAsync({ id, text, agentId: agentId ?? null });
  };

  /*
   * 一句话从发出到确认送到都留着（`lib/channels/unsent.ts`）。服务器拒绝了的，字还给输入框；断在路上的，留成
   * 对话末尾的一条，问过服务器没收到，才由本人重新发送。
   */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const accountId = usePageAccount();
  const place = useMemo<UnsentPlace>(
    () =>
      accountId
        ? { accountId, channelId }
        : { accountId: "", channelId, pageOnly: true },
    [accountId, channelId],
  );
  const tell = useCallback(
    (settled: Settled) => {
      if (settled.taken.length > 0)
        void queryClient.invalidateQueries({
          queryKey: groupKeys.detail(channelId),
        });
    },
    [queryClient, channelId],
  );
  const post = async (
    message: UnsentMessage,
    go: (sending: Sending) => Promise<void>,
    /** 从哪儿来就还给哪儿；重新发送的没有地方还。 */
    back = true,
  ) => {
    try {
      const outcome = await sendUnsent(place, [message], go, {
        ...(back
          ? { box: () => (mounted.current ? message.id : undefined) }
          : {}),
        sameId: true,
        tell,
      });
      if (outcome === "sent") return;
      // 那一条自己写着怎么了，输入框上方不再说一遍。
      unwatch();
      send.reset();
      answer.reset();
      startRun.reset();
    } catch (error) {
      unwatch();
      throw error;
    }
  };
  const unsent = useUnsent(place, {
    send: (message) =>
      post(message, (sending) => dispatch(message, sending), false),
    tell,
  });

  /*
   * 下一步提示：一轮走完后，输入框里一句灰字、上方两个按钮，按一下只把字填进输入框，从不发送。
   *
   * 群里一轮走完是「全员停下」：没有回复还在跑或排着（`working` 由真变假）。只有本标签页看着这一轮跑完才去要
   * （`POST`，服务器调一次模型）：这里发出了这一轮，或者员工在跑的样子是打开后读到的，不是打开时缓存里留的
   * （`watchedTurn`、`updatedAfterMount`）。
   * 打开一个早已跑完的群、刷新都只读服务器的缓存（`GET`）。群里几个人的标签页都看着时各发一次，服务器按这一轮
   * 合并、缓存，模型只调一次。开关关着、没有员工（输入框不能用）、有问题挂着时都不要。
   */
  const preferences = useUserPreferences().data;
  const nextStepsOn = preferences?.nextStepSuggestions === true;
  const requestNextSteps = useMutation(
    requestNextStepsMutationOptions(queryClient),
  );
  const latest = useRef({ messages, working, nextStepsOn, hasBots: false });
  latest.current = {
    messages,
    working,
    nextStepsOn,
    hasBots: bots.length > 0,
  };
  const offerNextSteps = async () => {
    const before = latest.current;
    if (!before.nextStepsOn || !before.hasBots) return;
    const ending = groupTurnEnding(before.messages);
    if (ending === null) return;
    /*
     * 收件箱是轮询的，问出问题的员工就停在那个问题上，所以现读一次再看有没有问题挂着；读不到就用手上的。
     */
    const inbox = await queryClient
      .fetchQuery({ ...approvalInboxOptions(), staleTime: 0 })
      .catch(() =>
        queryClient.getQueryData<ApprovalInboxData>(
          approvalInboxOptions().queryKey,
        ),
      );
    if (groupQuestion(inbox, channelId)) return;
    // 读收件箱的这一会儿又开了一轮：这一轮的提示不要了，等那一轮走完。
    const now = latest.current;
    if (now.working || now.messages.at(-1)?.id !== before.messages.at(-1)?.id)
      return;
    requestNextSteps.mutate({ channelId, ending });
  };
  const offerNextStepsRef = useRef(offerNextSteps);
  offerNextStepsRef.current = offerNextSteps;

  /*
   * The inbox is read every 10 s, and a Bot that asks ends its turn on the question. Read again the
   * moment the Bots stop, so the question is above the composer when the reply that asks it is.
   *
   * 下一步提示在这一轮走完的那一刻要，只要这一轮是本标签页看着跑的（`watchedTurn`，见上）。走完通常就是全员停下
   * 的这一刻；有回复停在等人（等主人确认能不能发到群里）时，等它有了结果才算走完（`groupTurnEnding`）。
   */
  const wasWorking = useRef(working);
  /*
   * 群真的在打开后重读过（`dataUpdatedAt` 比打开时新）。`isFetchedAfterMount` 不行：一次失败的重读也算数，
   * 那时手上的还是打开时缓存里留的样子。
   */
  const [dataAtMount] = useState(group.dataUpdatedAt);
  const updatedAfterMount = group.dataUpdatedAt > dataAtMount;
  const turnEnding = groupTurnEnding(messages);
  const newestId = messages.at(-1)?.id ?? null;
  useEffect(() => {
    if (working && updatedAfterMount) {
      watchedTurn.current = true;
      watchedAfter.current = null;
    }
    if (wasWorking.current && !working)
      void queryClient.invalidateQueries({
        queryKey: approvalInboxOptions().queryKey,
      });
    wasWorking.current = working;
    if (
      watchedTurn.current &&
      turnEnding !== null &&
      newestId !== watchedAfter.current
    ) {
      watchedTurn.current = false;
      watchedAfter.current = null;
      void offerNextStepsRef.current();
    }
  }, [working, updatedAfterMount, turnEnding, newestId, queryClient]);

  /*
   * 下一步提示显示与否。读的是这个群自己的缓存，而且只认为群里现在最后一行写的那份（`nextStepsAreCurrent`）。
   * 员工在干活、这一轮还有回复在等人、问题抽屉开着、正在发送或回答时都不出。
   *
   * 输入框一有字就收起，清空也不回来，直到下一轮：员工没在干活时输入框里有过字，就记下群里此刻的最后一行
   * （`typedAfter`）；最后一行还是它，提示就不出。和单聊（`channel-chat.tsx`）同一个记法。不出时不给
   * `suggestion`，`Composer` 那边按句子记的记号也跟着清掉，下一轮同一句话照样能出。
   */
  const nextStepsCache = useQuery(
    nextStepsQueryOptions(channelId, nextStepsOn && bots.length > 0),
  ).data;
  const [composerEmpty, setComposerEmpty] = useState(true);
  const [typedAfter, setTypedAfter] = useState<string | null>(null);
  const composerFill = useRef<ComposerFill>(null);
  const lastMessageId = messages.at(-1)?.id ?? "";
  if (!working && !composerEmpty && typedAfter !== lastMessageId)
    setTypedAfter(lastMessageId);
  const offeredNextSteps =
    nextStepsOn &&
    bots.length > 0 &&
    nextStepsCache &&
    !working &&
    turnEnding !== null &&
    !question &&
    !send.isPending &&
    !answer.isPending &&
    composerEmpty &&
    typedAfter !== lastMessageId &&
    nextStepsAreCurrent(
      messages.map((message) => ({
        id: message.id,
        role: message.agentId === null ? "user" : "assistant",
      })),
      nextStepsCache.messageId,
    )
      ? addressedNextSteps(nextStepsCache.suggestions, messages, names)
      : null;

  /*
   * LAND AT THE BOTTOM BEFORE THE FIRST PAINT, THEN FOLLOW ONLY A READER WHO IS STILL THERE.
   *
   * This was `scrollIntoView` in a `useEffect`, which runs after the browser has painted: every
   * group chat showed its top for a frame and then jumped. A layout effect moves it before paint.
   * And it followed every new line unconditionally, pulling somebody reading an earlier answer back
   * down each time a Bot spoke; `atBottom` is where the reader was at their last scroll.
   */
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const atBottom = useRef(true);
  // Once per mount, which is once per channel: the route keys `GroupChat` on its channel id.
  const landed = useRef(false);
  // Back in a conversation, so settings no longer offers the way back (the composer here has no channel).
  useEffect(() => {
    if (me?.id) takeReturnPoint({ accountId: me.id });
  }, [me?.id]);
  const newest = messages.at(-1);
  const newestIsMine = newest !== undefined && newest.ownerUserId === me?.id;
  const lastKey = `${messages.length}:${newest?.status ?? ""}`;
  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (element === null || lastKey === "0:") return;
    if (
      shouldFollowGroup({
        landed: landed.current,
        atBottom: atBottom.current,
        newestIsMine,
      })
    ) {
      element.scrollTop = element.scrollHeight;
      landed.current = true;
      atBottom.current = true;
    }
  }, [lastKey, newestIsMine]);
  // One that did not go stands at the end: the person just pressed Send and is looking for it there.
  const newestUnsent = unsent.kept.at(-1)?.id;
  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (newestUnsent && element) element.scrollTop = element.scrollHeight;
  }, [newestUnsent]);

  if (group.isPending) return null;
  if (group.isError)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <BearMascot mood="naughty" size={45} />
        <p className="font-medium text-[14px] text-signal-ink" role="alert">
          {group.error.message}
        </p>
      </div>
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 每位员工各自的计划，钉在对话区顶部（期二）。 */}
      <GroupPlans bots={bots} meId={me?.id} messages={messages} />
      <div
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(event) => {
          atBottom.current = isNearBottom(event.currentTarget);
        }}
        ref={viewportRef}
      >
        <div
          className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-6"
          data-transcript-column
        >
          {messages.length === 0 ? (
            <WorkbenchEmpty
              description="每位员工都会依次回答；想只问其中一位，就 @它的名字。"
              title={`跟${bots.map((bot) => bot.name).join("和")}说点什么`}
            />
          ) : null}
          {/* 有回复还在跑或排着时，接活回执不说「本轮结束，任务受阻」：见 `ConversationWorkingContext`。 */}
          <ConversationWorkingContext.Provider value={working}>
            {messages.map((message) => (
              <GroupLine
                key={message.id}
                message={message}
                onLeave={() => {
                  if (me?.id) saveReturnPoint(channelId, { accountId: me.id });
                }}
                name={
                  message.agentId
                    ? (names.get(message.agentId) ?? "一位员工")
                    : message.ownerUserId === me?.id
                      ? "你"
                      : (people.get(message.ownerUserId) ?? "一位同事")
                }
                answeredBy={
                  // 外部员工自己的回答记在它自己的行里，不是谁「代答」的。
                  message.answeredBy && message.answeredBy !== message.agentId
                    ? (names.get(message.answeredBy) ?? "另一位员工")
                    : undefined
                }
                harness={
                  message.agentId
                    ? bots.find((bot) => bot.id === message.agentId)?.harness
                    : undefined
                }
                ownerName={people.get(message.ownerUserId)}
                mine={message.ownerUserId === me?.id}
                delivery={deliveryOf.get(message.id)}
                meId={me?.id}
              />
            ))}
          </ConversationWorkingContext.Provider>
          {/* 这一轮员工留在电脑上的文件，各带下载链接。 */}
          <GroupTurnArtifacts
            channelId={channelId}
            messages={messages}
            nameOf={(botId) => names.get(botId)}
          />
          {stepLimit && continuedFrom !== stepLimit.messageId ? (
            <StepLimitNote
              onContinue={() => continueAfterLimit(stepLimit)}
              steps={stepLimit.steps}
            />
          ) : null}
          {unsent.kept.map((message) => (
            <Queued
              attachments={message.attachments}
              key={message.id}
              hereOnly={message.hereOnly}
              lostFiles={message.lostFiles}
              onRemove={() => unsent.remove(message.id)}
              onRetry={() => void unsent.resend(message.id)}
              {...(message.reason ? { reason: message.reason } : {})}
              retryDisabled={
                unsent.resending || send.isPending || answer.isPending
              }
              status={message.status}
              text={message.text}
            />
          ))}
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl px-4 pb-4">
        {send.error ? (
          <p className="pb-2 text-sm text-destructive" role="alert">
            {send.error.message}
          </p>
        ) : null}
        {startRun.error ? (
          <p className="pb-2 text-sm text-destructive" role="alert">
            {startRun.error.message}
          </p>
        ) : null}
        {started ? (
          <FlowStartedNotice
            label={started.label}
            runId={started.runId}
            onDismiss={() => setStarted(null)}
          />
        ) : null}
        {/* Who is in the group, and adding someone, moved to the top bar (`GroupPeopleButton`). */}
        {answer.error ? (
          <p className="pb-2 text-sm text-destructive" role="alert">
            {answer.error.message}
          </p>
        ) : null}
        {/* The same drawer a conversation with one Bot draws its question in. */}
        {question ? (
          <div
            className="mx-5 -mb-4 rounded-t-2xl border border-border border-b-0 bg-muted pb-4"
            data-slot="composer-drawer"
          >
            <QuestionNotice
              avatarSeed={asker?.avatarSeed || (askerId ?? question.id)}
              botName={
                (askerId && names.get(askerId)) || asker?.name || "一位员工"
              }
              onAnswered={(text) =>
                post(newUnsent({ text }), (sending) =>
                  answerTo(text, question, sending),
                )
              }
              question={question}
            />
          </div>
        ) : null}
        {/* 下一步提示的其余两句。问题挂着时不出，所以和上面的问题抽屉不会同时在。 */}
        {offeredNextSteps ? (
          <NextStepChips
            onPick={(text) => composerFill.current?.fill(text)}
            suggestions={offeredNextSteps.slice(1)}
          />
        ) : null}
        <Composer
          /*
           * Groups expand into their members (spec B1), but only the members who are in this
           * conversation: `@` here addresses one of its Bots, and a coworker outside it has no thread
           * here to answer in.
           */
          agents={withGroupMembers(roster, toGroupOptions(crews.data, roster))}
          className="relative mt-auto w-full"
          commands={[]}
          disabled={bots.length === 0}
          pending={send.isPending || answer.isPending || working}
          autoFocus
          // The same compact frame a one-to-one conversation uses.
          compact
          crews={crewOptions}
          {...(offeredNextSteps ? { suggestion: offeredNextSteps[0] } : {})}
          draftId={channelId}
          {...(accountId ? { accountId } : {})}
          fillRef={composerFill}
          onEmptyChange={setComposerEmpty}
          onSubmit={async (draft) => {
            if (!draft.text) return;
            await post(
              newUnsent({
                text: draft.text,
                agentId: draft.agentId,
                crewTemplateId: draft.crewTemplateId,
                commandIds: draft.commandIds,
                ...(draft.crewTemplateId ? { untraceable: CREW_UNCLEAR } : {}),
              }),
              (sending) => dispatch(draft, sending),
            );
          }}
        />
      </div>
    </div>
  );
}

/**
 * The one sentence a person gets back for starting a crew: which crew took it, and where the run is.
 *
 * `role="status"` rather than an alert — nothing went wrong, the work simply happens somewhere else.
 */
export function FlowStartedNotice({
  label,
  runId,
  onDismiss,
}: {
  label: string;
  runId: string;
  onDismiss: () => void;
}) {
  return (
    <p
      className="flex items-center gap-2 pb-2 text-sm text-muted-foreground"
      role="status"
    >
      <span>已交给「{label}」开始流程 ·</span>
      <Link className="underline" search={{ run: runId }} to="/pipelines">
        查看这次运行
      </Link>
      <button
        aria-label="关闭这条提示"
        className="ml-auto opacity-60 hover:opacity-100"
        onClick={onDismiss}
        type="button"
      >
        ×
      </button>
    </p>
  );
}

/**
 * The newest open question a Bot asked in this group, from an inbox read. Each Bot here asks from a
 * thread of its own, so it is found by the conversation, not by a thread.
 */
export function groupQuestion(
  inbox: ApprovalInboxData | undefined,
  channelId: string,
): WaitingQuestion | undefined {
  return inbox?.questions.find((question) => question.channelId === channelId);
}

/** 每行回复带的交付卡状态标记；形状不对的不画。 */
export function groupDeliveryCards(
  messages: readonly GroupMessage[],
): Map<string, DeliveryMark[]> {
  const cards = new Map<string, DeliveryMark[]>();
  for (const message of messages) {
    const marks = (message.delivery ?? []).flatMap(
      (entry) => readDeliveryMark(entry) ?? [],
    );
    if (marks.length > 0) cards.set(message.id, marks);
  }
  return cards;
}

/** 最后一轮里最后那位跑满步数的员工：哪一行、哪位、用了几步。 */
export type GroupStepLimit = {
  messageId: string;
  agentId: string;
  steps: number;
};

/**
 * 群里的「已用完 N 步 · 继续」给谁（期一）。和单聊一样只看最后一轮：最后一句人话之后的员工回复；人刚说了话、
 * 员工还没回，就已经是新的一轮了。这一轮里还有员工在跑或排着时不给。回复行上的 `stepLimit` 是服务器从那一轮的
 * `step-limit` 事件记下的（`server/src/channels/group.ts`）。
 */
export function groupStepLimit(
  messages: readonly GroupMessage[],
): GroupStepLimit | null {
  if (
    messages.some(
      (message) => message.status === "running" || message.status === "queued",
    )
  )
    return null;
  let found: GroupStepLimit | null = null;
  for (const message of messages) {
    if (message.agentId === null) {
      found = null;
      continue;
    }
    const steps = message.stepLimit?.steps;
    if (typeof steps === "number" && Number.isInteger(steps) && steps > 0)
      found = { messageId: message.id, agentId: message.agentId, steps };
  }
  return found;
}

/**
 * 群里最后一轮怎么结束的，随下一步提示的请求带给服务器。最后一轮是最后一句人话之后的员工回复，和
 * `groupStepLimit` 一样；有一条出错就是「出错」，有员工跑满步数是「步数用完」，否则是「做完」（`endingOf`）。
 *
 * 这一轮还没完时给 null：最后一行是人的话（员工还没回）、或者这一轮里还有回复在跑、在排、在等人（等主人确认能不能
 * 发到群里、外部员工等许可，都是要人先处理的）。服务器那边也只在最后一行是员工的终态回复时才出提示。
 */
export function groupTurnEnding(
  messages: readonly GroupMessage[],
): NextStepEnding | null {
  const newest = messages.at(-1);
  if (!newest || newest.agentId === null) return null;
  const turn = messages.slice(
    messages.findLastIndex((message) => message.agentId === null) + 1,
  );
  if (
    turn.some(
      (message) =>
        message.status !== "completed" && message.status !== "failed",
    )
  )
    return null;
  return endingOf({
    errored: turn.some((message) => message.status === "failed"),
    stepLimited: groupStepLimit(messages) !== null,
  });
}

/** One attributed line: a person's bubble, and a Bot's named reply on the left. */
export function GroupLine({
  message,
  name,
  answeredBy,
  harness,
  ownerName,
  mine,
  delivery,
  meId,
  onLeave,
}: {
  message: GroupMessage;
  name: string;
  answeredBy?: string;
  /** 外部员工是哪个智能体，名字旁画「外部员工 · Codex」。 */
  harness?: AcpHarness;
  /**
   * 这一行的主人（员工行就是替谁跑的那个人）怎么称呼：等他处理时对别人这样称呼他，交付状态行里「等<他>验收」。
   * 不知道名字时不带，各处用自己的兜底说法。
   */
  ownerName?: string;
  mine: boolean;
  /** 这一轮里员工走到哪一步的标记；完整的卡和按钮只给发起这一轮的人（`ownerUserId`）。 */
  delivery?: readonly DeliveryMark[];
  /** 读这一页的人，外部员工的许可状态行要知道他是不是招聘人。 */
  meId?: string;
  /** 从这一行里的卡片去设置之前调：记下要回到这个群。 */
  onLeave?: () => void;
}) {
  const mark = harness ? (
    <ExternalMark className="ml-1.5" external={{ harness }} />
  ) : null;
  // 外部员工在等它的招聘人确认一个操作（Task 12）：只有状态，没有内容。
  if (message.acpPermission && message.agentId)
    return (
      <MessageRow align="start" data-speaker={message.agentId}>
        <div className="shrink-0 pt-0.5">
          <ChannelAvatar participantIds={[message.agentId]} size={24} />
        </div>
        <MessageContent className="w-full">
          <MessageHeader className="px-0 font-medium text-[12px] text-muted-foreground">
            {name}
            {mark}
          </MessageHeader>
          <AcpGroupPermissionLine
            approvalId={message.approvalId}
            employee={name}
            line={message.acpPermission}
            meId={meId}
          />
        </MessageContent>
      </MessageRow>
    );
  if (message.agentId === null)
    return (
      <MessageRow align={mine ? "end" : "start"}>
        <MessageContent>
          {mine ? null : (
            <MessageHeader className="text-xs font-medium text-muted-foreground">
              {name}
            </MessageHeader>
          )}
          {/* Mine in the pale bubble; a colleague's on the quieter accent ground, left. */}
          <Bubble
            align={mine ? "end" : "start"}
            className={
              mine ? undefined : "*:data-[slot=bubble-content]:bg-accent"
            }
            variant={mine ? "user" : "muted"}
            // The person's own bubble, for the skins (the default skin's `--wb-me` gradient).
            {...(mine ? { "data-mine": "" } : {})}
          >
            <BubbleContent>
              <span className="whitespace-pre-wrap">{message.text}</span>
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </MessageRow>
    );
  return (
    <MessageRow align="start" data-speaker={message.agentId}>
      <div className="shrink-0 pt-0.5">
        <ChannelAvatar
          motion={
            message.status === "running" || message.status === "queued"
              ? "working"
              : undefined
          }
          participantIds={[message.agentId]}
          size={24}
        />
      </div>
      <MessageContent>
        <MessageHeader className="px-0 font-medium text-[12px] text-muted-foreground">
          {name}
          {mark}
          {answeredBy ? ` · 由${answeredBy}代答` : null}
          {/* 已经在往外说了、还没说完：名字旁边转着，和「思考中」前面那个是同一个。 */}
          {message.status === "running" && message.text ? (
            <span className="ml-1.5 inline-flex align-middle">
              <WorkingSpinner />
            </span>
          ) : null}
        </MessageHeader>
        {/* 这一轮的思考（期三），在回复上方，折起来；服务器写进回复行时这一轮已经想完了。 */}
        {message.reasoning?.text ? (
          <ThinkingBlock
            id={`group:${message.id}`}
            text={message.reasoning.text}
            thinking={false}
            {...(message.reasoning.ms === undefined
              ? {}
              : { ms: message.reasoning.ms })}
            truncated={message.reasoning.truncated === true}
          />
        ) : null}
        {(message.status === "running" || message.status === "queued") &&
        !message.text ? (
          <p
            className="tool-line-running flex items-center gap-1.5 text-sm text-muted-foreground"
            role="status"
          >
            <WorkingSpinner />
            思考中
          </p>
        ) : message.status === "waiting" && !mine ? (
          /*
           * 等的是别人（这一行的主人）：同事什么也不用做，只说在等谁、等什么，不写「需要你处理」，不给链接。
           */
          <p
            className="m-0 flex items-center gap-2 text-[13px] text-muted-foreground"
            data-waiting-other=""
            role="status"
          >
            <span
              aria-hidden="true"
              className="inline-block size-2 shrink-0 rounded-full bg-[color:var(--wb-amber,var(--signal))]"
            />
            {message.waitKind === "share"
              ? `${name}的回答要等 ${ownerName ?? "它的主人"} 确认能不能发到群里`
              : `${name}在等 ${ownerName ?? "它的主人"} 处理一件事`}
          </p>
        ) : message.status === "waiting" ? (
          // Waiting on a person: the attention treatment, with the way to act on it beside the reason.
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-[12px] border border-signal/30 bg-signal-soft px-3 py-2 text-[13px] leading-relaxed">
            <span className="font-medium text-signal-ink">需要你处理</span>
            <span className="min-w-0">
              {message.waitKind === "share"
                ? `${name}的回答要等你确认能不能发到群里，确认前群里看不到。`
                : (message.reason ?? "等你回应。")}
            </span>{" "}
            <Link
              className="font-medium underline underline-offset-2"
              to="/approvals"
              /*
               * The line knows which approval would resume it, so the link names it and the page
               * lands on that row. A durable wait has none -- nothing to land on -- and goes to the
               * list, which is where its answer is.
               */
              {...(message.approvalId
                ? { search: { focus: message.approvalId } }
                : {})}
            >
              去审批
            </Link>
          </p>
        ) : message.consent ? (
          // Only the person whose account it asked for can answer; everyone else sees the ask.
          mine ? (
            <TeamBotConsentCard
              botId={message.consent.botId}
              message={message.text}
              onLeave={onLeave}
              serverId={message.consent.serverId}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              已向同事请求授权，以便使用其本人的{" "}
              {connectorName(message.consent.serverId)} 账号。
            </p>
          )
        ) : message.status === "failed" ? (
          <p
            className="rounded-[12px] border border-signal/30 bg-signal-soft px-3 py-2 text-[13px] text-signal-ink"
            role="alert"
          >
            {message.text || "这位员工没能回答。"}
          </p>
        ) : (
          <Bubble
            align="start"
            aria-busy={message.status === "running"}
            variant="card"
            className="w-full max-w-full"
          >
            <BubbleContent className="w-full">
              <Streamdown
                components={markdownComponents}
                plugins={markdownPlugins}
                remarkPlugins={replyRemarkPlugins}
              >
                {message.text}
              </Streamdown>
            </BubbleContent>
          </Bubble>
        )}
        {delivery && delivery.length > 0 ? (
          <DeliveryChatCards>
            {delivery.map((mark) => (
              <GroupDeliveryMark
                agentName={name}
                key={`${mark.kind}:${mark.taskId}:${mark.at}`}
                mark={mark}
                ownerId={message.ownerUserId}
                ownerName={ownerName ?? "派活的人"}
              />
            ))}
          </DeliveryChatCards>
        ) : null}
      </MessageContent>
    </MessageRow>
  );
}

/**
 * Whether a scrolled element is close enough to its end to count as reading the newest line.
 *
 * Exported so it can be checked without mounting anything.
 */
export function isNearBottom(
  element: { scrollTop: number; scrollHeight: number; clientHeight: number },
  threshold = 80,
): boolean {
  return (
    element.scrollHeight - element.scrollTop - element.clientHeight <= threshold
  );
}

/**
 * Whether the group chat moves to its newest line.
 *
 * Always on opening, and always for the person's own message: they just sent it and are looking for
 * it. A Bot's line only for a reader already at the bottom, so somebody reading an earlier answer
 * keeps their place.
 *
 * Exported so it can be checked without mounting anything.
 */
export function shouldFollowGroup({
  landed,
  atBottom,
  newestIsMine,
}: {
  landed: boolean;
  atBottom: boolean;
  newestIsMine: boolean;
}): boolean {
  return !landed || atBottom || newestIsMine;
}
