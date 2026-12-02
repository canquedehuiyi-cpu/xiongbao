# 长任务收敛护栏：设计（小改动）

- 日期：2026-12-02
- 来源：修复后验收（2026-12-02，main b629ae5，9 次运行）；用户「继续自主推进」
- 规模：小改动，只改运行时的一次性提示（不进系统提示、不占提示总量预算）。

## 为什么

修复后的验收里，调研、写文档、演示文稿三题各有 1/3 的运行「跑飞」：用满 80 步、约 300 万 token，再被追一句「继续」。不跑飞的运行明显比基线省。

分析两次跑飞（docs 46927976665、pptx 46933649043）的调用轨迹，模式相同：交付物早已写好、验收项早已满足，员工自己定了更高的质量线（像素级不重叠、对比度、给 README 自建一整套编译检查），在「渲染/检查 → 修 → 再检查」里打转。同一条检查命令跑 8 次以上，同一个脚本重读 14 次以上；每个新探针都能找出新瑕疵，所以永远不会全绿。正常运行对照任务的验收项，一轮全绿就交付（24–38 步）。

现有的「剩 10 步 / 剩 3 步」提醒（`stepsLeftNotice`）落在第 70、77 步，太晚。

## 做法

两条运行时护栏，都用 `told(...)` 加一句一次性提示，只进那一次调用，不写进对话。

1. **中途检查点**：在 `toolkit/src/runtime/last-step.ts` 的 `stepsLeftNotice` 旁边，按 `lastStep` 的 50% 和 75% 各发一次：
   - 50%：`Halfway through this run's steps. Check the task's acceptance criteria item by item: if they are met, deliver now and put any remaining polish in the delivery note instead of refining further.`
   - 75%：`Three quarters of this run's steps are used. If the acceptance criteria are met, deliver now and list what is still imperfect; if not, do only what the criteria require.`
   - 与剩 10 / 剩 3 撞在同一步时，只发更晚的那一句。`lastStep < 15` 的运行不发检查点。
2. **重复检测**（延后：审查发现折叠改写命令导致计数失效、正常修测试会误报；改法见后续任务）：同一轮里，同一类命令（`computer_run_command` 的命令去掉空白、数字、临时路径后的指纹）第 4 次执行前，发一次：
   - `You have run the same kind of check {n} times. If the acceptance criteria are met, deliver now and list what is still imperfect; otherwise change approach instead of repeating it.`
   - 每个指纹每轮只提醒一次。

## 不做

- 不改步数上限，不改系统提示（预算已满）。
- 「同类检查修 3 轮仍有瑕疵就带着缺陷交付」这条通则要进系统提示，等用户批准预算后再加。
- 交付被接受后评测还追加续轮的问题，属于评测脚本，另记。

## 怎么算做成

- 单元测试：检查点落在 50% / 75% 的那一步，其余步不发；与剩 10 / 剩 3 不重复；小上限不发；重试同一步不叠加。（重复检测的测试随第 2 条延后。）
- 合并后在 main 上重跑 research,docs 与 deliv-pptx 各 3 次：跑飞（80 步封顶）次数从 3/9 降下来，通过率不降。
