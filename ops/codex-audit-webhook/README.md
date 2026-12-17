# 熊宝 GitHub 推送审计

仓库级 Webhook 订阅 push 和 workflow_run。收到已签名的分支推送后，Worker 将每个提交送进持久队列，GitHub Actions 在独立的控制分支上运行 GPT‑6.2 Astra MAX。交付 CI 完成后，同一 SHA 会复核。GitHub Checks 显示通过或不通过，并链接此次云端运行。

审计以提交的第一父提交为基线。模型读取 Git 对象和实际差异。代码项通过还需该 SHA 的交付 CI 成功。证据不齐、模型未运行或差异超出单次容量会显示不通过，并写明原因。Webhook 递送及 GitHub 的全局事件上限仍需补查，GitHub 没有生成的事件无法由接收器恢复。

## 启用

1. 先让 .github/workflows/codex-push-audit.yml 出现在仓库默认分支，并从已验证的版本创建 codex/audit-control。锁定该分支，更新审计代码时先复核。GitHub 中的 codex-audit Environment 只允许这个控制分支部署。
2. 在 codex-audit 中添加可调用 GPT‑6.2 Astra 的环境 Secret OPENAI_API_KEY，或按 OpenAI 的 GitHub OIDC 指南为该环境配置信任主体，在环境 Variables 填写 OPENAI_IDENTITY_PROVIDER_ID 和 OPENAI_SERVICE_ACCOUNT_ID。验证模型调用后再启用生产推送。
3. 用 Cloudflare Workers Builds 部署这个目录，Root directory 为 ops/codex-audit-webhook，GitHub 仓库的生产分支为 main。给 Worker 设置 GITHUB_WEBHOOK_SECRET 和 GH_AUDIT_DISPATCH_TOKEN。后者使用限于这个仓库的 GitHub 凭据，权限为 Actions 读写及 Contents 只读。Webhook 签名密钥独立生成并保存在 Cloudflare 与 GitHub。GitHub 凭据轮换后更新 Worker Secret。
4. 在仓库 Webhooks 创建 application/json 订阅，地址为已部署 Worker 的 HTTPS /github/push，签名使用同一密钥，保留 TLS 校验，选择 Pushes 和 Workflow runs。先看到 ping 成功，再在非主分支做一次包含多个提交的实际推送，逐个核对投递、云端模型及提交 Checks。标签、分支删除和其他仓库的事件不会触发代码审计。

停用订阅可以立即停止新事件入队。关闭前先查看未完成的 GitHub Actions 和接收器重试日志。GitHub 推送事件和授权配置以平台记录为准。

- [GitHub Webhook 事件](https://docs.github.com/en/webhooks/webhook-events-and-payloads#push)
- [Codex GitHub Action](https://learn.chatgpt.com/docs/github-action)
- [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/)
