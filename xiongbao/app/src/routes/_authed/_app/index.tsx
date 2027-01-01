import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  useNavigate,
  useRouter,
  useSearch,
} from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { AgentCard } from "@/components/agents/agent-card";
import { summonAnchor } from "@/components/bots/summon-card";
import {
  Composer,
  type ComposerDraft,
  readdressed,
  toAgentOptions,
  toGroupOptions,
  withGroupMembers,
} from "@/components/channels/composer";
import { HomeUnsentNotice } from "@/components/channels/unsent-notice";
import { WorkingNow } from "@/components/channels/working-now";
import {
  type StarterPick,
  StarterPrompts,
  useStarterPlan,
} from "@/components/home/starter-prompts";
import { CloudFiligree } from "@/components/layout/ip-motifs";
import { SidebarToggleBar } from "@/components/layout/sidebar-toggle";
import {
  BearMascot,
  WorkbenchEmpty,
} from "@/components/layout/workbench-empty";
import { StarterSuggestions } from "@/components/starter-tour/starter-suggestions";
import { TalentMarketLink } from "@/components/summon/talent-market-link";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { defaultAgentProfile } from "@/lib/agents/default-agent";
import { type AgentProfile, agentListQueryOptions } from "@/lib/agents/queries";
import type { AuthenticatedUser } from "@/lib/auth/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import {
  beginPendingStart,
  endPendingStart,
  onFailedStart,
  pendingStartPath,
  stashFailedStart,
  takeFailedStart,
} from "@/lib/channels/pending-start";
import { channelListQueryOptions } from "@/lib/channels/queries";
import {
  CoworkerRoutingRefusedError,
  routeMessage,
} from "@/lib/channels/route";
import { firstMessagePreview, useStartChannel } from "@/lib/channels/start";
import {
  keepTyped,
  leaveBox,
  noteBox,
  useStartBox,
} from "@/lib/channels/unstarted";
import { appConfig } from "@/lib/generated/application-config";
import { newId } from "@/lib/new-id";
import { useAnyBotSkillCommands } from "@/lib/plugins/skill-commands";
import { wakerGroupsQueryOptions } from "@/lib/waker-groups/queries";

/**
 * 发现员工 offers the presets the person has not summoned yet (召唤员工, Ruling 8), each a link to its
 * card on 人才市场, the one place summoning happens (Task 10): a preset is talked to
 * through the person's own copy, so the shared original is never a card to open a conversation with.
 */
function awaitsSummon(agent: AgentProfile): boolean {
  return agent.summonKind === "preset" && agent.summoned === false;
}

/** How many Bots the home page shows before pointing to the rest. Two rows of two. */
const EXPLORE_SHOWN = 4;

export const Route = createFileRoute("/_authed/_app/")({
  /*
   * `ask`: words to start the box with, handed over by a link. Only put in the box: nothing is sent until the person
   * sends it.
   */
  validateSearch: z.object({ ask: z.string().max(2000).optional() }),
  component: RouteComponent,
});

/**
 * The home page's heading. The first time somebody with a name arrives, it greets them by it; after
 * that, or without a name worth using, it is the plain prompt. A `firstConversationGreeting`
 * (`lib/auth/greeting.ts`) with the same rule, said in Chinese.
 */
function homeGreeting(
  user: AuthenticatedUser | null | undefined,
  noConversations: boolean,
): string {
  const name = user?.name?.trim();
  if (!noConversations || !name || user?.needsName || name === user?.email)
    return "开始新对话";
  return `${name}，你好！今天想做点什么？`;
}

function RouteComponent() {
  const { data: user } = useQuery(currentUserQueryOptions());
  const channels = useInfiniteQuery(channelListQueryOptions());
  const {
    data: agents,
    isPending: loading,
    isError: failed,
  } = useQuery(agentListQueryOptions());
  const explore = agents?.filter(awaitsSummon);
  const noConversations = channels.isSuccess && channels.data.length === 0;
  // Groups expand into their members in the `@` menu (spec B1); a failed read just lists no Groups.
  const groups = useQuery(wakerGroupsQueryOptions()).data;
  const roster = toAgentOptions(agents);
  const { start, startChosen, pending } = useStartChannel();
  const router = useRouter();
  const navigate = useNavigate();
  // A start that failed behind its placeholder comes back here: its words in the box, its reason
  // under it, the way a failed send always left them. Taken on mount, and again whenever one fails
  // while this page is open (somebody who came back here before it failed is looking at it).
  const [restored, setRestored] = useState(takeFailedStart);
  // Read once, as the box reads its words once: the words a link handed over (`ask`).
  const ask = useSearch({ strict: false }).ask;
  const [asked] = useState(ask);
  const [restores, setRestores] = useState(0);
  // The draft an example under the box filled in (§5.7.1): in the box, addressed to the Bot it
  // recommends, and not sent. A failed start coming back replaces it, as it replaces anything else.
  // 要附件的示例（「整理这份附件」）同时打开选文件（审计 F10）。`files` 是点示例时输入框里已经放着的附件，
  // 跟着草稿进新的输入框；已经有附件时不再弹选文件。
  const [picked, setPicked] = useState<
    (StarterPick & { files: readonly File[] }) | null
  >(null);
  /*
   * Whether the box has words in it: an example then asks before it replaces them. A ref, read when
   * an example is clicked: as state, the re-render on the first keystroke moved the caret, and the
   * first character of a Chinese sentence landed after the rest of it.
   */
  const boxEmpty = useRef(true);
  const noteBoxEmpty = useCallback((empty: boolean) => {
    boxEmpty.current = empty;
    noteBox({ empty });
  }, []);
  /** 输入框里本地放着、还没上传的附件，点示例时读：示例换掉字，不换掉附件。 */
  const boxFiles = useRef<readonly File[]>([]);
  const noteBoxFiles = useCallback((files: readonly File[]) => {
    boxFiles.current = files;
    noteBox({ files: files.length });
  }, []);
  // 框里的字从哪一条没开始成的来（`unstarted.ts`）：改了重发或者清空才算处理过，没动就走开照旧列着。
  useStartBox(restored?.startId);
  // 一位都派不了活时，「先选模型」只算本人的员工：别人的员工本人改不了它的模型（终审 #21）。
  const starterPlan = useStarterPlan(roster, (agentId) =>
    Boolean(agents?.some((agent) => agent.id === agentId && agent.mine)),
  );
  const [error, setError] = useState<string | null>(restored?.error ?? null);
  /*
   * Whether the person has typed in the box since it was last filled. A start that fails while they
   * are writing something else does not overwrite it: it stays stashed, for the next home page.
   */
  const typed = useRef(false);
  useEffect(
    () =>
      onFailedStart(() => {
        // 写过又清空了的不算：框里没有会被冲掉的东西。
        if (
          typed.current &&
          !(boxEmpty.current && boxFiles.current.length === 0)
        )
          return;
        const failed = takeFailedStart();
        if (!failed) return;
        leaveBox();
        setPicked(null);
        setRestored(failed);
        setRestores((count) => count + 1);
        setError(failed.error);
      }),
    [],
  );

  /** Default recipient when the composer draft has no mention. */
  /*
   * Every skill any of the person's Bots offers. The Bot is not known until it is chosen with `@` or
   * routed to after sending, so the menu offers them all and sending picks a Bot that has the one
   * used. Without this the box fell back to a placeholder command no Bot has.
   */
  const { commands: skillCommands } = useAnyBotSkillCommands(
    agents?.map((agent) => agent.id) ?? [],
  );
  const fallback = defaultAgentProfile(
    agents,
    agents?.find((agent) => agent.visibility === "public"),
  );

  /**
   * Pick the Bot and make the channel behind the placeholder `pendingId`.
   *
   * A channel is pinned to one coworker for the life of its thread, so the coworker is chosen now,
   * before it is created. An `@` is an explicit choice and is honoured as-is. With no `@`, the
   * message is routed to the coworker it is for; if that routing cannot run, it falls back to the
   * same default the composer used to always use.
   *
   * Runs on after this page has unmounted, which is the point. A failure goes back to the home
   * composer with the words and the reason, and the person is taken there only if they are still
   * looking at the placeholder; otherwise the next home page they open shows it.
   */
  const startBehind = async (pendingId: string, draft: ComposerDraft) => {
    // A `/` skill stays at the start of the words, where the server finds it and gives the Bot its
    // instructions, only if the Bot holds it (server/src/plugins/picked-skill.ts).
    // 附件先放在输入框里（`deferUploads`），和新对话页一样由开始对话的流程在建好对话之后上传。
    const files = draft.files ?? [];
    try {
      if (draft.agentId) {
        // Recorded and started as one sequence, shared with `/channel/new`: the person already
        // decided, and the trail has to say so wherever they decided it.
        await startChosen(
          draft.agentId,
          draft.text,
          undefined,
          pendingId,
          files,
        );
        return;
      }
      let agentId: string | undefined;
      try {
        agentId = (await routeMessage(draft.text, undefined, draft.commandIds))
          .agentId;
      } catch (caught) {
        if (
          draft.commandIds.length ||
          caught instanceof CoworkerRoutingRefusedError
        )
          throw caught;
        agentId = fallback?.id;
      }
      if (!agentId) throw new Error("没有可以接收这条消息的员工，请刷新页面。");
      await start(agentId, draft.text, undefined, pendingId, files);
    } catch (caught) {
      // 附件和字一起回到首页的输入框（审计 F10）：没开始成的对话，选过的文件也不该丢。
      stashFailedStart({
        text: draft.text,
        error: caught instanceof Error ? caught.message : "对话没能开始。",
        ...(files.length > 0 ? { files } : {}),
        agentId: draft.agentId,
        startId: pendingId,
      });
      if (router.state.location.pathname === pendingStartPath(pendingId))
        await navigate({ replace: true, to: "/" });
    } finally {
      endPendingStart(pendingId);
    }
  };

  return (
    <>
      <SidebarToggleBar />
      {/*
       * The welcome (docs/design/ios-studio): 熊宝 himself, the product's name as a quiet line, and an
       * open heading — no card around it, so the composer below is the one thing on the page with a
       * frame. Scrolls inside the pane on a short window rather than clipping the list under it.
       */}
      <div className="relative flex w-full min-h-0 flex-1 flex-col items-center overflow-y-auto px-[13px] pt-[6vh] pb-10 md:justify-center md:px-6 md:pt-0">
        <CloudFiligree className="pointer-events-none absolute top-0 right-0 w-[420px] opacity-85" />
        <div className="relative z-[1] flex flex-col items-center text-center">
          <BearMascot className="portrait-motion-idle" mood="happy" size={64} />
          <h2 className="mt-3.5 font-mono text-[11px] text-muted-foreground uppercase tracking-[0.16em]">
            {appConfig.brand.productName}
          </h2>
          <h1 className="mt-1.5 font-semibold text-[26px] leading-[1.18] tracking-[-0.02em]">
            {homeGreeting(user, noConversations)}
          </h1>
          {noConversations ? (
            // A new person: every conversation starts from an employee they summoned on 人才市场.
            <div className="mt-[10px] flex flex-col items-center gap-2">
              <p className="text-[13px] text-muted-foreground">
                先去「人才市场」召唤一位员工，再和它对话。
              </p>
              <TalentMarketLink />
            </div>
          ) : null}
        </div>
        <div
          className="mt-[26px] w-full flex flex-col items-center"
          onKeyDownCapture={() => {
            typed.current = true;
          }}
          onPasteCapture={() => {
            typed.current = true;
          }}
          // 选了文件、拖进来文件也算写过（审计 F10）：之前那条没开始成时，不拿它把选好的附件冲掉。
          onChangeCapture={(event) => {
            if ((event.target as HTMLInputElement).type === "file")
              typed.current = true;
          }}
          onDropCapture={() => {
            typed.current = true;
          }}
        >
          <HomeUnsentNotice />
          {/*
           * The starter tour (a first-run list that sends on a click) and the examples under the box
           * (which only fill it) can be on screen together for somebody new. The tour stays as it was:
           * it is how a first conversation claims the tour, and holding it back until the examples
           * have been read would hide it from exactly the people it is for. The examples say under
           * their own caption that they only fill the box.
           */}
          <StarterSuggestions
            agentId={fallback?.id}
            disabled={pending}
            onSelect={async (message) => {
              if (!fallback) return;
              await startChosen(fallback.id, message);
            }}
          />
          <Composer
            agents={withGroupMembers(roster, toGroupOptions(groups, roster))}
            commands={skillCommands}
            className="w-full max-w-2xl"
            // 还没有对话：附件先放在输入框里，发出第一条消息、对话建好之后再上传，和新对话页一样（审计 F10）。
            deferUploads
            disabled={!fallback}
            // The box reads its words once, when it mounts; a start that fails while this page is
            // open, or an example picked under it, is a new box with them in it.
            key={restores}
            onEmptyChange={noteBoxEmpty}
            onFilesChange={noteBoxFiles}
            onTakenAway={keepTyped}
            {...(restored
              ? {
                  initialValue: readdressed(
                    restored.text,
                    roster.find(({ id }) => id === restored.agentId),
                  ),
                  ...(restored.files ? { initialFiles: restored.files } : {}),
                }
              : picked
                ? {
                    initialValue: picked.draft,
                    autoFocus: true,
                    initialFiles: picked.files,
                    pickFilesOnMount:
                      picked.attach && picked.files.length === 0,
                  }
                : asked
                  ? { initialValue: asked, autoFocus: true }
                  : {})}
            onSubmit={async (draft) => {
              // The conversation opens NOW, as a placeholder showing the message, and the Bot is
              // picked and the channel made behind it; see `pending-start.ts`. Waiting here for
              // both is what kept send looking dead for seconds.
              setError(null);
              const pendingId = newId();
              // 占位页画的那一条：带附件时说一句附件正在上传，和新对话页一样。
              beginPendingStart(pendingId, {
                text: firstMessagePreview(draft.text, draft.files ?? []),
                agentId: draft.agentId,
                words: draft,
              });
              await navigate({
                params: { startId: pendingId },
                to: "/start/$startId",
              });
              void startBehind(pendingId, draft);
            }}
          />
          {fallback ? (
            // Said out loud: a message that silently reaches somebody you did not choose is the
            // kind of surprise that costs trust the first time it happens.
            <p className="mt-2 w-full max-w-2xl text-[12px] text-faint text-center">
              会自动交给对应的员工。输入 <code>@</code> 可以自己选。
            </p>
          ) : null}
          {error ? (
            <p
              className="mt-2 w-full max-w-2xl rounded-[12px] border border-signal/30 bg-signal-soft px-3 py-2 text-[13px] text-signal-ink"
              role="alert"
            >
              {error}
            </p>
          ) : failed && agents === undefined ? (
            // The composer above is `disabled={!fallback}`, and a failed query does not by
            // itself mean `fallback` is undefined: TanStack Query keeps its last good `data`
            // across a failed background refetch, and `!fallback` alone is also true of a query
            // that loaded successfully and genuinely returned zero agents — a case where nobody
            // failed to load anything. `agents === undefined` is the one condition that is only
            // true when the query has never once returned successfully, so this alert can only
            // ever claim a load failure while that is actually what happened.
            <p
              className="mt-2 w-full max-w-2xl rounded-[12px] border border-signal/30 bg-signal-soft px-3 py-2 text-[13px] text-signal-ink"
              role="alert"
            >
              读不到你的员工，所以暂时没有人可以接收这条消息。
            </p>
          ) : null}
          <StarterPrompts
            disabled={pending}
            plan={starterPlan}
            replaces={() => !boxEmpty.current}
            onPick={(pick) => {
              leaveBox();
              setRestored(null);
              setError(null);
              setPicked({ ...pick, files: boxFiles.current });
              setRestores((count) => count + 1);
              // Filled, not typed: a start that fails now comes back over it, as over a fresh box.
              // Unless the person's own attachments came along: those are theirs, so the failed
              // start stays stashed for the next home page rather than replacing them (审计 F10).
              typed.current = boxFiles.current.length > 0;
            }}
          />
        </div>
        {/*
         * Up to four Bots, two to a row, as compact cards that fill the column. A teaser under the
         * composer, not the place to browse: more than four would push the composer up every time
         * somebody shared another Bot, so the rest are one "All Bots" away. Every state below
         * reserves the same two rows, so the composer above it does not move when the list settles.
         */}
        <div className="mt-[42px] w-full max-w-2xl">
          {loading ? (
            <>
              <h2 className="font-bold text-[15px]">发现员工</h2>
              <Skeleton className="mt-4 h-[140px] rounded-[14px]" />
            </>
          ) : explore?.length ? (
            // Wins over `failed`: a failed background refetch does not clear TanStack Query's
            // cached `data`, so a stale list here beats an error card claiming there is
            // nothing to explore, which would be false while this list is still populated.
            <section aria-labelledby="explore-agents-heading">
              <div className="flex flex-row items-center justify-between gap-4">
                <h2
                  id="explore-agents-heading"
                  className="font-bold text-[15px]"
                >
                  发现员工
                </h2>
                <Link
                  className="text-[13px] text-muted-foreground hover:text-foreground"
                  to="/bots"
                >
                  去人才市场
                </Link>
              </div>
              <ul className="mt-4 grid min-h-[140px] grid-cols-1 content-start gap-3 sm:grid-cols-2">
                {explore.slice(0, EXPLORE_SHOWN).map((agent) => (
                  <li className="min-w-0" key={agent.id}>
                    {/* Summoned on 人才市场, the one place that happens: the link lands on its card. */}
                    <Link
                      className="block rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                      hash={summonAnchor(agent.id)}
                      to="/bots"
                    >
                      <AgentCard agent={agent} appearance="row" />
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ) : failed && agents === undefined ? (
            // `agents === undefined` narrows this to "the query has never once returned
            // successfully" — not merely "the last request errored". `?.length` alone can't
            // tell that apart from a slice that loaded and is genuinely empty: TanStack Query
            // never clears `data` on a failed background refetch, so once the query has
            // resolved even one response, `agents` stays defined and `explore`'s emptiness is a
            // fact about that response, not a symptom of the failure. Rendering the destructive
            // card there would say the opposite of what a populated composer beside it (still
            // working off that same, successfully loaded `agents`) proves.
            <>
              <h2 className="font-bold text-[15px]">发现员工</h2>
              <Empty
                className="mt-4 h-[140px] rounded-[14px] border border-signal/30 border-dashed bg-signal-soft"
                role="alert"
              >
                <EmptyHeader>
                  <EmptyTitle className="text-signal-ink text-[14px]">
                    读不到可召唤的员工。
                  </EmptyTitle>
                </EmptyHeader>
              </Empty>
            </>
          ) : (
            // Reached both when the query never failed and `explore` is genuinely empty, and
            // when it failed but `agents` is defined — a loaded, empty slice either way. Same
            // plain copy for both: an empty roster is a fact, not an error.
            <section aria-labelledby="explore-agents-heading">
              <h2 className="font-bold text-[15px]" id="explore-agents-heading">
                发现员工
              </h2>
              <WorkbenchEmpty
                className="mt-4 h-[140px] min-h-0 rounded-[14px] border border-border border-dashed"
                description="召唤过的员工都在左侧「员工」列表里。"
                mood="cute"
                title="没有待召唤的员工了。"
              />
            </section>
          )}
        </div>
      </div>
      {/* A Bot already working somewhere, and the way to it. Nothing while every Bot is idle. */}
      <WorkingNow channels={channels.data} />
    </>
  );
}
