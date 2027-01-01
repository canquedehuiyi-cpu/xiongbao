import { afterEach, expect, test } from "bun:test";
import {
  MutationObserver,
  onlineManager,
  QueryClient,
} from "@tanstack/react-query";
import {
  approveAppAccessRequestMutationOptions,
  approveBotAppMutationOptions,
  cancelAppAccessRequestMutationOptions,
  dismissAppAccessRequestMutationOptions,
  giveBotAppMutationOptions,
  requestAppAccessMutationOptions,
  takeBackBotAppMutationOptions,
} from "../src/lib/app-access/mutations";
import { appAccessKeys } from "../src/lib/app-access/queries";
import {
  answerPersonQuestionMutationOptions,
  approvalPreferencesMutationOptions,
  createApprovalRuleMutationOptions,
  createTeamApprovalRuleMutationOptions,
  decideApprovalMutationOptions,
  dismissPersonQuestionMutationOptions,
  revokeApprovalRuleMutationOptions,
  revokeConversationGrantMutationOptions,
  revokeTeamApprovalRuleMutationOptions,
  teamApprovalSettingsMutationOptions,
  updateApprovalRuleMutationOptions,
  updateTeamApprovalRuleMutationOptions,
} from "../src/lib/approvals";
import {
  chooseDeviceMutationOptions,
  mintPairCodeMutationOptions,
  removeDeviceMutationOptions,
  setDeviceAppTrustMutationOptions,
} from "../src/lib/devices/mutations";
import { connectAccountMutationOptions } from "../src/lib/plugins/mutations";
import { pluginKeys } from "../src/lib/plugins/queries";
import { decideSharedUseMutationOptions } from "../src/lib/plugins/shared-use";
import {
  clearTeamBotConsentsMutationOptions,
  revokeAppConsentsMutationOptions,
  revokeTeamBotConsentMutationOptions,
  teamBotConsentMutationOptions,
} from "../src/lib/team-bots";

/**
 * The access-request writes, as the browser makes them: what each sends, and that each refreshes
 * every plugin screen on the way out — refused or not, for the reason `invalidatePlugins` gives.
 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function answering(status: number, body: unknown) {
  const sent: { url: string; method: string; body?: unknown }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    // A request with no body is recorded with no `body` key, so its absence can be asserted.
    sent.push({
      url,
      method: init?.method ?? "GET",
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return sent;
}

async function run(
  build: (queryClient: QueryClient) => unknown,
  variables: unknown,
) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const asked: unknown[] = [];
  const invalidate = queryClient.invalidateQueries.bind(queryClient);
  queryClient.invalidateQueries = ((filters: never) => {
    asked.push(filters);
    return invalidate(filters);
  }) as typeof queryClient.invalidateQueries;
  const observer = new MutationObserver(
    queryClient,
    build(queryClient) as never,
  );
  const result = await observer
    .mutate(variables as never)
    .catch((error: Error) => error);
  return { asked, result };
}

test("every app-access key sits under the plugin root, so plugin writes refresh it", () => {
  for (const key of [
    appAccessKeys.all,
    appAccessKeys.bot("b"),
    appAccessKeys.app("b", "Gmail"),
    appAccessKeys.inbox("composio-gmail"),
  ])
    expect(key.slice(0, 1)).toEqual([...pluginKeys.all]);
});

test("asking names the Bot and the app and nothing else", async () => {
  const sent = answering(201, { request: { id: "r1" }, created: true });
  const { asked, result } = await run(requestAppAccessMutationOptions, {
    agentId: "bot-1",
    app: "Gmail",
  });
  expect(sent).toEqual([
    {
      url: "/api/plugins/access-requests",
      method: "POST",
      body: { agentId: "bot-1", app: "Gmail" },
    },
  ]);
  expect(result).toEqual({ request: { id: "r1" }, created: true });
  expect(asked).toEqual([{ queryKey: pluginKeys.all }]);
});

test("approving sends refs only when given", async () => {
  const sent = answering(200, { request: {}, enabled: false, granted: [] });
  await run(approveAppAccessRequestMutationOptions, { id: "r1" });
  await run(approveAppAccessRequestMutationOptions, {
    id: "r2",
    refs: ["composio-gmail/SEND"],
  });
  expect(sent).toEqual([
    { url: "/api/plugins/access-requests/r1/approve", method: "POST" },
    {
      url: "/api/plugins/access-requests/r2/approve",
      method: "POST",
      body: { refs: ["composio-gmail/SEND"] },
    },
  ]);
  // `toEqual` passes over a key it is not given, so the first approval's missing body is its own
  // assertion: no refs means no body at all, not an empty one.
  expect(sent[0]).not.toHaveProperty("body");
});

test("an admin's one press names the Bot and the app in the path, and sends no refs", async () => {
  const sent = answering(200, { request: {}, enabled: true, granted: [] });
  const { asked } = await run(approveBotAppMutationOptions, {
    agentId: "bot 1",
    app: "composio-gmail",
  });
  expect(sent).toEqual([
    {
      url: "/api/plugins/for/bot%201/apps/composio-gmail/approve",
      method: "POST",
    },
  ]);
  expect(sent[0]).not.toHaveProperty("body");
  expect(asked).toEqual([{ queryKey: pluginKeys.all }]);
});

test("a refused write still refreshes every plugin screen", async () => {
  for (const build of [
    requestAppAccessMutationOptions,
    cancelAppAccessRequestMutationOptions,
    approveAppAccessRequestMutationOptions,
    dismissAppAccessRequestMutationOptions,
  ]) {
    answering(409, { error: "That request has already been answered." });
    const { asked, result } = await run(build, "r1");
    expect((result as Error).message).toBe(
      "That request has already been answered.",
    );
    expect(asked).toEqual([{ queryKey: pluginKeys.all }]);
  }
});

test("whatever gives, takes back or settles something is sent now or not at all: with no network it fails, and is not kept for later", async () => {
  const presses: Record<string, [(client: QueryClient) => unknown, unknown]> = {
    "ask an administrator": [
      requestAppAccessMutationOptions,
      { agentId: "bot", app: "gmail" },
    ],
    "withdraw it": [cancelAppAccessRequestMutationOptions, "req-1"],
    "approve a request": [
      approveAppAccessRequestMutationOptions,
      { id: "req-1" },
    ],
    "dismiss a request": [dismissAppAccessRequestMutationOptions, "req-1"],
    "switch an app on": [
      approveBotAppMutationOptions,
      { agentId: "bot", app: "gmail" },
    ],
    "give an app": [
      giveBotAppMutationOptions,
      { agentId: "bot", app: "gmail" },
    ],
    "take an app back": [
      takeBackBotAppMutationOptions,
      { agentId: "bot", app: "gmail" },
    ],
    "connect an account": [() => connectAccountMutationOptions(), "gmail"],
    "answer a shared employee": [
      () => teamBotConsentMutationOptions(),
      { botId: "bot", serverId: "gmail", decision: "allow_once" },
    ],
    "take one answer back": [
      revokeTeamBotConsentMutationOptions,
      { serverId: "gmail" },
    ],
    "take an app's answers back": [revokeAppConsentsMutationOptions, ["gmail"]],
    "take every answer back": [clearTeamBotConsentsMutationOptions, undefined],
    "decide an approval": [
      decideApprovalMutationOptions,
      { id: "approval", choice: "allow_once" },
    ],
    "take a conversation's answer back": [
      revokeConversationGrantMutationOptions,
      "grant",
    ],
    "take a rule back": [revokeApprovalRuleMutationOptions, "rule"],
    "make a rule": [createApprovalRuleMutationOptions, {}],
    "change a rule": [
      updateApprovalRuleMutationOptions,
      { id: "rule", behaviour: "allow" },
    ],
    "choose what is asked": [approvalPreferencesMutationOptions, {}],
    "choose what is asked in the team": [
      teamApprovalSettingsMutationOptions,
      {},
    ],
    "make a team rule": [createTeamApprovalRuleMutationOptions, {}],
    "change a team rule": [
      updateTeamApprovalRuleMutationOptions,
      { id: "rule", behaviour: "allow" },
    ],
    "take a team rule back": [revokeTeamApprovalRuleMutationOptions, "rule"],
    "decide on a team account": [
      decideSharedUseMutationOptions,
      { id: "request", decision: "approve" },
    ],
    "answer a question": [
      answerPersonQuestionMutationOptions,
      { id: "question", response: "Chicago" },
    ],
    "put a question down": [
      dismissPersonQuestionMutationOptions,
      { id: "question" },
    ],
    "mint a pair code": [() => mintPairCodeMutationOptions(), undefined],
    "choose a computer": [chooseDeviceMutationOptions, "computer"],
    "remove a computer": [removeDeviceMutationOptions, "computer"],
    "believe a local app": [
      (client) => setDeviceAppTrustMutationOptions(client, "computer"),
      { ref: "app", trusted: true },
    ],
  };
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  const was = Object.getOwnPropertyDescriptor(navigator, "onLine");
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: false,
  });
  onlineManager.setOnline(false);
  try {
    for (const [name, [build, variables]] of Object.entries(presses)) {
      const { result } = await run(build, variables);
      expect([name, (result as Error).message]).toEqual([
        name,
        // A code is minted for who is signed in, which is looked up first, and says so itself.
        name === "mint a pair code"
          ? "没有连上服务器或无法确认登录，未生成配对码。请检查网络后手动重试。"
          : "没有连上服务器，什么都没有改。请看一下网络，再试一次。",
      ]);
    }
  } finally {
    onlineManager.setOnline(true);
    if (was) Object.defineProperty(navigator, "onLine", was);
    else Reflect.deleteProperty(navigator, "onLine");
  }
});
