/**
 * 熊宝自带工具（招聘与组群、技能附件）在员工「设置」页上的名字和一句说明。
 *
 * 服务器给的是工具名（`propose_employee`）和写给模型的用法说明（「起草任何提议之前先调它……」），那是模型
 * 用的，不是给人看的（反重力审计 P1-5）。这里按授予 ref（`<应用>/<工具名>`）给出人读的版本；不在表里的
 * 工具照旧画服务器给的。只改画出来的字，给模型的说明一个字不动。
 */
const BUILTIN_TOOL_COPY: Readonly<
  Record<string, { title: string; description: string }>
> = {
  "staffing/list_staff": {
    title: "查看员工和群组",
    description:
      "列出你能用的员工、你发起的群组，以及能选的角色模板、模型和技能。",
  },
  "staffing/propose_employee": {
    title: "起草新员工",
    description: "在对话里起草一位新员工。你在卡片上确认之后才会建。",
  },
  "staffing/propose_employee_change": {
    title: "起草员工改动",
    description: "起草对一位员工的改动。你在卡片上确认之后才会改。",
  },
  "staffing/propose_group": {
    title: "起草新群组",
    description: "在对话里起草一个新群组。你在卡片上确认之后才会建。",
  },
  "staffing/propose_group_change": {
    title: "起草群组改动",
    description: "起草对一个群组的改动。你在卡片上确认之后才会改。",
  },
  "staffing/proposal_status": {
    title: "查看起草结果",
    description: "查看起草的卡片有没有被确认。",
  },
  "skills/list_skill_assets": {
    title: "列出技能附件",
    description: "列出技能随附的参考文件。",
  },
  "skills/read_skill_asset": {
    title: "读取技能附件",
    description: "读取技能随附的一份参考文件。",
  },
};

/** 一个授予的工具在人眼前叫什么、说什么：自带工具用上表，其余照服务器给的。 */
export function toolCopy(tool: {
  ref: string;
  toolName: string;
  description: string;
}): { title: string; description: string } {
  return (
    BUILTIN_TOOL_COPY[tool.ref] ?? {
      title: tool.toolName,
      description: tool.description,
    }
  );
}
