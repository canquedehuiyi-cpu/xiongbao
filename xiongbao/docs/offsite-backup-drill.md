# 异地备份校验与隔离恢复演练（京东云主站 → 腾讯云异地）

本手册配套 [熊宝数字员工部署手册](deployment-xiongbao.md) 第 6 节（备份、恢复与升级），提供**默认离线**的加密归档、清单校验、过期告警、隔离空库恢复演练与脱敏回执工具：

- 工具：[scripts/ops/offsite-backup.ts](../scripts/ops/offsite-backup.ts)
- 安全策略与脱敏守卫：[scripts/ops/offsite-backup-guards.ts](../scripts/ops/offsite-backup-guards.ts)
- 合成数据自动测试：[scripts/ops/offsite-backup.test.ts](../scripts/ops/offsite-backup.test.ts)
- PostgreSQL 隔离实库演练测试（自动探测 PG 18/17/16/15 及更高主版本）：[scripts/ops/offsite-backup-pg.test.ts](../scripts/ops/offsite-backup-pg.test.ts)

## 安全边界与默认约束

1. **默认完全离线**：内置传输仅支持 `offline-local`（本地目录模拟异地槽位），不连接任何真实主机、云账号或对象存储。数据库连接仅允许回环地址（`127.0.0.1`、`localhost`、`::1`）或本地 Unix socket 目录，拒绝远程主机。
2. **密钥单独保管**：备份主密钥（32 字节 base64 或 hex）必须保存在源码、工作区、浏览器会话、备份输出、异地目录与恢复目录之外，权限必须为 `0600` 或 `0400`，且不能是符号链接。应用运行期的 `KEY_ENCRYPTION_KEY`、`.env.delivery` 与数据库口令文件须另行在密钥管理系统或离线加密介质中保管，**禁止**打包进本工具的异地归档。
3. **禁止打包明文配置或凭据**：打包前与校验解包后均强制扫描并阻断以下内容：
   - 文件名：`.env` / `.env.*`、`delivery.env*`、`pgpassword*`、`.pgpass`、`.netrc`、`coscmd.conf` / `.cos.yaml` / `.cos.yml`、`credentials*.json`、`*.pem` / `*.key` / `*.p12` / `*.pfx` / `*.jks` / `*.kdbx`、`id_rsa*` / `id_ed25519*` 等。
   - 文本内容：`KEY_ENCRYPTION_KEY=`、`BETTER_AUTH_SECRET=`、`DATABASE_URL=postgres://...`、`OPENAI_API_KEY=`、`SecretKey` / `SecretId`、PEM 私钥块、带密码的 PostgreSQL DSN、`AKID...`、`JDC_...`、`sk-...` 等。
   - 槽位白名单：每个备份槽位目录只允许存在 `backup.xbbak`、`manifest.json`、`manifest.sig`，出现任何额外文件（包括明文 `.env`、`database.dump` 或密钥文件）一律拒绝校验与恢复。
4. **不可覆盖现有库与目录**：
   - `drill` 只允许恢复到全新且不存在的隔离演练库，库名必须匹配 `xiongbao_restore_*`、`xb_offsite_drill_*` 或 `xb_drill_*`。
   - 调用 `pg_restore --exit-on-error --single-transaction -d <targetDb>` 前会确认目标库尚无任何用户表；不使用 `--clean`。
   - `--restore-root` 必须不存在或为空目录；传输与备份均先写入 `.partial` 临时目录，校验通过后原子重命名，且拒绝覆盖已提交的槽位。
5. **不开启定时、不合并部署**：本仓库不包含任何 cron、systemd timer 或自动上传/恢复 workflow；所有演练均由人工或 CI 测试按需触发。

## 数据格式与一致性机制

- **加密信封（`xbbak-aes256gcm-v1`）**：基于 HKDF-SHA256 从独立主密钥派生两把域分离密钥（加密子密钥 `encKey` 与清单签名子密钥 `macKey`），并生成不可逆 `keyId` 指纹。内层载荷（`payload-manifest.json`、`database.dump`、`files.tar.gz`）以分块 AES-256-GCM 加密，每块通过 AAD 绑定魔数、头长度、头内容、块序号、终止标记和明文长度；截断、丢块、重排、比特翻转与尾部追加字节都会触发校验失败。
- **清单与签名**：
  - 外层 `manifest.json` 仅保存聚合计数、字节数、SHA-256 树摘要与一致性令牌，不包含用户文件名、邮箱或配置值；`manifest.sig` 对 `manifest.json` 原始字节做 HMAC-SHA256 签名。
  - 内层 `payload-manifest.json` 保存 `workspace/` 与 `profiles/` 每个条目的相对路径、类型、权限模式、大小、SHA-256 及可选 `refs`（库↔文件一致性引用）。
- **一致性与停服要求**：按部署手册第 6 节要求，备份 `/workspace` 与 `/profiles` 必须先停服；工具强制要求显式传入 `--quiesced`，并在拷贝前后两次计算源目录树摘要，发现并发写入立即中止。备份后立即对 `database.dump` 执行 `pg_restore --list`，并对 `files.tar.gz` 执行条目类型、路径穿越（`..`/绝对路径）与越界符号链接检查。
- **恢复后安全卫生**：`drill` 按部署手册第 6 节执行 `revoked.tsv` 补录（如通过独立的 `--revoked-file` 提供，支持按 `users.id` 追溯改邮箱账号）、清空 `sessions`、作废未使用 `signup_invitations`，并对比恢复前后的迁移台账摘要与表权限 ACL 摘要（`rightsSha256`）。
- **脱敏回执**：所有子命令输出 JSON 回执（可选 `--receipt <path>` 以 `0600` 落盘），自动遮蔽密码、密钥、令牌、连接串、邮箱与 IPv4 地址，并固定列出离线未验证项 `unverified`。

## 离线演练命令示例（仅限合成数据）

```bash
cd xiongbao

# 1. 生成独立备份密钥（目录须位于源码、数据、备份与恢复目录之外）
bun scripts/ops/offsite-backup.ts keygen \
  --out /tmp/xb-custody/offsite-backup.key

# 2. 离线打包加密（示例使用本地回环合成库或 Unix socket）
bun scripts/ops/offsite-backup.ts backup \
  --backup-dir /tmp/xb-local-backups \
  --key-file /tmp/xb-custody/offsite-backup.key \
  --workspace-dir /tmp/xb-synth/workspace \
  --profiles-dir /tmp/xb-synth/profiles \
  --quiesced \
  --db-socket-dir /tmp/xb-pg-sock \
  --db-user xiongbao \
  --db-name synthetic_primary \
  --source-site jdcloud-primary-sim \
  --dest-site tencentcloud-offsite-sim

# 3. 离线模拟传输至异地目录（经 .partial 校验后原子提交）
bun scripts/ops/offsite-backup.ts transfer \
  --source /tmp/xb-local-backups/<BACKUP_ID> \
  --offsite-dir /tmp/xb-tencent-offsite-sim \
  --key-file /tmp/xb-custody/offsite-backup.key

# 4. 校验归档、HMAC、AEAD、一致性、TOC 与新鲜度
bun scripts/ops/offsite-backup.ts verify \
  --slot-dir /tmp/xb-tencent-offsite-sim/<BACKUP_ID> \
  --key-file /tmp/xb-custody/offsite-backup.key \
  --warn-age-hours 24 \
  --max-age-hours 36

# 5. 检查异地备份过期告警（含未完成 .partial 残留告警）
bun scripts/ops/offsite-backup.ts check-freshness \
  --offsite-dir /tmp/xb-tencent-offsite-sim \
  --key-file /tmp/xb-custody/offsite-backup.key \
  --warn-age-hours 24 \
  --max-age-hours 36

# 6. 隔离空库恢复演练（成功后默认自动清理演练库与临时文件）
bun scripts/ops/offsite-backup.ts drill \
  --slot-dir /tmp/xb-tencent-offsite-sim/<BACKUP_ID> \
  --key-file /tmp/xb-custody/offsite-backup.key \
  --restore-root /tmp/xb-isolated-restore \
  --target-db xb_offsite_drill_001 \
  --db-socket-dir /tmp/xb-pg-sock \
  --db-user xiongbao \
  --revoked-file /tmp/xb-synth/revoked.tsv
```

## 自动化测试

```bash
cd xiongbao
# 无外部依赖的离线合成测试（使用合成 pg_dump/pg_restore/psql 桩；多步骤/子进程流程已单列 30s/20s 超时）
bun test --config=/dev/null ./scripts/ops/offsite-backup.test.ts

# 真实 PostgreSQL 隔离实库演练（自动按主版本降序探测 /usr/lib/postgresql/<18|17|16|15|...>/bin；无 PG 服务端二进制时自动 skip）
# 设 OFFSITE_BACKUP_REQUIRE_REAL_PG=1 强制执行；自定义路径可通过 OFFSITE_BACKUP_PG_BIN_DIR 指定（含全部 5 个二进制）
OFFSITE_BACKUP_REQUIRE_REAL_PG=1 bun test --config=/dev/null ./scripts/ops/offsite-backup-pg.test.ts
```

超时与探测说明：

- `offsite-backup.test.ts` 中涉及多轮备份/传输/校验/隔离演练的 `full offline lifecycle` 与损坏拒绝测试单列 `30s` 超时；其余含子进程/多步操作测试单列 `20s` 超时，避免受 Bun 默认 `5s` 超时限制。
- `offsite-backup-pg.test.ts` 中的 `findPgBinDir` 会跳过缺件目录，按主版本数值降序优先选用完整安装的 `18` / `17` / `16` / `15`（及更高主版本）；显式设置 `OFFSITE_BACKUP_PG_BIN_DIR` 时仅校验该目录，不静默回退到其他版本。实库演练用例单列 `30s` 超时。

（在已安装依赖的完整环境中可直接运行 `bun test ./scripts/ops/`。）

## 尚未在本工具内验证项（上线前须另行授权验收）

- 京东云主站真实主机停服备份、`docker exec ... pg_dump` 与真实数据卷权限（含 `pwuser` / 每员工独立 UID/GID 还原）。
- 腾讯云 COS / 异地主机真实网络传输、最小权限 IAM/STS、对象锁/版本控制与生命周期策略。
- 真实生产库规模下的备份窗口、跨地域传输耗时、RPO 与 RTO。
- 线上 `KEY_ENCRYPTION_KEY` 与 `.env.delivery` 独立备份及恢复后模型凭据解密可用性。
- 定时调度、告警推送渠道（如飞书/邮件/Webhook）与故障值班响应流程（本次按要求未启用任何定时任务）。
