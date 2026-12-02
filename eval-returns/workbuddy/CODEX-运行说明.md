# 给 Codex 的执行说明：用 WorkBuddy 跑三方实测的能力题

你（Codex）在这里只当「操作员」：替用户把 12 道题交给 **WorkBuddy** 去做，记下时间和用量，最后把结果推回这个分支。
你自己也是被比较的一方，所以**绝不能替 WorkBuddy 做题、改题、修结果或给它额外提示**。做错了就是做错了，照实记录。

## 0. 先确认三件事（任何一件不满足就停下，把情况告诉用户，不要变通）

1. 当前目录是这个仓库的检出，分支是 `eval/workbuddy-returns`（`git branch --show-current`）。
2. 本机有 WorkBuddy 的命令行，并且它是 **WorkBuddy 自家的**命令行，能以非交互方式运行一次任务：
   - 依次试 `workbuddy --help`、`wb --help`、`codebuddy --help`，读帮助，找到：非交互（打印）模式的参数（常见是 `-p` / `--print`）、自动放行权限的参数（常见是 `-y` 或 `--dangerously-skip-permissions`）、选模型的参数、继续上一个会话的参数（常见是 `-c` / `--continue` 或 `--resume`）、输出 JSON 的参数（若有）。
   - 找不到命令行，或者只找到别的产品的命令行、无法确认就是 WorkBuddy 用的那一个：**停下**，告诉用户「这台机器上没有可用的 WorkBuddy 命令行，能力题需要在 WorkBuddy 界面里手动做」。不要改用别的工具。
3. WorkBuddy 已经配置好模型 **`deepseek-v4-flash`**（自定义模型，接口 `https://api.deepseek.com`，用一把只给 WorkBuddy 的 Key）。用帮助里的选模型参数指定它；如果命令行要求先登录或先配置，**停下**告诉用户怎么做，不要自己填 Key，也不要把 Key 写进任何文件或输出。

## 1. 题目在哪

- 题目包：`eval-returns/workbuddy/pack/`
- 每道题一个文件夹：`office`、`data`、`research`、`compare`、`docs`、`code`、`refactor`、`terminal`、`deliv-xlsx`、`deliv-docx`、`deliv-pptx`、`repeat-pitfall`、`repeat-pitfall-2`。
- 每道题交给 WorkBuddy 的话在 `pack/prompts/<文件夹名>.txt`，**一字不改**地用。
- 回收表：`pack/回收表.csv`（UTF-8 带 BOM，列顺序和列名都不能改）。

## 2. 每道题怎么跑（按上面的顺序，一次一道）

1. 进入这道题的文件夹（把它作为 WorkBuddy 的工作目录）。
2. 记下开始时间（本机时间，格式 `YYYY-MM-DD HH:MM:SS`）。
3. 用非交互模式运行一次 WorkBuddy：提示词 = `prompts/<文件夹名>.txt` 的全文；放行权限；指定模型 `deepseek-v4-flash`；如果能输出 JSON，就用 JSON。
   - 运行的完整输出存到 `eval-returns/workbuddy/logs/<文件夹名>.txt`（**不要**放进题目文件夹里，`logs` 文件夹不存在就建）。
   - 单题最长等 30 分钟，超时就结束这次运行，回收表「备注」写「超时」。
4. 记下结束时间。
5. 如果输出里有 token 用量（输入、输出或总数），把这道题的**总 token** 记下来；没有就留空，备注写「命令行不报用量」。
6. **不要**检查、运行或修改题目文件夹里的任何文件，**不要**跑测试，**不要**再追加提示让它改。它停了就是做完了。
7. 如果它在非交互模式下停下来问问题、没有做完，回收表「中途停」填「是」，备注写它问了什么；否则填「否」。

### 重复踩坑题（两个文件夹）

- 先按上面跑 `repeat-pitfall`。
- 紧接着跑 `repeat-pitfall-2`：**用「继续上一个会话」的参数**（让它记得第一遍的经验），工作目录换成 `repeat-pitfall-2`，提示词用 `prompts/repeat-pitfall-2.txt`。
- 如果命令行不支持在新目录继续上一个会话，就照常新跑一次，备注写「非同一会话」。

## 3. 填回收表

每道题一行（第一列是中文题名，已经填好，`repeat-pitfall-2` 对应「（第二次）」那一行）：

| 列 | 填什么 |
| --- | --- |
| 开始时间 / 结束时间 | `YYYY-MM-DD HH:MM:SS` |
| 开始token / 结束token | 命令行报了这道题的总 token：「开始token」填 `0`，「结束token」填总数；没报就都留空 |
| 中途停 | 是 / 否 |
| 出计划 | 输出里能看到它先列了计划就填「是」，看不出来填「看不到」 |
| 用子代理 | 能看到它派了子代理就填「是」，看不出来填「看不到」 |
| 备注 | 超时、报错、非同一会话、命令行不报用量等，照实写 |

用 UTF-8（保留开头的 BOM）保存，不要用 Excel 另存。

## 4. 收尾并推送

1. 删掉每个题目文件夹里 WorkBuddy 装出来的 `node_modules`（如有）。其他文件一律不动。
2. `git add eval-returns/workbuddy`
3. `git commit -m "三方实测：WorkBuddy 能力题交回"`
4. `git push origin eval/workbuddy-returns`（只推这个分支，不碰 main，不开 PR）
5. 最后给用户一段汇报：每道题跑了多久、有没有超时或报错、命令行有没有报 token、`repeat-pitfall-2` 是不是同一会话、你用的完整命令行（把 Key 之类的敏感值去掉）。

用户收到后会告诉 Claude「交回了」，Claude 会用 `workbuddy-judge.yml` 判分。
