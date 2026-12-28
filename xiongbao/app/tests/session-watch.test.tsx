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

test("跨标签 BroadcastChannel 提示只发裸指令，防旧结果覆盖、防循环、防重复刷新且同账号/失败不打断", async () => {
  const { notifySessionChanged } = await import("@/lib/auth/session-watch");

  class FakeBroadcastChannel {
    static buses = new Map<string, Set<FakeBroadcastChannel>>();
    readonly name: string;
    readonly sent: unknown[] = [];
    private readonly listeners = new Set<(event: MessageEvent) => void>();
    constructor(name: string) {
      this.name = name;
      let set = FakeBroadcastChannel.buses.get(name);
      if (!set) {
        set = new Set();
        FakeBroadcastChannel.buses.set(name, set);
      }
      set.add(this);
    }
    postMessage(data: unknown) {
      this.sent.push(data);
      for (const peer of FakeBroadcastChannel.buses.get(this.name) ?? []) {
        if (peer === this) continue;
        const event = { data } as MessageEvent;
        for (const listener of peer.listeners) listener(event);
      }
    }
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.add(listener);
    }
    removeEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.delete(listener);
    }
    close() {
      FakeBroadcastChannel.buses.get(this.name)?.delete(this);
      this.listeners.clear();
    }
  }

  const originalBc = globalThis.BroadcastChannel;
  const originalReplace = window.location.replace;
  const replaceCalls: string[] = [];
  Object.defineProperty(globalThis, "BroadcastChannel", {
    configurable: true,
    value: FakeBroadcastChannel,
  });
  Object.defineProperty(window.location, "replace", {
    configurable: true,
    value: (path: string) => replaceCalls.push(path),
  });

  const draftKey =
    "xiongbao:composer:draft:scoped:http%3A%2F%2Flocalhost:default:甲:c1";
  sessionStorage.setItem(draftKey, "keep-alice-draft");
  const receivedByPeer: unknown[] = [];
  const observer = new FakeBroadcastChannel("xiongbao:session");
  observer.addEventListener("message", (event) => {
    receivedByPeer.push(event.data);
  });

  try {
    // 1) 发送页双通道发出同一次无身份随机 nonce：仅投递给其他标签页（observer），不回环触发自身。
    localStorage.removeItem("xiongbao:session-check");
    const qcSame = openPage();
    answer = signedInAs("甲");
    notifySessionChanged();
    const sentId = localStorage.getItem("xiongbao:session-check");
    expect(sentId).toMatch(/^\d+:\d+:[a-z0-9]{1,16}$/);
    expect(receivedByPeer).toEqual([{ type: "check", id: sentId }]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toBe(0);

    // 同账号从另一标签页收到提示（兼容旧裸 "check"）：核验后不离开、不重刷、不删草稿、不回发消息。
    const sender = new FakeBroadcastChannel("xiongbao:session");
    sender.postMessage("check");
    await waitFor(() => expect(asked).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(replaceCalls).toEqual([]);
    expect(sessionStorage.getItem(draftKey)).toBe("keep-alice-draft");

    // 2) 非预期消息负载（含伪造额外字段）被忽略，不发 /api/me。
    sender.postMessage({ type: "sign-out", userId: "evil" });
    sender.postMessage({ type: "check", id: sentId, userId: "evil" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toBe(1);

    // 3) 请求失败（503）不退出、不刷新、不循环。
    answer = () => new Response("", { status: 503 });
    sender.postMessage("check");
    await waitFor(() => expect(asked).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toBe(2);
    expect(replaceCalls).toEqual([]);
    expect(sessionStorage.getItem(draftKey)).toBe("keep-alice-draft");

    // 4) 旧请求在途返回甲，期间连发 5 次提示 -> 仅串行补查 1 次并得到乙 -> 只离开 1 次且不再回发。
    let releaseFirst = () => {};
    let meCount = 0;
    global.fetch = (async () => {
      asked += 1;
      meCount += 1;
      if (meCount === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return signedInAs("甲")();
      }
      return signedInAs("乙")();
    }) as unknown as typeof fetch;

    const firstCheck = checkSession();
    await waitFor(() => expect(meCount).toBe(1));
    for (let i = 0; i < 5; i++) sender.postMessage("check");
    releaseFirst();
    await firstCheck;
    await waitFor(() => expect(meCount).toBe(2));
    expect(replaceCalls).toEqual(["/"]);
    expect(sessionStorage.getItem(draftKey)).toBe("keep-alice-draft");
    // 已离开后再收到提示，不再发 /api/me 也不再重复刷新。
    sender.postMessage("check");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(meCount).toBe(2);
    expect(replaceCalls).toEqual(["/"]);
    // 只有最初 notifySessionChanged 发出的 1 条 + 测试注入的 8 条，无回发循环。
    expect(
      receivedByPeer.filter(
        (m) =>
          m === "check" ||
          (typeof m === "object" &&
            m !== null &&
            (m as { type?: unknown }).type === "check" &&
            Object.keys(m).length === 2),
      ),
    ).toHaveLength(9);

    sender.close();
    cleanup();
    qcSame.clear();
  } finally {
    observer.close();
    localStorage.removeItem("xiongbao:session-check");
    sessionStorage.removeItem(draftKey);
    FakeBroadcastChannel.buses.clear();
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      value: originalBc,
    });
    Object.defineProperty(window.location, "replace", {
      configurable: true,
      value: originalReplace,
    });
  }
});

test("无 BroadcastChannel 时回退到 storage 事件且存储禁用时不抛错", async () => {
  const { notifySessionChanged } = await import("@/lib/auth/session-watch");
  const originalBc = globalThis.BroadcastChannel;
  const originalReplace = window.location.replace;
  const originalSetItem = Storage.prototype.setItem;
  const replaceCalls: string[] = [];
  Object.defineProperty(globalThis, "BroadcastChannel", {
    configurable: true,
    value: undefined,
  });
  Object.defineProperty(window.location, "replace", {
    configurable: true,
    value: (path: string) => replaceCalls.push(path),
  });

  try {
    const qc = openPage();
    answer = signedInAs("乙");
    localStorage.removeItem("xiongbao:session-check");
    notifySessionChanged();
    const signal = localStorage.getItem("xiongbao:session-check");
    expect(signal).toMatch(/^\d+:\d+:[a-z0-9]{1,16}$/);

    // 无关键、删除事件和非法负载均忽略。
    window.dispatchEvent(
      new StorageEvent("storage", { key: "other", newValue: signal }),
    );
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "xiongbao:session-check",
        newValue: null,
      }),
    );
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "xiongbao:session-check",
        newValue: "evil-user-id",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toBe(0);

    // 匹配信号触发核验并离开。
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "xiongbao:session-check",
        newValue: signal,
      }),
    );
    await waitFor(() => expect(replaceCalls).toEqual(["/"]));
    expect(asked).toBe(1);

    // 存储禁用也不抛错，保留既有 focus/定时兜底。
    Storage.prototype.setItem = () => {
      throw new Error("denied");
    };
    expect(() => notifySessionChanged()).not.toThrow();

    cleanup();
    qc.clear();
  } finally {
    Storage.prototype.setItem = originalSetItem;
    localStorage.removeItem("xiongbao:session-check");
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      value: originalBc,
    });
    Object.defineProperty(window.location, "replace", {
      configurable: true,
      value: originalReplace,
    });
  }
});

test("双通道异构兼容、同次提示双向去重且不漏掉紧接着的第二次真实切换", async () => {
  const { notifySessionChanged } = await import("@/lib/auth/session-watch");

  class FakeBroadcastChannel {
    static buses = new Map<string, Set<FakeBroadcastChannel>>();
    static failPost = false;
    readonly name: string;
    private readonly listeners = new Set<(event: MessageEvent) => void>();
    constructor(name: string) {
      this.name = name;
      let set = FakeBroadcastChannel.buses.get(name);
      if (!set) {
        set = new Set();
        FakeBroadcastChannel.buses.set(name, set);
      }
      set.add(this);
    }
    postMessage(data: unknown) {
      if (FakeBroadcastChannel.failPost) throw new Error("postMessage failed");
      for (const peer of FakeBroadcastChannel.buses.get(this.name) ?? []) {
        if (peer === this) continue;
        const event = { data } as MessageEvent;
        for (const listener of peer.listeners) listener(event);
      }
    }
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.add(listener);
    }
    removeEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.delete(listener);
    }
    close() {
      FakeBroadcastChannel.buses.get(this.name)?.delete(this);
      this.listeners.clear();
    }
  }

  const originalBc = globalThis.BroadcastChannel;
  const originalReplace = window.location.replace;
  const originalSetItem = Storage.prototype.setItem;
  const replaceCalls: string[] = [];
  Object.defineProperty(globalThis, "BroadcastChannel", {
    configurable: true,
    value: FakeBroadcastChannel,
  });
  Object.defineProperty(window.location, "replace", {
    configurable: true,
    value: (path: string) => replaceCalls.push(path),
  });

  try {
    // 1) A 正常订阅双通道，B 的 postMessage 抛错 -> 仍通过 storage 收到且只核验 1 次。
    const qcA = openPage();
    answer = signedInAs("甲");
    FakeBroadcastChannel.failPost = true;
    localStorage.removeItem("xiongbao:session-check");
    notifySessionChanged();
    const n1 = localStorage.getItem("xiongbao:session-check");
    expect(n1).toMatch(/^\d+:\d+:[a-z0-9]{1,16}$/);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "xiongbao:session-check",
        newValue: n1,
      }),
    );
    await waitFor(() => expect(asked).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toBe(1);
    FakeBroadcastChannel.failPost = false;

    // 2) 双通道同时到达同一次提示（先 BC 后 storage，以及先 storage 后 BC）-> 各只核验 1 次。
    const sender = new FakeBroadcastChannel("xiongbao:session");
    const n2 = `${Date.now()}:200:dedup002`;
    sender.postMessage({ type: "check", id: n2 });
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "xiongbao:session-check",
        newValue: n2,
      }),
    );
    await waitFor(() => expect(asked).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toBe(2);

    const n3 = `${Date.now()}:201:dedup003`;
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "xiongbao:session-check",
        newValue: n3,
      }),
    );
    sender.postMessage({ type: "check", id: n3 });
    await waitFor(() => expect(asked).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toBe(3);

    // 3) 同次提示去重后，紧接着的第二次真实切换（新 id）绝不丢失，即使第一次 /api/me 返回旧账号甲。
    let releaseN4 = () => {};
    let seqCalls = 0;
    global.fetch = (async () => {
      asked += 1;
      seqCalls += 1;
      if (seqCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseN4 = resolve;
        });
        return signedInAs("甲")();
      }
      return signedInAs("乙")();
    }) as unknown as typeof fetch;

    const n4 = `${Date.now()}:202:real0004`;
    const n5 = `${Date.now()}:203:real0005`;
    sender.postMessage({ type: "check", id: n4 });
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "xiongbao:session-check",
        newValue: n4,
      }),
    );
    await waitFor(() => expect(seqCalls).toBe(1));
    sender.postMessage({ type: "check", id: n5 });
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "xiongbao:session-check",
        newValue: n5,
      }),
    );
    releaseN4();
    await waitFor(() => expect(seqCalls).toBe(2));
    await waitFor(() => expect(replaceCalls).toEqual(["/"]));
    sender.close();
    cleanup();
    qcA.clear();

    // 4) 反向：仅 A 禁用 BroadcastChannel，B 正常广播 -> 仍写入 storage 通知 A。
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      value: undefined,
    });
    const qcNoBc = openPage();
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      value: FakeBroadcastChannel,
    });
    global.fetch = (async () => {
      asked += 1;
      return signedInAs("乙")();
    }) as unknown as typeof fetch;
    replaceCalls.length = 0;
    asked = 0;
    localStorage.removeItem("xiongbao:session-check");
    notifySessionChanged();
    const n6 = localStorage.getItem("xiongbao:session-check");
    expect(n6).toMatch(/^\d+:\d+:[a-z0-9]{1,16}$/);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "xiongbao:session-check",
        newValue: n6,
      }),
    );
    await waitFor(() => expect(replaceCalls).toEqual(["/"]));
    expect(asked).toBe(1);

    // 5) 双通道发送同时失败时不抛错，保留原有 focus 兜底。
    FakeBroadcastChannel.failPost = true;
    Storage.prototype.setItem = () => {
      throw new Error("storage denied");
    };
    expect(() => notifySessionChanged()).not.toThrow();

    cleanup();
    qcNoBc.clear();
  } finally {
    FakeBroadcastChannel.failPost = false;
    Storage.prototype.setItem = originalSetItem;
    localStorage.removeItem("xiongbao:session-check");
    FakeBroadcastChannel.buses.clear();
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      value: originalBc,
    });
    Object.defineProperty(window.location, "replace", {
      configurable: true,
      value: originalReplace,
    });
  }
});
