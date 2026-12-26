# 单容器镜像规格与零运维联网搜索指南（路线图 T-18）

> 面向需要单容器部署（外部托管 PostgreSQL）或精简镜像体积的团队，提供 `XIONGBAO_IMAGE_FLAVOR` 镜像规格开关与无需自建 SearXNG 的轻量级 HTTP 搜索提供方接入说明。
>
> **当前正式发布只提供 full 镜像，standard 需自行构建。** `.github/workflows/release.yml` 不传 `XIONGBAO_IMAGE_FLAVOR`，
> 发布页与 `container-images.json` 里只有 full；没有可直接拉取的 standard 标签，本期也不对 standard 作可用承诺。
> 每次改动由 `.github/workflows/image-variants.yml` 真的构建 standard，按第 2 节的四段命令原样迁移、启动、注册并跑 grant-admin，
> 第 2 节的命令改了而跑不通时 CI 会红。

---

## 1. 镜像规格对比（`full` vs `standard`）

根 `xiongbao/Dockerfile` 在同一个最终 `runtime` 阶段中支持构建参数 `XIONGBAO_IMAGE_FLAVOR`（默认 `full`，100% 兼容既有单镜像与 `EMBEDDED_POSTGRES=on` 体验）：

| 维度 | `full`（默认） | `standard`（精简版） |
| --- | --- | --- |
| 适用场景 | 一键体验 / 本地或离线单容器（内置数据库 + Office 转 PDF） | 外接托管 PostgreSQL 的单容器部署 |
| 内置 PostgreSQL 16 + pgvector | ✅ 包含（支持 `EMBEDDED_POSTGRES=on`） | ❌ 省略（必须外接数据库并自己迁移，见第 2 节；若误设 `EMBEDDED_POSTGRES=on`，启动阶段立即报错提示） |
| LibreOffice 无界面套件（`writer/calc/impress-nogui`） | ✅ 包含（支持 `soffice --headless --convert-to pdf`） | ❌ 省略（需要 `soffice` 的转换不可用） |
| 中文字体 | Noto CJK + 文泉驿微米黑 | 文泉驿微米黑（`fonts-wqy-microhei`，保留中文 PDF / 浏览器正常渲染） |
| Python 文档工具链（`docx/xlsx/pptx/weasyprint/reportlab/markitdown`）+ `pandoc` | ✅ 完整包含（构建期 `selfcheck.py --require-pandoc --require-soffice`） | ✅ 完整包含（构建期 `selfcheck.py --require-pandoc`） |
| Chromium + Playwright + `git` / `jq` / `python3` / `ripgrep` | ✅ 完整包含 | ✅ 完整包含 |
| 系统手册与文档缓存（`/usr/share/doc`、`/usr/share/man`、`/usr/share/info`） | 保留默认 | 构建阶段清理 |
| 未压缩层合计（实测） | 3,766,200,832 B（约 3.77 GB） | 3,025,744,384 B（约 3.03 GB），比 full 小 740,456,448 B（约 0.74 GB，19.7%） |
| 压缩后（实测） | 1,202 MB | 901 MB，比 full 小约 301 MB（约 25%） |

体积口径：2026-12-12 交付审计的镜像复验作业（Actions 运行 48923159301，检出 de26ff7；`Dockerfile` 在 de26ff7 与 71cb4a5 之间未变），
同一次构建的两个规格，分别取各层未压缩字节之和与压缩后大小。早先文档里按组件估算相加得出的缩减幅度（约 1.8 至 2.0 GB）
与实测不符，已作废。

### 构建命令

在 `xiongbao/` 目录下执行：

```bash
# 1. 构建默认完整镜像（含内嵌 PostgreSQL 与 LibreOffice）
docker build -f Dockerfile -t xiongbao:full .

# 2. 构建精简 standard 镜像（外接 PostgreSQL 场景推荐）
docker build -f Dockerfile \
  --build-arg XIONGBAO_IMAGE_FLAVOR=standard \
  -t xiongbao:standard .
```

> 若传入 `full` / `standard` 之外的 `XIONGBAO_IMAGE_FLAVOR`，构建将直接报错退出（fail fast），避免误打出不明确规格的镜像。

---

## 2. standard 单容器启动（外接 PostgreSQL）

standard 没有内置数据库，`EMBEDDED_POSTGRES` 默认就是 `off`（`Dockerfile` 的 `ENV EMBEDDED_POSTGRES=off`），所以容器**不会**替你迁移，
也不会生成运行期连接串（`docker/s6/scripts/migrate.sh` 在 `EMBEDDED_POSTGRES` 不是 `on` 时直接退出）。下面四步按顺序做，
做法与[部署手册第 4 节](../../xiongbao/docs/deployment-xiongbao.md)的外接库一致，只是镜像换成自己构建的 `xiongbao:standard`。

### 2.1 准备数据库并迁移

准备一个空库（推荐 pgvector/pg17，示例库名 `xiongbao`）和一个迁移 owner：它要能建角色，迁移会建出 `xiongbao_app`（应用）与
`xiongbao_role_writer`（唯一能写身份角色的登录）。始终用同一个 owner 迁移。新建只给迁移用的私密文件 `.env.migration`，
里面一行 `DATABASE_URL=postgres://<owner>:<URL编码的owner口令>@<pg-host>:5432/xiongbao`，不要把它交给 API 容器。

<!-- t18:standard-migrate:begin -->
```bash
docker run --rm --env-file .env.migration --entrypoint /bin/sh \
  xiongbao:standard \
  -c 'cd /app/server && exec /usr/local/bin/bun scripts/migrate.ts'
```
<!-- t18:standard-migrate:end -->

### 2.2 给两个运行角色设口令

迁移建出的 `xiongbao_app` 带公开的开发口令，镜像里 `NODE_ENV=production`，用它启动会被拒绝。用 owner 在安全的 SQL 会话里执行，
两个口令各自随机生成：

<!-- t18:standard-roles:begin -->
```sql
ALTER ROLE xiongbao_app WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '<app随机口令>';
ALTER ROLE xiongbao_role_writer WITH LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS PASSWORD '<role_writer随机口令>';
SELECT rolname, rolsuper, rolbypassrls FROM pg_roles
  WHERE rolname IN ('xiongbao_app', 'xiongbao_role_writer') ORDER BY rolname;
-- 期望 xiongbao_app | f | f 与 xiongbao_role_writer | f | f
```
<!-- t18:standard-roles:end -->

**API 运行期必须用这两个非超级用户、无 BYPASSRLS 的角色，owner 串只用于迁移。** 镜像默认 `XIONGBAO_RLS_ENFORCE=refuse`，
`DATABASE_URL` 写成 owner 时容器拒绝启动，不要关掉它绕过。迁移完成后删除 `.env.migration`。

### 2.3 写运行期配置

密钥只生成这一次并长期保存：`KEY_ENCRYPTION_KEY` 换了，库里加密的凭据就再也读不出来；`BETTER_AUTH_SECRET` 换了，所有人要重新登录。
所以写进文件，不要写在 `docker run -e` 里每次重新生成。把示例域名、邮箱、口令与搜索密钥换成自己的，口令按 URL 规则编码：

<!-- t18:standard-env:begin -->
```bash
cat > .env.standard <<ENV
DATABASE_URL=postgres://xiongbao_app:<app随机口令>@<pg-host>:5432/xiongbao
ROLE_WRITER_DATABASE_URL=postgres://xiongbao_role_writer:<role_writer随机口令>@<pg-host>:5432/xiongbao
KEY_ENCRYPTION_KEY=$(openssl rand -base64 32)
XIONGBAO_SINGLE_USER=false
XIONGBAO_PUBLIC_URL=https://xiongbao.example.com
BETTER_AUTH_URL=https://xiongbao.example.com
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
INITIAL_ADMIN_EMAILS=admin@example.com
TRUSTED_ORIGINS=https://xiongbao.example.com
XIONGBAO_SEARCH_PROVIDER=bocha
XIONGBAO_SEARCH_API_KEY=<your-bocha-api-key>
ENV
chmod 600 .env.standard
```
<!-- t18:standard-env:end -->

每一项都对应一条启动检查：

- `DATABASE_URL`、`KEY_ENCRYPTION_KEY`：缺了 `loadConfig` 拒绝启动（`server/src/config.ts`）。
- `ROLE_WRITER_DATABASE_URL`：缺了 API 拒绝启动（`ROLE_WRITER_DATABASE_URL is required`，`server/src/index.ts`）。
- 登录：没有任何身份提供方、也没设 `XIONGBAO_SINGLE_USER=true` 时拒绝启动（`No identity provider is configured`）。
  `BETTER_AUTH_SECRET`（至少 32 字符）加 `BETTER_AUTH_URL` 即开启邮箱密码登录，开启登录必须有 `INITIAL_ADMIN_EMAILS`；
  OAuth 按[配置参考](../../xiongbao/docs/configuration.md)追加。
- `XIONGBAO_SINGLE_USER=true`（无登录，所有人都是管理员）**不能**和公网可达的 `XIONGBAO_PUBLIC_URL` / `TRUSTED_ORIGINS` 同时出现，
  会被拒绝启动；只在本机试用时才用它，并去掉上面的公网地址与 `BETTER_AUTH_*`。
- 只用邮箱密码登录时，名单里的地址注册后不会自动成为管理员（密码注册的地址没人验证过，见
  [部署手册第 3 节](../../xiongbao/docs/deployment-xiongbao.md)）。启动后在容器里执行一次
  （镜像在 `/app/server/scripts/grant-admin.ts` 留了一行转发，实际代码打包在 `server/dist/grant-admin.js`）：

  ```bash
  docker exec xiongbao sh -c 'export DATABASE_URL="$(cat /run/s6/container_environment/DATABASE_URL)" ROLE_WRITER_DATABASE_URL="$(cat /run/s6/container_environment/ROLE_WRITER_DATABASE_URL)"; cd /app/server && bun scripts/grant-admin.ts admin@example.com'
  ```

  这个邮箱还没有账号时，输出一行 `{"type":"admin-invited",...,"link":"…"}`：打开 `link` 注册，注册好就是管理员。
  链接 1 天内有效，只能用一次，谁拿到谁就能成为管理员，只发给本人；丢了就再执行一次，旧链接随之作废。
  已经有账号时输出 `{"type":"admin-granted",...}`，那个账号直接成为管理员。两种情况都写一条审计记录。
- 公开注册默认关闭（`SIGNUP_MODE=invite`）：其他人由管理员在「团队管理 › 成员」里邀请，见
  [配置参考](../../xiongbao/docs/configuration.md)。

### 2.4 启动并等健康检查

<!-- t18:standard-run:begin -->
```bash
docker run -d --name xiongbao --env-file .env.standard \
  -p 127.0.0.1:3772:3001 \
  -v xiongbao-workspace:/workspace \
  -v xiongbao-profiles:/profiles \
  xiongbao:standard
deadline=$((SECONDS+60))
until curl --fail --silent --max-time 2 http://127.0.0.1:3772/health; do
  if [ "$SECONDS" -ge "$deadline" ]; then docker logs xiongbao; exit 1; fi
  sleep 1
done
echo
```
<!-- t18:standard-run:end -->

反向代理把 `https://xiongbao.example.com` 转发到本机 3772（保留同一 origin 的 API 与 SPA，支持 SSE 长连接）。
日志出现 `rls-not-enforced` 或 `uses the public default database password` 时，回到 2.2 检查角色与口令。

> 以上配置按代码里的启动检查逐项核对过（`xiongbao/server/tests/web-search-providers.test.ts` 用镜像的 ENV、`docker/defaults.env`
> 与这里的 `.env.standard` 跑真实的 `loadConfig`），但还没有在干净主机上实际跑过 standard 镜像；健康、首次登录、模型与文档任务需要另行验收。

---

## 3. 一分钟单容器联网搜索（免部署 SearXNG）

除 Compose 默认自带的免费自建 `searxng` 外，`web_search` 现已内置三个零运维外部 HTTP 搜索提供方：

| `XIONGBAO_SEARCH_PROVIDER` | 提供方 | 默认端点 | 鉴权方式 | 典型场景 |
| --- | --- | --- | --- | --- |
| `searxng`（默认 / 留空） | 自建 SearXNG | 由 `XIONGBAO_SEARCH_URL` 指定 | 无 | Docker Compose 免费自建 |
| `bocha` | 博查 Web Search API | `https://api.bochaai.com/v1/web-search` | `Authorization: Bearer <key>` | **中国大陆直连**单容器部署 |
| `tavily` | Tavily Search API | `https://api.tavily.com/search` | `Authorization: Bearer <key>` | 面向 AI 检索的海外/跨境部署 |
| `brave` | Brave Web Search API | `https://api.search.brave.com/res/v1/web/search` | `X-Subscription-Token: <key>` | 通用网页检索 |

### 环境变量说明

- `XIONGBAO_SEARCH_PROVIDER`：`searxng`（默认）、`bocha`、`tavily` 或 `brave`。
- `XIONGBAO_SEARCH_API_KEY`：选择 `bocha` / `tavily` / `brave` 时必填。
- `XIONGBAO_SEARCH_API_URL`：可选，用于将外部搜索 API 指向企业内网代理或网关；与 `XIONGBAO_SEARCH_URL`（仅供 SearXNG 使用）完全解耦，避免在 Compose 模板中误把外部搜索密钥发往默认的 `http://searxng:8080`。

### 在 standard 单容器里启用博查搜索

把 `XIONGBAO_SEARCH_PROVIDER` 与 `XIONGBAO_SEARCH_API_KEY` 写进第 2 节的 `.env.standard`（示例里已带），按第 2 节启动即可。

### 安全与限流保障

1. **凭据仅走请求头**：API Key 仅通过 `Authorization` 或 `X-Subscription-Token` 请求头传递，不拼接到 URL 查询参数。
2. **禁止跨站重定向转发凭据**：所有携带 API Key 的搜索请求固定设置 `redirect: "manual"`，遇到 3xx 跳转直接拒绝并给出中文提示。
3. **不泄漏密钥**：超时、限流（429）、鉴权失败（401/403）及上游异常一律返回脱敏中文提示，绝不回显 `XIONGBAO_SEARCH_API_KEY` 或上游原始响应体。
4. **全局平滑限速**：与 SearXNG 共享全实例 `searchPacer`（每次搜索间隔不少于 500ms）与 15 秒超时控制。
