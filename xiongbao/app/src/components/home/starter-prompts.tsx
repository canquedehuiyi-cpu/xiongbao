import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { chip, type Segment, text } from "prompt-area/helpers";
import { useState } from "react";
import {
  AGENT_TRIGGER,
  type AgentOption,
} from "@/components/channels/composer";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { agentReadinessQueryOptions } from "@/lib/agents/readiness";
import { botAppsQueryOptions } from "@/lib/app-access/queries";
import {
  availableStarters,
  isDispatchable,
  isNetdiskApp,
  recommendBot,
  type Starter,
} from "@/lib/home/starters";
import {
  connectionsQueryOptions,
  personalConnections,
} from "@/lib/plugins/queries";

type Recipient = Pick<AgentOption, "id" | "name">;

/**
 * 一张示例填进输入框的样子：草稿原样，「员工：」后面放推荐员工的 `@`，和人自己用 `@` 选出来的一样。
 */
export function starterSegments(
  starter: Starter,
  recipient: Recipient,
): Segment[] {
  const firstBreak = starter.draft.indexOf("\n");
  const head =
    firstBreak < 0 ? starter.draft : starter.draft.slice(0, firstBreak);
  const rest = firstBreak < 0 ? "" : starter.draft.slice(firstBreak);
  return [
    text(head),
    chip({
      trigger: AGENT_TRIGGER,
      value: recipient.id,
      displayText: recipient.name,
    }),
    ...(rest ? [text(rest)] : []),
  ];
}

export type StarterPlan =
  /** 还在读：什么都不画，但桌面上占住位置；读完后不会先画一样再撤掉。 */
  | { kind: "waiting" }
  /** 没有员工，或一张走得通的示例都没有。 */
  | { kind: "none" }
  /**
   * 一位可派发的员工都没有。`fixable` 是其中本人的员工（`mine`），只有它们本人能去选模型；同事共享的、团队
   * 分配的员工卡住了，本人改不了。
   */
  | { kind: "no-bot"; fixable: Recipient[] }
  | { kind: "starters"; starters: { starter: Starter; bot: Recipient }[] };

/**
 * 读每位员工的 readiness、本人的连接，网盘已连接时再读可派发员工拿到的应用；都读完才给答案。读不到的员工按
 * 不可派发算，读不到连接按没连网盘算。`isMine` 说哪位是本人建的：一位都派不了活时，只有这些能去改模型。
 */
export function useStarterPlan(
  agents: readonly AgentOption[],
  isMine: (agentId: string) => boolean,
): StarterPlan {
  const readiness = useQueries({
    queries: agents.map((agent) => agentReadinessQueryOptions(agent.id)),
  });
  const connections = useQuery({
    ...connectionsQueryOptions(),
    enabled: agents.length > 0,
  });
  // 本人的连接：团队账号的行不算，「我能读取的网盘」是自己的那份。
  const netdiskConnected = personalConnections(
    connections.data?.connections ?? [],
  ).some((row) => isNetdiskApp(row.serverId));
  const dispatchable = agents.flatMap((agent, index) => {
    const verdict = readiness[index]?.data;
    return verdict && isDispatchable(verdict)
      ? [{ agent, readiness: verdict }]
      : [];
  });
  const apps = useQueries({
    queries: dispatchable.map(({ agent }) => ({
      ...botAppsQueryOptions(agent.id),
      enabled: netdiskConnected,
    })),
  });

  if (agents.length === 0) return { kind: "none" };
  if (
    readiness.some((query) => query.isPending) ||
    connections.isPending ||
    (netdiskConnected && apps.some((query) => query.isPending))
  )
    return { kind: "waiting" };
  if (dispatchable.length === 0)
    return {
      kind: "no-bot",
      fixable: agents
        .filter((agent) => isMine(agent.id))
        .map(({ id, name }) => ({ id, name })),
    };

  const bots = dispatchable.map(({ agent, readiness }, index) => ({
    id: agent.id,
    readiness,
    /*
     * 拿到、此刻用得上、而且用的是本人账号的应用。同事的团队 Bot 由它的所有者连了网盘时（`accountHolder` 为
     * `owner`），读到的是所有者的网盘；团队账号的应用也不是本人的。只有网盘示例读这一项。
     */
    apps: (apps[index]?.data ?? [])
      .filter(
        (app) =>
          app.granted && app.state === "ready" && app.accountHolder === "you",
      )
      .map((app) => app.key),
  }));
  const starters = availableStarters({ netdiskConnected }).flatMap(
    (starter) => {
      const id = recommendBot(starter, bots);
      const bot = id ? agents.find((agent) => agent.id === id) : undefined;
      return bot ? [{ starter, bot }] : [];
    },
  );
  return starters.length > 0
    ? { kind: "starters", starters }
    : { kind: "none" };
}

/** 点一张示例交给首页的：填进输入框的草稿，和这张示例要不要附件（`Starter.attach`）。 */
export type StarterPick = { draft: Segment[]; attach: boolean };

/**
 * 首页起点（settings consolidation §5.7.1、T03）：「开始新对话」下面的示例，只画当前走得通的。点一张只把草稿
 * 交给 `onPick` 填进输入框，不发送；输入框里已经有字时先问要不要替换。没有可派发的员工时只画一行（`NoBot`）。
 */
export function StarterPrompts({
  plan,
  replaces,
  disabled = false,
  onPick,
}: {
  plan: StarterPlan;
  /** 输入框里此刻有没有字（有字时填草稿会把它们换掉）；点示例时才问。 */
  replaces: () => boolean;
  disabled?: boolean;
  onPick: (pick: StarterPick) => void;
}) {
  if (plan.kind === "none") return null;
  return (
    /*
     * 桌面上首页一栏竖直居中，这块读完才定下画什么；先按一排示例的高度占住位置，输入框不会在读完时往上跳。
     * 86px 是 1440 宽实测的一排示例高（一行小字加两行字的卡片），卡片里的字折行时会比它高。手机上一栏从顶上
     * 排，不占。
     */
    <div className="mt-5 w-full max-w-2xl md:min-h-[86px]">
      {plan.kind === "no-bot" ? (
        <NoBot fixable={plan.fixable} />
      ) : plan.kind === "starters" ? (
        <Starters
          disabled={disabled}
          onPick={onPick}
          replaces={replaces}
          starters={plan.starters}
        />
      ) : null}
    </div>
  );
}

const NO_BOT_LINK =
  "text-muted-foreground underline underline-offset-4 hover:text-foreground";

/**
 * 一位可派发的员工都没有：链到本人能改模型的地方（终审 #21）。只有一位本人的员工时直达它的设置（模型在那一
 * 页）；几位时去「员工能不能跑」，那里一位一行、只列本人的员工。卡住的全是别人的员工时，点进哪里都改不了，
 * 只说一句。
 */
function NoBot({ fixable }: { fixable: readonly Recipient[] }) {
  const [only] = fixable;
  return (
    <p className="text-center text-[13px]">
      {fixable.length > 1 ? (
        <Link className={NO_BOT_LINK} hash="model-status" to="/settings/models">
          先给员工选一个能用的模型
        </Link>
      ) : only ? (
        <Link
          className={NO_BOT_LINK}
          params={{ agentId: only.id }}
          to="/bots/$agentId/setup"
        >
          先给{only.name}选一个能用的模型
        </Link>
      ) : (
        <span className="text-muted-foreground">
          共享给你的员工现在都派不了活，要等它们的主人先选好模型。
        </span>
      )}
    </p>
  );
}

function Starters({
  starters,
  replaces,
  disabled,
  onPick,
}: {
  starters: { starter: Starter; bot: Recipient }[];
  replaces: () => boolean;
  disabled: boolean;
  onPick: (pick: StarterPick) => void;
}) {
  // 等人确认替换的那张草稿；选「保留」或关掉对话框就丢掉它，输入框不动。
  const [asking, setAsking] = useState<StarterPick | null>(null);
  const pick = (picked: StarterPick) => {
    if (replaces()) setAsking(picked);
    else onPick(picked);
  };
  return (
    <section aria-label="示例">
      <p className="text-[12px] text-faint text-center">
        选一个示例填进输入框，改好再发送。
      </p>
      <ul className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
        {starters.map(({ starter, bot }) => (
          <li className="min-w-0" key={starter.id}>
            <button
              className="flex h-full w-full flex-col items-start gap-0.5 rounded-[12px] border border-border bg-card px-3 py-2.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50"
              disabled={disabled}
              onClick={() =>
                pick({
                  draft: starterSegments(starter, bot),
                  attach: starter.attach === true,
                })
              }
              type="button"
            >
              <span
                className="font-medium text-[13px] text-foreground"
                data-starter-label
              >
                {starter.label}
              </span>
              <span className="w-full truncate text-[12px] text-muted-foreground">
                交给{bot.name}
              </span>
            </button>
          </li>
        ))}
      </ul>
      <Dialog
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        open={asking !== null}
      >
        <DialogContent className="sm:max-w-md" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>替换输入框里已写的内容？</DialogTitle>
            <DialogDescription>
              示例的草稿会换掉你已经写的字。选「保留」就什么都不改。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button
              onClick={() => setAsking(null)}
              size="sm"
              type="button"
              variant="outline"
            >
              保留
            </Button>
            <Button
              onClick={() => {
                if (asking) onPick(asking);
                setAsking(null);
              }}
              size="sm"
              type="button"
            >
              替换
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
