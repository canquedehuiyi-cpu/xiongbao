# 检查点改成硬要求 + 网页抓空提醒：设计（小改动）

- 日期：2026-12-03
- 来源：合并后验收 B1（main ec6fc06，research 跑飞：123 次调用、510 万 token）；用户 2026-12-03「按你建议的做」
- 基于分支：`feat/repeat-check-nudge`（#21），两者都改 `toolkit/src/runtime/last-step.ts` 的一次性提示。

## 为什么

B1 的调研第 45 步就把 research.md 写好了，表格、日期、链接、结论都齐。之后约 118 步没有增量：
- 约 79 步在反复用 python 从已下载的页面里抠同一批数字；#21 的重复检查提醒针对的就是这种。
- 约 30 步耗在一个要靠脚本渲染的页面上，`web_fetch` 每次只拿回 380–460 字，换了几种抓法还是空。

50% / 75% 的检查点分别落在第 42、63 步，模型都没理会「deliver now」。原因有两个：提醒是软话，里面也没有它当初接下的验收标准。

## 做法

1. **检查点带上验收标准，75% 改成硬要求**（`toolkit/src/runtime/last-step.ts` 的 `stepNotice`，原文放 `shared/run-notices.ts`）
   - 验收标准从整段提示历史里找：取最近一次接下了卡的 `accept_task`，即结果里有 `accepted: true` 的那次；被拒的那次不算，沿用它之前接下的那次。结果里带着对方改过的 `criteria` 时用对方的，否则用调用里的 `criteria`。如果在那之后已经交付（`deliver_task` 结果有 `delivered: true`），对方又发了新消息，就不再引述。引述前把 « » 换成「」，换行压成一个空格，截前 600 字。找不到就不带。
   - 50%：`Halfway through this run's steps. The acceptance criteria you accepted: «{criteria}». Check them item by item: if they are met, deliver now and put any remaining polish in the delivery note instead of refining further.`
   - 75%：`Three quarters of this run's steps are used. The acceptance criteria you accepted: «{criteria}». Your next step must be one of two: deliver now (list what is still imperfect in the delivery note), or name each criterion that is still unmet and exactly what is missing, then work only on those. Do not run more checks or polish further.`
   - 没有 `criteria` 时：
     - 50%：`Halfway through this run's steps. Check the task's acceptance criteria item by item: if they are met, deliver now and put any remaining polish in the delivery note instead of refining further.`
     - 75%：`Three quarters of this run's steps are used. Your next step must be one of two: deliver now (list what is still imperfect in the delivery note), or name each of the task's acceptance criteria that is still unmet and exactly what is missing, then work only on those. Do not run more checks or polish further.`
   - 75% 的第二条路是「写出缺什么，然后只做这些」，不是只回一段话：只回一段话，这一轮就停在这段话上；没人看着的运行会半途结束。
   - 员工手上没有 `deliver_task` 时，「deliver now」照样用，指交出答复。
2. **同一网站抓空提醒**（服务器的网页工具，`server/src/web/tools.ts` 一带，以实际代码为准）
   - 同一轮里，同一主机的 `web_fetch` 读到的是 HTML 页面、正文不足 500 字，从第 2 次起在返回给模型的结果后面加一句：`This site returned almost no readable content {n} times in this run (it may need JavaScript). Use a different source, or report the figure as 未查到 with the reason, instead of fetching it again.`
   - 只影响发给模型的结果文字，不拦调用，界面不变。

## 不做

- 不在运行时强制交付或关掉工具（风险太大）。
- 运行时按任务内容主动推派子代理：要判断「几个独立对象」，规则不好定，先不做。

## 怎么算做成

- 单元测试：
  - 检查点：带上 criteria；没有 criteria 时的写法；75% 的硬要求原文；重试同一步时不叠加；和重复检查提醒同一步时合成一条；「继续」之后照样引述；优先引述对方的标准；被拒的接活不算；交付后对方发了新消息就不再引述；« » 和换行的处理。
  - 抓空：同一主机第 2 次起有提醒，不同主机不互相计数，正文够长不计数，纯文本和 JSON 不计数。
- 合并后在 main 上跑 research,docs 和 deliv-pptx 各 3 次，跑飞次数下降，通过率不降。
