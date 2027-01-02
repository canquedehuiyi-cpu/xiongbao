import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  act,
  cleanup,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComposerDraft } from "@/components/channels/composer";
import { SendFailureError } from "@/components/channels/composer/queue-recovery";
import { ConversationView } from "@/components/channels/conversation-view";
import { attachmentUrl } from "@/lib/channels/attachments";
import {
  keepUnsent,
  newUnsent,
  type Sending,
  type Settled,
  unsentAt,
} from "@/lib/channels/unsent";
import { settleReactWork } from "./settle-react-work";

/**
 * 断网、断开、离开对话时，按过发送的话一句都不能悄悄没了，也不能做两遍。
 *
 * 这里只看对话页这一半：发送由测试说了算，服务器「收到没有」的答案也由测试给。
 */

type Taken = {
  running?: boolean;
  taken?: string[];
  unclear?: boolean;
  gone?: string[];
};
type Sent = { draft: ComposerDraft; sending: Sending };

const place = { accountId: "user-a", channelId: "ch-1" };
const CONNECTION_GONE = () => new TypeError("Failed to fetch");

let originalFetch: typeof fetch;
let deletes: string[] = [];
let asked: { ids: string[]; files?: string[] }[] = [];
/** `null` 是问不到。 */
let answer: (ids: string[]) => Taken | null = () => ({});
let sent: Sent[] = [];
let settled: Settled[] = [];
let send: (made: Sent) => Promise<void> = async () => undefined;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const { pathname } = new URL(String(input), "http://localhost");
      if (init?.method === "DELETE") {
        deletes.push(pathname);
        return new Response(null, { status: 204 });
      }
      if (pathname.endsWith("/taken")) {
        const body = JSON.parse(String(init?.body));
        const said = answer(body.ids);
        if (said === null) throw CONNECTION_GONE();
        asked.push(body);
        return Response.json({
          running: false,
          taken: [],
          unclear: false,
          gone: [],
          ...said,
        });
      }
      if (pathname.endsWith("/attachments")) {
        const file = (init?.body as unknown as FormData)?.get("file") as File;
        return Response.json(
          {
            id: `stored-${file.name}`,
            name: file.name,
            mimeType: "text/plain",
          },
          { status: 201 },
        );
      }
      throw new Error(`Unexpected fixture request: ${pathname}`);
    },
    { preconnect() {} },
  );
});

beforeEach(() => {
  deletes = [];
  asked = [];
  sent = [];
  settled = [];
  answer = () => ({});
  send = async () => undefined;
  sessionStorage.clear();
  localStorage.clear();
});
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  await GlobalRegistrator.unregister();
});

function view(props: Partial<Parameters<typeof ConversationView>[0]> = {}) {
  return (
    <ConversationView
      {...place}
      messages={[]}
      onSettled={(said) => settled.push(said)}
      onSubmit={async (draft, sending) => {
        const made = { draft, sending };
        sent.push(made);
        await send(made);
      }}
      queueWhileBusy
      {...props}
    />
  );
}

const box = (page: RenderResult) => page.getByRole("textbox", { name: "消息" });
const rows = (page: RenderResult) =>
  [...page.container.querySelectorAll("[aria-label^='移除排队消息']")].map(
    (button) => button.closest("[data-slot='message']")?.textContent ?? "",
  );

async function type(page: RenderResult, text: string, button = "发送消息") {
  const user = userEvent.setup({ document });
  await user.type(box(page), text);
  await user.click(page.getByRole("button", { name: button }));
}

async function attach(page: RenderResult, name: string) {
  fireEvent.drop(page.container.querySelector("form") as HTMLFormElement, {
    dataTransfer: {
      files: [new File(["x"], name, { type: "text/plain" })],
      items: [],
      types: ["Files"],
    },
  });
  await waitFor(() => {
    expect(page.queryByLabelText(`移除 ${name}`)).not.toBeNull();
    const button = (page.queryByLabelText("发送消息") ??
      page.queryByLabelText("排队发送")) as HTMLButtonElement | null;
    expect(button?.disabled).toBe(false);
  });
}

const fileIds = (draft: ComposerDraft | undefined) =>
  draft?.attachments.map((file) => file.source.value);

describe("发出去以后网络断了", () => {
  test("服务器没收到：字和附件留成一条未发送，输入框不还字，不自己重发，按一下只发一次", async () => {
    send = async () => {
      throw CONNECTION_GONE();
    };
    const page = render(view());
    await attach(page, "报价.txt");
    await type(page, "把报价发给客户");

    await waitFor(() => expect(rows(page)).toHaveLength(1));
    expect(rows(page)[0]).toContain("未发送");
    expect(rows(page)[0]).toContain("把报价发给客户");
    expect(rows(page)[0]).toContain("报价.txt");
    expect(box(page).textContent).toBe("");
    expect(page.queryByLabelText("移除 报价.txt")).toBeNull();
    // 问的就是发出去时用的编号，对话页也知道它不在对话里。
    const first = sent[0]?.sending.id ?? "";
    expect(asked.at(-1)?.ids).toEqual([first]);
    expect(settled.at(-1)?.missing).toEqual([first]);
    await settleReactWork();
    expect(sent).toHaveLength(1);
    expect(deletes).toEqual([]);

    send = async () => undefined;
    const retry = page.getByRole("button", { name: /重试发送/ });
    fireEvent.click(retry);
    fireEvent.click(retry);
    await waitFor(() => expect(sent).toHaveLength(2));
    await waitFor(() => expect(rows(page)).toEqual([]));
    expect(sent[1]?.draft.text).toBe("把报价发给客户");
    expect(fileIds(sent[1]?.draft)).toEqual([attachmentUrl("stored-报价.txt")]);
    await settleReactWork();
    expect(sent).toHaveLength(2);
    expect(unsentAt(place)).toEqual([]);
  });

  test("服务器收到了：不列成没发出去，也没有重发的按钮", async () => {
    answer = (ids) => ({ taken: ids });
    send = async () => {
      throw CONNECTION_GONE();
    };
    const page = render(view());
    await type(page, "下单 20 箱");

    await waitFor(() => expect(settled.at(-1)?.taken).toHaveLength(1));
    await settleReactWork();
    expect(rows(page)).toEqual([]);
    expect(box(page).textContent).toBe("");
    expect(sent).toHaveLength(1);
    expect(unsentAt(place)).toEqual([]);
  });

  test("服务器也说不准：照实说，先让人看一眼，重发叫「确认重发」", async () => {
    answer = () => ({ unclear: true });
    send = async () => {
      throw CONNECTION_GONE();
    };
    const page = render(view());
    await type(page, "付 500 元定金");

    await waitFor(() => expect(rows(page)).toHaveLength(1));
    expect(rows(page)[0]).toContain("发送结果未知，未自动重发");
    expect(rows(page)[0]).toContain("先看一眼");
    expect(page.getByRole("button", { name: /确认重发/ })).toBeTruthy();
  });

  test("连服务器都问不到：写着正在确认，没有重发的按钮；连上以后自己问清楚", async () => {
    answer = () => null;
    send = async () => {
      throw CONNECTION_GONE();
    };
    const page = render(view());
    await type(page, "通知仓库");

    await waitFor(() => expect(rows(page)).toHaveLength(1));
    await waitFor(() => expect(rows(page)[0]).toContain("暂时连不上"));
    expect(page.queryByRole("button", { name: /重试|重发/ })).toBeNull();

    answer = () => ({});
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(rows(page)[0]).toContain("未发送"));
    expect(page.getByRole("button", { name: /重试发送/ })).toBeTruthy();
    expect(sent).toHaveLength(1);
  });

  test("按下重新发送时先再问一次：其实已经收到的不再发", async () => {
    send = async () => {
      throw CONNECTION_GONE();
    };
    const page = render(view());
    await type(page, "退款给客户");
    await waitFor(() =>
      expect(page.getByRole("button", { name: /重试发送/ })).toBeTruthy(),
    );

    answer = (ids) => ({ taken: ids });
    fireEvent.click(page.getByRole("button", { name: /重试发送/ }));
    await waitFor(() => expect(rows(page)).toEqual([]));
    await settleReactWork();
    expect(sent).toHaveLength(1);
  });

  test("连不上时按重新发送：不发，说还没有重新发送", async () => {
    send = async () => {
      throw CONNECTION_GONE();
    };
    const page = render(view());
    await type(page, "补发合同");
    await waitFor(() =>
      expect(page.getByRole("button", { name: /重试发送/ })).toBeTruthy(),
    );

    answer = () => null;
    fireEvent.click(page.getByRole("button", { name: /重试发送/ }));
    await waitFor(() => expect(rows(page)[0]).toContain("还没有重新发送"));
    expect(sent).toHaveLength(1);
  });

  test("附件在服务器上已经过期：说清楚是哪个，按过一次才不带它发", async () => {
    send = async () => {
      throw CONNECTION_GONE();
    };
    const page = render(view());
    await attach(page, "旧图.txt");
    await type(page, "看看这张图");
    await waitFor(() => expect(rows(page)).toHaveLength(1));

    answer = () => ({ gone: ["stored-旧图.txt"] });
    send = async () => undefined;
    fireEvent.click(page.getByRole("button", { name: /重试发送/ }));
    await waitFor(() => expect(rows(page)[0]).toContain("旧图.txt"));
    expect(rows(page)[0]).toContain("附件过期了");
    expect(sent).toHaveLength(1);

    await waitFor(() =>
      expect(
        page.getByRole("button", { name: /重试发送/ }).hasAttribute("disabled"),
      ).toBe(false),
    );
    fireEvent.click(page.getByRole("button", { name: /重试发送/ }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]?.draft.text).toBe("看看这张图");
    expect(fileIds(sent[1]?.draft)).toEqual([]);
  });

  test("排着队一起发的几句，断网后一条一条都在", async () => {
    const page = render(view({ pending: true }));
    await type(page, "第一句", "排队发送");
    await type(page, "第二句", "排队发送");
    send = async () => {
      throw CONNECTION_GONE();
    };
    page.rerender(view());

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.draft.text).toBe("第一句\n第二句");
    await waitFor(() => expect(rows(page)).toHaveLength(2));
    await waitFor(() =>
      expect(rows(page).every((row) => row.includes("未发送"))).toBe(true),
    );
  });

  test("对话里已经画着它、还在确认时，不再另画一条", async () => {
    answer = () => null;
    send = async () => {
      throw CONNECTION_GONE();
    };
    const page = render(view());
    await type(page, "只画一遍");
    await waitFor(() => expect(rows(page)).toHaveLength(1));

    const shown: Message = {
      id: sent[0]?.sending.id ?? "",
      role: "user",
      content: "只画一遍",
    };
    page.rerender(view({ messages: [shown] }));
    await waitFor(() => expect(rows(page)).toEqual([]));
    expect(page.getAllByText("只画一遍")).toHaveLength(1);
  });
});

test("派给别的员工的那一句：重发还是派给它，用原来的编号", async () => {
  keepUnsent(
    place,
    newUnsent({
      text: "@阿审 看一下合同",
      agentId: "reviewer",
      status: "unsent",
      sentAs: ["said-1"],
    }),
  );
  const page = render(view());
  fireEvent.click(await page.findByRole("button", { name: /重试发送/ }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]?.draft.agentId).toBe("reviewer");
  expect(sent[0]?.sending.id).toBe("said-1");
});

describe("服务器说清楚了的", () => {
  test("拒绝了：字还给输入框，不另外留一条", async () => {
    send = async () => {
      throw new SendFailureError("这个月的次数用完了。", {
        outcome: "unknown",
        ended: true,
      });
    };
    const page = render(view());
    await type(page, "写周报");

    await waitFor(() => expect(box(page).textContent).toBe("写周报"));
    await settleReactWork();
    expect(rows(page)).toEqual([]);
    expect(unsentAt(place)).toEqual([]);
  });

  test("账号断开：留成一条，不还给输入框", async () => {
    send = async () => {
      throw Object.assign(new Error("HTTP 401: unauthorized"), { status: 401 });
    };
    const page = render(view());
    await type(page, "查库存");

    await waitFor(() => expect(rows(page)).toHaveLength(1));
    expect(rows(page)[0]).toContain("账号已断开或登录失效");
    expect(box(page).textContent).toBe("");
  });
});

describe("离开时", () => {
  test("正排着队就切到别的对话：回来时写着没有发出去，附件没删，不自己发", async () => {
    const page = render(view({ pending: true }));
    await attach(page, "清单.txt");
    await type(page, "照清单采购", "排队发送");
    await waitFor(() => expect(rows(page)).toHaveLength(1));
    page.unmount();
    await settleReactWork();
    expect(deletes).toEqual([]);

    const back = render(view());
    await waitFor(() => expect(rows(back)).toHaveLength(1));
    expect(rows(back)[0]).toContain("未发送");
    expect(rows(back)[0]).toContain("排着队");
    expect(rows(back)[0]).toContain("清单.txt");
    await settleReactWork();
    expect(sent).toEqual([]);

    fireEvent.click(back.getByRole("button", { name: /重试发送/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(fileIds(sent[0]?.draft)).toEqual([attachmentUrl("stored-清单.txt")]);
  });

  test("整页关掉或刷新（不卸载组件）：排着队的、正在发的都在", async () => {
    let release: () => void = () => undefined;
    send = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    answer = () => null;
    const page = render(view());
    await type(page, "正在发的");
    await waitFor(() => expect(sent).toHaveLength(1));
    await type(page, "排着队的", "排队发送");
    expect(rows(page)).toHaveLength(1);

    window.dispatchEvent(new Event("pagehide"));

    expect(unsentAt(place).map(({ text, status }) => [text, status])).toEqual([
      ["正在发的", "checking"],
      ["排着队的", "unsent"],
    ]);
    release();
    await settleReactWork();
  });

  test("发到一半走开，后来没发成：回来时还在", async () => {
    let fail: (error: Error) => void = () => undefined;
    send = () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      });
    const page = render(view());
    await type(page, "走开前发的");
    await waitFor(() => expect(sent).toHaveLength(1));
    page.unmount();

    // 还在发的时候回来：不列成没发出去，也没有按钮让人再发一遍。
    const back = render(view());
    await settleReactWork();
    expect(rows(back)).toEqual([]);

    // 连服务器拒绝的也一样：输入框已经不在了，没有地方还。
    await act(async () => {
      fail(
        new SendFailureError("这位员工还在忙。", {
          outcome: "unsent",
          ended: true,
        }),
      );
    });
    await waitFor(() => expect(rows(back)).toHaveLength(1));
    expect(rows(back)[0]).toContain("走开前发的");
    expect(rows(back)[0]).toContain("这位员工还在忙");
  });
});

describe("换账号", () => {
  test("上一个人没发出去的话和附件，后来的人看不到，也不会替他问", async () => {
    send = async () => {
      throw CONNECTION_GONE();
    };
    const page = render(view());
    await attach(page, "工资表.txt");
    await type(page, "只给我自己看");
    await waitFor(() => expect(rows(page)).toHaveLength(1));
    page.unmount();

    asked = [];
    const other = render(view({ accountId: "user-b" }));
    await settleReactWork();
    expect(rows(other)).toEqual([]);
    expect(other.queryByText("只给我自己看")).toBeNull();
    expect(other.queryByText("工资表.txt")).toBeNull();
    expect(asked).toEqual([]);
    expect(deletes).toEqual([]);
    other.unmount();

    const mine = render(view());
    await waitFor(() => expect(rows(mine)).toHaveLength(1));
    expect(rows(mine)[0]).toContain("工资表.txt");
  });

  test("开着的对话里换了人：上一个人的立刻收起，还在排的也留给他", async () => {
    const page = render(view({ pending: true }));
    await type(page, "甲排着的", "排队发送");
    page.rerender(view({ accountId: "user-b" }));
    await settleReactWork();
    expect(rows(page)).toEqual([]);
    expect(page.queryByText("甲排着的")).toBeNull();
    expect(sent).toEqual([]);

    expect(unsentAt(place)).toMatchObject([
      { text: "甲排着的", status: "unsent" },
    ]);
  });

  test("还不知道是谁时排着的，知道以后归这个人，接着照常发", async () => {
    const page = render(view({ accountId: undefined, pending: true }));
    await type(page, "先打的字", "排队发送");
    page.rerender(view({ pending: true }));
    expect(rows(page)).toHaveLength(1);
    page.rerender(view());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.draft.text).toBe("先打的字");
    await waitFor(() => expect(rows(page)).toEqual([]));
  });
});

describe("对话停在「还没有交给员工」那一句上", () => {
  const LINE = "not-started-run-7";
  const AGAIN = `${LINE}-again`;
  const SAID: Message = {
    id: "said-1",
    role: "user",
    content: [
      { type: "text", text: "/对账 把三月的账对一遍" },
      {
        type: "document",
        source: { type: "url", value: attachmentUrl("row-1") },
        metadata: { attachmentId: "row-1", filename: "三月.txt" },
      },
    ],
  };
  const told = (id = LINE): Message => ({
    id,
    role: "assistant",
    content: "账号停用或注销了，这句话还没有交给员工，什么都没有做。",
  });
  const button = (page: RenderResult) =>
    page.queryByRole("button", { name: "重新发送" });

  test("给一个「重新发送」，不按不发；按了把原话和附件发一次", async () => {
    const page = render(view({ messages: [SAID, told()] }));
    await settleReactWork();
    expect(page.container.textContent).toContain("原文和附件都在 · 重新发送");
    expect(sent).toEqual([]);
    expect(rows(page)).toEqual([]);

    const pressed = button(page) as HTMLElement;
    fireEvent.click(pressed);
    fireEvent.click(pressed);
    await waitFor(() => expect(sent).toHaveLength(1));
    await settleReactWork();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.draft.text).toBe("/对账 把三月的账对一遍");
    expect(sent[0]?.draft.attachments).toMatchObject([
      {
        type: "document",
        filename: "三月.txt",
        source: { type: "url", value: attachmentUrl("row-1") },
        metadata: { attachmentId: "row-1", filename: "三月.txt" },
      },
    ]);
    expect(sent[0]?.sending.id).toBe(AGAIN);
    expect(asked[0]).toMatchObject({ ids: [AGAIN], files: ["row-1"] });
    expect(unsentAt(place)).toEqual([]);
    expect(deletes).toEqual([]);
  });

  test("别的窗口或者别的设备已经重新发过：问出来就不再发", async () => {
    answer = (ids) => ({ taken: ids });
    const page = render(view({ messages: [SAID, told()] }));
    fireEvent.click(button(page) as HTMLElement);
    await waitFor(() => expect(settled.at(-1)?.taken).toEqual([AGAIN]));
    await settleReactWork();
    expect(sent).toEqual([]);
    expect(unsentAt(place)).toEqual([]);
  });

  test("重新发送又断在路上：列成一条未发送，只有一个按钮，再发还是同一个编号", async () => {
    send = async () => {
      throw CONNECTION_GONE();
    };
    const page = render(view({ messages: [SAID, told()] }));
    fireEvent.click(button(page) as HTMLElement);
    await waitFor(() => expect(rows(page)).toHaveLength(1));
    expect(rows(page)[0]).toContain("把三月的账对一遍");
    expect(rows(page)[0]).toContain("三月.txt");
    expect(page.container.querySelector("[data-not-started]")).toBeNull();

    send = async () => undefined;
    fireEvent.click(page.getByRole("button", { name: /^重试发送/ }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map(({ sending }) => sending.id)).toEqual([AGAIN, AGAIN]);
  });

  test("连不上时按：不发，列成一条未发送，写着还没有重新发送", async () => {
    answer = () => null;
    const page = render(view({ messages: [SAID, told()] }));
    fireEvent.click(button(page) as HTMLElement);
    await waitFor(() =>
      expect(rows(page)[0]).toContain("现在连不上，还没有重新发送"),
    );
    expect(sent).toEqual([]);
  });

  test("附件已经不在了：说清楚是哪个，这一下不发", async () => {
    answer = () => ({ gone: ["row-1"] });
    const page = render(view({ messages: [SAID, told()] }));
    fireEvent.click(button(page) as HTMLElement);
    await waitFor(() => expect(rows(page)).toHaveLength(1));
    await waitFor(() => expect(rows(page)[0]).toContain("三月.txt"));
    expect(sent).toEqual([]);
  });

  test.each([
    ["后面又说过别的", [SAID, told(), { ...SAID, id: "said-2" }], {}],
    ["员工正在忙", [SAID, told()], { pending: true }],
    ["这段对话不能再发", [SAID, told()], { disabled: true }],
    ["做到一半才断开的", [SAID, told("cut-run-7")], {}],
    [
      "有一份附件读不出来",
      [
        {
          ...SAID,
          content: [{ type: "text", text: "看图" }, { type: "document" }],
        } as unknown as Message,
        told(),
      ],
      {},
    ],
  ])("%s：没有这个按钮", async (_why, messages, props) => {
    const page = render(view({ messages, ...props }));
    await settleReactWork();
    expect(button(page)).toBeNull();
  });
});
