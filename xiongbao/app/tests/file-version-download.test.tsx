/*
 * 审计 F05：旧消息里的文件链接点开，拿到的是工作区里「现在」的那一份，哪怕它在保存之后被换过。
 *
 * 知道版本的链接（「保存了文件」那一行、本轮产物清单）带上那一版的 SHA-256；点开时服务器核对，
 * 核不上答 409（改过）或 410（不在了）。页面据此如实告诉人，并给一个明说「当前版本」的下载；
 * 核得上照常存下来。没指明版本的预览读的是工作区里现在的文件，面板标「当前版本」。
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { ArtifactPreview } from "@/components/channels/artifact-preview";
import { ToolLine } from "@/components/channels/tool-line";
import {
  GroupTurnArtifacts,
  turnArtifactNotes,
} from "@/components/channels/turn-artifacts";
import {
  BLOB_REVOKE_DELAY_MS,
  saveBlob,
  useVersionedDownload,
} from "@/components/channels/versioned-download";
import {
  createTurnArtifactTracker,
  type TurnArtifactTracker,
} from "@/lib/channels/turn-artifact-events";
import { savedFileHref, withFileVersion } from "@/lib/computers/artifact";
import { queryClient } from "@/query-client";
import { TURN_ARTIFACTS_EVENT } from "../../shared/turn-artifacts";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
const ui = () => within(document.body);

const V1 = "a".repeat(64);

let downloadAnswer: () => Response = () => new Response("x");
let downloads: string[] = [];
let saved: string[] = [];
let revoked: string[] = [];

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
});

beforeEach(() => {
  downloads = [];
  saved = [];
  downloadAnswer = () => new Response("x");
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost/");
      if (url.pathname.endsWith("/files/download")) {
        downloads.push(`${url.pathname}${url.search}`);
        return downloadAnswer();
      }
      return Response.json({ error: "not served" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  URL.createObjectURL = () => "blob:saved";
  revoked = [];
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  // happy-dom 不真的下载：记下页面点了哪个文件名。
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    saved.push(this.download);
  };
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

describe("the address of a version", () => {
  test("a version is added to a link as `sha256`; anything else adds nothing", () => {
    const href = "/api/computers/b1/files/download?path=a.csv";
    expect(withFileVersion(href, V1)).toBe(`${href}&sha256=${V1}`);
    expect(withFileVersion(href, "nope")).toBe(href);
    expect(withFileVersion(href, undefined)).toBe(href);
    expect(withFileVersion(undefined, V1)).toBeUndefined();
  });

  test("the saved-file line links the version the write reported", () => {
    expect(
      savedFileHref("b1", { path: "交付核验.csv", sha256: V1 }, "交付核验.csv"),
    ).toBe(
      `/api/computers/b1/files/download?path=${encodeURIComponent("交付核验.csv")}&sha256=${V1}`,
    );
    // An append reports no version: the link is the current version, as before.
    expect(savedFileHref("b1", { path: "log.md" }, "log.md")).toBe(
      "/api/computers/b1/files/download?path=log.md",
    );
  });
});

/** 「保存了文件」那一行的画法：ToolLine 加上带版本下载的那个钩子。 */
function SavedLine({ href, name }: { href: string; name: string }) {
  const download = useVersionedDownload(href, name);
  return (
    <>
      <ToolLine
        detail={name}
        label="保存了文件"
        link={href}
        onLinkClick={download.onClick}
      />
      {download.notice}
    </>
  );
}

describe("clicking a link that names a version", () => {
  const href = `/api/computers/b1/files/download?path=${encodeURIComponent("交付核验.csv")}&sha256=${V1}`;

  test("the file changed since: says so and offers the current version", async () => {
    downloadAnswer = () =>
      Response.json(
        {
          error: "This file has changed since this link was made.",
          version: "changed",
        },
        { status: 409 },
      );
    render(<SavedLine href={href} name="交付核验.csv" />);
    fireEvent.click(ui().getByText("交付核验.csv"));

    await waitFor(() =>
      expect(ui().getByText(/这个文件后来改过/)).toBeTruthy(),
    );
    expect(saved).toEqual([]);
    const current = ui().getByRole("link", { name: "下载当前版本" });
    expect(current.getAttribute("href")).toBe(
      `/api/computers/b1/files/download?path=${encodeURIComponent("交付核验.csv")}`,
    );
  });

  test("the file is gone: says so, and offers nothing to download", async () => {
    downloadAnswer = () =>
      Response.json(
        { error: "This file is no longer there.", version: "missing" },
        { status: 410 },
      );
    render(<SavedLine href={href} name="交付核验.csv" />);
    fireEvent.click(ui().getByText("交付核验.csv"));

    await waitFor(() =>
      expect(ui().getByText(/这个文件已经不在了/)).toBeTruthy(),
    );
    expect(ui().queryByRole("link", { name: "下载当前版本" })).toBeNull();
    expect(saved).toEqual([]);
  });

  test("a 409 that is not about the version (a person has control) is a failed download, not a change", async () => {
    downloadAnswer = () =>
      Response.json(
        { error: "A person has control.", humanHasControl: true },
        { status: 409 },
      );
    render(<SavedLine href={href} name="交付核验.csv" />);
    fireEvent.click(ui().getByText("交付核验.csv"));

    await waitFor(() =>
      expect(ui().getByText(/没能下载这个文件/)).toBeTruthy(),
    );
    expect(ui().queryByText(/后来改过/)).toBeNull();
    expect(ui().queryByRole("link", { name: "下载当前版本" })).toBeNull();
    expect(saved).toEqual([]);
  });

  test("the file is the same: it is saved under its own name, with no notice", async () => {
    downloadAnswer = () => new Response("编号,结果\n");
    render(<SavedLine href={href} name="交付核验.csv" />);
    fireEvent.click(ui().getByText("交付核验.csv"));

    await waitFor(() => expect(saved).toEqual(["交付核验.csv"]));
    expect(downloads).toEqual([href]);
    expect(ui().queryByText(/改过|不在了/)).toBeNull();
  });
});

const user: Message = { id: "u1", role: "user", content: "存一份核验表" };
const reply: Message = { id: "a1", role: "assistant", content: "好了" };

function Notes({ tracker }: { tracker: TurnArtifactTracker }) {
  const notes = turnArtifactNotes({
    messages: [user, reply],
    botId: "b1",
    events: tracker.events(),
    channelId: "c1",
  });
  return (
    <QueryClientProvider client={queryClient}>
      {notes.map(
        (note): ReactNode => (
          <div key={note.key}>{note.node}</div>
        ),
      )}
    </QueryClientProvider>
  );
}

function emit(tracker: TurnArtifactTracker, files: Record<string, unknown>[]) {
  tracker.subscriber.onRunStartedEvent?.({ event: { runId: "r1" } });
  tracker.subscriber.onCustomEvent?.({
    event: {
      name: TURN_ARTIFACTS_EVENT,
      value: {
        botId: "b1",
        seat: "person:u1",
        scanned: 1,
        scanTruncated: false,
        omitted: 0,
        files,
      },
    },
    messages: [user, reply],
  });
}

describe("the turn's file list", () => {
  test("a listed file's download names the version the turn left", () => {
    const tracker = createTurnArtifactTracker();
    emit(tracker, [
      {
        path: "交付核验.csv",
        bytes: 68,
        modifiedMs: 1,
        change: "new",
        sha256: V1,
      },
    ]);
    render(<Notes tracker={tracker} />);
    expect(
      ui()
        .getByRole("link", { name: "下载 交付核验.csv" })
        .getAttribute("href"),
    ).toBe(
      `/api/computers/b1/files/download?path=${encodeURIComponent("交付核验.csv")}&channel=c1&run=r1&sha256=${V1}`,
    );
  });

  test("a changed file is reported in the list, not saved", async () => {
    downloadAnswer = () =>
      Response.json({ version: "changed" }, { status: 409 });
    const tracker = createTurnArtifactTracker();
    emit(tracker, [
      {
        path: "交付核验.csv",
        bytes: 68,
        modifiedMs: 1,
        change: "new",
        sha256: V1,
      },
    ]);
    render(<Notes tracker={tracker} />);
    fireEvent.click(ui().getByRole("link", { name: "下载 交付核验.csv" }));

    await waitFor(() =>
      expect(ui().getByText(/这个文件后来改过/)).toBeTruthy(),
    );
    expect(saved).toEqual([]);
    expect(
      ui().getByRole("link", { name: "下载当前版本" }).getAttribute("href"),
    ).toBe(
      `/api/computers/b1/files/download?path=${encodeURIComponent("交付核验.csv")}&channel=c1&run=r1`,
    );
  });

  test("a file listed without a version keeps its plain link", () => {
    const tracker = createTurnArtifactTracker();
    emit(tracker, [
      { path: "big.bin", bytes: 68, modifiedMs: 1, change: "new" },
    ]);
    render(<Notes tracker={tracker} />);
    expect(
      ui().getByRole("link", { name: "下载 big.bin" }).getAttribute("href"),
    ).toBe("/api/computers/b1/files/download?path=big.bin&channel=c1&run=r1");
  });
});

describe("the preview pane", () => {
  test("says it shows the current version", () => {
    render(
      <ArtifactPreview
        target={{
          botId: "b1",
          path: "交付核验.csv",
          scope: { channel: "c1", run: "r1" },
        }}
      />,
    );
    expect(ui().getByText("当前版本")).toBeTruthy();
  });
});

/*
 * 审查后（F05 #2）：Safari/iOS 在 click 返回之后才异步去读 blob 地址，收回得太早会下载失败
 * （FileSaver.js 因此等约 40 秒）。所以存下之后要过 `BLOB_REVOKE_DELAY_MS` 才收回，组件卸载也不提前收回。
 */
describe("the saved blob's address", () => {
  test("is not revoked right after the click, only after the delay", () => {
    jest.useFakeTimers();
    try {
      saveBlob(new Blob(["x"]), "交付核验.csv");
      expect(saved).toEqual(["交付核验.csv"]);
      // 一步一步往前拨：bun 的假定时器在 happy-dom 下一次拨很远时会把将到期的也提前触发。
      jest.advanceTimersByTime(0);
      expect(revoked).toEqual([]);
      jest.advanceTimersByTime(1_000);
      expect(revoked).toEqual([]);
      jest.advanceTimersByTime(BLOB_REVOKE_DELAY_MS - 2_000);
      expect(revoked).toEqual([]);
      jest.advanceTimersByTime(1_000);
      expect(revoked).toEqual(["blob:saved"]);
    } finally {
      jest.useRealTimers();
    }
    expect(BLOB_REVOKE_DELAY_MS).toBeGreaterThanOrEqual(40_000);
  });

  test("unmounting the line does not revoke it early", async () => {
    downloadAnswer = () => new Response("编号,结果\n");
    const href = `/api/computers/b1/files/download?path=a.csv&sha256=${V1}`;
    const view = render(<SavedLine href={href} name="a.csv" />);
    fireEvent.click(ui().getByText("a.csv"));
    await waitFor(() => expect(saved).toEqual(["a.csv"]));
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(revoked).toEqual([]);
  });
});

/*
 * 审查后（F05 #1）：群聊的「本轮产物」读的是回复行上存的 `turnArtifacts`；服务器存下了 `sha256`，
 * 群里的「下载」就要指明那一版，点开核不上时同样提示「后来改过」。
 */
describe("the group conversation's file list", () => {
  const row = (files: Record<string, unknown>[]) => ({
    agentId: "b1",
    turnArtifacts: [
      {
        runId: "r1",
        value: {
          botId: "b1",
          scanned: 1,
          scanTruncated: false,
          omitted: 0,
          files,
        },
      },
    ],
  });
  const csv = {
    path: "交付核验.csv",
    bytes: 68,
    modifiedMs: 1,
    change: "new",
    sha256: V1,
  };

  test("a stored file's download names its version", () => {
    render(
      <GroupTurnArtifacts
        channelId="g1"
        messages={[{ agentId: null }, row([csv])]}
        nameOf={() => "小熊"}
      />,
    );
    expect(
      ui()
        .getByRole("link", { name: "下载 交付核验.csv" })
        .getAttribute("href"),
    ).toBe(
      `/api/computers/b1/files/download?path=${encodeURIComponent("交付核验.csv")}&channel=g1&run=r1&sha256=${V1}`,
    );
  });

  test("a changed file is reported in the group list", async () => {
    downloadAnswer = () =>
      Response.json({ version: "changed" }, { status: 409 });
    render(
      <GroupTurnArtifacts
        channelId="g1"
        messages={[{ agentId: null }, row([csv])]}
        nameOf={() => "小熊"}
      />,
    );
    fireEvent.click(ui().getByRole("link", { name: "下载 交付核验.csv" }));
    await waitFor(() =>
      expect(ui().getByText(/这个文件后来改过/)).toBeTruthy(),
    );
    expect(saved).toEqual([]);
  });
});
