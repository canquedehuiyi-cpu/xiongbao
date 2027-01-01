import {
  CARD_ROOM,
  type Folded,
  foldText,
} from "@xiongbao/shared/approval-shown";
import type { ApprovalLine } from "@xiongbao/shared/tool-name";
import { useState } from "react";

/**
 * 批准之前要看的一段内容：放得下就全摆出来，太长时先摆开头，接一句「共 25 人，还有 5 人没显示」和看全部的按钮。
 * 以前长内容收在一个小框里滚动，框外没有一个字说下面还有。
 */
export function FoldedText({
  text,
  folded = foldText(text),
}: {
  text: string;
  /** 名单按个数折（`approvalDetails` 的 `folded`）；不给时按字数和行数折。 */
  folded?: Folded;
}) {
  const [open, setOpen] = useState(false);
  if (!folded) return text;
  return (
    <>
      {open ? text : folded.head}
      <More
        note={folded.note}
        onToggle={() => setOpen((value) => !value)}
        open={open}
      />
    </>
  );
}

/** 一个动作的各项参数，一行一项，放在 `<dl>` 里；项数太多时先摆前面的，同样写明还有几项没显示。 */
export function FoldedLines({ lines }: { lines: readonly ApprovalLine[] }) {
  const [open, setOpen] = useState(false);
  const { entries } = CARD_ROOM;
  return (
    <>
      {(open ? lines : lines.slice(0, entries)).map((line, index) => (
        <div
          className="flex flex-col gap-0.5"
          // biome-ignore lint/suspicious/noArrayIndexKey: 两个参数名读起来可以一样（`to_user` 和 `toUser`），次序不会变。
          key={`${index}:${line.label}`}
        >
          <dt className="text-[12px] text-muted-foreground">{line.label}</dt>
          <dd className="m-0 whitespace-pre-wrap break-words">
            <FoldedText folded={line.folded} text={line.value} />
          </dd>
        </div>
      ))}
      {lines.length > entries ? (
        <div>
          <dt className="sr-only">其余的项</dt>
          <dd className="m-0">
            <More
              note={`共 ${lines.length} 项，还有 ${lines.length - entries} 项没显示`}
              onToggle={() => setOpen((value) => !value)}
              open={open}
            />
          </dd>
        </div>
      ) : null}
    </>
  );
}

function More({
  note,
  open,
  onToggle,
}: {
  note: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      aria-expanded={open}
      className="mt-1 block cursor-pointer text-left font-sans text-[12px] text-signal-ink underline underline-offset-2"
      onClick={onToggle}
      type="button"
    >
      {open ? "收起" : `${note}，点开看全部`}
    </button>
  );
}
