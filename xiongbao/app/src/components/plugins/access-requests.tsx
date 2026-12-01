import { IconInbox } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment } from "react";
import { PageRows, PageSection } from "@/components/layout/page-shell";
import { SettingsPart } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import {
  approveAppAccessRequestMutationOptions,
  dismissAppAccessRequestMutationOptions,
} from "@/lib/app-access/mutations";
import {
  type AppAccessRequest,
  appAccessInboxQueryOptions,
} from "@/lib/app-access/queries";
import { useManagePaths } from "@/lib/manage-paths";
import { relativeTime } from "@/lib/relative-time";
import { queryClient } from "@/query-client";

/**
 * The requests people have filed for an administrator to answer: switch an app on, give it to a
 * Bot, or connect its shared account.
 *
 * ONE SECTION, ON TWO SCREENS. An app's own admin page lists the requests about that app, because
 * that is where an administrator is already deciding about it. The Plugins list carries all of them,
 * because an app nobody has switched on has no page of its own to list them on — a Composio app
 * enabled by approving the request is exactly that case — and because a request nobody sees is a
 * person waiting for nothing.
 *
 * APPROVE DOES THE THING. The server switches the app on and grants it to the Bot in the same press,
 * or refuses with the step only an administrator can take first — a token to paste, a team account
 * to connect — and the request stays pending. That sentence is drawn on the row it is about, because
 * the screen's own banner is a long way from the button that was pressed.
 *
 * A GRANT IS READ-ONLY UNTIL SOMEBODY CHOOSES MORE. One press is not a decision about every action an
 * app offers — Gmail's include sending and deleting mail — so approving gives the Bot the app's
 * read-only actions and nothing else, and an app with none is refused with a sentence pointing at the
 * Bot's page. The row says so before the press, and links to that page where it can.
 *
 * REQUESTS, NOT CONNECTIONS. Each row names who asked, because they asked; nothing here says who has
 * connected what, which stays private to each person (see the note on `manage/plugin-page.tsx`).
 *
 * Nothing at all while the read is open or when nothing is waiting: an empty section on every app's
 * page would teach an administrator to scroll past the heading.
 */
export function AccessRequestsSection({
  app,
  part = false,
}: {
  app?: string;
  /** 画成设置节里的一块（h3 小标题），而不是页面上的一节：应用页「团队设置」一节里用。 */
  part?: boolean;
}) {
  const inbox = useQuery(appAccessInboxQueryOptions(true, app));
  const Frame = part ? SettingsPart : PageSection;
  if (inbox.isPending) return null;
  if (inbox.error)
    return (
      <Frame title="申请">
        <p className="mt-4 text-destructive text-sm" role="alert">
          读不到使用申请。请刷新页面。
        </p>
      </Frame>
    );
  const requests = inbox.data?.requests ?? [];
  if (requests.length === 0) return null;
  return (
    <Frame
      description={
        app
          ? "大家对这个应用的申请。点「批准」会立即按申请处理。"
          : "大家申请打开某个应用、把它交给某位员工，或连接它。点「批准」会立即按申请处理。"
      }
      title="申请"
    >
      <PageRows>
        {requests.map((request, index) => (
          <Fragment key={request.id}>
            {index > 0 ? <Separator /> : null}
            <AccessRequestRow request={request} />
          </Fragment>
        ))}
      </PageRows>
    </Frame>
  );
}

/** What the request asks for, as the thing an administrator would do. */
export function askedFor(request: AppAccessRequest): string {
  const bot = request.botName ?? "一位员工";
  switch (request.kind) {
    case "enable":
      return `为${bot}打开 ${request.appTitle}`;
    case "grant":
      return `把 ${request.appTitle} 交给${bot}`;
    case "connect_shared":
      return `连接共享的 ${request.appTitle} 账号`;
  }
}

/** 申请人和员工的关系（X3 的 `requesterRole`）；`other` 不加说明。 */
const REQUESTER_ROLE: Record<"owner" | "teammate", string> = {
  owner: "（员工的主人）",
  teammate: "（使用这位员工的队友）",
};

function AccessRequestRow({ request }: { request: AppAccessRequest }) {
  // One pair per row, so a refusal is drawn under the request it is about and nowhere else.
  const approve = useMutation(
    approveAppAccessRequestMutationOptions(queryClient),
  );
  const dismiss = useMutation(
    dismissAppAccessRequestMutationOptions(queryClient),
  );
  const busy = approve.isPending || dismiss.isPending;
  const error = approve.error ?? dismiss.error;
  /*
   * Who asked, and how they stand to the Bot — said here only where the scope note does not already
   * say it, because that note ends with the same fact.
   */
  const role =
    !request.scopeNote &&
    (request.requesterRole === "owner" || request.requesterRole === "teammate")
      ? REQUESTER_ROLE[request.requesterRole]
      : "";
  const who = `${request.requesterName ?? request.requesterEmail ?? "有人"}${role}`;
  return (
    <Item data-request={request.id} size="sm">
      <ItemMedia variant="icon">
        <IconInbox />
      </ItemMedia>
      <ItemContent>
        <ItemTitle>{askedFor(request)}</ItemTitle>
        <ItemDescription className="line-clamp-none">
          {who}于{relativeTime(request.createdAt)}申请
          {request.kind === "connect_shared" && request.botName
            ? `，用于${request.botName}`
            : ""}
          。<GrantNote request={request} />
        </ItemDescription>
        {request.scopeNote ? (
          <p
            className="text-amber-700 text-sm dark:text-amber-400"
            data-scope-note=""
          >
            {request.scopeNote}
          </p>
        ) : null}
      </ItemContent>
      <ItemActions>
        <Button
          disabled={busy}
          onClick={() => {
            approve.reset();
            dismiss.mutate(request.id);
          }}
          size="sm"
          variant="ghost"
        >
          {dismiss.isPending ? "正在忽略…" : "忽略"}
        </Button>
        <Button
          disabled={busy}
          onClick={() => {
            dismiss.reset();
            approve.mutate({ id: request.id });
          }}
          size="sm"
        >
          {approve.isPending ? "正在批准…" : "批准"}
        </Button>
      </ItemActions>
      {error ? (
        <ItemFooter>
          <p className="text-destructive text-sm" role="alert">
            {error.message}
          </p>
        </ItemFooter>
      ) : null}
    </Item>
  );
}

/**
 * What approving gives a Bot, for a request that grants one: the app's read-only actions, with the
 * rest chosen on the Bot's page under the app. Linked there for a grant, whose app is already on
 * and so has that page; an app still to be switched on has none until the press that switches it on.
 */
function GrantNote({ request }: { request: AppAccessRequest }) {
  const paths = useManagePaths();
  if (request.kind === "connect_shared" || !request.agentId) return null;
  const bot = request.botName ?? "这位员工";
  const where = `员工主页的 ${request.appTitle} 分区`;
  const page =
    request.kind === "grant" ? (
      <Link {...paths.pluginBot(request.appKey, request.agentId)}>{where}</Link>
    ) : (
      where
    );
  return (
    <>
      批准后，{bot}只会得到 {request.appTitle} 的只读操作。其他操作可以在{page}
      里选择。
    </>
  );
}

/**
 * How many requests are waiting, for a list row that wants to say so: one app's, or all of them.
 * Null while nothing is waiting or nothing has been read, so a row draws nothing rather than "0".
 */
export function usePendingRequestCounts() {
  const inbox = useQuery(appAccessInboxQueryOptions(true));
  return inbox.data?.counts ?? null;
}
