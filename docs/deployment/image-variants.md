# 单容器镜像规格与零运维联网搜索指南（路线图 T-18）

> 面向需要快速拉起单容器部署（外部托管 PostgreSQL）或精简镜像体积的团队，提供 `XIONGBAO_IMAGE_FLAVOR` 镜像规格开关与无需自建 SearXNG 的轻量级 HTTP 搜索提供方接入说明。

---

## 1. 镜像规格对比（`full` vs `standard`）

根 `xiongbao/Dockerfile` 在同一个最终 `runtime` 阶段中支持构建参数 `XIONGBAO_IMAGE_FLAVOR`（默认 `full`，100% 兼容既有单镜像与 `EMBEDDED_POSTGRES=on` 体验）：

| 维度 | `full`（默认） | `standard`（精简版） |
| --- | --- | --- |
| 适用场景 | 一键体验 / 本地或离线单容器（内置数据库 + Office 转 PDF） | 生产环境 / 云原生部署（外接托管 PostgreSQL，显著降低拉取与冷启动时间） |
| 内置 PostgreSQL 16 + pgvector（约 380 MB） | ✅ 包含（支持 `EMBEDDED_POSTGRES=on`） | ❌ 省略（必须提供外部 `DATABASE_URL`；若误设 `EMBEDDED_POSTGRES=on`，启动阶段立即报错提示） |
| LibreOffice 无界面套件（`writer/calc/impress-nogui`，约 1.2 GB） | ✅ 包含（支持 `soffice --headless --convert-to pdf`） | ❌ 省略 |
| 中文字体 | Noto CJK + 文泉驿微米黑（约 305 MB） | 文泉驿微米黑（`fonts-wqy-microhei`，约 5 MB，保留中文 PDF / 浏览器正常渲染） |
| Python 文档工具链（`docx/xlsx/pptx/weasyprint/reportlab/markitdown`）+ `pandoc` | ✅ 完整包含（构建期 `selfcheck.py --require-pandoc --require-soffice`） | ✅ 完整包含（构建期 `selfcheck.py --require-pandoc`） |
| Chromium + Playwright + `git` / `jq` / `python3` / `ripgrep` | ✅ 完整包含 | ✅ 完整包含 |
| 系统手册与文档缓存（`/usr/share/doc`、`/usr/share/man`、`/usr/share/info`） | 保留默认 | 构建阶段清理 |
| 预计体积缩减 | 基线 | 较 `full` 缩减约 **1.8–2.0 GB**（未压缩层体积） |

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

## 2. 一分钟单容器联网搜索（免部署 SearXNG）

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

### 单容器快速启动示例（`standard` 镜像 + 外部 PostgreSQL + 博查搜索）

```bash
docker run -d --name xiongbao \
  -p 127.0.0.1:3772:3001 \
  -e DATABASE_URL="postgres://xiongbao_app:<password>@<pg-host>:5432/xiongbao" \
  -e KEY_ENCRYPTION_KEY="$(openssl rand -base64 32)" \
  -e XIONGBAO_PUBLIC_URL="https://xiongbao.example.com" \
  -e XIONGBAO_SEARCH_PROVIDER="bocha" \
  -e XIONGBAO_SEARCH_API_KEY="<your-bocha-api-key>" \
  xiongbao:standard
```

### 安全与限流保障

1. **凭据仅走请求头**：API Key 仅通过 `Authorization` 或 `X-Subscription-Token` 请求头传递，不拼接到 URL 查询参数。
2. **禁止跨站重定向转发凭据**：所有携带 API Key 的搜索请求固定设置 `redirect: "manual"`，遇到 3xx 跳转直接拒绝并给出中文提示。
3. **不泄漏密钥**：超时、限流（429）、鉴权失败（401/403）及上游异常一律返回脱敏中文提示，绝不回显 `XIONGBAO_SEARCH_API_KEY` 或上游原始响应体。
4. **全局平滑限速**：与 SearXNG 共享全实例 `searchPacer`（每次搜索间隔不少于 500ms）与 15 秒超时控制。
