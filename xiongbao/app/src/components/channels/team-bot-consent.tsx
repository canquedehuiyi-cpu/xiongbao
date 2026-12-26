import { IconKey } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { connectorName } from "@xiongbao/shared/tool-name";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { agentQueryOptions } from "@/lib/agents/queries";
import { type CardPlace, useCarryOn } from "@/lib/copilot/carry-on";
import {
  type TeamBotConsentDecision,
  teamBotConsentKeys,
  teamBotConsentMutationOptions,
} from "@/lib/team-bots";

/** What each answer did, in a sentence. In a group nobody carries on for the person, so they are told how. */
const ANSWERED: Record<Exclude<TeamBotConsentDecision, "skip">, string> = {
  allow_once: "已允许这一次。",
  allow_always: "已允许这位员工一直使用。",
  allow_all_team_bots: "已允许所有共享员工一直使用。",
};

/**
 * A shared employee asking to use this person's own account on one app. One sentence says what for,
 * the line under it how far it reaches and where it is taken back. Allow once covers the next call;
 * the two standing answers last until taken back in 审批与安全; 暂不 leaves the employee using
 * nothing of theirs, and can be answered again on the same card.
 *
 * AND THEN THE TASK CARRIES ON, as an app card's does (`useCarryOn`): the call this was drawn from
 * has already been refused, so an answer alone would leave the person typing their question again.
 */
export function TeamBotConsentCard({
  botId,
  serverId,
  title,
  place,
}: {
  botId: string;
  serverId: string;
  title?: string;
  /** The server's own sentence, written for the employee; the card says it in the person's words. */
  message: string;
  /** Where the card sits in a one-to-one conversation. A group has none. */
  place?: CardPlace;
}) {
  const queryClient = useQueryClient();
  const answer = useMutation({
    ...teamBotConsentMutationOptions(),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: teamBotConsentKeys.all }),
  });
  const [chosen, setChosen] = useState<TeamBotConsentDecision | null>(null);
  const [more, setMore] = useState(false);
  const app = title ?? connectorName(serverId);
  const bot = useQuery(agentQueryOptions(botId)).data?.name;
  const { carried } = useCarryOn({
    place,
    ready: chosen !== null && chosen !== "skip",
    blockedWhenAsked: true,
    waited: chosen !== null,
    app,
  });
  const choose = (decision: TeamBotConsentDecision) =>
    answer.mutate(
      { botId, serverId, decision },
      { onSuccess: () => setChosen(decision) },
    );
  return (
    /*
     * Waiting on the person, so it wears the redesign's attention treatment (docs/design/ios-studio):
     * a soft red ground and a red hairline, the white primary choice first, the rest outlined.
     */
    <section
      aria-label="等你授权"
      className="flex flex-col gap-2.5 rounded-[14px] border border-signal/30 bg-signal-soft p-3.5 text-[13px] leading-relaxed"
      data-team-bot-consent={serverId}
    >
      <p className="flex items-center gap-1.5 font-medium text-[12px] text-signal-ink">
        <IconKey aria-hidden className="size-[14px]" />
        等你授权
      </p>
      <p>
        {bot ? `共享员工「${bot}」` : "这位共享员工"}想用你自己的 {app}{" "}
        账号，做完刚才这一步。
      </p>
      <p className="text-muted-foreground">
        只用于 {app}。删除和发送之前仍会先问你。随时可以在「审批与安全」里撤销。
      </p>
      {chosen === "skip" ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-muted-foreground" role="status">
            这次没有允许，它没有用到你的账号。
          </p>
          <Button onClick={() => setChosen(null)} size="sm" variant="ghost">
            重新选择
          </Button>
        </div>
      ) : chosen ? (
        <p className="text-muted-foreground" role="status">
          {ANSWERED[chosen]}
          {carried ? "员工接着做刚才的事。" : "跟员工说一声，它就接着做。"}
        </p>
      ) : (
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
            disabled={answer.isPending}
            onClick={() => choose("skip")}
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
