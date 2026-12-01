import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { BotApprovalRules } from "@/components/approvals/bot-rules";
import { AccessSections } from "@/components/bot-profile/access";
import { BotSubpage } from "@/components/bot-profile/bot-subpage";
import { ReturnToConversation } from "@/components/channels/composer/return-to-conversation";
import { BotResponsibilities } from "@/components/responsibilities/responsibilities";
import { BotAppStatus } from "@/components/settings/app-status-section";
import { ProactiveResearchSettings } from "@/components/suggestions/proactive-panel";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";

export const Route = createFileRoute("/_authed/_app/bots/$agentId/access")({
  component: AccessPage,
});

/**
 * 技能与应用。个人版里叫「它能做什么」，一页顶团队版的五页（"What it can do"）：
 * what it can use, what it asks you before doing, the goals it works on, and its check-ins, which
 * are separate pages in the team edition. Check-ins sit on the Bot's Memory page there, and the
 * personal edition has no memory (see `offersMemory`), so they are here.
 */
function AccessPage() {
  const { agentId } = Route.useParams();
  const personal =
    useQuery(deploymentCapabilitiesQueryOptions()).data?.edition === "personal";
  return (
    <BotSubpage
      agentId={agentId}
      description={
        personal
          ? "管理这位员工能用什么、动手前要问你什么、它在做的长期职责和主动巡检。"
          : "管理这位员工能用的技能、应用，以及它能找哪些员工帮忙。"
      }
      title={personal ? "它能做什么" : "技能与应用"}
    >
      {(agent) => (
        <>
          {/* 从发送区点「申请管理员授权」过来时，顶部给「回到原来的对话」（§5.7.3）。 */}
          <ReturnToConversation />
          <AccessSections agent={agent} />
          {/* 每个应用这位员工现在能不能用、卡在哪（spec §5.5、S04），和连接与技能话题页同一套行。 */}
          <BotAppStatus agent={agent} />
          {personal ? (
            <>
              <BotApprovalRules agentId={agent.id} />
              {/* 外部员工这一步不接长期职责和主动巡检（外部员工规格「不做」）。 */}
              {agent.external ? null : (
                <>
                  <BotResponsibilities agentId={agent.id} />
                  <ProactiveResearchSettings agentId={agent.id} />
                </>
              )}
            </>
          ) : null}
        </>
      )}
    </BotSubpage>
  );
}
