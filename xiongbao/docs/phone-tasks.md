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
| `PHONE_TASKS_ENABLED` | 总开关，默认 `true`。设成 `false` 并重启后不收新任务，没做完的一两分钟内收成失败（`paused`，次数照算；同时换了协议、本人还没重新同意的收成 `consent_required`，还没开工的退回次数；关着时服务又停了超过 15 分钟的，按下面 `interrupted` 收），已有的仍能查、取、取消和删除。写别的值服务起不来。 |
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

服务端每分钟核对一批账号：登录着的、手上还有定时任务之类会自己跑的活的，三分钟核对一次；都没有的每小时一次。账号停用后，最多约五分钟退出登录、停掉任务和定时任务；重新启用后可以再登录，但停用时关掉的定时任务要自己重新打开。管理员在这里停用的人，账号正常也进不来；反过来，熊宝账号还停着的人，管理员在这里恢复也放不开，成员页会写明是熊宝账号停用。AIGC 连不上时，已登录的人照常用，新登录和手机新任务要等它恢复。

## 绑定原来的账户

原来用邮箱注册的人没绑就直接用熊宝账号登录，进不到原来的工作区：默认不开放注册时会被拦下，说这个账号还没有受到邀请；`SIGNUP_MODE=open` 或者按编号邀请过的，会进到一个新的空工作区。要让两边是同一个人，由本人来绑：

1. 用原来的方式登录，在「设置 › 账户与外观 › 熊宝账号」点「绑定」，再输一次密码。没有密码的（第三方登录），要在十分钟内登录过。第一次登录会先问怎么称呼你，填了或者跳过，就能打开设置。
2. 去 AIGC 登录熊宝账号，带着一次性票据回来，同样要对上 `state`，别人发来的链接塞不进来。这时只记下账号，不登录、不建用户。
3. 页面写明是哪个熊宝账号，本人点「确认绑定」，绑的就是页面上写着的那个。三步要在十五分钟内、同一个浏览器的同一次登录里做完；中途退出登录或过期就要重来，不会变成用熊宝账号登录。

绑好后，用熊宝账号登录和手机派的任务都进原来的工作区。原来的密码、内容和套餐都不变，也不按会员档位换套餐。邮箱或名字相同从不自动绑定。

一个账户只能绑一个熊宝账号，反过来也一样。这些情况会拒绝，两边都不改：

- 熊宝账号已经绑在别人的账户上，或者它的工作区被管理员停用了。
- 熊宝账号自己的工作区里已经有内容，或者改过设置、给过管理员权限、由管理员换过套餐（按会员档位自动换的不算）。不合并。只是登录看过、没用过的空工作区会让出账号，它本身留着不删。
- 组织要求只用单点登录。之后才开的，先前绑好的也不能再用熊宝账号登录或派手机任务。

绑定的熊宝账号停用后，这边会退出登录、停掉手机任务，但仍可用原来的方式登录；定时任务等看当初是用哪种登录安排的，见「[账号注销或停用后马上生效](#账号注销或停用后马上生效)」。现在不能自己解绑；只有绑着的熊宝账号注销后过了恢复期限（`user` 接口答 `expired: true`），才能在同一处改绑新的熊宝账号，以前的手机任务也跟着过来。

`XIONGBAO_ACCOUNT_ONLY=true` 会关掉原来的登录，没绑的人就进不去原来的工作区、也没法再绑。等老用户都绑好了再开。开着的时候，断开时暂停的任务也没法由本人复核恢复，那要用原来的登录。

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

进不了门时是 HTTP 状态码，内容同样是 `{ error: { code, message } }`：401 密钥不对，400 没写账号，403 账号停用（`account_disabled`）或组织要求单点登录（`sso_required`），404 没有这个账号，413 请求太大，503 暂时不可用。

403 `invitation_required` 是这个熊宝账号还没受到邀请（见「[登录](#登录)」），这边没有建任何东西。**不要自动重试**，把 `message` 和他的账号编号给本人看：
新成员把编号发给管理员，受到邀请以后再派；已经有账户的，在网页上用原来的方式登录，再到「设置」里绑定。

`failed` 的 `error.code`：`timeout`、`budget`（模型额度用完）、`no_answer`、`interrupted`（超过 15 分钟没人接着做，多半是服务停得太久，也可能是前面排的太多）、`paused`（总开关关了）、`account_disabled`（账号停用过，停用前没做完的已经作废）、`consent_required`（协议改过，或者换绑了熊宝账号，要重新确认，这件没有做完；同意以后换一个新的 `requestId` 再派）、`failed`。

`consent_required` 和 `interrupted` 多一个布尔值 `error.counted`（别的没有），写明这一次算没算：还没开工的是 `false`，当天和当月的次数都已退回，`getQuota` 跟着减；做到一半的是 `true`，仍算一次。任务变成 `failed` 时就定了，之后不再变。退回的记在派任务的那一天和那个月，不会加到今天的额度上。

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

要求、结果、来源和那一轮的对话保留 `PHONE_TASK_RETENTION_DAYS` 天，到期清空，`deleteTask` 立刻清空。删的时候还在跑的，先取消，还没跑起来的不再开跑；那一轮停稳时存回来的对话随后也会删掉，一般几秒。没删成的、删了很久以后才又存回来的，由每分钟的巡查补删，不管任务是多久以前删的，也不用重启。之后留一行不含内容的记录，只用来防止同一个 `requestId` 再开工和计算次数。

## 账号注销或停用后马上生效

AIGC 在账号注销、停用、重新启用后来说一声，这边立刻回查，不等巡查：

    POST /api/xiongbao-account/service/recheck
    x-xiongbao-service-key: 和 XIONGBAO_ACCOUNT_SERVICE_KEY 同一个值
    {"userId": "熊宝账号 id"}

答 `200 {"status": "closed" | "active" | "unknown"}`，`unknown` 是这边没有他。通知只是叫这边去问，停不停人只看 `user` 接口答的：`disabled: true` 就停，带不带 `deleted: true` 一样处理；`userName` 不能为空。重复通知没有坏处。401 是密钥不对，400 是没写对 `userId`，429 是一分钟超过 120 次，503 是回查不到，都可以稍后重试；通知丢了由巡查补上。

停用时：退出登录，停掉手机任务、定时任务和正在答的对话；已经打开的网页会断开并回到登录页，不用刷新，恢复以后旧的登录也不再有效。**只停用，不删内容**，AIGC 那边恢复了，下次登录还是原来的工作区；关掉的定时任务要自己重新打开。绑在原来账户上的，只断开熊宝这条登录，任务怎么办见下面那张表。

退出登录是这个人所有的登录都作废，不管当初用哪种方式登录的；断开老用户的熊宝登录时，还没用的桌面端登录码、电脑配对码、聊天账号绑定码也一起作废，要用就再开一个。早就开着的页面当场断开：新消息的预览、正在写的回答、员工的屏幕和终端都收不到了，数字员工自己的手机 App 不再推送；断开的通知万一没送到，一分钟内也会查出来补断。之前打开的员工网页一分钟内看不了。用原来的登录问的，没写完的那条回答照样写完，重新登录就看得到；用熊宝账号登录问的，停在那里，在别的服务器上运行的员工拿着那一轮的凭证也叫不动工具了，账号很快恢复了也一样。正在打的语音通话由浏览器直连语音服务商，服务器挂不断，靠旧页面回到登录页时结束。

停用时没做完的手机任务记成 `failed`，`error.code` 是 `account_disabled`；还没开工的不算当天和当月的次数。恢复后不会自己接着做，要做就用新的 `requestId` 重新派一次，同一个 `requestId` 只会答回作废的那件。

上面说的是只能用熊宝账号登录的人，整个人都停。原来就有邮箱等登录方式、后来才绑定熊宝账号的老用户，只断开熊宝这条登录，任务按当初是凭哪种登录安排的来定（代码在 `server/src/xiongbao-account/sign-in.ts`）：

| 任务是怎么来的 | 断开以后 |
| --- | --- |
| 用原来的登录新建或重新打开的，有当时的登录为证 | 照跑 |
| 用熊宝账号登录新建或重新打开的，或者之后用它改过内容的，包括改它的触发条件、换触发密钥、改它跑的流程 | 暂停，正在跑的停下 |
| 看不出的：在聊天软件里建的，或者 0015 以前的旧程序建的，不管建得多早 | 暂停，正在跑的停下 |
| 排着队的活做到一半自己新建的，哪怕那件活是原来的登录安排的 | 当成看不出，暂停 |
| 手机派来的 | 取消 |

例行任务、自动任务、长期目标、主动巡检、员工心跳（包括发布给团队的员工）、看板上派给岗位的卡和正在跑的流程都按这个来。停下的卡没有员工来领；已经领走的，没做成放回来以后也停着；刚领走、还没告诉员工就断开的，不开工，卡放回来停着；本人这时已经把它取消了的，听本人的，不再放回来。正在跑的流程停在当时那一步，写明原因，可以用原来的登录重试。员工给自己安排的一次性跟进作废，写明原因。

停在等本人决定的流程不动，继续等：只有本人用原来的登录回答或批准才接着跑，熊宝账号恢复或换绑以后也一样。拒绝不用复核。停在等他到电脑前、登录网站的群组流程也停着，可是员工不会再回来做那一步，页面上写明：点「我处理完了」是把那一步当成做完，直接做下一步。等着的是一个因此暂停的长期目标时，要先恢复那个目标，才能批准、拒绝或回答。暂停时配置和历史都留着，排着队还没开工的作废，到了点还没开工的定时任务和自动任务在运行记录里写明没做；只定了一次的已经用掉，要做就重新定时间。桌面端的登录和授权它的那次浏览器登录算同一种。

断开那一刻已经定了、还没做的都收回来（`server/src/approvals/reopen.ts`），以后也不会自己接着做：

- 已经批准、还没执行的动作，退回等本人重新批准，卡片上写明原因，动作和记录都留着；因那次批准立下的「以后都允许」一起作废。外部员工还没收到的许可也一样，电脑说没收到、又来问的，也不再用那次批准。
- 断开那一刻正在执行的动作不收回，只执行这一次，后面的不接着做。对话里、群里都写明它已经做了，还是开始做了、没有确认做成要先看看，免得本人重新交代一遍，把它做两次。做完、员工正接着往下做时断开的也一样。长期目标写在那一次运行的记录里。
- 已经回答、还没处理完的问题，退回再答一次，原来答的写在说明里。
- 对共享员工点过、还没用掉的「允许一次」收回，下次要用本人的账号时重新问。选了一直允许的照旧。
- 退回来的批准和问题，只认本人在网页上用原来的登录来定，熊宝账号恢复或换绑以后也一样；微信、飞书这些聊天软件里点的、答的不算。拒绝不用复核。
- 排着队还没开工的对话、群里的下一位、转交给别的员工的和拒绝之后的后续，不再开工，在原来的地方写明停在这里；从微信、短信这些地方发来的，也在那边回一句。别的员工已经答完、正在往回带的答复照样送到。凭原来的登录安排的任务问的，照常接着做。
- 外部员工（装在你电脑上的 Codex、Claude Code 这些）排着队的活作废，在原来的对话里说一声（对话正忙就过一会再说）；已经在电脑上做的停下。凭原来的登录派的照做。
- 批准了、在等电脑上线的操作作废，电脑连上也不执行，那次对话里会写明没有执行。用原来的登录要做的照做。
- 停在「需要你到电脑上来一下」或「请登录网站」等本人的那些轮次到此为止：在原来的对话里写明停在这里（对话正忙就过一会再说），定时任务、自动任务和长期目标的那一次记没做完，登录请求作废。以后交还电脑、登录了网站，或者电脑重启打断了接管，都不会自己接着做，熊宝账号恢复或换绑以后也一样。看得出是用原来的登录安排的定时任务、自动任务、长期目标、跟进、心跳和正在跑的流程，照旧等着本人，交还以后接着做。没断开时，等着本人的那一轮到了时限也不算失败，本人弄完了照样接着做。
- 项目说明书不记是凭哪种登录点的，排着的、正在写的都停下，写好的页留着，说明里写明原因；本人再点一次就接着写。
- 群里、同事的会话列表和 Slack、Teams 的公开频道里，只写停在哪、做了什么，不写是谁的账号停用了；同事的桌面通知、同事招聘的外部员工那张跟进卡、群交给别人以后的流程记录也一样。原因写在本人和员工一对一的对话、本人的跟进卡和任务的运行记录里。直接在群里或公开频道里交代的活，别处不另写原因，本人在「设置 › 账户与外观」看得到熊宝账号停用了。
- 在跟的活（要交付、要验收的）留在员工手上，不再自动催他接着做，到点照样提醒本人。停在等本人许可的、断开那一刻员工刚接下的也一样。本人跟员工说一句，或者点「再催」，就接着做。那一刻正做着它的一轮是原来的登录安排的，就照常做完，照常催。
- 说到一半停下的，不管是定时任务、转交还是看板上的活，都不记成做完；赶在停下以前说完了的，照实记做完。

暂停的不会自己恢复，由本人复核后一件一件恢复：网页在「设置 › 账户与外观」的「熊宝账号」里列出来，写明原因，「自主工作」顶上也有提示。用的是这两个接口（`server/src/xiongbao-account/paused-work.ts`，要登录）：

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

有人断开着的时候退回，先做两步，旧程序看不懂断开时留的记号：请他用原来的登录把退回来的批准和问题处理掉，旧程序不管是凭哪种登录答的；再等断开时还排着队的收完，下面这句隔一分钟查一次，连着两次答 0 才停服务，不然旧程序会照样开工。查两次，是因为对话正忙的会放回队里过几秒再来，正好那一刻查会先答 0。没人会再领的不算在里面：网页对话里还没点的选择，和次数已经用完的，后者的次数各种活不一样，句子里照旧程序的写着。排给还没上线的电脑的操作也不算：凭熊宝账号或者分不清来源的，断开时已经作废，留下的都是凭原来的登录安排的，旧程序等电脑上线照做就是对的。只有一种照算：断开时正被服务占着、还没发给电脑，服务又突然停了的，旧程序等电脑连上会照做；数到它就让那台电脑连上新程序，连上就会收掉，不会执行；电脑不会再来的，用后面那句收。定在一分钟以后的也不算，退回期间到了点旧程序会照样做：

```sql
BEGIN;
SELECT set_config('app.tenant_id', 'platform', true);
SELECT count(*) FROM work_items
WHERE finished_at IS NULL AND payload ? 'accountCut'
  AND kind <> 'person.decision' AND run_at <= now() + interval '1 minute'
  AND (lease_until > now()
    OR kind LIKE 'runner.action/%' AND attempts = 0 AND claimed_by IS NOT NULL
    OR kind NOT LIKE 'runner.action/%' AND attempts < CASE
    WHEN kind IN ('person.response', 'bot.wakeup', 'proactive.run', 'channel.dispatch', 'routine.turn') THEN 1
    WHEN kind IN ('responsibility.run', 'group.turn', 'proactive.task', 'phone.task', 'sign-in.turn') THEN 2
    WHEN kind = 'heartbeat.run' THEN 3
    ELSE 5 END);
COMMIT;
```

公布了协议的部署，本人还没同意现在这一版的，他的这些项没人领，电脑连上也不收，数不会到 0。请他用原来的登录进来同意一次，几分钟内就会收掉；等不到他的，停掉新版以后、启动旧版以前，把上面那句的 `SELECT count(*) FROM work_items` 换成 `UPDATE work_items SET finished_at = now()` 再执行一次，剩下的就此作废，旧程序不会再做，页面上也不会写原因。

一直不到 0，是因为数到的那台电脑不会再连上（坏了、收起来了、已经解除配对），执行这句收掉。做的和电脑连上新程序时一样：只收服务占着、还没发出去的，都没有执行过。解除配对的也要收，同一台电脑重新配对以后，旧程序还是会照做：

```sql
BEGIN;
SELECT set_config('app.tenant_id', 'platform', true);
UPDATE work_items SET finished_at = now(), claimed_by = NULL, lease_until = NULL, last_error = 'failed'
WHERE finished_at IS NULL AND payload ? 'accountCut'
  AND kind LIKE 'runner.action/%' AND attempts = 0 AND claimed_by IS NOT NULL
  AND (lease_until IS NULL OR lease_until <= now());
COMMIT;
```

退回以后，自动任务的「连续失败」会多算：没等到本人到电脑前的那一次，新程序记成没做完但不算失败，旧程序不看原因，一起算进去。连着没等到九次以上的自动任务，退回后头一次真的失败就可能被自动停用，页面上有提示，配置和历史都在，重新打开就行。

连迁移一起撤的，平常不要做。要撤，先备份、停掉服务。先撤 `0021`、`0020` 和 `0019`：目录认不出的人的核实结论、目录停的是谁、谁以前用过哪个邮箱、邀请和谁同意过协议的记录会跟着没掉，只留在备份里。再在撤 0018 到 0014 的列**之前**执行下面这段：员工和队列里另外记着的来源不在那些列里，不清会留下来；熊宝账号的登录也要退出，不然撤掉以后就认不出它是熊宝的，再升级回来会当成原来的登录。撤完再升级不用再执行上面那段，列已经是新的。停着的看板卡撤掉以后仍然没人领，页面上也看不到，再升级回来还是停着。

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

按 `0021`、`0020`、`0019`、`0018`、`0017`、`0016`、`0015`、`0014` 的次序执行各个迁移文件开头的 `回滚`，最后删它们在 `drizzle.__drizzle_migrations` 里的那**八**行。
删完核对 `SELECT count(*) FROM drizzle.__drizzle_migrations` 是 14。多留了哪一行，再升级时它和它前面的都不会重跑：只留下 `0014` 的，服务照样启动，手机任务和账号对应关系那两张表却没有建。

## 只留熊宝账号登录

`XIONGBAO_ACCOUNT_ONLY` 默认关，一直关着就行。打开以后原来的登录全关，公司的单点登录和 Microsoft 令牌也关，没绑好熊宝账号的人再也进不来，他的定时任务却没有人管得了，所以有一个这样的人就不切换。和管理页的「强制 SSO」只能开一样：那个开着，这个不生效；这个开着，那个打不开。

1. 切换前在服务端的环境里跑 `bun scripts/check-account-only.ts`（自带数据库的容器用下面那条命令）。它只读，逐个列出会进不来的人：`unlinked` 还没绑，`closed` 绑着的账号停用或注销了，`unverified` 是 AIGC 连不上、没法确认。`INITIAL_ADMIN_EMAILS` 里的人不用绑。退出码 0 才可以切换。

   ```bash
   docker exec <容器名> sh -c 'export DATABASE_URL="$(cat /run/s6/container_environment/DATABASE_URL)"; cd /app/server && bun scripts/check-account-only.ts'
   ```
2. 设成 `true` 重启。服务端会自己再查一遍，没过就**不生效**：原来的登录照旧开着，日志里有一行 `xiongbao-account-only-refused`，写明是谁。查过、切换了，以后重启不再问 AIGC，但还会看有没有没绑的人在切换以后注册过、或者用原来的登录进来过（切换着的时候管理员应急登录不算）：有就不算切换过，原来的登录重新打开。中途退回过旧版、或去掉过 `XIONGBAO_ACCOUNT_*` 的，期间可能有人用邮箱注册，再升级或加回来**之前**先设成 `false`，查过再切换。切换着的时候，管理员恢复一个以前移出的、没绑熊宝账号的邮箱用户，或者公司目录开通了新人，他们都进不来，原来的登录也不会因此打开；重启时日志里有一行 `xiongbao-account-only-shut-out` 点名。要让这样的人进来，先设回 `false` 重启，让他用原来的登录进来绑好，再重新切换。
3. 切换以后，原来有别的登录、又绑了熊宝账号的人，熊宝账号一停用或注销，他所有的任务都停，邮箱安排的也停，因为他两头都进不来了。`INITIAL_ADMIN_EMAILS` 里的管理员还能应急登录，邮箱安排的照跑。其余的人这时算整个停着：电脑断开，外部员工调不了模型和工具，本地学习和记忆同步也停；停用前发出去的模型通行证、配对码、页面预览和没走完的「连接应用」授权一律作废，熊宝账号恢复或者退回原来的登录以后也不能接着用，配过对的电脑会自己连回来。例外是 Composio 的应用：同意是在 Composio 那边给的，这边不知道是什么时候开始的，恢复并重新登录以后，他自己打开连接页时仍会记上。
4. 退回：设回 `false` 重启。原来的登录马上能用，内容都在；因此停下的任务，本人用原来的登录登录后在恢复入口里一件一件恢复。下次再切换要重新查。

切换以后停下的任务，即使熊宝账号恢复了，也要先退回、用原来的登录才能恢复。

注销有可恢复的期限，长短由 AIGC 定。期限内 `user` 答 `disabled: true, deleted: true`；恢复了就答正常账号；到期后一直答 `disabled: true, deleted: true, expired: true`，不会改成 404。已停用的账号每天回查一次，恢复或到期的通知丢了，最多晚一天补上。连不上 AIGC 时什么都不改。

## 升级和退回

从 0.2.28 升级多八条迁移：`0014_phone_tasks` 加两张新表，`0015_work_signed_in_with`、`0016_account_paused_at`、`0017_standing_work_signed_in_with` 和 `0018_board_cards_signed_in_with` 给原来的表加空列，`0019_invitations_and_consents` 加两张新表，`0020_former_addresses` 加一张新表和 `users` 上的一个触发器，从操作记录补上以前换过的邮箱，`0021_directory_claims` 加两张新表和四个触发器，记下目录认不出的人和目录停的是谁，公司目录现在停用着的人当场补上。原来的行不动。上面的变量都不设时，没有熊宝登录和手机任务，登录和原来一样；同一版里别的改动见 `CHANGELOG.md`。

先升级、确认稳定，再打开这几个变量。打开之前查一下有没有人抢先注册过熊宝账号的专用地址，0.2.28 及更早的版本不拦：

    SELECT u.id, u.email FROM users u JOIN accounts a ON a.user_id = u.id
    WHERE u.email LIKE 'xb-%@account.xiongbao.invalid';

平常一行都没有。查到的，不是熊宝账号本人：他那个账号登录时会被拒绝，日志里有 `xiongbao-account-address-taken`，要由管理员处理掉这个用户。

- **退回旧版，数据库不动**：照[部署手册](deployment-xiongbao.md)「退回上一个版本」做。停掉新版以前，先等正在等对话的活做完；停掉以后，先执行 `stop-revoked` 那段 SQL，再启动旧镜像。不执行的话，停用和注销了的人（包括只用熊宝账号、账号停用了的）的心跳、主动巡检和跟进会重新跑起来，花模型的钱。老用户照常登录。绑定和手机任务留在两张新表里，再升级回来还在。退回期间：
  - 只用熊宝账号进来的人不能再登录，已经登录着的在会话到期前还能用。账号停用不再核对，手机任务到期也不清空，再升级回来才补上。
  - 旧版不认识 `XIONGBAO_ACCOUNT_ONLY`，公开注册和邮箱密码登录会重新打开。不想放开的，退回之前先在反向代理上挡住 `/api/auth/sign-up/email`。
- **连迁移一起撤**：平常退回不要这样做，绑定、手机任务和任务的来源都会丢。要撤就先备份、停掉服务，先执行上面「账号注销或停用后马上生效」末尾那段清来源的 SQL，再在同一笔事务里清掉手机任务的对话，从 `0021` 到 `0014` 倒着按各个迁移文件开头的 `回滚` 执行，最后删它们在 `drizzle.__drizzle_migrations` 里的那八行。表先删了，那些对话就再也没有程序会清：

      SELECT set_config('app.tenant_id', 'platform', true);
      DELETE FROM public.threads WHERE id LIKE 'phone-task-%';

  以后再升级回来，老用户都要重新绑。绑好之前不要设 `PHONE_MCP_KEY`，也不要开 `XIONGBAO_ACCOUNT_ONLY`：谁先用熊宝账号派了任务或写了内容，那个账号就算在新工作区名下，绑不回原来的了。

重启或意外中断时没做完的手机任务，15 分钟内恢复的话，几分钟后会自己接着做一次，不多算次数；协议也换了的，要本人在这以前重新同意。停得更久（包括退回旧版期间），或者接着做时又断了，就收成失败：还没开工的退回次数，做到一半的照算。收的时候要重新同意协议、本人还没同意的记成 `consent_required`，其余记成 `interrupted`。退回之前先等任务做完，或先设 `PHONE_TASKS_ENABLED=false`。

## 测试镜像和程序包

`bash scripts/ci/test-program.sh <输出目录> [提交]` 按一个提交做出测试镜像，再从里面取出程序包 `overlay-<提交>.tar.xz` 和校验值。同一个提交在哪台机器上做，内容都一样。联调测试站用的就是这个包：只读盖在依赖相同的已发布镜像上。做联调安装包时，还要把上一版安装包里的 `fake-services.mjs` 放在它旁边。

GitHub 上的「熊宝账号组合回归（测试镜像）」用已发布的 0.2.28 建库，把升级、登录、绑定、手机任务、退回和再升级走一遍（`scripts/ci/account-rehearsal.ts`），包和记录在那次运行的附件里。它不推送镜像，也不发布。
