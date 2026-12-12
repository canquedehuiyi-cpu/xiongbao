import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { Composer } from "@/components/channels/composer/composer";
import type { ComposerDraft } from "@/components/channels/composer/draft";
import { settleReactWork } from "./settle-react-work";

/**
 * 新对话（`/channel/new`）上的附件：先放在输入框里，对话建好之后再上传（`deferUploads`）。
 *
 * 那一页的对话要等第一条消息发出时才建，上传接口又要求对话已经存在，所以这里只在本地排队：`+`、粘贴、拖放
 * 三个入口照常能用、照常过 `screenPickedFiles` 的筛选，附件条上用本地预览（object URL）画出来、能移除，
 * 但一个字节也不往服务器送。发送时 `File` 随草稿交给页面（`draft.files`），由开始对话的流程在建好对话之后
 * 上传。不带 `channelId` 也不带 `deferUploads` 的输入框一切照旧，那一半由
 * `composer-attachments-ui.test.tsx`、`composer-drop-guard.test.tsx` 和 `composer-paste.test.tsx` 钉住。
 *
 * 测试框架同那几个文件：`GlobalRegistrator` 在 `beforeAll`/`afterAll`，`cleanup` 在 `afterEach`，注册时
 * 带上 `url`。
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
const originalRevoke = URL.revokeObjectURL;

/** 这个输入框发出的每一个请求。延后上传的输入框一个都不该发。 */
let requests: string[];
/** 被收回的本地预览地址。 */
let revoked: string[];

beforeEach(() => {
  requests = [];
  revoked = [];
  global.fetch = (async (path: string) => {
    requests.push(String(path));
    return new Response(null, { status: 500 });
  }) as unknown as typeof fetch;
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
    originalRevoke.call(URL, url);
  };
});

afterEach(() => {
  global.fetch = originalFetch;
  URL.revokeObjectURL = originalRevoke;
});

function png(name: string) {
  return new File(
    [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    name,
    { type: "image/png" },
  );
}

function fileInput(container: HTMLElement) {
  return container.querySelector('input[type="file"]') as HTMLInputElement;
}

function pick(container: HTMLElement, files: File[]) {
  fireEvent.change(fileInput(container), { target: { files } });
}

function drop(container: HTMLElement, files: File[]) {
  fireEvent.drop(container.querySelector("form") as HTMLFormElement, {
    dataTransfer: { files, items: [], types: ["Files"] },
  });
}

/** 和 `composer-paste.test.tsx` 的 `pasteInto` 一样：先把光标放进编辑区，再粘贴。 */
function paste(container: HTMLElement, files: File[]) {
  const editor = container.querySelector("[contenteditable]") as HTMLElement;
  editor.focus();
  const caret = document.createRange();
  caret.selectNodeContents(editor);
  caret.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(caret);
  fireEvent.paste(editor, {
    clipboardData: {
      files,
      items: files.map((file) => ({
        kind: "file",
        type: file.type,
        getAsFile: () => file,
      })),
      types: ["Files", "text/plain"],
      getData: () => "",
    },
  });
}

function sendButton(container: HTMLElement) {
  return container.querySelector(
    '[data-slot="composer-send"]',
  ) as HTMLButtonElement;
}

test("a new conversation's composer offers the file picker before the conversation exists", () => {
  const { getByLabelText, queryByLabelText, container } = render(
    <Composer compact deferUploads onSubmit={() => {}} />,
  );

  const attach = getByLabelText("添加附件") as HTMLButtonElement;
  expect(attach.disabled).toBe(false);
  expect(queryByLabelText("暂无更多消息选项")).toBeNull();

  let opened = false;
  fileInput(container).addEventListener("click", () => {
    opened = true;
  });
  fireEvent.click(attach);
  expect(opened).toBe(true);
});

test("a picked screenshot is shown from the device and nothing is uploaded", async () => {
  const { container, findByLabelText } = render(
    <Composer compact deferUploads onSubmit={() => {}} />,
  );

  pick(container, [png("shot.png")]);

  expect(await findByLabelText("移除 shot.png")).toBeTruthy();
  const preview = container.querySelector('img[alt="shot.png"]');
  expect(preview?.getAttribute("src")?.startsWith("blob:")).toBe(true);
  // 只有附件、没有字，也能发：截图本身就是一条消息。
  expect(sendButton(container).disabled).toBe(false);
  await settleReactWork();
  expect(requests).toEqual([]);
});

test("a pasted screenshot is staged locally, not uploaded", async () => {
  const { container, findByLabelText } = render(
    <Composer compact deferUploads onSubmit={() => {}} />,
  );

  await act(async () => {
    paste(container, [png("pasted.png")]);
  });

  expect(await findByLabelText("移除 pasted.png")).toBeTruthy();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await settleReactWork();
  expect(requests).toEqual([]);
});

test("a dropped file is staged locally instead of being refused for having no conversation", async () => {
  const { container, findByLabelText } = render(
    <Composer compact deferUploads onSubmit={() => {}} />,
  );

  drop(container, [new File(["hello"], "notes.txt", { type: "text/plain" })]);

  expect(await findByLabelText("移除 notes.txt")).toBeTruthy();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await settleReactWork();
  expect(requests).toEqual([]);
});

test("the full-size composer stages a dropped screenshot too", async () => {
  const { container, findByLabelText, getByLabelText } = render(
    <Composer deferUploads onSubmit={() => {}} />,
  );

  expect((getByLabelText("添加附件") as HTMLButtonElement).disabled).toBe(
    false,
  );
  drop(container, [png("wide.png")]);

  expect(await findByLabelText("移除 wide.png")).toBeTruthy();
  await settleReactWork();
  expect(requests).toEqual([]);
});

test("a file the screen refuses is refused here too, in the same words", async () => {
  const { container, findByRole, queryByLabelText } = render(
    <Composer compact deferUploads onSubmit={() => {}} />,
  );

  drop(container, [
    new File(["<svg />"], "logo.svg", { type: "image/svg+xml" }),
  ]);

  const alert = await findByRole("alert");
  expect(alert.textContent).toContain("logo.svg");
  expect(alert.textContent).toContain("SVG");
  expect(alert.textContent).not.toContain("这里还没有对话");
  expect(queryByLabelText("移除 logo.svg")).toBeNull();
});

test("the per-message cap counts files staged for later", async () => {
  const { container, findByRole, queryAllByLabelText } = render(
    <Composer compact deferUploads onSubmit={() => {}} />,
  );

  pick(
    container,
    Array.from({ length: 9 }, (_, index) => png(`shot-${index}.png`)),
  );

  const alert = await findByRole("alert");
  expect(alert.textContent).toContain("shot-8.png");
  expect(queryAllByLabelText(/^移除 shot-/).length).toBe(8);
});

test("sending hands the staged files over with the draft, and empties the strip", async () => {
  const drafts: ComposerDraft[] = [];
  const shot = png("shot.png");
  const { container, findByLabelText, queryByLabelText } = render(
    <Composer
      compact
      deferUploads
      onSubmit={(draft) => {
        drafts.push(draft);
      }}
    />,
  );

  pick(container, [shot]);
  await findByLabelText("移除 shot.png");
  const url = container
    .querySelector('img[alt="shot.png"]')
    ?.getAttribute("src");

  fireEvent.click(sendButton(container));

  await waitFor(() => expect(drafts.length).toBe(1));
  expect(drafts[0]?.text).toBe("");
  expect(drafts[0]?.attachments).toEqual([]);
  expect(drafts[0]?.files).toEqual([shot]);
  await waitFor(() => expect(queryByLabelText("移除 shot.png")).toBeNull());
  expect(revoked).toContain(url as string);
  expect(requests).toEqual([]);
});

test("a send that fails puts the staged files back", async () => {
  const { container, findByLabelText, queryByLabelText } = render(
    <Composer
      compact
      deferUploads
      onSubmit={async () => {
        throw new Error("对话没能开始。");
      }}
    />,
  );

  pick(container, [png("shot.png")]);
  await findByLabelText("移除 shot.png");

  fireEvent.click(sendButton(container));

  // 发出去的那一刻收起，失败后原样回来，和字一样。
  await waitFor(() => expect(queryByLabelText("移除 shot.png")).not.toBeNull());
  expect(sendButton(container).disabled).toBe(false);
  expect(revoked).toEqual([]);
});

test("removing a staged file takes it off the strip and lets its preview go", async () => {
  const { container, findByLabelText, queryByLabelText } = render(
    <Composer compact deferUploads onSubmit={() => {}} />,
  );

  pick(container, [png("shot.png")]);
  const remove = await findByLabelText("移除 shot.png");
  const url = container
    .querySelector('img[alt="shot.png"]')
    ?.getAttribute("src");

  fireEvent.click(remove);

  await waitFor(() => expect(queryByLabelText("移除 shot.png")).toBeNull());
  expect(revoked).toEqual([url as string]);
  expect(sendButton(container).disabled).toBe(true);
  expect(requests).toEqual([]);
});

test("leaving the page lets every local preview go", async () => {
  const { container, findByLabelText, unmount } = render(
    <Composer compact deferUploads onSubmit={() => {}} />,
  );

  pick(container, [png("one.png"), png("two.png")]);
  await findByLabelText("移除 two.png");
  const urls = [...container.querySelectorAll("img")].map((img) =>
    img.getAttribute("src"),
  );

  unmount();

  expect(revoked.sort()).toEqual((urls as string[]).sort());
});

test("a disabled new conversation still takes no files", async () => {
  const { container, getByLabelText } = render(
    <Composer compact deferUploads disabled onSubmit={() => {}} />,
  );

  expect((getByLabelText("添加附件") as HTMLButtonElement).disabled).toBe(true);
  drop(container, [png("refused.png")]);

  const alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("已经不能再发消息了");
});

test("files handed back when it mounts (a start that failed) are on the strip and go with the next send", async () => {
  const drafts: ComposerDraft[] = [];
  const back = png("back.png");
  const { container, findByLabelText } = render(
    <Composer
      compact
      deferUploads
      initialFiles={[back]}
      onSubmit={(draft) => {
        drafts.push(draft);
      }}
    />,
  );

  expect(await findByLabelText("移除 back.png")).toBeTruthy();
  expect(sendButton(container).disabled).toBe(false);
  fireEvent.click(sendButton(container));

  await waitFor(() => expect(drafts.length).toBe(1));
  expect(drafts[0]?.files).toEqual([back]);
  expect(requests).toEqual([]);
});
