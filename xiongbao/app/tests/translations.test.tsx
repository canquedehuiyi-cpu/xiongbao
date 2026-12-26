import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { TranslatedInstructions } from "@/components/skills/translated-instructions";
import { TranslateButton } from "@/components/translations/translate-button";
import { authKeys } from "@/lib/auth/queries";
import { agentPluginsQueryOptions } from "@/lib/plugins/queries";
import { useSkillCommands } from "@/lib/plugins/skill-commands";
import { translationKeys, useZh } from "@/lib/translations/queries";

/*
 * Skills and plugins that arrived in English are shown in Chinese where a translation exists, and as
 * written where none does yet. The original is what is stored and given to a model; only the label
 * a person reads changes.
 */

let registeredHere = false;
beforeAll(() => {
  if (!("document" in globalThis)) {
    GlobalRegistrator.register({ url: "http://localhost:3010" });
    registeredHere = true;
  }
});
const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});
afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister();
});

function Label({ text }: { text: string }) {
  const zh = useZh();
  return <span>{zh(text)}</span>;
}

test("a translated text is shown in Chinese and an untranslated one as written", () => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(translationKeys.plugins, {
    "Search files in Google Drive": "搜索 Google Drive 中的文件",
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <Label text="Search files in Google Drive" />
      <Label text="Send a weekly digest" />
    </QueryClientProvider>,
  );
  expect(view.getByText("搜索 Google Drive 中的文件")).toBeTruthy();
  expect(view.getByText("Send a weekly digest")).toBeTruthy();
});

test("with no query client the original is shown and nothing is fetched", () => {
  const view = render(<Label text="Search files in Google Drive" />);
  expect(view.getByText("Search files in Google Drive")).toBeTruthy();
});

test("a skill's English instructions get a folded Chinese reading under the original", () => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(translationKeys.plugins, {
    "Summarise the week's sales.": "汇总本周的销售情况。",
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TranslatedInstructions text="Summarise the week's sales." />
      <TranslatedInstructions text="已经是中文的指令" />
    </QueryClientProvider>,
  );
  const blocks = view.container.querySelectorAll(
    "[data-slot=translated-instructions]",
  );
  expect(blocks.length).toBe(1);
  expect(blocks[0]?.textContent).toContain("汇总本周的销售情况。");
  expect(blocks[0]?.textContent).toContain("生效的是上面的原文");
});

test("the / menu describes a skill in Chinese and carries no instruction of its own", () => {
  // Seeded and never stale, so the probe reads the cache and asks no server.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });
  queryClient.setQueryData(translationKeys.plugins, {
    "Weekly sales digest": "每周销售摘要",
  });
  queryClient.setQueryData(agentPluginsQueryOptions("bot-1").queryKey, {
    skills: [
      {
        slug: "digest",
        title: "Digest",
        summary: "Weekly sales digest",
        instructions: "Summarise the week's sales.",
      },
    ],
  } as never);
  let commands: ReturnType<typeof useSkillCommands> = [];
  function Probe() {
    commands = useSkillCommands("bot-1");
    return null;
  }
  render(
    <QueryClientProvider client={queryClient}>
      <Probe />
    </QueryClientProvider>,
  );
  expect(commands[0]?.description).toBe("每周销售摘要");
  expect(commands[0]?.name).toBe("Digest");
  // 服务端按消息开头的 `/digest` 找技能并把说明交给员工，浏览器不再带说明。
  // 没有这一项时读到的是 `prompt`，断言照样失败。
  expect(Object.keys(commands[0] ?? { prompt: "缺少命令" })).not.toContain(
    "prompt",
  );
  expect(commands[0]?.kind).toBe("chip");
});

/** Answers the two translation requests from `reply`, and records what was sent to each. */
function translationServer(reply: (texts: string[]) => Response) {
  const asked: string[][] = [];
  const others: string[] = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith("/api/translations/translate")) {
      others.push(
        `${init?.method ?? "GET"} ${new URL(url, "http://x").pathname}`,
      );
      return Response.json({ zh: {} });
    }
    const { texts } = JSON.parse(String(init?.body)) as { texts: string[] };
    asked.push(texts);
    return reply(texts);
  }) as typeof fetch;
  return { asked, others };
}

const inChinese = (texts: string[]) =>
  Response.json({
    zh: Object.fromEntries(texts.map((text) => [text, `中文：${text}`])),
  });

test("nothing is sent to be translated until it is asked for, and then only what is shown", async () => {
  const server = translationServer(inChinese);
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <Label text="Send a weekly digest" />
      <TranslateButton
        also={["Digest", "周报"]}
        texts={["Send a weekly digest", "每周发一次摘要"]}
        what="这一页技能的名字和简介"
      />
    </QueryClientProvider>,
  );
  const button = await view.findByRole("button", { name: "翻译成中文" });
  expect(view.container.textContent).toContain(
    "会把这一页技能的名字和简介发给模型翻译。只改显示，原文不变。自建内容的译文只给你看，刷新后不保留。",
  );
  // Reading the page read the cache, once, and nothing else.
  expect(server.others).toEqual(["GET /api/translations/plugins"]);
  expect(server.asked).toEqual([]);

  fireEvent.click(button);
  await view.findByText("中文：Send a weekly digest");
  expect(server.asked).toEqual([["Send a weekly digest", "Digest"]]);
  // All of it is Chinese now, so there is nothing left to offer.
  await waitFor(() =>
    expect(view.queryByRole("button", { name: "翻译成中文" })).toBeNull(),
  );
});

test("what was asked for stays on the page through a new read, and is not shown to the next account", async () => {
  // The server keeps no translation of a person's own text, so its next answer does not have it.
  const server = translationServer(inChinese);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: 0 } },
  });
  const signIn = (id: string) =>
    queryClient.setQueryData(authKeys.currentUser(), { id });
  const page = () =>
    render(
      <QueryClientProvider client={queryClient}>
        <TranslatedInstructions text="My own private steps." />
      </QueryClientProvider>,
    );
  queryClient.setQueryDefaults(authKeys.all, {
    gcTime: Number.POSITIVE_INFINITY,
  });
  signIn("ann");
  const first = page();
  fireEvent.click(await first.findByRole("button", { name: "翻译成中文" }));
  await first.findByText("中文：My own private steps.");
  await act(() =>
    queryClient.invalidateQueries({ queryKey: translationKeys.plugins }),
  );
  expect(first.getByText("中文：My own private steps.")).toBeTruthy();
  first.unmount();
  // Another page of the same visit still has it.
  const later = page();
  await later.findByText("中文：My own private steps.");
  later.unmount();

  // Somebody else signs in without a reload, with the very same text of their own.
  signIn("ben");
  const theirs = page();
  await theirs.findByRole("button", { name: "翻译成中文" });
  expect(theirs.queryByText("中文：My own private steps.")).toBeNull();
  expect(server.asked).toHaveLength(1);
});

test("a name alone is no reason to offer a translation", async () => {
  const server = translationServer(inChinese);
  const queryClient = new QueryClient();
  queryClient.setQueryData(translationKeys.plugins, {});
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TranslateButton also={["Google Drive"]} texts={["云端硬盘里的文件"]} />
    </QueryClientProvider>,
  );
  expect(view.container.querySelector("button")).toBeNull();
  expect(server.asked).toEqual([]);
});

test("a translation that fails says so and can be asked for again", async () => {
  let answer: (texts: string[]) => Response = () =>
    Response.json(
      { error: "要翻译的内容已经变了，请刷新页面再试一次。" },
      { status: 403 },
    );
  const server = translationServer((texts) => answer(texts));
  const queryClient = new QueryClient();
  queryClient.setQueryData(translationKeys.plugins, {});
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TranslatedInstructions
        also={["Digest"]}
        text="Summarise the week's sales."
      />
    </QueryClientProvider>,
  );
  const press = () =>
    fireEvent.click(view.getByRole("button", { name: "翻译成中文" }));
  press();
  expect((await view.findByRole("alert")).textContent).toBe(
    "要翻译的内容已经变了，请刷新页面再试一次。",
  );

  // The model answered nothing: said as what it is, not as done.
  answer = () => Response.json({ zh: {} });
  press();
  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toBe(
      "有 2 段没有翻译成功，请再试一次。",
    ),
  );

  answer = inChinese;
  press();
  await view.findByText("中文：Summarise the week's sales.");
  expect(server.asked).toHaveLength(3);
});
