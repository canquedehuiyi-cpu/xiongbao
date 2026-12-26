# 熊宝账号与手机任务

两件事，都默认关着，设了变量才有：

- 用熊宝账号（由熊宝 AIGC 提供）登录数字员工。
- 熊宝手机服务端通过 MCP 给数字员工派任务、查进度、取结果。

## 配置

| 变量 | 说明 |
| --- | --- |
| `XIONGBAO_ACCOUNT_URL` | 熊宝 AIGC 的地址。设了就有「用熊宝账号登录」。 |
| `XIONGBAO_ACCOUNT_SERVICE_KEY` | 至少 32 个字符，和 AIGC 那边的 `XIONGBAO_EMPLOYEE_SERVICE_KEY` 是同一个值。 |
| `XIONGBAO_ACCOUNT_LOGIN_URL` | 登录时把人送去哪里。默认 `XIONGBAO_ACCOUNT_URL` 后面加 `/?open=employee`。 |
| `XIONGBAO_ACCOUNT_ONLY` | `true` 时关掉公开注册和别的登录方式，`INITIAL_ADMIN_EMAILS` 里的人仍可应急登录，每次都留痕。默认关；打开前先看下面「只留熊宝账号登录」，有人会进不来时不生效。企业私有部署不要开。 |
| `XIONGBAO_ACCOUNT_PLANS` | 会员档位对应哪个套餐，例如 `vip=pro`。没写到的档位和到期的都按 `free`。不设就不按会员换套餐，管理员手动换的保持不变。 |
| `PHONE_MCP_KEY` | 熊宝手机服务端用的密钥，至少 32 个字符。设了才有 MCP 入口，要先配好上面的账号。 |
| `PHONE_TASKS_ENABLED` | 总开关，默认 `true`。设成 `false` 并重启后不收新任务，没做完的一两分钟内收成失败，已有的仍能查、取、取消和删除。写别的值服务起不来。 |
| `PHONE_TASKS_PER_DAY` | 每人每天几次，默认 10，北京时间零点重算。可以按套餐分：`free=5,pro=30`。每月次数用套餐自己的任务上限。 |
| `PHONE_TASKS_MAX_ACTIVE` | 每人同时最多几件，默认 2。 |
| `PHONE_TASK_TIMEOUT_SECONDS` | 一件最多跑多久，默认 300。 |
| `PHONE_TASK_WEB_CALLS` | 一件「查一下」最多搜索和读网页共几次，默认 12。 |
| `PHONE_TASK_RETENTION_DAYS` | 内容保留几天，默认 7。 |

AIGC 那边还要填 `XIONGBAO_EMPLOYEE_URL`，值是数字员工的地址。

内测期间每人每天 10 次、同时 2 件，不扣用户余额，模型费用由平台承担；正式收费另定。每月上限按人算，免费版 50 次、专业版 1000 次，和这个人在网页上派的任务合在一起计。没有全平台合计的上限，要停就用总开关。

## 登录

1. 登录页的按钮打开 `/api/xiongbao-account/start`，在这个浏览器里记一个随机的 `state`，送去 AIGC 登录，地址后面带着 `state`。
2. AIGC 把人送回 `/api/xiongbao-account/enter?aigc_ticket=…&redirect=/&state=…`，`state` 原样带回。对得上才由服务端拿票据换账号。票据 60 秒有效、只能用一次。
   对不上就拒绝，所以打开别人发来的带票据的链接，不会登录成那个人。从 AIGC 直接点进来的没有 `state`，会自动从第 1 步再走一趟。
3. 之后只按账号 id 认人，从不按邮箱合并。第一次来的人：
   - 关着公开注册时（`SIGNUP_MODE=invite`，默认），**不会自动开户**，要先受到邀请。登录页写明原因，给出他自己的账号编号。
     管理员在「设置 › 团队管理 › 成员」填这个编号，页面写出账号的名字供核对，对方再登录一次就进来了。编号是账号服务在登录时
     亲口说的，别的账号拿着同一条链接也进不来；邀请 7 天内有效，只能用一次，可以撤回。首位管理员也能这样定：
     `bun scripts/grant-admin.ts <账号编号>`。
   - `SIGNUP_MODE=open` 时自动建好工作区。
   - 以前就来过的人不受影响，照常登录。

服务端每分钟核对一批账号：登录着的、手上还有定时任务之类会自己跑的活的，三分钟核对一次；都没有的每小时一次。账号停用后，最多约五分钟退出登录、停掉任务和定时任务；重新启用后可以再登录，但停用时关掉的定时任务要自己重新打开。管理员在这里停用的人，账号正常也进不来。AIGC 连不上时，已登录的人照常用，新登录和手机新任务要等它恢复。

## 手机任务的 MCP 入口

`POST /api/phone/mcp`，Streamable HTTP，无状态，答普通 JSON。请求头：

- `Authorization: Bearer <PHONE_MCP_KEY>`
- `x-xiongbao-user-id: <熊宝账号 id>`

这把密钥能代表任何熊宝账号，**只能放在熊宝手机服务端，不能放进手机应用**。手机服务端要先自己验证用户，再写这个请求头。

| 工具 | 参数 | 答什么 |
| --- | --- | --- |
| `getQuota` | 无 | `enabled`（总开关）、`plan`、`today { used, limit, resetsAt }`、`month { used, limit }`、`consent`（还要本人同意的协议，不用就是 `null`，见「[先同意协议](#先同意协议)」） |
| `acceptTerms` | `version`、`consentRequestId`、`agreedAt`，都要传 | `{ accepted: true, version, recorded }`，`recorded` 是这边算数的那一条 `{ at, via, consentRequestId }`。只在本人看过两份文本、亲手点了同意以后调 |
| `createTask` | `requestId`（UUID）、`kind`、`request`（最多 2000 字） | 任务，加 `reused` |
| `getTask` | `taskId` | 任务，加 `request`、`result { format: "markdown", content }`、`sources [{ title, url }]` |
| `listTasks` | `limit`（1 到 50，默认 20） | `tasks`，新的在前，不含正文 |
| `cancelTask` | `taskId` | 任务。用掉的次数不退 |
| `deleteTask` | `taskId` | `{ taskId, deleted: true }`。没做完的先取消再删 |

任务的字段：`taskId`、`requestId`、`kind`、`status`、`title`、`createdAt`、`finishedAt`、`expiresAt`、`error { code, message }`。

- `kind`：`research` 上网查一件事，给结论和来源；`document` 写一份文档，给标题和 Markdown 正文，文件由手机端自己生成。
- `status`：`queued`、`running`、`succeeded`、`failed`、`cancelled`。没结束时每隔 3 秒左右查一次。
- 超时重试 `createTask` 时用同一个 `requestId` 和同样的内容，不会重复开工或多算次数。内容不同会被拒绝。

工具答的错误是 `isError: true`，内容为 `{ error: { code, message } }`：

| `code` | 意思 |
| --- | --- |
| `not_found` | 没有这件任务，不是这个账号的，或者内容已经清空 |
| `request_conflict` | 同一个 `requestId`，内容不一样 |
| `too_many_active` | 同时进行的太多 |
| `daily_limit`、`monthly_limit` | 次数用完 |
| `account_unavailable` | 暂时核对不了账号，稍后再派 |
| `paused` | 总开关关着，不收新任务 |
| `consent_required` | 本人还没同意协议，`error.consent` 里有要同意的那一版。没有建任务，不算次数。用已经派成的 `requestId` 重试不会这样答，照旧答原来那件 |
| `consent_outdated` | 交来的 `version` 不是现在这一版，`error.consent` 里是新的，重新给本人看 |
| `consent_not_needed` | 这里没有公布协议，不用同意 |
| `account_mismatch` | 只有 `acceptTerms` 会答：这个熊宝账号不是他现在绑定的那个，没有记下同意 |
| `unavailable` | 这边出错了，没有做成。稍后再试，`createTask` 要用同一个 `requestId` 和同样的内容 |

参数缺了或格式不对时不是这个样子：同样是 `isError: true`，内容却是一句以 `MCP error -32602` 开头的英文，不是 JSON，也没有 `error.code`。
这是调用方写错了，记进日志去改，不要重试，也不要拿给本人看。

进不了门时是 HTTP 状态码，内容同样是 `{ error: { code, message } }`：401 密钥不对，400 没写账号，403 账号停用，404 没有这个账号，413 请求太大，503 暂时不可用。

403 `invitation_required` 是这个熊宝账号还没受到邀请（见「[登录](#登录)」），这边没有建任何东西。**不要自动重试**，把 `message` 和他的账号编号给本人看：
新成员把编号发给管理员，受到邀请以后再派；已经有账户的，在网页上用原来的方式登录，再到「设置」里绑定。

`failed` 的 `error.code`：`timeout`、`budget`（模型额度用完）、`no_answer`、`interrupted`、`paused`（总开关关了）、`consent_required`（协议改过，或者换绑了熊宝账号，要重新确认，这件没有做完；次数照算，同意以后换一个新的 `requestId` 再派）、`failed`。

### 先同意协议

公布了用户协议和隐私政策的部署（[法律材料](legal-materials.md)），本人同意现在这一版以前派不了任务。在网页上同意过的，手机上不用再同意；在手机上同意过的，同一个人在网页上也不用再同意，在「设置 › 关于 › 我的同意记录」里看得到哪一版、几点、请求编号多少。

手机应用要先换上带同意页的新版本，再在它连的环境公布协议：旧版本（包括内测包 `0805524a`）会显示连不上、派不出任务。

`consent` 是 `{ version, label, termsUrl, privacyUrl }`，两个网址不用登录就能打开。`version` 是要同意的这一份的编号，原样带回，不要拆开或自己拼：**正文改了它也会变**，哪怕版本号没换。`label` 是写给人看的版本号。手机端要这样做：

1. `getQuota` 的 `consent` 不是 `null`，或者 `createTask` 答 `consent_required`，就给本人看一页：两份文本的链接、一个默认不勾的「我已阅读并同意」。
2. 本人勾选并确认以后，用看到的那个 `version` 调 `acceptTerms`，再派任务。**不能替他同意，也不能预先勾好。** 不同意就不派，其他功能不受影响。
   `consentRequestId` 是手机服务端日志里这次请求的编号，最多 200 个字符，只用英文、数字和符号，不能有空格；`agreedAt` 是它那边记的
   同意时间，ISO 8601，要写时区，例如 `2026-12-26T11:20:00+08:00`（写 `+08:00` 或 `Z`，`+0800` 不收，2000 年以前的也不收）。**两样都要传**，缺了或格式不对当成参数错误，不记同意：没有出处的
   同意以后没法核对。答复里的 `recorded` 是这边算数的那一条，请和自己的日志一起存。已经同意过的再调一次不会多记，`recorded` 答的是以前那一条，
   `consentRequestId` 也是以前的；本人在网页上也同意过的，答的是网页上那一条，它是 `null`。
3. 答 `consent_outdated` 时，用 `error.consent` 里新的一版重新给他看。

同意以前，查进度、取结果、取消和删除照常能用。

这些情况以前的同意不再算数，要本人重新确认：换了版本，改了正文，或者他换绑了别的熊宝账号（以前是替原来那个账号报来的，核对不上了）。
旧记录留着，不改也不删。

**这份记录写的是「手机服务端报来的」，不是「已证明本人点过」。** 服务密钥能代表任何熊宝账号，这边看不到手机上的那一下。能核对的是：
报的是哪个账号、哪次请求、它那边几点，以及这边几点收到。

## 员工能做什么

任务由这个人自己的小管家来做，单独一轮，和他的对话隔开：

- 「查一下」只有搜索和读公开网页，「写文档」一件工具都没有。电脑、浏览器、文件、已连接的应用、别的员工都用不到。小管家的工具权限里关掉的，这里也用不到。
- 不带他的记忆、信息来源和当前项目，做完也不从里面学东西。
- 来源只列这一轮真的搜到或读到过的网址。

## 保留与删除

要求、结果、来源和那一轮的对话保留 `PHONE_TASK_RETENTION_DAYS` 天，到期清空，`deleteTask` 立刻清空。之后留一行不含内容的记录，只用来防止同一个 `requestId` 再开工和计算次数。

## 账号注销或停用后马上生效

AIGC 在账号注销、停用、重新启用后来说一声，这边立刻回查，不等巡查：

    POST /api/xiongbao-account/service/recheck
    x-xiongbao-service-key: 和 XIONGBAO_ACCOUNT_SERVICE_KEY 同一个值
    {"userId": "熊宝账号 id"}

答 `200 {"status": "closed" | "active" | "unknown"}`，`unknown` 是这边没有他。通知只是叫这边去问，停不停人只看 `user` 接口答的：`disabled: true` 就停，带不带 `deleted: true` 一样处理；`userName` 不能为空。重复通知没有坏处。401 是密钥不对，400 是没写对 `userId`，429 是一分钟超过 120 次，503 是回查不到，都可以稍后重试；通知丢了由巡查补上。

停用时：退出登录，停掉手机任务、定时任务和正在答的对话；已经打开的网页会断开并回到登录页，不用刷新，恢复以后旧的登录也不再有效。**只停用，不删内容**，AIGC 那边恢复了，下次登录还是原来的工作区；关掉的定时任务要自己重新打开。

上面说的是只能用熊宝账号登录的人，整个人都停。原来就有邮箱等登录方式、后来才绑定熊宝账号的老用户，只断开熊宝这条登录，任务按当初是凭哪种登录安排的来定（代码在 `server/src/xiongbao-account/sign-in.ts`）：

| 任务是怎么来的 | 断开以后 |
| --- | --- |
| 用原来的登录新建或重新打开的，有当时的登录为证 | 照跑 |
| 用熊宝账号登录新建或重新打开的，或者之后用它改过内容的，包括改它的触发条件、换触发密钥、改它跑的流程 | 暂停，正在跑的停下 |
| 看不出的：在聊天软件里建的，或者 0015 以前的旧程序建的，不管建得多早 | 暂停，正在跑的停下 |
| 排着队的活做到一半自己新建的，哪怕那件活是原来的登录安排的 | 当成看不出，暂停 |
| 手机派来的 | 取消 |

例行任务、自动任务、长期目标、主动巡检、员工心跳（包括发布给团队的员工）、看板上派给岗位的卡和正在跑的流程都按这个来。停下的卡没有员工来领；已经领走的，没做成放回来以后也停着；刚领走、还没告诉员工就断开的，不开工，卡放回来停着。正在跑的流程停在当时那一步，写明原因，可以用原来的登录重试。员工给自己安排的一次性跟进作废，写明原因。

停在等本人决定的流程不动，继续等：只有本人用原来的登录回答或批准才接着跑，熊宝账号恢复或换绑以后也一样。拒绝不用复核。等着的是一个因此暂停的长期目标时，要先恢复那个目标，才能批准、拒绝或回答。暂停时配置和历史都留着，排着队还没开工的作废。桌面端的登录和授权它的那次浏览器登录算同一种。

暂停的不会自己恢复，由本人复核后一件一件恢复（`server/src/xiongbao-account/paused-work.ts`，要登录）：

- `GET /api/xiongbao-account/paused-work` 答 `{ items, canResume }`。每件有 `kind`（`routine`、`automation`、`goal`、主动巡检 `check_in`、员工心跳 `heartbeat`，心跳的 `id` 就是员工的 id，还没人领的看板卡 `board_card`）、`id`、`title`、`instruction`、`agentId`、`schedule`（`{ cron, timezone }` 或 `null`）、`intervalMinutes`（巡检和心跳隔多少分钟，别的是 `null`）、`reason`（`xiongbao`、`unknown`，或 `own`：原来的登录安排的，因为只留了熊宝账号登录才一起停）和 `pausedAt`。本人自己关的不在里面。`pausedAt` 是 `null` 的刚好撞上断开、还没关掉，到点也不会开工。
- `POST /api/xiongbao-account/paused-work/resume`，正文 `{ kind, id }`，答 `{ nextRunAt }`，没有定时的是 `null`，看板卡等岗位上的员工下次醒来领。只认原来的登录，否则 403 `own_sign_in`；已经不在列表里 404 `not_paused`；超过数量上限、已过截止日期等 409 `refused`，`error` 可以直接给人看；正文不对 400。

在各自的页面上用普通开关打开，也只认本人在场、用原来的登录，熊宝账号恢复或换绑以后也一样；员工在自己跑的任务里替你打开不算；改内容、改时间不会把它打开。

恢复就是补上原来登录的授权，以后熊宝账号再断开、换绑都不停它，除非又用熊宝账号改过。恢复后只等下一次，停着时错过的不补，错过的一次性触发记成错过。

退回 0015 以前的旧程序期间，旧程序不会记是谁改的。再升级回来**之前**，把已有的来源清空，当成看不出，免得旧程序里用熊宝账号改过的还算邮箱的。整段一次执行，`set_config` 那一行不能少：这些表按人隔离，数据库属主不是超级用户时，少了它一行都改不到，也不报错。

<!-- clear-origins:start -->
```sql
BEGIN;
SELECT set_config('app.tenant_id', 'platform', true);
UPDATE routines SET signed_in_with = NULL;
UPDATE automations SET signed_in_with = NULL;
UPDATE responsibilities SET signed_in_with = NULL;
UPDATE group_task_runs SET signed_in_with = NULL;
UPDATE proactive_settings SET signed_in_with = NULL;
UPDATE board_cards SET signed_in_with = NULL;
UPDATE agents SET configuration = configuration #- '{heartbeat,signedInWith}' WHERE configuration -> 'heartbeat' IS NOT NULL;
UPDATE work_items SET payload = payload - 'signedInWith' WHERE kind = 'bot.wakeup' AND finished_at IS NULL;
COMMIT;
```
<!-- clear-origins:end -->

执行完用同样的 `BEGIN` 和 `set_config` 查一次 `SELECT count(*) FROM routines WHERE signed_in_with IS NOT NULL`，应该是 0。`board_cards` 那一行要 0018，更早的数据库里没有这一列，去掉那一行再执行。

停着的看板卡退回以后也没人领：它的状态是旧程序不认识的 `paused`，旧程序的页面上看不到，升级回来还在。断开时已经领走、还在做的卡，旧程序做失败了会放回来重领，这一种旧程序管不了；升级回来以后还没人领的，照样要先复核。

退回期间还有两件事旧程序管不了：已经断开的老用户，他在跟的看板任务到期会照样催员工接着做；他自己关掉的任务，升级回来还列在暂停的里面，要用原来的登录才能打开。介意前一件的，退回之前先在看板上取消那些任务。

连迁移一起撤的，平常不要做。要撤，先备份、停掉服务。先撤 `0019`：邀请和谁同意过协议的记录会跟着没掉，只留在备份里。再在撤 0018 到 0014 的列**之前**执行下面这段：员工和队列里另外记着的来源不在那些列里，不清会留下来；熊宝账号的登录也要退出，不然撤掉以后就认不出它是熊宝的，再升级回来会当成原来的登录。撤完再升级不用再执行上面那段，列已经是新的。停着的看板卡撤掉以后仍然没人领，页面上也看不到，再升级回来还是停着。

<!-- drop-origins:start -->
```sql
BEGIN;
SELECT set_config('app.tenant_id', 'platform', true);
UPDATE agents SET configuration = configuration #- '{heartbeat,signedInWith}' #- '{heartbeat,accountPausedAt}' WHERE configuration -> 'heartbeat' IS NOT NULL;
UPDATE work_items SET payload = payload - 'signedInWith' WHERE payload ? 'signedInWith';
DELETE FROM sessions WHERE signed_in_with IS DISTINCT FROM 'own';
COMMIT;
```
<!-- drop-origins:end -->

按 `0019`、`0018`、`0017`、`0016`、`0015`、`0014` 的次序执行各个迁移文件开头的 `回滚`，最后删它们在 `drizzle.__drizzle_migrations` 里的那**六**行。
删完核对 `SELECT count(*) FROM drizzle.__drizzle_migrations` 是 14。多留了哪一行，再升级时它和它前面的都不会重跑：只留下 `0014` 的，服务照样启动，手机任务和账号对应关系那两张表却没有建。

## 只留熊宝账号登录

`XIONGBAO_ACCOUNT_ONLY` 默认关，一直关着就行。打开以后原来的登录全关，公司的单点登录和 Microsoft 令牌也关，没绑好熊宝账号的人再也进不来，他的定时任务却没有人管得了，所以有一个这样的人就不切换。和管理页的「强制 SSO」只能开一样：那个开着，这个不生效；这个开着，那个打不开。

1. 切换前在服务端的环境里跑 `bun scripts/check-account-only.ts`（自带数据库的容器用下面那条命令）。它只读，逐个列出会进不来的人：`unlinked` 还没绑，`closed` 绑着的账号停用或注销了，`unverified` 是 AIGC 连不上、没法确认。`INITIAL_ADMIN_EMAILS` 里的人不用绑。退出码 0 才可以切换。

   ```bash
   docker exec <容器名> sh -c 'export DATABASE_URL="$(cat /run/s6/container_environment/DATABASE_URL)"; cd /app/server && bun scripts/check-account-only.ts'
   ```
2. 设成 `true` 重启。服务端会自己再查一遍，没过就**不生效**：原来的登录照旧开着，日志里有一行 `xiongbao-account-only-refused`，写明是谁。查过、切换了，以后重启不再问 AIGC，但还会看有没有没绑的人在切换以后注册过、或者用原来的登录进来过（切换着的时候管理员应急登录不算）：有就不算切换过，原来的登录重新打开。中途退回过旧版、或去掉过 `XIONGBAO_ACCOUNT_*` 的，期间可能有人用邮箱注册，再升级或加回来**之前**先设成 `false`，查过再切换。切换着的时候，管理员恢复一个以前移出的、没绑熊宝账号的邮箱用户，或者公司目录开通了新人，他们都进不来，原来的登录也不会因此打开；重启时日志里有一行 `xiongbao-account-only-shut-out` 点名。要让这样的人进来，先设回 `false` 重启，让他用原来的登录进来绑好，再重新切换。
3. 切换以后，原来有别的登录、又绑了熊宝账号的人，熊宝账号一停用或注销，他所有的任务都停，邮箱安排的也停，因为他两头都进不来了。`INITIAL_ADMIN_EMAILS` 里的管理员还能应急登录，邮箱安排的照跑。
4. 退回：设回 `false` 重启。原来的登录马上能用，内容都在；因此停下的任务，本人用原来的登录登录后在恢复入口里一件一件恢复。下次再切换要重新查。

切换以后停下的任务，即使熊宝账号恢复了，也要先退回、用原来的登录才能恢复。

注销有可恢复的期限，长短由 AIGC 定。期限内 `user` 答 `disabled: true, deleted: true`；恢复了就答正常账号；到期后一直答 `disabled: true, deleted: true, expired: true`，不会改成 404。已停用的账号每天回查一次，恢复或到期的通知丢了，最多晚一天补上。连不上 AIGC 时什么都不改。
