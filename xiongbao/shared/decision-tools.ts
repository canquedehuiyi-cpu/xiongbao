/**
 * The cards a Bot asks the person with in the conversation itself, and waits on: the approval card,
 * the choice card and the form.
 *
 * ONE DECLARATION, READ FROM BOTH SIDES. The browser registers each as a human-in-the-loop tool
 * under this name (`app/src/components/gallery`), and the server watches runs for a call to one that
 * is left waiting, which is what puts the Bot under Needs you (`server/src/approvals/decision-waits.ts`).
 * A card renamed on one side only would draw and never be counted.
 *
 * What each one asks for, as the Needs you counts file it: every card a Bot draws is that Bot asking
 * the person something, so all three are questions, the approval card included. Approvals are only
 * the system's own, from the approval inbox, and no card a Bot draws is one.
 */
export const DECISION_TOOLS = {
  askApproval: "question",
  askChoice: "question",
  askForm: "question",
} as const;

export type DecisionToolName = keyof typeof DECISION_TOOLS;

export const isDecisionTool = (name: unknown): name is DecisionToolName =>
  typeof name === "string" && Object.hasOwn(DECISION_TOOLS, name);

/**
 * 这一版三张卡的标题和写给模型的说明。浏览器注册它们时读这里（`app/src/components/gallery`），服务器
 * 在目录行还没被人改过时把标题和说明跟到这一份（`followBuild`，`server/src/components/routes.ts`）。
 * 不能只靠浏览器的声明：声明只会新增，已有部署的行一直停在第一次见到时的说法上。
 *
 * 字段叫 `buildDescription` 不叫 `description`，同 `HEADLESS_COMPONENTS`：免得被
 * `server/tests/support/built-in-tools.ts` 当成一次工具注册。
 */
export const DECISION_TOOL_BUILD: Record<
  DecisionToolName,
  { title: string; buildDescription: string }
> = {
  askApproval: {
    title: "向你确认",
    buildDescription:
      "请对方同意或不同意一件事，并等对方回答。你会拿到对方的决定：`approved`、`declined`，或 `other` 加上对方另写的 `note`。只用于只有本人能做的业务决定，例如「给这笔订单退款吗」。不要用它请求写文件、运行命令、改动应用或网站：这些由系统审批，系统会自己问。（只限系统给你的工具。你自己带的、系统没给你的工具不经系统审批：用它们做无法撤销的事之前，仍可以用这张卡先问，命令写进 command。）被系统拦下时不要再画这张卡，等系统审批的结果。也不要用它确认对方已经让你做的那一步。",
  },
  askChoice: {
    title: "Choice",
    buildDescription:
      "Ask the person to pick one of several options, and wait for their answer. Use it only when the options lead to materially different work and nothing you can read settles it; otherwise pick the most reasonable one, say which, and carry on. You are given the id of the option they chose as `choice`, or `answer`, what they wrote instead.",
  },
  askForm: {
    title: "Form",
    buildDescription:
      "Ask the person to fill in a short form and WAIT for their answers. Use when several related details are needed together. Provide up to eight labeled text, email, number, select, or textarea fields with unique IDs. Mark required fields and give options for selects. Never request passwords or secrets. The result has status submitted and values keyed by field ID; numbers are returned as numbers and blank optional fields are omitted.",
  },
};
