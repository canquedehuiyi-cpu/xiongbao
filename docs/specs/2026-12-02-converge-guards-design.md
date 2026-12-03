# 长任务收敛护栏：设计（小改动）

- 日期：2026-12-02
- 来源：修复后验收（2026-12-02，main b629ae5，9 次运行）；用户「继续自主推进」
- 规模：小改动，只改运行时的一次性提示（不进系统提示、不占提示总量预算）。
- 状态：第 1 条已合并（#19）；第 2 条于 2026-12-03 实现（分支 feat/repeat-check-nudge）。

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
2. **重复检测**（已实现，`toolkit/src/runtime/repeated-checks.ts`、`command-shape.ts`；第一版审查后撤回，按审查意见重做）：同一轮里，同一类成功的检查跑到第 4 次，下一次调用发一次：
   - `You have run the same kind of successful check {n} times. If the acceptance criteria are met, deliver now and list what is still imperfect; otherwise work only on what the criteria still require instead of adding new checks.`（`shared/run-notices.ts` 的 `repeatedCheckNotice`）
   - **数什么**：只数这一轮的 `computer_run_command`，且结果退出码为 0、没有超时（结果形状见 `server/src/computer/schema.ts` 的 `RunCommandResult`）。失败的运行（比如修测试时 `bun test` 退出码 1）不算。
   - **不数什么**：只读只列的命令（`cat`/`head`/`tail`/`less`/`wc`/`ls`/`grep`/`rg`/`find`、`sed -n`，以及排序、去重一类的管道尾巴），包括 `cd x && cat f`、引号里带 `|` 的 `grep -E 'a|b' f | head`；写文件的 heredoc（`cat >`、`cat >>`、`tee`）。命令按 `&&`、`||`、`;`、`|` 切开（引号里的不切），只要有一段不是读、写或不做事的（`cd`、`echo`、`mkdir`…）就算；所以 `cat > probe.py <<EOF … EOF` 后面接 `python3 probe.py` 照样算。
   - **指纹**：去掉 heredoc 正文（`<<WORD`、`<<'WORD'`、`<<"WORD"`、`<<-WORD` 到结束行，标记留下），`python3 -c`/`node -e`/`bun -e` 的脚本串换成 `<code>`，各行接成一行，空白压成一个，截到 200 字（这一步叫「形状」）；再把临时路径换成 `<tmp>`、8 位以上字母数字混合的随机 id 换成 `<id>`、数字换成 `#`。
   - **何时发**：某一类在第 k 个回合里跑到第 4 次（或更多）时，第 k + 1 步发；第 k + 1 步早于 `floor(lastStep / 2)` 就不发，等它下一次再跑；每个指纹每轮只发一次；最后一步从不发。同一步重试得到同一句，别的步不再发。
   - **和步数提醒撞在同一步**：合成一条消息，重复提醒在前，空一行，再接 `stepNotice` 那句。`nudgeFor`、`turnEnded` 仍然读不带提醒的 `call`。
   - **折叠**：外层折叠（`turn-folding.ts`）会把较早的长命令改写成 `[已折叠：…]`，从提示里重数就会归零。两层办法：① 每个调用第一次被看到时（它是最近一步的，从不被折），把指纹记在 `RunSteps.commands`（按工具调用 id），之后按记下的数；② 服务器在两次运行之间跑工具的一轮，每次运行都是新克隆的 agent，记录带不过去，所以折掉的命令在摘要里留下形状（`[已折叠：N 字，已执行，不在上下文里了；命令：<形状>]`），折掉的结果摘要里本来就留着 `exitCode=`。形状是确定性的，折叠仍然逐字节稳定。

## 不做

- 不改步数上限，不改系统提示（预算已满）。
- 「同类检查修 3 轮仍有瑕疵就带着缺陷交付」这条通则要进系统提示，等用户批准预算后再加。
- 交付被接受后评测还追加续轮的问题，属于评测脚本，另记。

## 怎么算做成

- 单元测试：检查点落在 50% / 75% 的那一步，其余步不发；与剩 10 / 剩 3 不重复；小上限不发；重试同一步不叠加。
- 重复检测的单元测试（`toolkit/tests/last-step.test.ts`）：过半之后的 heredoc 探针循环恰好提醒一次；较早的命令被真实折叠（每步一次新运行）或折成不带形状的摘要时照样数得上；4 次失败的 `bun test` 不提醒；4 次 `cat > chN.md <<EOF` 不提醒；过半之前的 4 次同样检查不提醒；翻页、`cd x && cat f`、`grep … | head` 不提醒；重试同一步不重复；和步数提醒撞在同一步时合成一条；最后一步不提醒。
- 合并后在 main 上重跑 research,docs 与 deliv-pptx 各 3 次：跑飞（80 步封顶）次数从 3/9 降下来，通过率不降。
