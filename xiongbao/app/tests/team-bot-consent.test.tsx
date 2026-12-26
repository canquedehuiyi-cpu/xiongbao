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
import userEvent from "@testing-library/user-event";
import { peekReturnPoint } from "@/components/channels/composer/draft";
import { TeamBotConsentCard } from "@/components/channels/team-bot-consent";
import { type CardPlace, carryOnMessage } from "@/lib/copilot/carry-on";
import {
  ConversationProvider,
  useConversation,
} from "@/lib/copilot/conversation";
import { settleReactWork } from "./settle-react-work";

/**
 * 共享员工要用你自己的账号时的那张卡：一句话说清要什么，下面写清范围和在哪里撤销；允许以后对话自己接着往下做，
 * 「暂不」什么都没给出、随时能重新选；给所有共享员工的那一项收在「更多」里。
 */

const originalFetch = globalThis.fetch;
const sent: unknown[] = [];
let refuse = false;

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
beforeEach(() => {
  sent.length = 0;
  refuse = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        if (refuse)
          return Response.json(
            { error: "没能保存，请再试。" },
            { status: 500 },
          );
        sent.push({
          path: String(input),
          body: JSON.parse(String(init.body)),
        });
        return new Response(null, { status: 204 });
      }
      return Response.json({ agent: { id: "bot-1", name: "报销助手" } });
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

let calls = 0;
const here = (latest = true): CardPlace => ({
  toolCallId: `consent-${++calls}`,
  latest,
});

function draw(place?: CardPlace) {
  const asked: string[] = [];
  const view = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ConversationProvider ask={(text) => asked.push(text)} channelId="c-1">
        <TeamBotConsentCard
          botId="bot-1"
          message="written for the employee"
          place={place}
          serverId="gmail"
          title="Gmail"
        />
      </ConversationProvider>
    </QueryClientProvider>,
  );
  return { ...view, asked, user: userEvent.setup({ document }) };
}

test("says who wants what, how far it reaches and where it is taken back, not the sentence written for the employee", async () => {
  const view = draw(here());
  await view.findByText(/想用你自己的 Gmail 账号，做完刚才这一步。/);
  const text = view.container.textContent ?? "";
  expect(text).toContain("只用于 Gmail。删除和发送之前仍会先问你。");
  expect(text).toContain("随时可以在「审批与安全」里撤销。");
  expect(text).not.toContain("written for the employee");
  // The widest answer is not beside the others until somebody asks for more.
  expect(view.queryByRole("button", { name: /所有共享员工/ })).toBeNull();
  await view.user.click(view.getByRole("button", { name: "更多" }));
  expect(
    view.getByRole("button", { name: "对所有共享员工一直允许" }),
  ).toBeTruthy();
});

test("allowing it carries the task on, once, without the person asking again", async () => {
  const view = draw(here());
  await view.user.click(await view.findByRole("button", { name: "允许一次" }));
  await waitFor(() => expect(view.asked).toEqual([carryOnMessage("Gmail")]));
  expect(sent).toEqual([
    {
      path: "/api/team-bots/bot-1/consents",
      body: { serverId: "gmail", decision: "allow_once" },
    },
  ]);
  expect(view.container.textContent).toContain(
    "已允许这一次。员工接着做刚才的事。",
  );
});

test("a card the conversation has moved on from, or one in a group, says how to go on instead", async () => {
  for (const place of [here(false), undefined]) {
    const view = draw(place);
    await view.user.click(
      await view.findByRole("button", { name: "对这位员工一直允许" }),
    );
    await view.findByText(/跟员工说一声，它就接着做。/);
    expect(view.asked).toEqual([]);
    cleanup();
  }
});

test("暂不 leaves the account unused and can be answered again; a failed answer keeps the choices", async () => {
  const view = draw(here());
  await view.user.click(await view.findByRole("button", { name: "暂不" }));
  await view.findByText("这次没有允许，它没有用到你的账号。");
  expect(view.asked).toEqual([]);
  await view.user.click(view.getByRole("button", { name: "重新选择" }));
  refuse = true;
  await view.user.click(view.getByRole("button", { name: "允许一次" }));
  await view.findByRole("alert");
  expect(view.asked).toEqual([]);
  refuse = false;
  await view.user.click(view.getByRole("button", { name: "允许一次" }));
  await waitFor(() => expect(view.asked).toHaveLength(1));
});

test("a card that sends the person to a settings page leaves the way back to this conversation", () => {
  function Leaves() {
    const conversation = useConversation();
    return (
      <button onClick={conversation?.leave} type="button">
        去设置
      </button>
    );
  }
  const view = render(
    <ConversationProvider ask={() => {}} channelId="c-9">
      <Leaves />
    </ConversationProvider>,
  );
  expect(peekReturnPoint()).toBeNull();
  view.getByRole("button").click();
  expect(peekReturnPoint()).toEqual({ channelId: "c-9" });
});
