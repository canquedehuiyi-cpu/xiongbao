import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import {
  Composer,
  type ComposerFill,
} from "@/components/channels/composer/composer";
import { NextStepChips } from "@/components/channels/composer/next-step-chips";
import { settleReactWork } from "./settle-react-work";

/**
 * 下一步提示在输入框这一层的样子：空输入框里的灰字、Tab 填入、上方的一排按钮。
 *
 * 搭法照 `composer-send-failure.test.tsx`：`GlobalRegistrator` 放在 `beforeAll`/`afterAll`，
 * `cleanup` 放在 `afterEach`。不给 `channelId`，所以不碰附件和网络。
 *
 * 三条要守住的线（计划的 Review Focus 1–3）：输入法拼字时按 Tab 不接受建议；补全菜单开着时 Tab 归菜单；
 * 人先打了字、建议后到，不覆盖也不显示。无论哪条路，都只把字填进输入框，从不发送。
 */

/*
 * 打开 @ 菜单时头像那边会读一次部署能力（`/api/capabilities`）。这里没有服务器：一律答 404，不真的连
 * 127.0.0.1:80，免得输出里冒出 ECONNREFUSED。
 */
const realFetch = globalThis.fetch;
beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = realFetch;
  GlobalRegistrator.unregister();
});

const SUGGESTION = "把结果整理成文件给我";
const DEFAULT_PLACEHOLDER = "有什么需要，尽管说";

/** 输入框本体：字真正待的地方。 */
function editorOf(container: HTMLElement): HTMLElement {
  return container.querySelector("[contenteditable]") as HTMLElement;
}

/** 输入框里打了什么，不算占位文字。 */
function typedText(container: HTMLElement): string {
  return editorOf(container).textContent ?? "";
}

/** 把光标放到输入框末尾：PromptArea 在选区处插入，没有选区就什么也不做。 */
function caretAtEnd(editor: HTMLElement) {
  editor.focus();
  const caret = document.createRange();
  caret.selectNodeContents(editor);
  caret.collapse(false);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(caret);
}

/** 这套测试能用的唯一一种「打字」：一次普通的文字粘贴，落进输入框就和打字一样。 */
function typeInto(container: HTMLElement, words: string) {
  const editor = editorOf(container);
  caretAtEnd(editor);
  fireEvent.paste(editor, {
    clipboardData: {
      files: [],
      items: [],
      types: ["text/plain"],
      getData: (type: string) => (type === "text/plain" ? words : ""),
    },
  });
}

/** 把输入框清空，就像全选后删掉。 */
function clearEditor(container: HTMLElement) {
  const editor = editorOf(container);
  editor.innerHTML = "";
  fireEvent.input(editor);
}

test("shows the suggestion as the placeholder with a Tab hint", () => {
  const { container, getByText, queryByText } = render(
    <Composer compact onSubmit={() => {}} suggestion={SUGGESTION} />,
  );

  expect(getByText(SUGGESTION)).toBeTruthy();
  expect(queryByText(DEFAULT_PLACEHOLDER)).toBeNull();

  const hint = getByText("Tab");
  expect(hint.closest("[aria-hidden='true']")).not.toBeNull();

  const describedBy = editorOf(container).getAttribute("aria-describedby");
  expect(describedBy).toBeTruthy();
  const description = document.getElementById(describedBy as string);
  expect(description?.textContent).toBe(`建议：${SUGGESTION}，按 Tab 填入`);
  // 只经 aria-describedby 读到，不在浏览顺序里再读一遍。
  expect(description?.hidden).toBe(true);
  // 只是提示，输入框里还是空的。
  expect(typedText(container)).toBe("");
});

test("tab or right arrow on an empty input fills without sending", async () => {
  for (const key of ["Tab", "ArrowRight"]) {
    const onSubmit = mock(() => {});
    const { container, queryByText, unmount } = render(
      <Composer onSubmit={onSubmit} suggestion={SUGGESTION} />,
    );
    const editor = editorOf(container);
    editor.focus();

    let notPrevented = true;
    await act(async () => {
      notPrevented = fireEvent.keyDown(editor, { key });
    });

    expect(notPrevented).toBe(false);
    expect(typedText(container)).toBe(SUGGESTION);
    expect(onSubmit).not.toHaveBeenCalled();
    // 填进去之后就不再是提示了。
    expect(queryByText("Tab")).toBeNull();
    unmount();
  }
});

test("tab during IME composition does nothing", async () => {
  const { container, getByText } = render(
    <Composer compact onSubmit={() => {}} suggestion={SUGGESTION} />,
  );
  const editor = editorOf(container);
  editor.focus();

  for (const init of [
    { key: "Tab", isComposing: true },
    { key: "ArrowRight", isComposing: true },
    { key: "Tab", keyCode: 229 },
  ]) {
    let notPrevented = false;
    await act(async () => {
      notPrevented = fireEvent.keyDown(editor, init);
    });
    // 不接受，也不拦下这个键：拼字归输入法。
    expect(notPrevented).toBe(true);
    expect(typedText(container)).toBe("");
  }
  expect(getByText(SUGGESTION)).toBeTruthy();
});

test("tab with a trigger menu open belongs to the menu", async () => {
  const onSubmit = mock(() => {});
  const { container, findByRole } = render(
    <Composer
      agents={[
        { id: "a", name: "小熊", description: "", avatarSeed: "a" },
        { id: "b", name: "小狗", description: "", avatarSeed: "b" },
      ]}
      compact
      onSubmit={onSubmit}
      suggestion={SUGGESTION}
    />,
  );

  // happy-dom 没有排版，选区的位置全是 0，PromptArea 据此认为没处放菜单而不画它。给一个非零的位置，
  // 菜单才会像在浏览器里一样打开。
  const rect = Range.prototype.getBoundingClientRect;
  Range.prototype.getBoundingClientRect = () =>
    ({
      top: 10,
      bottom: 30,
      left: 10,
      right: 20,
      width: 10,
      height: 20,
      x: 10,
      y: 10,
      toJSON() {},
    }) as DOMRect;

  try {
    const user = userEvent.setup({ document });
    await user.click(editorOf(container));
    await user.keyboard("@");
    expect(await findByRole("listbox", { hidden: true })).toBeTruthy();

    await user.keyboard("{Tab}");

    // Tab 选中了菜单里的第一位，没有填建议。
    expect(typedText(container)).not.toContain(SUGGESTION);
    expect(typedText(container)).toContain("@小熊");
    expect(onSubmit).not.toHaveBeenCalled();
  } finally {
    Range.prototype.getBoundingClientRect = rect;
  }
});

test("typing hides it and clearing does not bring it back", async () => {
  const { container, queryByText, getByText } = render(
    <Composer compact onSubmit={() => {}} suggestion={SUGGESTION} />,
  );
  expect(getByText(SUGGESTION)).toBeTruthy();

  await act(async () => {
    typeInto(container, "hi");
  });
  expect(typedText(container)).toBe("hi");
  expect(queryByText(SUGGESTION)).toBeNull();

  await act(async () => {
    clearEditor(container);
  });
  expect(typedText(container)).toBe("");
  expect(queryByText(SUGGESTION)).toBeNull();
  expect(queryByText("Tab")).toBeNull();
  expect(getByText(DEFAULT_PLACEHOLDER)).toBeTruthy();

  // 清空后按 Tab 也不会把这一条填回来。
  await act(async () => {
    fireEvent.keyDown(editorOf(container), { key: "Tab" });
  });
  expect(typedText(container)).toBe("");
});

test("a suggestion that arrives after typing is not shown", async () => {
  const { container, queryByText, rerender } = render(
    <Composer compact onSubmit={() => {}} />,
  );

  await act(async () => {
    typeInto(container, "我自己写");
  });
  rerender(<Composer compact onSubmit={() => {}} suggestion={SUGGESTION} />);

  // 不覆盖已经打的字，也不显示。
  expect(typedText(container)).toBe("我自己写");
  expect(queryByText(SUGGESTION)).toBeNull();

  await act(async () => {
    clearEditor(container);
  });
  expect(queryByText(SUGGESTION)).toBeNull();

  // 换了一条新的建议才重新显示。
  rerender(<Composer compact onSubmit={() => {}} suggestion="继续" />);
  expect(queryByText("继续")).not.toBeNull();
});

test("chips fill the input through fillRef and never send", async () => {
  const onSubmit = mock(() => {});

  function Harness() {
    const fillRef = useRef<ComposerFill>(null);
    return (
      <>
        <NextStepChips
          onPick={(sentence) => fillRef.current?.fill(sentence)}
          suggestions={["先说说做到哪了", "换个思路试试"]}
        />
        <Composer
          compact
          fillRef={fillRef}
          onSubmit={onSubmit}
          suggestion="继续"
        />
      </>
    );
  }

  const { container, getByRole } = render(<Harness />);

  await act(async () => {
    fireEvent.click(getByRole("button", { name: "换个思路试试" }));
  });

  expect(typedText(container)).toBe("换个思路试试");
  expect(onSubmit).not.toHaveBeenCalled();
});

test("tapping the suggestion on a phone fills it without sending", async () => {
  // 只有手机上这行字才接点击（`max-md:pointer-events-auto`）；happy-dom 不算样式，这里直接点字本身。
  const onSubmit = mock(() => {});
  const { container, getByText } = render(
    <Composer compact onSubmit={onSubmit} suggestion={SUGGESTION} />,
  );

  await act(async () => {
    fireEvent.click(getByText(SUGGESTION));
  });

  expect(typedText(container)).toBe(SUGGESTION);
  expect(onSubmit).not.toHaveBeenCalled();
});

test("escape puts the suggestion away without filling it", async () => {
  const onSubmit = mock(() => {});
  const { container, queryByText, getByText } = render(
    <Composer compact onSubmit={onSubmit} suggestion={SUGGESTION} />,
  );
  const editor = editorOf(container);
  editor.focus();

  let notPrevented = false;
  await act(async () => {
    notPrevented = fireEvent.keyDown(editor, { key: "Escape" });
  });

  // 收起了，没填，也没拦下这个键：Esc 照常往外走。
  expect(notPrevented).toBe(true);
  expect(typedText(container)).toBe("");
  expect(queryByText(SUGGESTION)).toBeNull();
  expect(queryByText("Tab")).toBeNull();
  expect(getByText(DEFAULT_PLACEHOLDER)).toBeTruthy();
  expect(onSubmit).not.toHaveBeenCalled();

  // 收起之后 Tab 不再填这一句，打字再清空也不回来。
  await act(async () => {
    fireEvent.keyDown(editor, { key: "Tab" });
  });
  expect(typedText(container)).toBe("");
  await act(async () => {
    typeInto(container, "hi");
  });
  await act(async () => {
    clearEditor(container);
  });
  expect(queryByText(SUGGESTION)).toBeNull();
});

test("only spaces count as typing", async () => {
  const { container, queryByText } = render(
    <Composer compact onSubmit={() => {}} suggestion={SUGGESTION} />,
  );

  await act(async () => {
    typeInto(container, " ");
  });

  expect(typedText(container)).toBe(" ");
  // PromptArea 自己的占位文字在只有空格时也不画，灰字一样。
  expect(queryByText(SUGGESTION)).toBeNull();
  let notPrevented = false;
  await act(async () => {
    notPrevented = fireEvent.keyDown(editorOf(container), { key: "Tab" });
  });
  expect(notPrevented).toBe(true);
  expect(typedText(container)).toBe(" ");
});

test("tab without a suggestion is left alone", async () => {
  const { container } = render(<Composer compact onSubmit={() => {}} />);
  const editor = editorOf(container);
  editor.focus();

  let notPrevented = false;
  await act(async () => {
    notPrevented = fireEvent.keyDown(editor, { key: "Tab" });
  });

  // 没有灰字时 Tab 归浏览器（挪焦点），不被拦下。
  expect(notPrevented).toBe(true);
  expect(typedText(container)).toBe("");
});
