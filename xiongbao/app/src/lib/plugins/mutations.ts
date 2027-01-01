import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { ALLOWING, atOnce } from "@/lib/at-once";
import { client } from "@/lib/client";
import {
  type ComposioApp,
  type PluginQuota,
  pluginKeys,
  pluginsPageQueryOptions,
} from "./queries";
import type { SharedUseApproval } from "./shared-use";

/**
 * Writes against what a deployment has installed: MCP servers, skills, and which Bots carry them.
 *
 * Servers and skills are two kinds of the same thing here — a plugin the deployment holds and grants
 * — which is why one grant endpoint serves both and takes the kind as an argument rather than having
 * two of everything.
 */

/** A skill as the server accepts it. `global` is an administrator writing for everybody. */
export type SkillInput = {
  slug: string;
  title: string;
  summary?: string;
  instructions: string;
  global?: boolean;
  /**
   * The tools this skill says it needs, as `<serverId>/<toolName>` refs.
   *
   * Sent on every save, including empty, because the server replaces the set rather than merging
   * into it: omitting the field to mean "leave them alone" and sending `[]` to mean "clear them"
   * would be the same request from a form that just had its last one unticked.
   */
  tools?: string[];
};

/** A curated server from the catalogue, which supplies the URL. */
export type CuratedServerInput = {
  key: string;
  instanceHost?: string;
  credentialId?: string;
};

/**
 * A server somebody typed the URL of, which therefore has to pass the URL checks.
 *
 * `token` is carried through as the previous version did. It is already a credential by the time
 * this is sent — the id beside it is what the record keeps — so the server has no use for it.
 */
export type CustomServerInput = {
  id: string;
  title: string;
  url: string;
  token?: string;
  credentialId?: string;
};

/** Which kinds of plugin a grant can be about. */
export type PluginKind = "mcp" | "skill";

const FALLBACK = "操作没有成功。";

/**
 * Refetch everything the plugin screens read.
 *
 * Exported because a bulk grant has to say when: N of these in a row, each awaiting its own
 * refetch, is a dialog that spends most of a batch re-reading a list nobody has looked at yet.
 *
 * ON `onSettled` AND NEVER ON `onSuccess`, ON EVERY WRITE BELOW, AND IT IS ONE FACT ABOUT THE SERVER
 * RATHER THAN A PREFERENCE. NOT ONE OF THESE ENDPOINTS IS ATOMIC. Every one of them writes something
 * durable and then does something else that can fail, so a refusal is not evidence that nothing
 * changed — it is very often the opposite, and the write it leaves behind is exactly the one the
 * screen is drawing.
 *
 * THE SHAPE, IN THE SERVER'S OWN WORDS. `POST /servers` inserts the row and then refreshes the
 * server's tools, answering 409 when that refresh faults over a row that is now there.
 * `POST /composio/apps` creates the authorization config at Composio, writes the row, and says so in
 * its own 409. `POST /grants`, `DELETE /grants`, `POST /skills` and `DELETE /skills/:slug` each
 * commit and then file the trail row, and a failing audit insert is a 500 over a change that
 * happened. `DELETE /servers/:id/connection` revokes the account at the vendor before it deletes
 * anything here. And the two brokered writes the screens draw hardest on raise from inside the
 * store AFTER recording what they found: `recheckBrokeredConnection` writes the verdict and the
 * action it spent and then raises with Composio's refusal, and `connectBrokeredWithFields` records
 * the account it could not withdraw and then raises with a sentence telling the person to disconnect
 * it — on a page that, refetching only on success, went on offering them Connect.
 *
 * WHAT `onSuccess` COST, PRECISELY. It made the browser's copy of the deployment diverge on exactly
 * the presses where a person is reading hardest: a banner carrying the server's refusal, over a row
 * still drawn from the state before the request. Two readings of one screen in one paint, and the
 * stale one is always the reassuring one. `onSettled` runs on both outcomes, so the screen is drawn
 * from what the deployment holds NOW rather than from what the press was hoping for — which costs a
 * refused write one refetch and is the only rule under which the row and the banner can agree.
 *
 * THE ONE WRITE-SHAPED PRESS THIS DOES NOT APPLY TO is {@link brokeredConnectionFieldsMutationOptions},
 * which asks what an app wants typed in. That is a question about the app rather than about
 * anybody's account, it writes nothing on either outcome, and it takes no `QueryClient` at all — so
 * the exemption is structural rather than a decision this comment has to be trusted about.
 */
export function invalidatePlugins(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: pluginKeys.all });
}

/**
 * Grant one plugin to one Bot, and refetch nothing.
 *
 * The write on its own, for the caller granting a batch of them: the server still records a row per
 * grant, so the audit trail is unchanged, but the reader is refreshed once at the end rather than
 * between every pair. Anything granting a single one should use the mutation below instead, which
 * carries the refetch with it.
 *
 * `approval` IS HOW A GRANT ON A SHARED APP NARROWS ITS OWN AUDIENCE（X7 起服务端收它，之前的
 * 服务端忽略这个字段）。Sent only when present: a grant that carries no opinion about audience must not
 * read as one that narrowed it to nothing.
 */
export function grantPlugin(variables: {
  kind: PluginKind;
  ref: string;
  agentId: string;
  approval?: SharedUseApproval;
}): Promise<unknown> {
  return client("/api/plugins/grants", {
    method: "POST",
    body: {
      kind: variables.kind,
      ref: variables.ref,
      agentId: variables.agentId,
      ...(variables.approval ? { approval: variables.approval } : {}),
    },
    fallback: "这位员工的设置没能修改。",
  });
}

/**
 * What switching a server's account mode would do, asked before it is done.
 *
 * `wouldRevoke` is who loses their account: a person's own connection when the switch is into
 * Shared, or the deployment's shared one when it is switched back out of it.
 *
 * `bots` is every Bot currently granted this app's actions when switching to Shared (empty when
 * switching to Personal), each with its exposure now, which is what the switch would approve for it.
 * 这样接（X7 补上 `bots` 与 `approvals`）；X7 合入前的服务端不给 `bots`，读成空数组。
 */
export type AccountModePreview = {
  mode: "personal" | "shared";
  current?: "personal" | "shared" | null;
  wouldRevoke: { holder: "person" | "deployment"; count: number };
  bots: { botId: string; exposure: SharedUseApproval }[];
};

/**
 * Ask what switching a server to this mode would change, without changing anything.
 *
 * `confirm: false` is the whole of the contract: the same route decides and the same body shape
 * answers either way, so a preview is not a second endpoint to keep in step with the real switch —
 * it is the real switch, asked not to commit.
 */
export async function accountModePreview(
  serverId: string,
  mode: "personal" | "shared",
): Promise<AccountModePreview> {
  const response = await client(
    `/api/plugins/servers/${encodeURIComponent(serverId)}/account-mode`,
    {
      method: "PUT",
      body: { mode, confirm: false },
      fallback: "没能读到这次切换会改变什么。",
    },
  );
  const { preview } = (await response.json()) as {
    preview: Omit<AccountModePreview, "bots"> & {
      bots?: AccountModePreview["bots"];
    };
  };
  return { ...preview, bots: preview.bots ?? [] };
}

/**
 * Switch a server's account mode for real.
 *
 * `approvals` carries the administrator's narrowed approvals, keyed by Bot id, for Bots the preview
 * listed; a Bot not named gets its exposure as listed.
 */
export function setAccountModeMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      serverId: string;
      mode: "personal" | "shared";
      approvals?: Record<string, SharedUseApproval>;
    }) => {
      await client(
        `/api/plugins/servers/${encodeURIComponent(variables.serverId)}/account-mode`,
        {
          method: "PUT",
          body: {
            mode: variables.mode,
            confirm: true,
            ...(variables.approvals ? { approvals: variables.approvals } : {}),
          },
          fallback: "切换没有完成，什么都没有改变。",
        },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * Who may give an app to a Bot: any Bot's owner (`any`) or only an admin (`admin`). The server writes
 * the choice to the trail.
 */
export function setOwnerGrantsMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      serverId: string;
      ownerGrants: "any" | "admin";
    }) => {
      await client(
        `/api/plugins/servers/${encodeURIComponent(variables.serverId)}/owner-grants`,
        {
          method: "PUT",
          body: { ownerGrants: variables.ownerGrants },
          fallback: "没能修改谁可以把这个应用给员工。",
        },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * Whether one Bot carries one plugin.
 *
 * Granting posts to the collection; withholding deletes from it, and the delete identifies the row
 * by query string because a grant has no id of its own — it is the three things it joins.
 */
export function setPluginGrantMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      kind: PluginKind;
      ref: string;
      agentId: string;
      granted: boolean;
    }) => {
      if (variables.granted) {
        await grantPlugin(variables);
        return;
      }
      await client(
        `/api/plugins/grants?kind=${variables.kind}&ref=${encodeURIComponent(variables.ref)}&agentId=${encodeURIComponent(variables.agentId)}`,
        { method: "DELETE", fallback: "这位员工的设置没能修改。" },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * Spec E3: list (上架) or unlist (下架) a catalogue entry for owners to install themselves.
 *
 * An administrator's write. Listing posts the kind and the catalogue key; unlisting deletes by query
 * string, as a grant does, because a listing has no id of its own either. Unlisting stops new
 * installs only: what owners already installed stays until they take it off. The server's refusal
 * (an app that is not in the catalogue, somebody's own skill) is the error's message as sent.
 */
export function setListingMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      kind: PluginKind;
      ref: string;
      listed: boolean;
    }) => {
      if (variables.listed) {
        await client("/api/plugins/listings", {
          method: "POST",
          body: { kind: variables.kind, ref: variables.ref },
          fallback: "没能上架。",
        });
        return;
      }
      await client(
        `/api/plugins/listings?kind=${variables.kind}&ref=${encodeURIComponent(variables.ref)}`,
        { method: "DELETE", fallback: "没能下架。" },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

export function addCuratedServerMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (input: CuratedServerInput) => {
      await client("/api/plugins/servers", {
        method: "POST",
        body: input,
        fallback: FALLBACK,
      });
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

export function addCustomServerMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (input: CustomServerInput) => {
      await client("/api/plugins/servers/custom", {
        method: "POST",
        body: input,
        fallback: FALLBACK,
      });
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * Replace the deployment token of a server that is already added, and point the server at it.
 *
 * One request rather than `storeMcpToken` and then a re-add. Storing a token for a key that holds
 * one revokes the old one at once, so a re-add that failed after it left the server naming a
 * revoked credential; the server does both in one transaction instead. Only the token is sent: the
 * server's url, instance host and title are its own and stay as they are.
 */
export function replaceServerTokenMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (input: { serverId: string; token: string }) => {
      await client(
        `/api/plugins/servers/${encodeURIComponent(input.serverId)}/token`,
        {
          method: "POST",
          body: { token: input.token },
          fallback: "密钥没能保存。",
        },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * Add a Composio app to the deployment, named by its slug.
 *
 * Its own endpoint rather than a curated key, because the catalogue is the vendor's rather than
 * ours: the slug is all the server needs to look the app up and record the row.
 *
 * Answers the new row's id, which is what a sign-in started on the same press is asked against.
 */
export function enableComposioAppMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    /*
     * `target` 同 `addOwnServerMutationOptions`：团队版不说就是加给自己，`preset` 只有管理员能说；个人版不说。
     */
    mutationFn: async (input: {
      slug: string;
      target?: "own" | "preset";
    }): Promise<string> => {
      const server = await client<{ id: string }>(
        "/api/plugins/composio/apps",
        "server",
        {
          method: "POST",
          body: input,
          fallback: "这个应用没能添加。",
        },
      );
      return server.id;
    },
    onSuccess: (_id, input) => markDirectoryApp(queryClient, input.slug, true),
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/** What saving a deployment client answers: the id it holds now, and whether it replaced one. */
export type SavedDeploymentClient = {
  toolkit: string;
  clientId: string;
  replaced: boolean;
};

/** What removing one answers. `note` is the server's own sentence, said only when it matters. */
export type RemovedDeploymentClient = {
  removed: boolean;
  stillInUseByEnabledApp: boolean;
  note?: string;
};

/**
 * Save this deployment's own OAuth client for one server-to-server app.
 *
 * The secret goes into the request body and nowhere else, for the reason
 * {@link connectBrokeredWithFieldsMutationOptions} gives: it is erased from the variables as the
 * request settles, so mutation state does not go on holding it. The server answers with the id
 * only; the secret is never read back by any route.
 */
export function saveDeploymentClientMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      toolkit: string;
      clientId: string;
      clientSecret: string;
    }): Promise<SavedDeploymentClient> => {
      try {
        const response = await client(
          `/api/plugins/composio/clients/${encodeURIComponent(variables.toolkit)}`,
          {
            method: "PUT",
            body: {
              client_id: variables.clientId,
              client_secret: variables.clientSecret,
            },
            fallback: "这个客户端没能保存。",
          },
        );
        return response.json();
      } finally {
        variables.clientSecret = "";
      }
    },
    onSettled: () => {
      forgetDirectory(queryClient);
      return invalidatePlugins(queryClient);
    },
  });
}

/** Remove this deployment's own OAuth client for one app. Apps already enabled keep theirs. */
export function removeDeploymentClientMutationOptions(
  queryClient: QueryClient,
) {
  return mutationOptions({
    mutationFn: async (toolkit: string): Promise<RemovedDeploymentClient> => {
      const response = await client(
        `/api/plugins/composio/clients/${encodeURIComponent(toolkit)}`,
        { method: "DELETE", fallback: "这个客户端没能删除。" },
      );
      return response.json();
    },
    onSettled: () => {
      forgetDirectory(queryClient);
      return invalidatePlugins(queryClient);
    },
  });
}

/**
 * 部署专属客户端改了，目录里能连的应用就变了：丢掉缓存的目录，下次打开目录页再读。不是失效重读：目录不在
 * `["plugins"]` 前缀下（见 `pluginKeys.composioApps`），而且这一节不在目录页上，重读只会白扣一次浏览额度。
 */
function forgetDirectory(queryClient: QueryClient) {
  queryClient.removeQueries({ queryKey: pluginKeys.directory() });
}

/**
 * 目录里一个平台应用加上了、或拿掉了：只改缓存里那一格的「已添加」，不重新下目录（每下一次都记看的人当天的
 * 浏览额度，own-apps 规格 §5.5）。行的连接状态照旧由 `invalidatePlugins` 重读的应用列表给出。
 */
function markDirectoryApp(
  queryClient: QueryClient,
  slug: string,
  enabled: boolean,
) {
  queryClient.setQueriesData<{ apps: ComposioApp[] }>(
    { queryKey: pluginKeys.directory() },
    (old) =>
      old && {
        ...old,
        apps: old.apps.map((app) =>
          app.slug === slug ? { ...app, enabled } : app,
        ),
      },
  );
}

/**
 * 删掉一行之前记下：它要是平台应用，删掉以后目录里那一格还算不算已添加（同一个地址还有别的行，比如站点
 * 预置，就还算）。在 `onSuccess` 里调，缓存里的应用列表还是删之前的。
 */
export function afterServerRemoved(queryClient: QueryClient, serverId: string) {
  const page = queryClient.getQueryData(pluginsPageQueryOptions().queryKey);
  const server = page?.servers.find((one) => one.id === serverId);
  const slug = server?.url.match(/^(?:composio|arcade):\/\/(.+)$/)?.[1];
  if (!page || !server || !slug) return;
  markDirectoryApp(
    queryClient,
    slug,
    page.servers.some((one) => one.id !== serverId && one.url === server.url),
  );
}

/**
 * Re-read a server's tool list, which is what makes a newly-added tool appear.
 *
 * The id is encoded, as every id in this file is. It is not this app's text: a custom server's id
 * is whatever an administrator typed when they added it, so a `/` in one adds a path segment the
 * URL parser resolves before any handler sees it, and a `?` truncates the id into a query. This was
 * the one interpolation here that went in raw.
 */
export function refreshPluginServerMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (serverId: string) => {
      await client(
        `/api/plugins/servers/${encodeURIComponent(serverId)}/refresh`,
        {
          method: "POST",
          body: {},
          fallback: FALLBACK,
        },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

export function removePluginServerMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (serverId: string) => {
      await client(`/api/plugins/servers/${encodeURIComponent(serverId)}`, {
        method: "DELETE",
        fallback: FALLBACK,
      });
    },
    onSuccess: (_data, serverId) => afterServerRemoved(queryClient, serverId),
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * Write a skill, or rewrite one.
 *
 * One endpoint for both: the slug is the identity, so posting an existing one replaces it. The
 * fallback names saving rather than creating for that reason.
 */
export function saveSkillMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: saveSkill,
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * The save on its own, and refetch nothing: for a caller that saves as one step of a longer write
 * and refetches once at the end (approving a skill draft in Settings, Learning).
 */
export function saveSkill(input: SkillInput): Promise<unknown> {
  return client("/api/plugins/skills", {
    method: "POST",
    body: input,
    /*
     * The server refuses for reasons a form cannot check — a slug somebody else already owns is
     * the common one — and paraphrasing that would throw away the only part worth reading.
     */
    fallback: "这个技能没能保存。",
  });
}

/** The deployment's OAuth client for a vendor reached as the person asking. */
export type OAuthClientInput = {
  serverId: string;
  clientId: string;
  clientSecret: string;
};

/**
 * Register the deployment's OAuth client for a `user-oauth` server.
 *
 * Its own write rather than a field on the curated-server input, because it has its own lifetime: a
 * client is rotated without the server being re-added, and re-adding a server should not mean
 * re-typing a client. It is also recorded against the server row, so it can only happen once that
 * row exists — which is why the page chains it rather than sending both at once.
 *
 * Nobody's documents are reachable with what this sends. A client identifies this deployment to the
 * vendor; the grant that reads anything belongs to each person and is made on their own settings page.
 */
export function registerOAuthClientMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (input: OAuthClientInput) => {
      await client(
        `/api/plugins/servers/${encodeURIComponent(input.serverId)}/oauth-client`,
        {
          method: "POST",
          body: { clientId: input.clientId, clientSecret: input.clientSecret },
          fallback: "这个 OAuth 客户端没能登记。",
        },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * Begin connecting the signed-in person's own account.
 *
 * Answers with the vendor's consent URL rather than navigating, so the caller decides when to leave
 * the page. There is deliberately nothing here that could complete the consent on somebody's behalf.
 */
/**
 * Start a consent flow, and say which screen it started from.
 *
 * `returnTo` decides where the vendor's callback puts somebody down, because two screens offer this:
 * a person's own connected-accounts page, and the connector's admin page where an administrator
 * verifies the setup they have just finished. Sending an administrator to their personal settings
 * afterwards is the round trip the inline row exists to remove.
 *
 * A name rather than a URL. The server narrows it to a known set before signing it into the state,
 * so this parameter cannot become an open redirect however it is called.
 *
 * NO URL IS A REAL ANSWER AND THE CALLER HAS TO BRANCH ON IT. One route serves both kinds of
 * brokered app: it answers `{ authorizationUrl }` to a press on an app somebody consents to, and
 * `{ fields }` to a press on one whose key somebody types. This unwraps the first key, so a press
 * that landed on the second kind unwraps nothing — and while this was declared `Promise<string>`
 * the one caller assigned that nothing to `window.location.href`, which the browser resolves
 * against the current document and follows: a person pressing Connect was taken to a page called
 * `undefined` on this deployment's own origin, having been told nothing.
 *
 * AND IT IS NOT A HYPOTHETICAL, because the two processes decide it from two copies of one list.
 * The screen's `FIELD_SCHEMES` says which schemes are typed and the server's `isFieldScheme` says
 * the same thing again; Composio's catalogue is the vendor's and may name a new typed scheme
 * tomorrow, which the screen would read as consent — deliberately, because an unknown scheme is
 * better sent to a consent screen than to an empty form — and the route would answer a form to.
 * That is the state this type now describes rather than hides.
 *
 * `null` RATHER THAN `undefined`, AND THE DIFFERENCE IS THE WHOLE OF WHY THIS WENT UNNOTICED.
 * `mutationFn` is an OPTIONAL property, so `useMutation` infers its data type out of
 * `MutationFunction<T, …> | undefined` — and matching that against the source strips the
 * `undefined` from both sides, `T`'s own included. A `Promise<string | undefined>` here therefore
 * reaches every caller as a bare `string`: `onSuccess` binds its parameter to `string`, the
 * assignment to `window.location.href` typechecks, and the compiler has been told the same lie in
 * a second place. `null` is the one absent-value this inference cannot quietly discard, which is
 * what makes the branch below it obligatory rather than advisory.
 *
 * AND A THIRD ANSWER, WHICH IS NOT A URL AND NOT A FORM: `{ connected: true }`. A brokered app
 * whose account the vendor already holds in full is recorded by the route on the spot (X8: Arcade
 * holding every scope the app asks for), so the press ends connected with no page to visit.
 * Unwrapping only the url read that answer as `null`, and every caller drew `null` as "this app
 * takes a key" or as a failure, over an account that had just been recorded as connected. It is
 * its own member of {@link ConnectStart} so a caller has to say what it draws for it.
 *
 * `account` IS A RECONNECT OF ONE OF THE PERSON'S FURTHER ACCOUNTS (X8-5): the Reconnect card names
 * the account row a refused call ran in, and `?account=<id>` asks the route to reconnect that one in
 * place rather than the person's own one. Absent, the route reconnects (or connects) their own.
 */
export function connectAccountMutationOptions(
  returnTo: "settings" | "admin" = "settings",
) {
  return mutationOptions({
    mutationKey: ALLOWING,
    ...atOnce(
      (
        variables: string | { serverId: string; account?: string },
      ): Promise<ConnectStart> =>
        typeof variables === "string"
          ? startConnect(variables, returnTo, false)
          : startConnect(
              variables.serverId,
              returnTo,
              false,
              variables.account,
            ),
    ),
  });
}

/**
 * Connect one more account at an app the person already has an account at: a second mailbox, a
 * work calendar beside a personal one. The same press as Connect, asking for another account
 * rather than for more permissions on the one that stands.
 */
export function connectAnotherAccountMutationOptions(
  returnTo: "settings" | "admin" = "settings",
) {
  return mutationOptions({
    mutationFn: (serverId: string): Promise<ConnectStart> =>
      startConnect(serverId, returnTo, true),
  });
}

async function startConnect(
  serverId: string,
  returnTo: "settings" | "admin",
  another: boolean,
  account?: string,
): Promise<ConnectStart> {
  const fallback = "这个账号没能连接。";
  /*
   * 指名一个账号（`?account=<id>`，X8-5）是就地重新连接那一个账号，和「再连一个账号」互斥：两条地址
   * 分开写，各自只插这个模块自己的固定文字和编码过的 id。
   */
  const path =
    account && !another
      ? `/api/plugins/servers/${encodeURIComponent(serverId)}/connect?returnTo=${returnTo}&account=${encodeURIComponent(account)}`
      : `/api/plugins/servers/${encodeURIComponent(serverId)}/connect?returnTo=${returnTo}${another ? "&another=1" : ""}`;
  const response = await client(path, { method: "POST", fallback });
  // Read as `client` reads an envelope: a body that is not an object is a failed request.
  const body = (await response.json().catch(() => null)) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(fallback);
  }
  const answer = body as {
    authorizationUrl?: unknown;
    connected?: unknown;
  };
  if (answer.connected === true) return { connected: true };
  return typeof answer.authorizationUrl === "string"
    ? { authorizationUrl: answer.authorizationUrl }
    : null;
}

/**
 * What one press of Connect started: a consent page to visit, an account that is already
 * connected, or `null` for neither (an app whose key somebody types). See
 * {@link connectAccountMutationOptions}.
 */
export type ConnectStart =
  | { authorizationUrl: string }
  | { connected: true }
  | null;

/**
 * What asking the vendor about an account comes back with.
 *
 * NAMED RATHER THAN WRITTEN INTO THE SIGNATURE AND AGAIN INTO A CAST. Every one of these three
 * answer shapes was stated twice — once as the declared return type and once as an `as` on the
 * parsed body — and the second copy is worse than redundant: a declared type corrected in one place
 * goes on being asserted in the other, which is how a shape nothing produces survives being fixed.
 * The sibling reads in `./queries.ts` have never done it, and these now read the same way: one name,
 * declared once, and `response.json()` under it.
 */
export type BrokeredConnectionConfirmation = { connected: boolean };

/**
 * Ask the vendor whether a brokered connection actually completed.
 *
 * Exists because the return trip from consent proves nothing. The callback is an ordinary redirect
 * with nothing signed in it, so somebody arriving back on the page is not evidence that they
 * finished the flow — or that the account they finished it with is the one the row claims. So the
 * vendor is asked, and its answer is what the connected state is written from.
 *
 * Answers with the body rather than a bare success, because "asked, and told not connected" is a
 * different thing for a screen to say than "could not ask".
 *
 * There is no start half here: beginning a brokered connect is the same write as any other consent
 * flow, so callers use `connectAccountMutationOptions` above, which already reads the vendor's
 * `authorizationUrl` off the connect route.
 */
export function confirmBrokeredConnectionMutationOptions(
  queryClient: QueryClient,
) {
  return mutationOptions({
    mutationFn: async (
      serverId: string,
    ): Promise<BrokeredConnectionConfirmation> => {
      const response = await client(
        `/api/plugins/servers/${encodeURIComponent(serverId)}/connection/confirm`,
        { method: "POST", fallback: "这个连接没能确认。" },
      );
      return response.json();
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * End the signed-in person's brokered connection.
 *
 * Ends the account at Composio rather than only here. Forgetting the row on our side would leave
 * the vendor still holding a live grant on somebody's mailbox, which is not what the person who
 * pressed disconnect was told would happen.
 */
export function disconnectBrokeredMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (serverId: string) => {
      await client(
        `/api/plugins/servers/${encodeURIComponent(serverId)}/connection`,
        {
          method: "DELETE",
          fallback: "这个账号没能断开。",
        },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * 断开这个人在一个本人授权应用（百度网盘、Google 云端硬盘这类，不经 broker）上的连接。
 *
 * 和上面的同一个路由，答的是另一半：熊宝这边删掉连接、作废存着的令牌，厂商那边的授权记录不动，页面要
 * 告诉他到厂商的账号设置里移除。所以单独一个名字，免得读的人以为它和 broker 那半一样在厂商那边撤销。
 */
export function disconnectOwnGrantMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (serverId: string) => {
      await client(
        `/api/plugins/servers/${encodeURIComponent(serverId)}/connection`,
        {
          method: "DELETE",
          fallback: "这个账号没能断开。请再按一次「断开」，重复按是安全的。",
        },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

const ACCOUNT_FALLBACK = "这个账号没能修改。";

/** Make one of the person's accounts at an app the one their Bots use when they name none. */
export function setDefaultBrokeredAccountMutationOptions(
  queryClient: QueryClient,
) {
  return mutationOptions({
    mutationFn: async (variables: { serverId: string; accountId: string }) => {
      await client(
        `/api/plugins/servers/${encodeURIComponent(variables.serverId)}/accounts/${encodeURIComponent(variables.accountId)}/default`,
        { method: "POST", fallback: ACCOUNT_FALLBACK },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * Disconnect one of the person's accounts at an app and keep the rest. The last one ends the
 * connection, as Disconnect always has.
 */
export function disconnectBrokeredAccountMutationOptions(
  queryClient: QueryClient,
) {
  return mutationOptions({
    mutationFn: async (variables: { serverId: string; accountId: string }) => {
      await client(
        `/api/plugins/servers/${encodeURIComponent(variables.serverId)}/accounts/${encodeURIComponent(variables.accountId)}`,
        { method: "DELETE", fallback: "这个账号没能断开。" },
      );
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

export function removeSkillMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (slug: string) => {
      await client(`/api/plugins/skills/${encodeURIComponent(slug)}`, {
        method: "DELETE",
        fallback: FALLBACK,
      });
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * One value Composio wants from the person connecting, as Composio itself describes it.
 *
 * Declared here rather than guessed at a form: the vendor publishes the list per app, `secret` says
 * which one to mask, and `help` is written for the person filling it in. `name` goes back on the
 * wire verbatim and is never shown.
 */
export type BrokerField = {
  name: string;
  label: string;
  help: string;
  required: boolean;
  secret: boolean;
  default?: string;
};

/**
 * Where the key an app asks for comes from, in words a person can follow.
 *
 * `steps` is Chinese, written by the server from its own map of apps or a sentence that fits any
 * app; `url` is the provider's own page for the key, or null where nobody knows one. Never the
 * connector provider's site: the server drops that link before it gets here.
 */
export type KeyGuide = { steps: string; url: string | null };

/** What the first press on a key app answers: the boxes, and the guide that goes above them. */
export type BrokerFieldsAnswer = {
  fields: BrokerField[];
  /** Null only where the server answered no guide, which an older server does. */
  guide: KeyGuide | null;
};

/**
 * Ask what an app wants typed in, for the apps nobody consents to.
 *
 * Most Composio apps are not connected through a consent screen — the person holds an API key and
 * types it in — so the same connect route answers a field list on the first press and takes the
 * values on the second. Nothing is written by this half: it is a question about the app, not about
 * anybody's account, which is why it refetches nothing.
 *
 * ASKED WITH `{ guide: true }`, which is this product's spelling of the first press:
 * the route then answers the same boxes under the same names, labelled for a person, beside a guide
 * saying where the key comes from. A press without it is answered with the vendor's form verbatim,
 * so the second press is checked against the same names either way.
 *
 * NO FIELDS IS A REAL ANSWER HERE TOO, and it is the same defect as
 * {@link connectAccountMutationOptions} seen from the other side: that route answers a URL to a
 * press on an app somebody consents to, so this unwraps nothing whenever the screen asked for a
 * form and the server decided the app takes none. The two mis-read each other in exactly the
 * states the other does, for the one reason — two copies of the list of typed schemes — so neither
 * of these two types may claim a value the route only sometimes sends.
 *
 * `null` for the reason spelled out over {@link connectAccountMutationOptions}: an `undefined` in
 * this position is inferred away by `useMutation` and reaches the caller as a plain answer.
 */
export function brokeredConnectionFieldsMutationOptions() {
  return mutationOptions({
    mutationFn: async (
      serverId: string,
    ): Promise<BrokerFieldsAnswer | null> => {
      const response = await client(
        `/api/plugins/servers/${encodeURIComponent(serverId)}/connect`,
        {
          method: "POST",
          body: { guide: true },
          fallback: "没能询问这个应用需要什么。",
        },
      );
      const answer = (await response.json()) as {
        fields?: BrokerField[];
        guide?: KeyGuide;
      };
      if (!Array.isArray(answer.fields)) return null;
      return { fields: answer.fields, guide: answer.guide ?? null };
    },
  });
}

/**
 * What handing a key over comes back with. Declared once, for the reason
 * {@link BrokeredConnectionConfirmation} gives.
 */
export type BrokeredKeyConnection = {
  connected: boolean;
  verified: boolean;
  probe: string | null;
};

/**
 * Finish that connection with what the person typed.
 *
 * The values reach no query cache, no router state and no local storage. They are somebody's own
 * key: the request body is the whole of their life in this app, and putting them anywhere a later
 * render could read them back would be keeping a credential we were only ever asked to forward.
 *
 * WHICH IS WHY THIS ERASES ITS OWN INPUT. Handing values to a mutation is not the same as sending
 * them: a mutation keeps the variables it was called with in its state for as long as its observer
 * lives, so the key stayed legible to anything reading mutation state — devtools included — long
 * after the one request it was typed for had finished, and longest of all on the refusal, where the
 * form stays open for as long as somebody spends correcting a key. The `finally` below is what makes
 * "the request body is the whole of their life" true rather than nearly true.
 *
 * IN THE MUTATION FUNCTION RATHER THAN IN A CALLBACK, because callers spread these options and
 * declare their own `onSuccess` and `onError` over them — the refetch below is called by hand for
 * exactly that reason. A callback can be shadowed by the next caller who needs one; this cannot.
 * It replaces the field on the variables object, which is made fresh for each press, so the copy
 * the form itself is holding is untouched and a refused key is still there to be corrected.
 *
 * Answers with the body rather than a bare success, because Composio does not check a submitted key.
 * `connected` is only that the vendor accepted the row; `verified` is whether a real call was made
 * with it, and a screen says different things about the two.
 *
 * AND `probe` IS WHAT SEPARATES THE TWO THINGS `verified: false` MEANS. A null probe is an app that
 * publishes nothing safe to spend a key on, so nothing was tried and "accepted without being
 * checked" is the truth. A NAMED probe beside that same false is the other state entirely: the
 * action ran in this person's account, the vendor rejected the key, and the account could not be
 * withdrawn — so the row exists and the key is bad. A screen reading the boolean alone cannot tell
 * those apart, and would tell the second person that nothing had ever been checked.
 */
export function connectBrokeredWithFieldsMutationOptions(
  queryClient: QueryClient,
) {
  return mutationOptions({
    mutationFn: async (variables: {
      serverId: string;
      values: Record<string, string>;
    }): Promise<BrokeredKeyConnection> => {
      try {
        const response = await client(
          `/api/plugins/servers/${encodeURIComponent(variables.serverId)}/connect`,
          {
            method: "POST",
            body: { values: variables.values },
            fallback: "这个账号没能连接。",
          },
        );
        return response.json();
      } finally {
        // Taken or refused, the request is over and this copy has nothing left to do.
        variables.values = {};
      }
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * What spending a call on a key comes back with. Declared once, for the reason
 * {@link BrokeredConnectionConfirmation} gives.
 *
 * No `connected` here, and the absence is the point: this route is only ever aimed at an account
 * that already exists, so it answers what the check found and never re-asserts that the row is
 * there.
 */
export type BrokeredKeyCheck = {
  verified: boolean;
  verifiedAt: string | null;
  probe: string | null;
};

/**
 * Spend one read-only call at the vendor to find out whether a key still works.
 *
 * A button rather than something a page does on its own. Verifying on every render would spend the
 * person's own rate limit at the vendor to redraw a word, so the check happens when somebody asks
 * for it and the answer is recorded with the time it was taken.
 *
 * `probe` TRAVELS WITH THE VERDICT, for the reason spelled out over
 * {@link connectBrokeredWithFieldsMutationOptions}: the flag alone means three different things and
 * a reader cannot tell them apart. On this route it also decides whether there is anything left to
 * press — a null probe is an app publishing nothing safe to spend a key on, so the check that just
 * ran is the last one there is to run, where a named probe is a check that can be made again as
 * soon as somebody has corrected their key at the vendor.
 *
 * A CHECK THE VENDOR REFUSED DOES NOT ARRIVE HERE AT ALL. That path raises with Composio's own
 * sentence in it, which the banner and the dialog draw; the only `verified: false` this answers with
 * is the one carrying a null probe.
 */
export function recheckBrokeredConnectionMutationOptions(
  queryClient: QueryClient,
) {
  return mutationOptions({
    mutationFn: async (serverId: string): Promise<BrokeredKeyCheck> => {
      const response = await client(
        `/api/plugins/servers/${encodeURIComponent(serverId)}/connection/recheck`,
        { method: "POST", fallback: "这个连接没能检查。" },
      );
      return response.json();
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * 管理员改每人每天的平台额度（规格 §5.5，`PUT /api/plugins/quota`）。两个数一起发：服务器整份替换，少一个
 * 就是 400。和这里每一次写一样，成败都重读，页面上不会留着服务器没收下的数。
 */
export function setPluginQuotaMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (quota: PluginQuota): Promise<PluginQuota> =>
      (
        await client("/api/plugins/quota", {
          method: "PUT",
          body: quota,
          fallback: "每天的额度没能保存。",
        })
      ).json(),
    onSettled: () => invalidatePlugins(queryClient),
  });
}
