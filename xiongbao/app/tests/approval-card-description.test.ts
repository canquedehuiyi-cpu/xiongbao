import { expect, test } from "bun:test";
import { GALLERY } from "@/components/gallery/decisions";

/**
 * The Approval card is offered to every Bot that holds it, in these words, including a Bot on another
 * framework whose own tools never pass XiongBao's approval gate. Such a Bot told that "XiongBao asks
 * the person itself" before a delete or a send would skip its own card, and nobody would ask at all.
 * A Bot XiongBao runs is told XiongBao asks (`ASKING_GUIDANCE`), and a Bot somewhere else is told so
 * only for the apps and tools XiongBao gives it (`BROUGHT_BOT_ASKING_GUIDANCE`); see
 * server/tests/approvals-ask-once.
 */
const approval = GALLERY.find((component) => component.name === "askApproval");

test("the Approval card does not tell a Bot that XiongBao asks for it", () => {
  expect(approval?.description).toBeDefined();
  expect(approval?.description).not.toMatch(/XiongBao asks/i);
  expect(approval?.description).not.toMatch(/do not use it before/i);
});

/*
 * spec §5.6 第 1 条（§14 问题 4 已由用户答复）把这张卡收窄成「向你确认」：只用于只有本人能做的业务决定，
 * 写文件、运行命令、改动应用或网站交给系统审批。原来「在做无法撤销的事之前先问」那一句随之拿掉；外部员工
 * 自己工具的无法撤销动作，仍由 `BROUGHT_BOT_ASKING_GUIDANCE` 叫它先问（可以用话问）。
 */
/*
 * 「这些由系统审批」只对系统给员工的工具成立。外部框架的员工（Claude Agent SDK、LangGraph、按地址登记的）
 * 自己带的工具不经系统审批（shared/bot-prompt.ts 的 `BROUGHT_BOT_ASKING_GUIDANCE`），所以说明里跟着一句
 * 限定：那些工具做无法撤销的事之前仍可以用这张卡问，命令写进 command。
 */
test("the system-approval sentence is limited to the tools the system gives", () => {
  expect(approval?.description).toContain(
    "这些由系统审批，系统会自己问。（只限系统给你的工具。你自己带的、系统没给你的工具不经系统审批：用它们做无法撤销的事之前，仍可以用这张卡先问，命令写进 command。）",
  );
});

test("the confirm card is for a decision only the person can make", () => {
  expect(approval?.description).toContain("只用于只有本人能做的业务决定");
  expect(approval?.description).not.toMatch(/cannot undo/);
});
