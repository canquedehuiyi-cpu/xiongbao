import { IconKey } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { connectorName } from "@xiongbao/shared/tool-name";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { agentQueryOptions } from "@/lib/agents/queries";
import {
  actedOnCard,
  type CardPlace,
  leaveToThem,
  UNSURE_CARRIED_ON,
  useCarryOn,
} from "@/lib/copilot/carry-on";
import { useConversation } from "@/lib/copilot/conversation";
import {
  type TeamBotConsentDecision,
  type TeamBotConsents,
  teamBotConsentKeys,
  teamBotConsentMutationOptions,
  teamBotConsentsQueryOptions,
} from "@/lib/team-bots";
import { cn } from "@/lib/utils";

/** What each answer did, in a sentence. In a group nobody carries on for the person, so they are told how. */
const ANSWERED: Record<TeamBotConsentDecision, string> = {
  allow_once: "已允许这一次。",
  allow_always: "已允许这位员工一直使用。",
  allow_all_team_bots: "已允许所有共享员工一直使用。",
};

/** What is sent as the person when they keep their account to themselves: the task goes on without it. */
export function withoutAccountMessage(app: string): string {
  return `先不用我的 ${app} 账号，请用别的办法继续。`;
}

/** What the person has already allowed that covers this ask, in a sentence; null when nothing does. */
function standing(
  { consents, everyBot }: TeamBotConsents,
  { botId, serverId }: { botId: string; serverId: string },
  app: string,
): string | null {
  if (everyBot.includes(serverId))
    return `你已经允许所有共享员工一直用你的 ${app} 账号，不用再选。`;
  const own = consents.find(
    (one) => one.botId === botId && one.serverId === serverId,
  );
  if (!own) return null;
  return own.decision === "once"
    ? `你已经允许这位员工用一次你的 ${app} 账号，还没用掉，不用再选。`
    : `你已经允许这位员工一直用你的 ${app} 账号，不用再选。`;
}

/**
 * A shared employee asking to use this person's own account on one app. One sentence says what for,
 * the line under it how far it reaches and where it is taken back. Allow once covers the next call;
 * the two standing answers last until taken back in 审批与安全.
 *
 * 暂不 GIVES NOTHING AND TAKES NOTHING BACK. It is this card put away: nothing is sent to the server,
 * the employee is told to go on without the account, and the card can be answered again. An answer
 * given somewhere else is not undone here behind the person's back; that is what 审批与安全 is for.
 *
 * AN ANSWER THAT STILL STANDS IS NOT ASKED FOR TWICE. The card is drawn from a call refused earlier,
 * so by now the person may have allowed it on another card: then it says which answer covers it and
 * offers to go on, instead of the choices.
 *
 * AND THEN THE TASK CARRIES ON, as an app card's does (`useCarryOn`): the call this was drawn from
 * has already been refused, so an answer alone would leave the person typing their question again.
 */
export function TeamBotConsentCard({
  botId,
  serverId,
  title,
  place,
  onLeave,
}: {
  botId: string;
  serverId: string;
  title?: string;
  /** The server's own sentence, written for the employee; the card says it in the person's words. */
  message: string;
  /** Where the card sits in a one-to-one conversation. A group has none. */
  place?: CardPlace;
  /** On the way out to 审批与安全, in a group: a one-to-one conversation has its own (`useConversation`). */
  onLeave?: () => void;
}) {
  const queryClient = useQueryClient();
  const answering = useRef(false);
  const answer = useMutation({
    ...teamBotConsentMutationOptions(),
    onSuccess: (_, { decision }) => {
      setChosen(decision);
      return queryClient.invalidateQueries({
        queryKey: teamBotConsentKeys.all,
      });
    },
    onError: () => {
      answering.current = false;
      if (place) leaveToThem(place.toolCallId);
      // The answer may have been kept and only its receipt lost: ask what stands.
      void queryClient.invalidateQueries({ queryKey: teamBotConsentKeys.all });
    },
  });
  const consents = useQuery({
    ...teamBotConsentsQueryOptions(),
    // It is answered and taken back in other tabs too, and this is the moment to say what is true now.
    refetchOnWindowFocus: true,
  });
  const conversation = useConversation();
  const [chosen, setChosen] = useState<TeamBotConsentDecision | null>(null);
  const [declined, setDeclined] = useState(false);
  const [more, setMore] = useState(false);
  const app = title ?? connectorName(serverId);
  const bot = useQuery(agentQueryOptions(botId)).data?.name;
  const covered = consents.data
    ? standing(consents.data, { botId, serverId }, app)
    : null;
  const allowed = chosen !== null || covered !== null;
  const { carried, unsure, offer, byItself, busy } = useCarryOn({
    place,
    ready: allowed ? true : consents.data ? false : null,
    blockedWhenAsked: true,
    app,
  });
  /** Said to the employee once for this card, whatever is pressed on it afterwards. */
  const toldWithout = useRef(false);
  const decline = () => {
    if (answering.current) return;
    setDeclined(true);
    // They said no here: what is allowed elsewhere since is for them to go on with, not for the card.
    if (place) leaveToThem(place.toolCallId);
    if (!place?.latest || toldWithout.current || !conversation) return;
    toldWithout.current = true;
    conversation.ask(withoutAccountMessage(app), (how) => {
      if (how === "unsent") toldWithout.current = false;
    });
  };
  const choose = (decision: TeamBotConsentDecision) => {
    if (answering.current) return;
    answering.current = true;
    if (place) actedOnCard(place.toolCallId);
    answer.mutate({ botId, serverId, decision });
  };
  const waiting = !allowed && !declined;
  return (
    /*
     * While it waits on the person it wears the redesign's attention treatment (docs/design/ios-studio):
     * a soft red ground and a red hairline, the white primary choice first, the rest outlined.
     */
    <section
      aria-label={waiting ? "等你授权" : allowed ? "已经授权" : "暂不授权"}
      className={cn(
        "flex flex-col gap-2.5 rounded-[14px] border p-3.5 text-[13px] leading-relaxed",
        waiting ? "border-signal/30 bg-signal-soft" : "border-border",
      )}
      data-team-bot-consent={serverId}
    >
      <p
        className={cn(
          "flex items-center gap-1.5 font-medium text-[12px]",
          waiting ? "text-signal-ink" : "text-muted-foreground",
        )}
      >
        <IconKey aria-hidden className="size-[14px]" />
        {waiting ? "等你授权" : allowed ? "已经授权" : "暂不授权"}
      </p>
      <p>
        {bot ? `共享员工「${bot}」` : "这位共享员工"}想用你自己的 {app}{" "}
        账号，做完刚才这一步。
      </p>
      <p className="text-muted-foreground">
        只用于 {app}。删除和发送之前仍会先问你。随时可以在「
        <Link
          className="underline underline-offset-2"
          hash="granted"
          onClick={onLeave ?? conversation?.leave}
          to="/settings/approvals"
        >
          审批与安全
        </Link>
        」里撤销。
      </p>
      {allowed ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-muted-foreground" role="status">
            {chosen ? ANSWERED[chosen] : covered}
            {unsure
              ? UNSURE_CARRIED_ON
              : carried
                ? "员工接着做刚才的事。"
                : offer || byItself || busy
                  ? null
                  : "跟员工说一声，它就接着做。"}
          </p>
          {offer ? (
            <Button onClick={() => offer()} size="sm">
              继续
            </Button>
          ) : null}
        </div>
      ) : declined ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-muted-foreground" role="status">
            {/* 在这张卡上按过「允许」却没等到回话，就说不准给没给。 */}
            {answer.isIdle
              ? `先不用你的 ${app} 账号，没有给出任何权限。`
              : `先不用你的 ${app} 账号。`}
          </p>
          <Button onClick={() => setDeclined(false)} size="sm" variant="ghost">
            重新选择
          </Button>
        </div>
      ) : consents.isPending ? null : (
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={answer.isPending}
            onClick={() => choose("allow_once")}
            size="sm"
          >
            允许一次
          </Button>
          <Button
            disabled={answer.isPending}
            onClick={() => choose("allow_always")}
            size="sm"
            variant="outline"
          >
            对这位员工一直允许
          </Button>
          <Button
            aria-label={`暂不使用你的 ${app} 账号`}
            disabled={answer.isPending}
            onClick={decline}
            size="sm"
            variant="ghost"
          >
            暂不
          </Button>
          {/* 最宽的一项不和前三个摆在一起：先点「更多」才看得到，免得顺手给了所有共享员工。 */}
          {more ? (
            <Button
              disabled={answer.isPending}
              onClick={() => choose("allow_all_team_bots")}
              size="sm"
              variant="outline"
            >
              对所有共享员工一直允许
            </Button>
          ) : (
            <Button
              aria-expanded={false}
              onClick={() => setMore(true)}
              size="sm"
              variant="ghost"
            >
              更多
            </Button>
          )}
        </div>
      )}
      {answer.error ? (
        <p className="text-signal-ink" role="alert">
          {answer.error.message}
        </p>
      ) : null}
    </section>
  );
}
