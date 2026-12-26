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
