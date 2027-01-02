import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import {
  type AcpApprovalCard,
  AcpPermissionCard,
  acpCardOf,
  acpRawText,
  decisionErrorText,
} from "@/components/channels/acp-cards";
import { HERE_ONLY_NOTE } from "@/components/channels/composer/queue-recovery";
import { Tag } from "@/components/resources/resource-kit";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useBotNames } from "@/lib/agents/bot-names";
import { useAnswerDraft } from "@/lib/answer-drafts";
import {
  type ApprovalDecision,
  answerPersonQuestion,
  approvalInboxOptions,
  decideApproval,
  offersStandingRule,
  POLICY_SOURCE_LABELS,
} from "@/lib/approvals";
import { atOnce } from "@/lib/at-once";
import { ApprovalContent } from "./approval-content";
import { approvalTargetName } from "./inline-approval";
import { isShareApproval, ShareApprovalCard } from "./share-approval-card";
import { afterChinese } from "./waiting";

/** Something that waits on the person: tactile governance plate with a clear left signal strip. */
const ATTENTION_CARD =
  "relative overflow-hidden rounded-[14px] border border-signal/35 border-l-[3px] border-l-signal bg-signal-soft shadow-[inset_0_1px_0_rgb(255_255_255/0.04)] transition-colors";

/** 一个提问下面的回答框和按钮。字在送到以前都留着（`answer-drafts.ts`）。 */
function AnswerBox({
  questionId,
  pending,
  onAnswer,
}: {
  questionId: string;
  pending: boolean;
  onAnswer: (response: string) => void;
}) {
  const [text, setText, hereOnly] = useAnswerDraft(questionId);
  return (
    <>
      <Textarea
        aria-label="你的回答"
        onChange={(event) => setText(event.target.value)}
        placeholder="你的回答"
        value={text}
      />
      {hereOnly ? (
        <p className="text-destructive text-sm" role="alert">
          {HERE_ONLY_NOTE}
        </p>
      ) : null}
      <div>
        <Button
          disabled={pending || !text.trim()}
          onClick={() => onAnswer(text)}
        >
          {pending ? "正在发送…" : "发送回答"}
        </Button>
      </div>
    </>
  );
}

/**
 * What waits on the person: questions to answer and actions to approve. 待审批（`/approvals`）只剩待办；
 * 个人的审批设置、规则和团队设置都在 设置 › 审批与安全（Task 9、10），这里不再画。
 */
export function ApprovalInbox({
  focus,
}: {
  /**
   * An approval's id to land on: a group line that is stopped on it links here with it. Empty is
   * the ordinary visit, where the page is a list of everything waiting.
   */
  focus?: string;
} = {}) {
  const cache = useQueryClient();
  const inbox = useQuery(approvalInboxOptions());
  const refresh = () => cache.invalidateQueries({ queryKey: ["approvals"] });
  const decision = useMutation({
    ...atOnce(({ id, choice }: { id: string; choice: ApprovalDecision }) =>
      decideApproval(id, choice),
    ),
    onSuccess: refresh,
  });
  const answer = useMutation({
    ...atOnce(({ id, response }: { id: string; response: string }) =>
      answerPersonQuestion(id, response),
    ),
    onSuccess: refresh,
  });
  const botName = useBotNames();
  const error = inbox.error ?? decision.error ?? answer.error;
  const pending =
    inbox.data?.requests.filter((request) => request.status === "pending") ??
    [];
  /*
   * A page arrived at from a line that is stopped on one approval: bring that row into view rather
   * than leave the person at the top of the page to scroll and look for it. The row is
   * drawn a render after the inbox arrives, so the effect runs when it appears, not on mount.
   */
  const focused = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // The row is drawn a render after the inbox arrives, so this waits for the list to have it --
    // and does nothing on an ordinary visit, where nothing was named.
    if (!focus || pending.length === 0) return;
    // Not every DOM has it (happy-dom does not); the row is still marked as the one either way.
    focused.current?.scrollIntoView?.({ block: "center" });
  }, [focus, pending.length]);
  return (
    <div className="flex flex-col gap-[28px]">
      {error ? (
        <p
          role="alert"
          className="rounded-[13px] border border-signal/40 bg-signal-soft px-4 py-3 text-[13px] text-signal-ink"
        >
          {error.message}
        </p>
      ) : null}

      {/*
       * What is waiting comes first: on this page the person's job is to answer. Each waiting item is
       * drawn on the red plate (docs/design/ios-studio: red only for what needs attention), with the
       * one primary verb in white and the others outlined.
       */}
      <section aria-labelledby="approvals-waiting" className="flex flex-col">
        <SectionTitle
          count={
            inbox.isLoading || (inbox.isError && !inbox.data)
              ? undefined
              : pending.length + (inbox.data?.questions.length ?? 0)
          }
          id="approvals-waiting"
          title="等你处理"
        />
        <div className="flex flex-col gap-[9px]">
          {inbox.data?.questions.map((question) => (
            <article
              key={question.id}
              className={`${ATTENTION_CARD} flex flex-col gap-3 p-[14px]`}
            >
              <div className="flex items-start gap-[10px]">
                <Tag tone="warning">提问</Tag>
                <h3 className="min-w-0 font-semibold text-[14px] leading-[20px]">
                  {botName(question.botId)} 问：{question.question}
                </h3>
              </div>
              {question.why ? (
                <p className="text-[13px] text-muted-foreground">
                  {question.why}
                </p>
              ) : null}
              <AnswerBox
                onAnswer={(response) =>
                  answer.mutate({ id: question.id, response })
                }
                pending={answer.isPending}
                questionId={question.id}
              />
            </article>
          ))}
          {inbox.isLoading ? (
            <div
              aria-label="正在读取审批"
              className="flex flex-col gap-[9px]"
              role="status"
            >
              <p className="sr-only">正在读取审批…</p>
              <Skeleton className="h-[132px] rounded-[13px]" />
            </div>
          ) : inbox.isError && !inbox.data ? null : pending.length === 0 ? (
            <p className="rounded-[13px] border border-border border-dashed px-4 py-6 text-center text-[13px] text-muted-foreground">
              没有需要你批准的动作。
            </p>
          ) : (
            pending.map((request) =>
              isShareApproval(request.action) ? (
                // 「分享到群」检查：一句话说发到哪里、为什么问你，加上要发的那段话；批准或拒绝。
                <div
                  className={
                    request.id === focus
                      ? "rounded-[14px] ring-2 ring-signal/60"
                      : ""
                  }
                  id={`approval-${request.id}`}
                  key={request.id}
                  {...(request.id === focus
                    ? { ref: focused, "data-focus": "" }
                    : {})}
                >
                  <ShareApprovalCard
                    botName={botName(request.action.botId)}
                    error={
                      decision.variables?.id === request.id
                        ? decisionErrorText(decision.error)
                        : null
                    }
                    onDecide={(choice) =>
                      decision.mutate({ id: request.id, choice })
                    }
                    request={request}
                    submitting={decision.isPending}
                  />
                </div>
              ) : acpCardOf(request.action) ? (
                /*
                 * 外部员工请求许可（外部员工 Task 12）：和对话里同一张卡。一句话说它要做什么、命令或路径原文，
                 * 三个选项对应 ACP（底线和管理员拒绝的只有两个），不给「在这里总是允许」（服务器也不收）。
                 */
                <div
                  className={`flex flex-col gap-2 ${
                    request.id === focus
                      ? "rounded-[14px] ring-2 ring-signal/60"
                      : ""
                  }`}
                  data-acp-inbox-row=""
                  id={`approval-${request.id}`}
                  key={request.id}
                  {...(request.id === focus
                    ? { ref: focused, "data-focus": "" }
                    : {})}
                >
                  <AcpPermissionCard
                    card={acpCardOf(request.action) as AcpApprovalCard}
                    error={
                      decision.variables?.id === request.id
                        ? decisionErrorText(decision.error)
                        : null
                    }
                    onDecide={(choice) =>
                      decision.mutate({ id: request.id, choice })
                    }
                    raw={acpRawText(request.action.args)}
                    submitting={decision.isPending}
                  />
                  <Link
                    className="w-fit text-[13px] underline underline-offset-2"
                    search={{ id: request.id }}
                    to="/approvals"
                  >
                    看详情
                  </Link>
                </div>
              ) : (
                <article
                  className={`${ATTENTION_CARD} flex flex-col gap-3 p-[14px] ${
                    request.id === focus ? "ring-2 ring-signal/60" : ""
                  }`}
                  id={`approval-${request.id}`}
                  key={request.id}
                  {...(request.id === focus
                    ? { ref: focused, "data-focus": "" }
                    : {})}
                >
                  <div className="flex flex-col gap-[4px]">
                    <div className="flex flex-wrap items-center gap-[8px]">
                      <Tag tone="warning">
                        {request.action.policy?.behaviour === "hand_off"
                          ? "需要你来做"
                          : "待批准"}
                      </Tag>
                      <h3 className="min-w-0 font-semibold text-[14px] leading-[20px]">
                        {botName(request.action.botId)} 想要
                        {afterChinese(
                          request.action.toolRef
                            .replace(/^computer_|^host\//, "")
                            .replaceAll("_", " "),
                        )}
                      </h3>
                    </div>
                    <p className="text-[12px] text-muted-foreground">
                      {approvalTargetName(request.action)}
                    </p>
                    {request.action.policy ? (
                      <p className="text-[13px]">
                        {request.action.policy.behaviour === "hand_off"
                          ? "交给你："
                          : ""}
                        {request.action.policy.reason}
                        {POLICY_SOURCE_LABELS[request.action.policy.source] ? (
                          <span className="ml-2 text-muted-foreground">
                            （来源：
                            {POLICY_SOURCE_LABELS[request.action.policy.source]}
                            ）
                          </span>
                        ) : null}
                      </p>
                    ) : null}
                  </div>
                  <ApprovalContent request={request} />
                  {request.action.policy?.behaviour === "hand_off" ? (
                    <div className="flex flex-wrap gap-[7px]">
                      <Button
                        disabled={decision.isPending}
                        onClick={() =>
                          decision.mutate({ id: request.id, choice: "handled" })
                        }
                      >
                        我自己做了
                      </Button>
                      <Button
                        variant="outline"
                        disabled={decision.isPending}
                        onClick={() =>
                          decision.mutate({ id: request.id, choice: "deny" })
                        }
                      >
                        别做
                      </Button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-[7px]">
                      <Button
                        disabled={decision.isPending}
                        onClick={() =>
                          decision.mutate({
                            id: request.id,
                            choice: "allow_once",
                          })
                        }
                      >
                        允许一次
                      </Button>
                      {/* 删除类和对外发送底线问的动作每次都要问，存下的规则用不上，所以不画这个按钮。 */}
                      {!offersStandingRule(request.action.policy) ? null : (
                        <Button
                          variant="outline"
                          disabled={decision.isPending}
                          onClick={() =>
                            decision.mutate({
                              id: request.id,
                              choice: "allow_always",
                            })
                          }
                        >
                          在这里总是允许
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        disabled={decision.isPending}
                        onClick={() =>
                          decision.mutate({ id: request.id, choice: "deny" })
                        }
                      >
                        拒绝
                      </Button>
                    </div>
                  )}
                </article>
              ),
            )
          )}
        </div>
      </section>
    </div>
  );
}

/** A section's heading, with how many items wait in it when that is a number worth saying. */
function SectionTitle({
  id,
  title,
  count,
}: {
  id: string;
  title: string;
  count?: number;
}) {
  return (
    <div className="mb-[9px] flex min-h-[26px] items-center gap-[8px]">
      <h2
        className="font-bold text-[17px] leading-[26px] tracking-[-0.02em]"
        id={id}
      >
        {title}
      </h2>
      {count !== undefined && count > 0 ? (
        <Tag tone="warning">{count} 项</Tag>
      ) : null}
    </div>
  );
}
