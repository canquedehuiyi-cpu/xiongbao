# 多副本高可用（Multi-Replica HA）部署指南（T-15）

本指南说明如何在 Kubernetes / 容器编排环境中以 `server.replicaCount >= 2` 运行熊宝服务端，无需额外引入 Redis 等中间件。

## 1. 已具备的跨副本一致性能力（纯 PostgreSQL 协调）

所有跨副本状态与控制面均直接复用现有 PostgreSQL（RLS 隔离 + `LISTEN/NOTIFY` + 行锁）：

| 能力域 | 实现机制 | 源码位置 |
|---|---|---|
| 线程运行态判活（`isRunning`）与空闲准入（`onlyOnIdleThread`） | 轮次首个非瞬态事件立即落盘 `thread_run_liveness` 并按 5 秒心跳续期；跨副本查询受租户 RLS 隔离与 `RUN_STALE_MS`（30 秒）超时判定约束 | `xiongbao/server/src/threads/postgres-runner.ts`、`run-event-writer.ts` |
| 跨副本「停止」转发 | 接收停止请求的副本若未本地持有轮次、但 `thread_run_liveness` 显示同租户另一副本正在执行，通过 `pg_notify('xiongbao_run_stop', ...)` 广播给持有副本中止执行 | `xiongbao/server/src/ha/replica-coordinator.ts` |
| 交付循环催办与提醒防重 | `for update skip locked` 原子认领 + 跨副本 `isRunning` / `onlyOnIdleThread` 守卫，避免两个副本同时向同一任务卡派发催办轮次 | `xiongbao/server/src/tasks/delivery-checker.ts` |
| 安全边界策略实时同步 | 管理员修改安全边界后通过 `pg_notify('xiongbao_action_policy', '')` 推送至全部副本并重连自动回读 | `xiongbao/server/src/computer/policy-listener.ts` |
| 频道动态、审批恢复与工作队列 | `pg_notify('xiongbao_channel_activity', ...)` 与 `pg_notify('xiongbao_work_offered', ...)` | `xiongbao/server/src/channels/events.ts`、`work/queue.ts` |
| 外部编码代理模型网关（Codex / Claude Code） | 短令牌吊销经 `pg_notify('xiongbao_proxy_revoke', ...)` 实时同步至全部副本；每分钟调用频控通过 `agent_model_rate_windows`（迁移 0009）单条原子 UPSERT 在准入前预留跨副本配额 | `xiongbao/server/src/agents/model-proxy/token.ts`、`proxy.ts`、`ha/replica-coordinator.ts` |
| 宕机中断恢复 | 任意存活副本周期扫描过期心跳轮次并原子切换为 `interrupted`，不会重复执行副作用工具调用 | `xiongbao/server/src/recovery/interrupted-runs.ts` |

## 2. 推荐 Helm 生产 HA 配置示例

```yaml
server:
  replicaCount: 2
  embeddedComputer: false # 必须保持 false：禁止在多副本 API Pod 内捆绑有状态浏览器容器
  podDisruptionBudget:
    enabled: true
    minAvailable: 1
  podAntiAffinity: soft # 多节点集群可升级为 hard
  autoscaling:
    enabled: true
    minReplicas: 2
    maxReplicas: 6
    targetCPUUtilizationPercentage: 70

postgresql:
  enabled: false # 生产 HA 请使用托管或独立主从 PostgreSQL（启用外部数据库凭据）

ingress:
  enabled: true
  annotations:
    # 推荐开启会话亲和（Sticky Session），保证单次对话的实时 SSE 补流与 WebSocket 长连接优先落在同一副本
    nginx.ingress.kubernetes.io/affinity: "cookie"
    nginx.ingress.kubernetes.io/session-cookie-name: "xiongbao_route"
    nginx.ingress.kubernetes.io/session-cookie-hash: "sha1"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
```

## 3. 仍需注意的架构边界与前置条件

1. **会话亲和（Sticky Session）**：虽然运行态查询、停止控制与落盘历史已跨副本打通，但正在进行的单轮 SSE 增量流（内存 `ReplaySubject`）与浏览器 WebSocket 仍附着在承接该请求的副本上；配置 Cookie 会话亲和可确保断线重连优先命中原副本，若原副本重启则自动从 PostgreSQL 恢复历史与中断提示。
2. **个人配对设备**：配对设备的出站 WebSocket 仅附着在当前连入的那一个副本上；在 `device` 模式下建议保持单副本，或在负载均衡层按设备标识固定路由。`TENANT_RUNTIME=cloud` 从 v0.2.26 起也一样：员工能看、能操作主人配对的电脑（桌面和本机应用），这一轮落在别的副本上时，工具会回「没有连到服务器」，而输入框上方按最近一次心跳仍显示在线。不用这项功能的云端部署不受影响。
3. **长连接模式企业 IM（飞书 WS / 钉钉 Stream）**：若在多副本中同时开启 `FEISHU_ENABLED=1`（长连接模式）或 `DINGTALK_ENABLED=1`（Stream 模式），请优先使用飞书 Webhook 模式（通过 Ingress 负载均衡）或仅指定单一专用副本承载出站长连接，避免多副本重复建立平台长连接。
4. **PostgreSQL 连接池余量**：每个服务端副本会额外占用少量专用 `LISTEN` 长连接（安全边界 1 条 + 跨副本协调器 1 条 + 频道事件/工作队列按需），请确保 PostgreSQL `max_connections` 预留充足。
