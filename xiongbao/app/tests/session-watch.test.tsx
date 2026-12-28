import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { authKeys } from "@/lib/auth/queries";
import {
  checkSession,
  checkSessionIfRefused,
  SessionWatch,
} from "@/lib/auth/session-watch";
import { RequestError } from "@/lib/client";
import { settleReactWork } from "./settle-react-work";

/** 开着的旧页面，在登录没了或者换了人之后。 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/tasks" }));
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

let answer: () => Response;
let asked = 0;
const originalFetch = global.fetch;
beforeEach(() => {
  asked = 0;
  global.fetch = (async () => {
    asked += 1;
    return answer();
  }) as unknown as typeof fetch;
});
afterEach(() => {
  global.fetch = originalFetch;
});

const signedInAs = (id: string) => () => Response.json({ user: { id } });
const signedOut = () => Response.json({ error: "no" }, { status: 401 });

/** 甲打开的一页。 */
function openPage() {
  const queryClient = new QueryClient();
  queryClient.setQueryData(authKeys.currentUser(), { id: "甲" });
  render(
    <QueryClientProvider client={queryClient}>
      <SessionWatch />
    </QueryClientProvider>,
  );
  return queryClient;
}

async function whereTo() {
  const left: string[] = [];
  await checkSession((path) => left.push(path));
  return left;
}

test("登录没了，回登录页，并记得原来在哪一页", async () => {
  openPage();
  answer = signedOut;
  expect(await whereTo()).toEqual(["/sign?redirect=%2Ftasks"]);
});

test("同一个浏览器换了人登录，回首页重新加载，缓存先被读成后来的人也一样", async () => {
  const queryClient = openPage();
  queryClient.setQueryData(authKeys.currentUser(), { id: "乙" });
  answer = signedInAs("乙");
  expect(await whereTo()).toEqual(["/"]);
});

test("还是同一个人，或者问不到，页面不动", async () => {
  openPage();
  answer = signedInAs("甲");
  expect(await whereTo()).toEqual([]);
  answer = () => new Response("", { status: 503 });
  expect(await whereTo()).toEqual([]);
  answer = () => {
    throw new TypeError("offline");
  };
  expect(await whereTo()).toEqual([]);
});

test("没登录的页面不问", async () => {
  answer = signedOut;
  expect(await whereTo()).toEqual([]);
  expect(asked).toBe(0);
});

test("回到这一页，或者读写被答 401 时去问，别的失败不问", async () => {
  openPage();
  answer = signedInAs("甲");
  checkSessionIfRefused(new RequestError("down", 500));
  expect(asked).toBe(0);
  checkSessionIfRefused(new RequestError("no", 401));
  await waitFor(() => expect(asked).toBe(1));
  await checkSession();
  const before = asked;
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => expect(asked).toBe(before + 1));
  await checkSession();
});

test("ensurePageSession 阻止换号、登出或无法核验时的撤销请求，且不删草稿", async () => {
  const { ensurePageSession, SESSION_ACCOUNT_CHANGED_CODE } = await import(
    "@/lib/auth/session-watch"
  );
  const {
    clearTeamBotConsentsMutationOptions,
    revokeAppConsentsMutationOptions,
    revokeTeamBotConsentMutationOptions,
    teamBotConsentKeys,
  } = await import("@/lib/team-bots");

  const calls: { url: string; method: string; header: string | null }[] = [];
  const replaceCalls: string[] = [];
  const originalReplace = window.location.replace;
  Object.defineProperty(window.location, "replace", {
    configurable: true,
    value: (path: string) => replaceCalls.push(path),
  });
  let meReply: () => Response = signedInAs("甲");
  let writeReply: () => Response = () => new Response(null, { status: 204 });
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/me")) {
      asked += 1;
      return meReply();
    }
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method,
      header: headers.get("x-xiongbao-expected-user-id"),
    });
    return writeReply();
  }) as unknown as typeof fetch;

  const aliceDraftKey =
    "xiongbao:composer:draft:scoped:http%3A%2F%2Flocalhost:default:甲:c1";
  const bobDraftKey =
    "xiongbao:composer:draft:scoped:http%3A%2F%2Flocalhost:default:乙:c2";
  sessionStorage.setItem(aliceDraftKey, "alice-draft");
  sessionStorage.setItem(bobDraftKey, "bob-draft");

  try {
    // 无法核验（503）：拒绝继续，不离开页面，不发写请求。
    const qcUnknown = openPage();
    meReply = () => new Response("", { status: 503 });
    await expect(ensurePageSession()).rejects.toMatchObject({ status: 503 });
    expect(replaceCalls).toEqual([]);
    expect(calls).toEqual([]);
    cleanup();
    qcUnknown.clear();

    // 已换号：预检拦住全部 3 个撤销/重置接口，不发写请求、不重读他人授权、不删草稿。
    const qcSwitched = openPage();
    qcSwitched.setQueryData(teamBotConsentKeys.all, {
      consents: [],
      everyBot: [],
    });
    let invalidated = 0;
    const origInvalidate = qcSwitched.invalidateQueries.bind(qcSwitched);
    qcSwitched.invalidateQueries = ((filters?: unknown) => {
      invalidated += 1;
      return origInvalidate(filters as never);
    }) as typeof qcSwitched.invalidateQueries;
    meReply = signedInAs("乙");
    for (const run of [
      () =>
        revokeTeamBotConsentMutationOptions(qcSwitched).mutationFn?.(
          { serverId: "gmail", botId: "b1" },
          {} as never,
        ),
      () =>
        revokeAppConsentsMutationOptions(qcSwitched).mutationFn?.(
          ["gmail"],
          {} as never,
        ),
      () =>
        clearTeamBotConsentsMutationOptions(qcSwitched).mutationFn?.(
          undefined as never,
          {} as never,
        ),
    ]) {
      await expect(run()).rejects.toMatchObject({
        status: 409,
        code: SESSION_ACCOUNT_CHANGED_CODE,
      });
    }
    expect(calls).toEqual([]);
    expect(replaceCalls).toEqual(["/"]);
    expect(invalidated).toBe(0);
    expect(sessionStorage.getItem(aliceDraftKey)).toBe("alice-draft");
    expect(sessionStorage.getItem(bobDraftKey)).toBe("bob-draft");
    // 模拟 onSettled 也不在换号错误时刷新他人授权。
    revokeTeamBotConsentMutationOptions(qcSwitched).onSettled?.(
      undefined,
      new RequestError("changed", 409, { code: SESSION_ACCOUNT_CHANGED_CODE }),
      { serverId: "gmail" },
      undefined,
      {} as never,
    );
    expect(invalidated).toBe(0);
    cleanup();
    qcSwitched.clear();

    // 已登出（401）：同样拦住并回登录页。
    replaceCalls.length = 0;
    const qcLost = openPage();
    meReply = signedOut;
    await expect(ensurePageSession()).rejects.toMatchObject({
      status: 409,
      code: SESSION_ACCOUNT_CHANGED_CODE,
    });
    expect(calls).toEqual([]);
    expect(replaceCalls).toEqual(["/sign?redirect=%2Ftasks"]);
    cleanup();
    qcLost.clear();

    // 同账号正常撤销：带上 x-xiongbao-expected-user-id 并照常提交。
    replaceCalls.length = 0;
    const qcSame = openPage();
    meReply = signedInAs("甲");
    await revokeTeamBotConsentMutationOptions(qcSame).mutationFn?.(
      { serverId: "gmail", botId: "b1" },
      {} as never,
    );
    expect(calls).toEqual([
      {
        url: "/api/team-bots/consents/revoke",
        method: "POST",
        header: "甲",
      },
    ]);
    expect(replaceCalls).toEqual([]);
    cleanup();
    qcSame.clear();

    // 时间差竞态：预检还是甲，写入瞬间服务端已换成乙并返回 409 session_account_changed。
    calls.length = 0;
    replaceCalls.length = 0;
    const qcRace = openPage();
    let meCalls = 0;
    meReply = () => {
      meCalls += 1;
      return meCalls === 1 ? signedInAs("甲")() : signedInAs("乙")();
    };
    writeReply = () =>
      Response.json(
        { error: "changed", code: SESSION_ACCOUNT_CHANGED_CODE },
        { status: 409 },
      );
    await expect(
      revokeTeamBotConsentMutationOptions(qcRace).mutationFn?.(
        { serverId: "gmail", botId: "b1" },
        {} as never,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: SESSION_ACCOUNT_CHANGED_CODE,
    });
    await waitFor(() => expect(replaceCalls).toEqual(["/"]));
    expect(calls).toEqual([
      {
        url: "/api/team-bots/consents/revoke",
        method: "POST",
        header: "甲",
      },
    ]);
    cleanup();
    qcRace.clear();
  } finally {
    sessionStorage.removeItem(aliceDraftKey);
    sessionStorage.removeItem(bobDraftKey);
    Object.defineProperty(window.location, "replace", {
      configurable: true,
      value: originalReplace,
    });
  }
});
