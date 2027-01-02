import type { Message } from "@ag-ui/core";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { CreateAgentDialog } from "@/components/agents/create-agent-dialog";
import AgentOrb from "@/components/agents/orb/agent-orb";
import { ChannelAvatar } from "@/components/channels/avatar";
import {
  canSend,
  type Recipient,
  startsGroup,
  toFieldChange,
} from "@/components/channels/compose-state";
import {
  type ComposerDraft,
  readdressed,
  toAgentOptions,
  toGroupOptions,
  withGroupMembers,
} from "@/components/channels/composer";
import { ComposerModel } from "@/components/channels/composer/model-picker";
import { ConversationView } from "@/components/channels/conversation-view";
import { seedMessage } from "@/components/channels/transcript-messages";
import { SidebarToggle } from "@/components/layout/sidebar-toggle";
import { WorkbenchEmpty } from "@/components/layout/workbench-empty";
import { StarterSuggestions } from "@/components/starter-tour/starter-suggestions";
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from "@/components/ui/combobox";
import { defaultAgentProfile } from "@/lib/agents/default-agent";
import {
  type AgentProfile,
  agentListQueryOptions,
  agentQueryOptions,
} from "@/lib/agents/queries";
import { handedBackTo } from "@/lib/channels/pending-start";
import { firstMessagePreview } from "@/lib/channels/start";
import { useStartFromWords } from "@/lib/channels/start-from-words";
import { keepTyped, noteBox, useStartBox } from "@/lib/channels/unstarted";
import { useEveryModel } from "@/lib/models/choices";
import { useDraftModel } from "@/lib/models/run-model";
import {
  useAnyBotSkillCommands,
  useSkillCommands,
} from "@/lib/plugins/skill-commands";
import { searchTextEntry } from "@/lib/search-text";
import { wakerGroupsQueryOptions } from "@/lib/waker-groups/queries";
import { newId } from "../../../../lib/new-id";

/**
 * Creates the conversation on first send. The To: field may stay empty: the message then goes the way
 * a message from home goes, to the employee it is for, so a new person is never asked to choose
 * between employees they have not met. One employee in the To: field is an ordinary channel; two
 * or more are a group (群聊), answering in the order they were picked. The first employee stays in
 * the URL so profile links and reloads preserve the pending recipient without creating an empty
 * channel; the whole To: field, in order, is in the history entry's state (`newConversationTo`), so
 * coming Back to this draft brings a group back too. (M5b: 在这里多选；熊宝自己的「新建群聊」页
 * `/group/new` 也在，先建空群聊再说话。)
 */
/** What `GET /api/agents/:id` answers for a Bot this person cannot see. */
const AGENT_NOT_FOUND = "Couldn't find that Bot.";

/**
 * How long a draft coming back waits for its recipients to be read before it is drawn anyway, with
 * the ones still unread held as `unreadableRecipient` (cards re-review, M-B). A Bot's details are one
 * small read that answers in well under a second; eight seconds is past a slow mobile connection, and
 * about as long as a blank page can stay blank before it reads as broken. `client` has no deadline of
 * its own, so without one a read that never answers would keep the page blank for good.
 */
const RESTORE_LIMIT_MS = 8_000;

/**
 * A recipient a draft came back with whose Bot could not be read (a network failure, a 5xx; not a
 * 404, which means it is gone). It stays in To: under this name, so the group is not quietly one
 * short and a change to To: writes it back with the rest; nothing is sent while it is there. Only
 * drawn as a chip: it is never offered to `@` and never sent to.
 */
type UnreadableRecipient = AgentProfile & { readonly unreadable: true };

/** 群组的第一条消息带着附件时说的话：现在还不行，以及怎么办。 */
const GROUP_ATTACHMENTS_REFUSED =
  "群组的第一条消息还不能带附件。请先移除附件，或者只留一位员工。";

function unreadableRecipient(id: string): AgentProfile {
  const placeholder = {
    id,
    name: "读不到的员工",
    title: "",
    unreadable: true,
  } as unknown as UnreadableRecipient;
  return placeholder;
}

function isUnreadable(profile: AgentProfile): boolean {
  return (profile as Partial<UnreadableRecipient>).unreadable === true;
}

export const Route = createFileRoute("/_authed/_app/channel/new")({
  /*
   * The pending recipient's id, read as text whatever the router parsed it into (`searchText`):
   * search values are JSON-parsed, so a Bot id made of digits would otherwise arrive as a number
   * and the link would open an empty composer instead of the one it names.
   */
  validateSearch: (search: Record<string, unknown>): { agent?: string } =>
    searchTextEntry("agent", search.agent),
  /*
   * Which new conversation this is. Every arrival here that this page did not make itself is a
   * fresh one: the + button (pressed once or many times), a Bot's profile link, Back to an earlier
   * draft. Each is given its own id here, in history state. The page's own navigations (a Bot
   * picked or removed, a Bot made from the picker) carry the id forward, so they keep the draft
   * they belong to.
   *
   * WHY NOT JUST THE URL: the picked Bots and the typed message live in this page, not the URL, and
   * a second visit to the same route does not remount it. Pressing + while a Bot was already picked
   * dropped `?agent=` from the URL but left the Bot in To: and the message in the box, so the screen
   * and the URL disagreed and a reload changed who the message would go to.
   *
   * WHY NOT THE HISTORY ENTRY'S OWN KEY: the router makes no history entry for a navigation to the
   * location it is already on. A second press of + on an untouched new conversation was exactly
   * that, so nothing remounted, and the first press had already closed the To: picker as a click
   * outside it and left focus on +. An arrival without an id is now always a different location
   * from one with an id, so every press is a new entry and a fresh page.
   *
   * WHY CONTEXT AND NOT THE LOCATION: the router publishes a new location before the route's search
   * catches up, so a page keyed on the location remounted once with the new key and the old
   * `?agent=`, and handed the caret to the composer. Context commits with the search.
   */
  beforeLoad: ({ location }) => {
    const composition = location.state.newConversation;
    if (!composition) {
      throw redirect({
        replace: true,
        search: location.search,
        state: ownedBy(newId()),
        to: "/channel/new",
      });
    }
    const to = location.state.newConversationTo;
    return {
      composition,
      returningTo:
        Array.isArray(to) && to.every((id) => typeof id === "string")
          ? to
          : undefined,
    };
  },
  component: RouteComponent,
});

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** Set by `/channel/new` on its own navigations: which new conversation they belong to. */
    newConversation?: string;
    /** Set with it: the ids in that conversation's To: field, in the order they will answer. */
    newConversationTo?: string[];
  }
}

/** History state marking a navigation as this page's own. */
function ownedBy(composition: string) {
  return { newConversation: composition };
}

/** History state for this page's own navigations once To: has changed: the draft, and who it is to. */
function addressed(composition: string, to: readonly { id: string }[]) {
  return {
    ...ownedBy(composition),
    newConversationTo: to.map((recipient) => recipient.id),
  };
}

function RouteComponent() {
  const { composition, returningTo } = Route.useRouteContext();
  return (
    <NewConversation
      composition={composition}
      key={composition}
      returningTo={returningTo}
    />
  );
}

function NewConversation({
  composition,
  returningTo,
}: {
  composition: string;
  /** The To: field this history entry was left with (`newConversationTo`), when it has one. */
  returningTo: readonly string[] | undefined;
}) {
  const { agent } = Route.useSearch();
  const queryClient = useQueryClient();
  const [creatingBot, setCreatingBot] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const navigate = Route.useNavigate();
  const { data: profiles, isError: rosterError } = useQuery(
    agentListQueryOptions(),
  );
  /** Who an unaddressed message goes to when picking cannot run; the same choice home makes. */
  const fallback = defaultAgentProfile(
    profiles,
    profiles?.find((profile) => profile.visibility === "public"),
  );
  const { startFromWords, startChosen, startGroup, pending } =
    useStartFromWords(fallback?.id);

  // 「放回输入框」交来的字和文件，只在这一页挂载时读一次（`lib/channels/unstarted.ts`）。
  const [back] = useState(() => handedBackTo(composition));
  useStartBox(back?.startId);
  const noteBoxEmpty = useCallback((empty: boolean) => noteBox({ empty }), []);
  const noteBoxFiles = useCallback(
    (files: readonly File[]) => noteBox({ files: files.length }),
    [],
  );
  const [error, setError] = useState<string | null>(back?.error ?? null);
  /** Enter or Send was pressed with nobody in To: and nobody to route to. Said until one is chosen. */
  const [askedForBot, setAskedForBot] = useState(false);
  const pickerInput = useRef<HTMLInputElement>(null);
  // Optimistic seed shown before the first channel record exists.
  const [sent, setSent] = useState<Message | null>(null);

  /*
   * Who To: offers: everyone but a preset original (召唤员工), summoned or not — a person talks to
   * their own summoned copy, so a link naming the shared original picks nobody.
   */
  const offerable = (profile: AgentProfile) => profile.summonKind !== "preset";
  const offered = profiles?.filter(offerable);
  // Stale or private `?agent=` values are ignored because the roster is permission-filtered.
  const listed = offered?.find((profile) => profile.id === agent);
  const rostered = profiles?.some((profile) => profile.id === agent) ?? false;
  /**
   * Hidden coworkers are omitted from the roster but may still be valid recipients from a profile
   * link, so fetch the URL-selected coworker when it is absent from the visible list.
   */
  const {
    data: fetched,
    isError: detailError,
    error: detailFailure,
    isPending: detailPending,
  } = useQuery({
    ...agentQueryOptions(agent ?? ""),
    enabled: Boolean(agent) && profiles !== undefined && !rostered,
    retry: false,
  });
  /*
   * The URL names a recipient up front (a Bot's own Message link). Without one, To: starts empty and
   * closed, saying that the employee is picked for you, and the caret is in the message: home routes
   * an unaddressed message, and + asking 「先选一位员工」 about the very same words contradicted it
   * (Feng, 2026-12-26). Nobody is put in To: on the person's behalf, which was one they had to notice
   * and remove; the field stays theirs to answer when they want somebody in particular.
   *
   * FOUND ON WINDOWS: a message typed with nobody in To: once went nowhere. It now starts a
   * conversation; only with no employee to route to at all does Send open To: and say so, keeping
   * the message.
   */
  // The detail answers too (cached from its profile, or read because the person hid it), and a
  // preset original it answers is no more a recipient than one in the roster (Codex review).
  const chosen =
    listed ??
    (fetched && fetched.id === agent && offerable(fetched)
      ? fetched
      : undefined);
  const needsUrlAgentDetail =
    Boolean(agent) && profiles !== undefined && !rostered;
  const waitingForUrlAgent =
    needsUrlAgentDetail && detailPending && !detailError;
  const urlAgentDetailFailed = needsUrlAgentDetail && detailError && !fetched;
  /*
   * Back to a draft this page left (终审 #17): the To: field it was left with, read once on arrival. Only
   * while it still starts with the URL's Bot, the one that is always written with it. Each is looked up
   * the way the URL's one is: in the roster, or read on its own when the roster does not list it (a Bot
   * made from the picker that the roster has not caught up with, a hidden one).
   *
   * Nobody is dropped on the way back (cards review, Important #1). Until every one has been read the
   * page draws nothing, as it does while the roster loads: no send, no change to To: that would write
   * a short list back, and the chips arrive together rather than the group's title changing as they
   * come. One that is gone (404) or a preset original is left out; one that could not be read stays,
   * as `unreadableRecipient`, and holds the message until it is read or taken out.
   *
   * Only the first restore blanks the page (cards re-review, M-A). Once it has been drawn, a read
   * again (the network coming back, the detail invalidated) leaves the page and the message being
   * written where they are: the recipient stays a placeholder until the read answers, and is swapped
   * for the Bot then. And the first restore is given `RESTORE_LIMIT_MS`; one still unread by then is
   * drawn as a placeholder too.
   */
  const [returning] = useState(() =>
    agent && returningTo?.[0] === agent ? returningTo : undefined,
  );
  const returningDetails = useQueries({
    queries: (returning ?? []).map((id) => ({
      ...agentQueryOptions(id),
      enabled:
        profiles !== undefined &&
        !profiles.some((profile) => profile.id === id),
      retry: false,
    })),
  });
  const returnedStates = returning?.map(
    (
      id,
      index,
    ):
      | { state: "ready"; profile: AgentProfile }
      | { state: "gone" | "waiting" }
      | { state: "unreadable"; id: string } => {
      const listedHere = profiles?.find((profile) => profile.id === id);
      if (listedHere)
        return offerable(listedHere)
          ? { state: "ready", profile: listedHere }
          : { state: "gone" };
      const detail = returningDetails[index];
      if (detail?.data)
        return detail.data.id === id && offerable(detail.data)
          ? { state: "ready", profile: detail.data }
          : { state: "gone" };
      if (detail?.error)
        return detail.error.message === AGENT_NOT_FOUND
          ? { state: "gone" }
          : { state: "unreadable", id };
      return { state: "waiting" };
    },
  );
  const stillReading =
    profiles !== undefined &&
    (returnedStates?.some((entry) => entry.state === "waiting") ?? false);
  /** The page has been drawn once since arriving, or the first restore ran out of time. */
  const [restored, setRestored] = useState(false);
  const restoring = stillReading && !restored;
  useEffect(() => {
    if (profiles !== undefined && !stillReading) setRestored(true);
  }, [profiles, stillReading]);
  useEffect(() => {
    if (!restoring) return;
    const limit = setTimeout(() => setRestored(true), RESTORE_LIMIT_MS);
    return () => clearTimeout(limit);
  }, [restoring]);
  const returned = returnedStates?.flatMap((entry, index) =>
    entry.state === "ready"
      ? [entry.profile]
      : entry.state === "unreadable" || entry.state === "waiting"
        ? [unreadableRecipient(returning?.[index] ?? "")]
        : [],
  );
  /** A returning recipient's Bot, once it has been read: what a placeholder for it is swapped for. */
  const readBack = (id: string) => {
    const index = returning?.indexOf(id) ?? -1;
    const entry = index < 0 ? undefined : returnedStates?.[index];
    return entry?.state === "ready" ? entry.profile : undefined;
  };
  /**
   * Employees picked in the To: field, in the order they will answer; until one is picked, the ones
   * this entry was left with, or else the URL's one.
   */
  const [picked, setPicked] = useState<AgentProfile[] | null>(null);
  const selected = (
    picked ?? (returned?.length ? returned : chosen ? [chosen] : [])
  ).map((profile) =>
    isUnreadable(profile) ? (readBack(profile.id) ?? profile) : profile,
  );
  const holdsUnreadable = selected.some(isUnreadable);
  const loadError =
    rosterError && profiles === undefined
      ? "读不到员工列表。"
      : urlAgentDetailFailed
        ? /*
           * The server's 404 sentence (agents/routes.ts `mapStoreError`) means this person cannot see
           * the Bot: a shared Team Bot link lands here once it is unpublished or undescribed. Any
           * other failure is a load that can be retried, and says so.
           */
          detailFailure?.message === AGENT_NOT_FOUND
          ? "你用不了这位员工。它可能还没发布、没有共享给你，或者还没写好说明。"
          : "读不到这位员工。"
        : holdsUnreadable
          ? "读不到这位员工。刷新页面再试，或者把它移出收件人。"
          : null;
  const anchor = useComboboxAnchor();
  const recipients: Recipient[] = selected.map((profile) => ({
    id: profile.id,
    name: profile.name,
  }));
  const group = startsGroup(recipients);
  /*
   * A model can be picked before the first message when the conversation is with one Bot that runs
   * on XiongBao's own model. The pick is saved with the conversation, before the message runs.
   */
  const pickable =
    !group &&
    selected.length === 1 &&
    selected[0]?.runsOnXiongBaoModel === true;
  const models = useEveryModel({
    enabled: pickable,
    library: selected[0]?.builtIn === true && !selected[0].endpoint,
  });
  const draftModel = useDraftModel(models);
  // A group's first message goes to all of its employees, so no one employee's commands are offered.
  const chosenCommands = useSkillCommands(
    group ? "" : (recipients[0]?.id ?? ""),
  );
  /** Nobody in To:, and the message can still find its employee: what home does with the same words. */
  const unaddressed = recipients.length === 0;
  // As on home: which Bot it will be is not known yet, so the menu offers every skill any of them has.
  const { commands: anyCommands } = useAnyBotSkillCommands(
    unaddressed ? (profiles?.map((profile) => profile.id) ?? []) : [],
  );
  const groups = useQuery({
    ...wakerGroupsQueryOptions(),
    enabled: unaddressed,
  }).data;
  const roster = toAgentOptions(profiles);

  const submit = async (draft: ComposerDraft) => {
    const recipient = recipients[0];
    const files = draft.files ?? [];
    if (holdsUnreadable) return;
    if (!recipient) {
      setError(null);
      await startFromWords(draft);
      return;
    }
    /*
     * 群组的第一条消息还带不了附件：它由群组自己的发送接口发出，那里只收字。先选一位员工时放进来的附件，
     * 在加了第二位之后还在输入框里；悄悄丢掉不行，所以说清楚，抛出去让输入框把草稿原样留着。
     */
    if (group && files.length > 0) {
      const refused = new Error(GROUP_ATTACHMENTS_REFUSED);
      setError(refused.message);
      throw refused;
    }
    // 只有附件、没有字，也是一条消息：附件在对话建好后上传，见 `deferUploads`。
    if (!canSend(recipients, draft.text, files.length)) return;
    if (group) {
      setError(null);
      try {
        // An `@` addresses one employee, as it does in every later message of the group.
        await startGroup(
          recipients.map((entry) => entry.id),
          draft.text,
          draft.agentId,
        );
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "群组没能建好。");
        throw caught;
      }
      return;
    }

    setError(null);
    setSent(seedMessage(firstMessagePreview(draft.text, files), newId()));

    try {
      // Recorded, then started: a coworker picked here is as much a choice as an `@` on the
      // home screen, and the trail has to say so for both.
      // A `/` skill stays at the start of the words, where the server finds it, as it does for
      // every later message.
      await startChosen(
        recipient.id,
        draft.text,
        draftModel.requested,
        undefined,
        files,
      );
    } catch (caught) {
      // Preserve the unsent draft when channel creation fails.
      setSent(null);
      setError(caught instanceof Error ? caught.message : "对话没能开始。");
      throw caught;
    }
  };

  if ((profiles === undefined && !rosterError) || restoring) return null;

  return (
    <div className="flex h-full flex-col">
      <div
        className="h-12 shrink-0 border-b border-border sticky top-0 flex flex-row px-2 items-center"
        data-slot="conversation-header"
      >
        <SidebarToggle className="mr-1" />
        <span className="shrink-0 whitespace-nowrap pl-1 text-[13px] text-muted-foreground">
          发给：
        </span>
        <Combobox
          // Never opens by itself: nobody has to be chosen before writing.
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          autoHighlight
          items={offered ?? []}
          isItemEqualToValue={(item: AgentProfile, value: AgentProfile) =>
            item.id === value.id
          }
          itemToStringLabel={(item: AgentProfile) => item.name}
          itemToStringValue={(item: AgentProfile) => item.id}
          multiple
          onValueChange={(next: AgentProfile[], details) => {
            const kept = toFieldChange(selected, next, details.reason);
            setPicked(kept);
            setAskedForBot(false);
            // The first employee stays in the URL so a reload keeps the conversation's recipient;
            // the whole group goes in the entry's state, for Back. Not a separate history entry.
            void navigate({
              replace: true,
              search: kept[0] ? { agent: kept[0].id } : {},
              state: addressed(composition, kept),
            });
          }}
          value={selected}
        >
          <ComboboxChips
            ref={anchor}
            className="flex-1 border-none bg-transparent! focus-within:ring-0 dark:bg-transparent!"
          >
            {selected.map((profile) => (
              <ComboboxChip
                className="gap-1.5 pl-1"
                key={profile.id}
                removeLabel={`移除 ${profile.name}`}
              >
                <ChannelAvatar participantIds={[profile.id]} size={16} />
                {profile.name}
              </ComboboxChip>
            ))}
            <ComboboxChipsInput
              ref={pickerInput}
              aria-label="发给"
              placeholder={
                selected.length
                  ? "再加一位员工，建个群组…"
                  : fallback
                    ? "自动交给合适的员工，也可以自己选"
                    : "选择一位员工…"
              }
            />
          </ComboboxChips>
          {/* Allow max-w to constrain the popup even though its anchor is full-width. */}
          <ComboboxContent
            anchor={anchor}
            className="flex min-w-0 max-w-lg flex-col"
            sideOffset={12}
          >
            <div className="shrink-0 border-b p-1">
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  setPickerOpen(false);
                  setCreatingBot(true);
                }}
              >
                <AgentOrb size="24px" state="idle" />
                <span className="font-medium">新建员工</span>
                <span className="text-muted-foreground">招一位新员工</span>
              </button>
            </div>
            <ComboboxEmpty>没有找到员工。</ComboboxEmpty>
            <ComboboxList className="min-h-0">
              {(item: AgentProfile) => (
                <ComboboxItem key={item.id} value={item} className="h-10">
                  <ChannelAvatar participantIds={[item.id]} size={24} />
                  {item.name}
                  <span className="truncate text-muted-foreground ml-1">
                    {item.title}
                  </span>
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
      </div>
      {/*
       * This product's own new-employee wizard (the one 员工 › 新建员工 opens), rather than a separate New Bot
       * sheet, so an employee made here has the same persona, model and portrait steps.
       */}
      <CreateAgentDialog
        open={creatingBot}
        onClose={() => setCreatingBot(false)}
        onCreated={(agentId) => {
          setCreatingBot(false);
          /*
           * 写进这条历史要在读员工之前、同步做：成功页的「选模型并开始对话」先调这里，紧接着新开一条历史去员工
           * 设置（`setupHistory="push"`）。先把「原有收件人 + 新员工」整体写进这一条（地址里是第一位，历史
           * 状态里是全部），从员工设置返回时草稿原样带着他们（终审 #17）；等读完再写，就会把员工设置那条顶掉。
           *
           * 约定：下面的 navigate 必须在这个回调里同步排进历史，前面不能有 await。向导随后用
           * `router.history.flush()` 把它先交给浏览器，flush 只交得出已经排进去的写入。
           */
          const to = selected.some((bot) => bot.id === agentId)
            ? selected
            : [...selected, { id: agentId }];
          void navigate({
            replace: true,
            search: { agent: to[0]?.id ?? agentId },
            state: addressed(composition, to),
          });
          void queryClient
            .fetchQuery(agentQueryOptions(agentId))
            .then((profile) => {
              setAskedForBot(false);
              // Joins whoever is already in To:, so a group can be put together with a new employee.
              setPicked((current) => {
                const existing = current ?? selected;
                return existing.some((bot) => bot.id === profile.id)
                  ? existing
                  : [...existing, profile];
              });
            })
            .catch(() => {
              setError("员工已经建好，但没能选中它。请在收件人列表里选它。");
            });
        }}
        // 去员工设置新开一条历史，返回还能回到这条草稿（Task 31 审查）。
        setupHistory="push"
      />
      <ConversationView
        /*
         * `@` offers the Bots in To:. The conversation does not exist until the first message is
         * sent, so the people it is with are the ones picked here, and a first message can address
         * one of them as every later one can. With nobody there, it offers everyone, as home does.
         */
        agents={
          unaddressed
            ? withGroupMembers(roster, toGroupOptions(groups, roster))
            : toAgentOptions(
                selected.filter((profile) => !isUnreadable(profile)),
              )
        }
        // The message is what the person came to write, so the caret starts in it. While To: is being
        // answered it is given up, and it comes back the moment somebody is picked or To: is closed.
        autoFocus={recipients.length > 0 || !pickerOpen}
        // Commands must be loaded before the first channel message is sent.
        commands={unaddressed ? anyCommands : chosenCommands}
        // 一对一的对话：附件先放在输入框里，对话建好之后、第一条消息发出之前上传。群组的第一条消息走群组
        // 自己的发送接口，带不了附件，所以群组照旧没有附件入口。
        deferUploads={!group}
        modelPicker={
          // 只有一位收件员工、它绑定了模型时只读显示绑定的那个；群组照旧让人选。
          <ComposerModel
            agent={group ? null : (selected[0] ?? null)}
            catalogue={models}
            onChange={draftModel.choose}
            value={draftModel.value}
          />
        }
        // A welcome in the empty pane (docs/design/ios-studio): who this will reach, or what to do
        // first when nobody is chosen yet.
        empty={
          group ? (
            <WorkbenchEmpty
              className="mt-[12vh]"
              description="每位员工都会依次回答；想只问其中一位，就 @它的名字。"
              mood="happy"
              title={`跟${selected.map((bot) => bot.name).join("、")}建个群组`}
            />
          ) : (
            <WorkbenchEmpty
              className="mt-[12vh]"
              description={
                selected[0]
                  ? selected[0].title || "说说要做的事，附件和 @ 都可以用。"
                  : fallback
                    ? "会自动交给合适的员工。想自己选，就在上面的「发给」里选；选两位以上就是群组。"
                    : "在上面的「发给」里选一位员工，再写下要做的事；选两位以上就是群组。"
              }
              mood={selected[0] || fallback ? "happy" : "cute"}
              title={
                selected[0]
                  ? `给${selected[0].name}发第一条消息`
                  : fallback
                    ? "直接写下要做的事"
                    : "先选一位员工"
              }
            />
          )
        }
        disabled={Boolean(loadError) || waitingForUrlAgent}
        /*
         * WRITING FIRST IS FINE, AND SO IS SENDING. The composer used to be disabled until To: had
         * somebody in it, a dead end that took a paste but no typing; then it held the send until
         * somebody was picked. Now the message is routed, as from home. It is held only when there is
         * no employee at all: To: opens and says why, and the words stay put.
         */
        {...(unaddressed && !fallback
          ? {
              onSendHeld: () => {
                setAskedForBot(true);
                setPickerOpen(true);
                pickerInput.current?.focus();
              },
            }
          : {})}
        messages={sent ? [sent] : []}
        onEmptyChange={noteBoxEmpty}
        box={{
          ...(back
            ? {
                initialValue: readdressed(
                  back.text,
                  selected.find(({ id }) => id === back.agentId),
                ),
                ...(back.files ? { initialFiles: back.files } : {}),
              }
            : {}),
          onFilesChange: noteBoxFiles,
          onTakenAway: (draft) =>
            keepTyped({ ...draft, to: recipients.map(({ id }) => id) }),
        }}
        starterSuggestions={
          !group && !sent ? (
            <StarterSuggestions
              agentId={recipients[0]?.id}
              disabled={pending || Boolean(loadError) || waitingForUrlAgent}
              onSelect={(text) =>
                submit({
                  text,
                  commandIds: [],
                  attachments: [],
                  agentId: recipients[0]?.id ?? null,
                  crewTemplateId: null,
                  isEmpty: false,
                })
              }
            />
          ) : undefined
        }
        notice={
          loadError || error ? (
            <p
              className="mb-2 rounded-[12px] border border-signal/30 bg-signal-soft px-3 py-2 text-[13px] text-signal-ink"
              role="alert"
            >
              {loadError ?? error}
            </p>
          ) : askedForBot && recipients.length === 0 ? (
            <p
              className="px-3.5 pb-2 text-sm text-muted-foreground"
              role="status"
            >
              先选一位员工。
            </p>
          ) : null
        }
        onSubmit={submit}
        pending={pending}
      />
    </div>
  );
}
