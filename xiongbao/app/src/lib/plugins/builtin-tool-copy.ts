/**
 * 熊宝自带工具（招聘与组群、定时任务与目标、技能附件）在员工「设置」页上的名字和一句说明。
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
  "routines/create_routine": {
    title: "新建定时任务",
    description: "按你定的时间自动做一件事，结果发到对话里。",
  },
  "routines/list_routines": {
    title: "查看定时任务",
    description: "列出你的定时任务和最近一次运行的结果。",
  },
  "routines/update_routine": {
    title: "修改定时任务",
    description:
      "改一个定时任务的名字、内容、时间或发到哪个对话，也能停用或启用它。",
  },
  "routines/delete_routine": {
    title: "删除定时任务",
    description: "删掉一个定时任务，它以后不再运行。",
  },
  "routines/create_trigger": {
    title: "新建触发条件",
    description: "外面发生某件事时（比如收到一封邮件），自动推进一个目标。",
  },
  "routines/list_triggers": {
    title: "查看触发条件",
    description: "列出目标上设好的触发条件。",
  },
  "routines/pause_trigger": {
    title: "暂停触发条件",
    description: "让一个触发条件先不起作用。",
  },
  "routines/resume_trigger": {
    title: "恢复触发条件",
    description: "让暂停的触发条件重新起作用。",
  },
  "routines/delete_trigger": {
    title: "删除触发条件",
    description: "删掉一个触发条件，它的地址随即失效。",
  },
  "routines/create_goal": {
    title: "新建目标",
    description: "为你设一个长期目标，员工会持续推进，并在对话里向你汇报。",
  },
  "routines/list_goals": {
    title: "查看目标",
    description: "列出你的目标和它们的进展。",
  },
  "routines/update_goal": {
    title: "修改目标",
    description: "改一个目标的名字、要求、完成标准，或者它是不是重复的。",
  },
  "routines/run_goal": {
    title: "立即推进目标",
    description: "现在就推进一次目标，结果发到目标的对话里。",
  },
  "routines/pause_goal": {
    title: "暂停目标",
    description: "让一个目标先停下来。",
  },
  "routines/resume_goal": {
    title: "恢复目标",
    description: "让暂停的目标继续推进。",
  },
  "routines/complete_goal": {
    title: "完成目标",
    description: "结束一个目标，以后不再推进。",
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
