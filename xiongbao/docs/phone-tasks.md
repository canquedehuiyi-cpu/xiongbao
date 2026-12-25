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
| `XIONGBAO_ACCOUNT_ONLY` | `true` 时关掉公开注册和别的登录方式，`INITIAL_ADMIN_EMAILS` 里的人仍可应急登录，每次都留痕。企业私有部署不要开。 |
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
3. 第一次来的人自动建好工作区。之后只按账号 id 认人，从不按邮箱合并。

服务端每分钟核对一批账号。账号停用后，最多约五分钟退出登录、停掉任务和定时任务；重新启用后可以再登录，但停用时关掉的定时任务要自己重新打开。管理员在这里停用的人，账号正常也进不来。AIGC 连不上时，已登录的人照常用，新登录和手机新任务要等它恢复。

## 绑定原来的账户

原来用邮箱注册的人直接用熊宝账号登录，会进到一个新的空工作区。要让两边是同一个人，由本人来绑：

1. 用原来的方式登录，在「设置 › 账户与外观 › 熊宝账号」点「绑定」，再输一次密码。没有密码的（第三方登录），要在十分钟内登录过。新手引导没做完时打不开设置，引导页下方有「跳过引导，去绑定」，点了就结束引导、直接到这一节。
2. 去 AIGC 登录熊宝账号，带着一次性票据回来，同样要对上 `state`，别人发来的链接塞不进来。这时只记下账号，不登录、不建用户。
3. 页面写明是哪个熊宝账号，本人点「确认绑定」，绑的就是页面上写着的那个。三步要在十五分钟内、同一个浏览器的同一次登录里做完；中途退出登录或过期就要重来，不会变成用熊宝账号登录。

绑好后，用熊宝账号登录和手机派的任务都进原来的工作区。原来的密码、内容和套餐都不变，也不按会员档位换套餐。邮箱或名字相同从不自动绑定。

一个账户只能绑一个熊宝账号，反过来也一样。这些情况会拒绝，两边都不改：

- 熊宝账号已经绑在别人的账户上，或者它的工作区被管理员停用了。
- 熊宝账号自己的工作区里已经有内容，或者改过设置、给过管理员权限、由管理员换过套餐（按会员档位自动换的不算）。不合并。只是登录看过、没用过的空工作区会让出账号，它本身留着不删。
- 组织要求只用单点登录。之后才开的，先前绑好的也不能再用熊宝账号登录或派手机任务。

绑定的熊宝账号停用后，这边会退出登录、停掉手机任务，但仍可用原来的方式登录，定时任务也照常。现在不能自己解绑。

`XIONGBAO_ACCOUNT_ONLY=true` 会关掉原来的登录，没绑的人就进不去原来的工作区、也没法再绑。等老用户都绑好了再开。

## 手机任务的 MCP 入口

`POST /api/phone/mcp`，Streamable HTTP，无状态，答普通 JSON。请求头：

- `Authorization: Bearer <PHONE_MCP_KEY>`
- `x-xiongbao-user-id: <熊宝账号 id>`

这把密钥能代表任何熊宝账号，**只能放在熊宝手机服务端，不能放进手机应用**。手机服务端要先自己验证用户，再写这个请求头。

| 工具 | 参数 | 答什么 |
| --- | --- | --- |
| `getQuota` | 无 | `enabled`（总开关）、`plan`、`today { used, limit, resetsAt }`、`month { used, limit }` |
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

进不了门时是 HTTP 状态码，内容同样是 `{ error: { code, message } }`：401 密钥不对，400 没写账号，403 账号停用（`account_disabled`）或组织要求单点登录（`sso_required`），404 没有这个账号，413 请求太大，503 暂时不可用。

`failed` 的 `error.code`：`timeout`、`budget`（模型额度用完）、`no_answer`、`interrupted`、`paused`（总开关关了）、`failed`。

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

停用时：退出登录，停掉手机任务、定时任务和正在答的对话。**只停用，不删内容**，AIGC 那边恢复了，下次登录还是原来的工作区；关掉的定时任务要自己重新打开。

注销有可恢复的期限，长短由 AIGC 定。期限内 `user` 答 `disabled: true, deleted: true`；恢复了就答正常账号；到期后一直答 `disabled: true, deleted: true, expired: true`，不会改成 404。已停用的账号每天回查一次，恢复或到期的通知丢了，最多晚一天补上。连不上 AIGC 时什么都不改。
