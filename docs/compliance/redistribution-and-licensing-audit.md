# 商用再分发合规清查与商业化授权审计报告（路线图 T-17）

日期：2026-12-12

## 1. `capability-lock.yaml` 与默认租户包实测清查结果

通过确定性清查脚本 `bun scripts/compliance/redistribution-audit.ts --json`（位于 `xiongbao/scripts/compliance/redistribution-audit.ts`）对锁文件与随仓分发的 `examples/xiongbao/` 执行全量扫描，实测结果如下：

| 检查对象 | 总条目数 | 可商用再分发（`redistributable: true`） | 不可直接再分发（`redistributable: false`） | 许可未明（`license: "unspecified"`） |
| --- | ---: | ---: | ---: | ---: |
| `xiongbao/capability-lock.yaml`（全量 L1 锁） | 532 | 9 | 523 | 335 |
| — 其中 `connectors` 通道 | 298 | 0 | 298 | — |
| — 其中 `official-plugins` 通道 | 206 | 0 | 206 | — |
| — 其中 `experts` 通道 | 28 | 9 | 19 | — |
| `xiongbao/examples/xiongbao/capability-manifest.yaml`（随仓默认包） | — | 自有能力 + 9 项开源可再分发 | **81 项**（主要为 `workbuddy expert-marketplace` 第三方快照） | — |

### 工程已落地措施
1. **自动化合规门禁**：新增 `xiongbao/scripts/compliance/redistribution-audit.ts`，支持 `--json` 输出清单与 `--strict` 发布阻断模式，可供商用发版流水线直接校验公开分发包零 `redistributable: false` 泄漏。
2. **`agent-computer` 专有 Claude Code 可选独立构建开关**：在 `xiongbao/agent-computer/Dockerfile` 新增 `ARG INSTALL_CLAUDE_CODE=on`；默认 `on` 保持现有 CI 与产品体验不变，公开商用再分发或客户自备授权场景可通过 `--build-arg INSTALL_CLAUDE_CODE=off` 构建不含专有 Claude Code 二进制的洁净镜像（同时节省约 430 MB 镜像体积）。

## 2. 组织/部门权限隔离与部门成本归集（已落地）

1. **`channels.allowed_groups` 正式生效**：在 `xiongbao/server/src/auth/org-groups.ts` 与 `xiongbao/server/src/channels/routes.ts` 将既有 `channels.allowed_groups` 与 `users.groups` 打通：
   - 管理员始终可见所属频道；
   - `allowed_groups` 为空或含 `all` / `*` 时对全部成员开放（100% 兼容既有存量频道）；
   - 指定部门列表（如 `["finance", "legal"]`）时在 SQL 列表分页与单条查询层强制校验 `users.groups` 交集，未命中部门返回 404 且不破坏游标分页。
2. **管理员组织治理与部门成本 API**（挂载在 `/api/admin/enterprise`，严格 `requireAdmin` + `asAdminPlatform` 审计保护）：
   - `PUT /api/admin/enterprise/members/:userId/groups`：同步/调整成员所属部门组（兼容无 SCIM 场景下的 OIDC / 飞书 / 企微 / 钉钉组织同步），并通过 `pg_notify` 广播全副本刷新权限快照；
   - `PUT /api/admin/enterprise/channels/:channelId/allowed-groups`：设置指定频道的允许部门列表；
   - `GET /api/admin/enterprise/cost/by-group?days=30`：遵循 `model_token_calls` 租户属主 RLS 策略，按部门聚合 Token 用量与调用次数，同时输出去重后的组织级总计。

## 3. 私有化商业授权校验引擎（已落地）

新增 `xiongbao/server/src/licensing/license.ts`（纯 Node/Bun 内置 Ed25519 验签，零外部依赖，支持断网私有化部署）与 `GET /api/admin/enterprise/license` 管理接口：
- 令牌格式：`xb1.<base64url(JSON payload)>.<base64url(Ed25519 signature)>`；
- 校验维度：签名防篡改、生效时间、到期与宽限期（默认 7 天）、活跃成员席位上限（`seats`）、企业特性开关（`features`）；
- 兼容开源社区版：未设置 `XIONGBAO_LICENSE_KEY` 且未开启 `XIONGBAO_LICENSE_ENFORCE=on` 时，以 `community_unlicensed` 状态平滑放行。

## 4. 需项目负责人 / 法务拍板的外部商业与法律决策

以下事项超出纯代码工程范围，在正式对外商业化/公开收费分发前须由项目负责人与法务确认：

1. **81 项随仓第三方市场快照处置（2026-12-13 已处理：剥离）**：项目负责人决定由工程侧处理，已从 `examples/xiongbao/` 移除 22 位员工、3 个专家团、52 条技能（及 21 条由这些员工改写的 `persona-*` 技能）和 3 个连接器（GitHub 仍可从内置连接器目录添加）；`redistribution-audit.ts --strict` 已进 CI 的 static 任务，之后再打包不可再分发的条目会被挡住。原文如下：`examples/xiongbao/` 当前包含 81 项 `redistributable: false` 的第三方快照条目（详见 `bun scripts/compliance/redistribution-audit.ts --json`）。正式商业打包前需拍板：由法务逐项取得再分发授权，或在商用发行分支从 `examples/xiongbao/` 中剥离并通过 `redistribution-audit.ts --strict` 门禁。
2. **Claude Code 商业再分发条款**：若对外托管或向企业客户打包分发含 Claude Code 的镜像，须确认符合 Anthropic 商业许可条款；否则应默认使用 `--build-arg INSTALL_CLAUDE_CODE=off` 构建洁净镜像并指引客户按自身授权安装。
3. **SaaS / 个人版支付渠道与定价策略**：微信支付、支付宝或 Stripe 商户主体申请、Webhook 验签密钥配置、退款/发票流程与席位定价方案。
