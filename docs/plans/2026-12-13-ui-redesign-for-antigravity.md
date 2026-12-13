# 熊宝数字员工 UI 改版方案（交给 Antigravity 执行）

日期：2026-12-13 · 依据：用户在桌面客户端（设备端「工作台」窗口，device-v0.2.22-rc.3）里的反馈截图

> 给执行者（Antigravity）：这是一份改版说明，按「范围 → 设计规范 → 逐页改动 → 验收」顺序执行。
> 只改 `xiongbao/app` 前端；不改服务端接口、数据库、路由路径和文案含义。每完成一节提交一次，开 PR 到 `main`。

## 1. 背景与目标

用户的原话：「整个 UI 太简单了，不是之前的风格，要大厂高级的风格；登录界面左边也得换成小熊 IP 的动画；每个员工的动画形象没了。」

目标：在**默认外观 `xiongbao`**（`app/src/skins/xiongbao/`）上做一次视觉升级，让它看起来像成熟商业产品（参考：飞书、钉钉新版、Notion、Linear 的质感），同时把「宝小熊」IP 和员工动态形象放到更显眼的位置。

不做：

- 不新增外观（skin），不改 `classic / openduet / opendots / openmuse` 四个外观。
- 不改信息架构：左侧图标栏「消息 / 通讯录 / 工作台 / 我」、二级菜单、各页面的功能和入口都保持不变。
- 不改任何接口、数据结构、权限逻辑和 i18n 键名。

另有一项不在网页前端里：Windows 安装向导（第 4.7 节），改的是 `xiongbao/desktop-device/src-tauri/` 的打包配置。

## 2. 先排除的两个「不是 bug」的原因（执行前先确认）

1. **外观选择存在账号里。** 用户从旧服务器换到了新服务器 `work.xiong-agent.com`，新账号的外观是默认值。先在「我 → 设置 → 外观」看一下，以前用的是不是别的外观（例如 OpenMuse）。如果用户其实想要的是以前那个外观，只需切回去，本方案的第 4、5 节可以缩小范围。
2. **员工头像存在服务器数据库里。** 自选头像和动态头像（`portraits`、`portrait_media` 表）是按服务器保存的，换了服务器就没有了，需要在员工详情页「更换头像」重新选。另外按现有设计，**动态头像只在员工详情页按状态播放，列表里一律是静态封面**（`app/src/components/agents/abstract-avatar.tsx`、`app/src/components/portraits/use-portrait.ts`）。第 5.4 节会改成列表里也能动。

## 3. 设计规范（Design tokens）

所有颜色、圆角、阴影都写成 CSS 变量，放在 `app/src/skins/xiongbao/skin.css`（已有 `--wb-*` 一套变量，在它的基础上改，不要另起一套）。亮色和暗色两套都要给。

### 3.1 颜色

| 用途 | 亮色 | 暗色 | 说明 |
| --- | --- | --- | --- |
| 页面底色 | `#F7F6F3` | `#0F0E12` | 略暖的灰白，比现在的米黄更干净 |
| 卡片 | `#FFFFFF` | `#17161C` | |
| 二级底（侧栏、输入框） | `#F1EFEA` | `#1D1C23` | |
| 主文字 | `#16151A` | `#F4F2EE` | |
| 次文字 | `#6B6760` | `#A29D94` | |
| 分割线 | `rgba(22,21,26,0.08)` | `rgba(255,255,255,0.08)` | 一律 1px |
| 品牌红（来自小熊脸谱） | `#D63329` | `#F0473D` | 只用于主按钮、未读角标、关键强调 |
| 品牌金 | `#A67218` | `#E2B456` | 用于选中态、IP 相关装饰、徽章描边 |
| 成功 / 警告 / 错误 | `#15803D` / `#B45309` / `#DC2626` | `#2DD488` / `#F5A524` / `#F87171` | |

规则：一屏里品牌红最多出现在 2～3 处；大面积只用中性色，靠留白和层次显得高级，而不是靠颜色。

### 3.2 字体与字号

- 字体：`Inter, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif`（Inter 已通过 `@fontsource-variable/inter` 引入）。数字统一用 `font-variant-numeric: tabular-nums`。
- 字号阶梯（px）：12 / 13 / 14（正文）/ 16 / 20 / 28（页面大标题）/ 36（数据大数字）。
- 字重：正文 400，小标题 500，标题 600；不用 700 以上。
- 标题字距 `-0.02em`，正文 0。

### 3.3 间距、圆角、阴影

- 间距只用 4 的倍数：4 / 8 / 12 / 16 / 24 / 32 / 48。
- 圆角：按钮和输入框 10px，卡片 16px，大面板 20px，头像圆形。
- 阴影两档：
  - `--wb-shadow-1: 0 1px 2px rgba(16,15,20,.04), 0 4px 12px -6px rgba(16,15,20,.08)`（普通卡片）
  - `--wb-shadow-2: 0 2px 4px rgba(16,15,20,.04), 0 16px 40px -16px rgba(16,15,20,.18)`（悬浮、弹窗、hero）
- 卡片默认只有 1px 分割线 + `--wb-shadow-1`；悬停时升到 `--wb-shadow-2` 并上移 1px，过渡 160ms。

### 3.4 动效

- 统一缓动 `cubic-bezier(.2,.8,.2,1)`，时长 120ms（悬停）/ 200ms（展开）/ 320ms（页面进入）。
- 页面进入：内容区淡入 + 上移 6px，列表项依次延迟 20ms（最多 8 项）。
- 所有动效遵守 `prefers-reduced-motion: reduce`，此时只保留透明度变化。

## 4. 逐页改动

### 4.1 登录页（`app/src/routes/sign.tsx`）

现状：左侧 IP 面板只在 `lg`（≥1024px）以上显示，桌面客户端窗口在用户的缩放屏上不到 1024 逻辑像素，所以用户根本看不到左侧；而且左侧是静态图片（`IP_HERO_IMAGES`）。

改为：

1. 左侧面板断点从 `lg:` 改为 `md:`（≥768px 就显示），宽度 `md:w-[44%]`。
2. 小熊主视觉换成**循环视频**：用 `app/src/assets/brand/bao-xiaoxiong/videos/` 里已有的待机动画（例如 `happy-idle.mp4`），`autoPlay muted loop playsInline`，原来的 hero 图作为 `poster`。尺寸放大到约 280×360，居中，下方保留形象切换胶囊按钮；切换时换成对应表情的 idle 视频（没有视频的形象继续用图片 + CSS 轻微浮动）。
3. 背景：底色用二级底，加一层从品牌金到透明的大半径径向渐变（透明度 ≤ 0.12），再叠现有的祥云纹（`CloudFiligree`）。
4. 右侧表单：卡片宽 400px，标题 28px/600，输入框高 44px，主按钮用品牌红、高 44px、圆角 10px，悬停加深 6%。
5. `prefers-reduced-motion` 时视频不播放，只显示 poster。

### 4.2 左侧图标栏（`app/src/skins/xiongbao/rail.tsx`）

- 宽度 72px，图标 22px、线宽 1.75；选中项：图标和文字变品牌金，背后 40×40 圆角 12px 的金色淡底，左侧 3px 金色竖条。
- 未读角标：品牌红，最小 18px 圆形，数字 11px/600。
- 底部「我」用用户头像（圆形 36px，1px 金色描边）。

### 4.3 二级菜单栏（`list-column.tsx`、`list-head.tsx`）

- 宽 260px，背景用二级底；分组标题 12px、次文字色、字距 0.04em。
- 菜单项高 36px、圆角 10px；悬停用卡片底色，选中用卡片底色 + `--wb-shadow-1`，文字 500。

### 4.4 工作台首页（`workbench-home.tsx`）

截图里的问题：hero 卡片只是白底加一张图，6 个统计卡大小一样、没有重点，应用宫格过多过平。

改为：

1. **Hero**：高约 180px，左侧问候语（28px/600）+ 一句今日摘要（14px 次文字），右侧放小熊**循环视频**（同 4.1，按时间段换表情：早上 happy、下午 cool、晚上 sweet），背景为卡片色 + 右侧品牌金径向渐变。
2. **统计卡**：从 6 个等宽改为「2 大 + 4 小」：「等你处理」和「可验收」做成大卡（数字 36px，下方一行说明和「去处理 →」链接），其余 4 个小卡一行排开。数字为 0 时用次文字色，大于 0 时用主文字色；「等你处理」大于 0 时左侧加 3px 品牌红竖条。
3. **在岗员工**：新增一行横向员工条，显示每位在岗员工的动态头像（见 5.4）、名字和当前状态（工作中 / 待机 / 等待），点击进员工详情。
4. **今日动态**：做成时间线（左侧 2px 竖线 + 圆点），空状态放一张小熊插画（用 `bao-presets` 里的图）和一句引导。
5. **应用宫格**：每行 4 个，图标放在 40px 圆角 12px 的浅色底上，图标颜色统一用品牌金或中性色（不要每个一种颜色）。

### 4.5 消息列表与对话（`message-list.tsx`、`delivery-chat.tsx`）

- 会话行高 64px：左侧 40px 头像（员工用动态头像，静止时显示封面），名字 14px/500，预览 13px 次文字单行省略，右上角时间 12px。
- 对话气泡：本人消息用品牌红的 6% 透明底、无描边；员工消息用卡片底 + 1px 分割线。圆角 16px，发送方一侧角为 6px。
- 输入框：浮在底部的卡片，`--wb-shadow-2`，圆角 16px，高度自适应。

### 4.6 通讯录与员工卡片（`contacts.tsx`、`employee-card.tsx`）

- 员工卡片改为竖版：上半部分 160px 高展示员工动态头像（大尺寸、居中、浅色渐变背景），下半部分名字、部门、状态徽章和「对话」主按钮。
- 网格每行 3～4 张，悬停时卡片上移 2px 并播放动态头像的 `working` 动画。

### 4.7 Windows 安装向导（设备端安装包 `*-setup.exe`）

现状：Tauri 默认的 NSIS 安装向导，没有任何品牌元素，界面语言也不一定是中文（配置在 `xiongbao/desktop-device/src-tauri/tauri.conf.json` 的 `bundle`，目前没有 `windows.nsis` 段）。

改为（只用 Tauri 2 自带的 NSIS 配置项，不写自定义 NSIS 脚本）：

1. 在 `tauri.conf.json` 的 `bundle.windows.nsis` 加：
   - `"languages": ["SimpChinese"]`、`"displayLanguageSelector": false`：全程简体中文。
   - `"installerIcon": "icons/icon.ico"`：安装包图标用小熊 logo。
   - `"headerImage": "installer/header.bmp"`：每一步顶部的横幅，**150×57 像素、24 位 BMP**，左侧金色 logo，右侧留白，底色用设计规范里的页面底色。
   - `"sidebarImage": "installer/sidebar.bmp"`：欢迎页和完成页左侧的竖图，**164×314 像素、24 位 BMP**，用宝小熊形象（从 `app/src/assets/brand/ip/hero-*.webp` 里选一套裁出来），配品牌金到透明的渐变和祥云纹。
   - `"installMode": "currentUser"`：不需要管理员权限，少一个 UAC 弹窗（先确认现在的安装方式和自动更新是否依赖 `perMachine`；如果依赖，保留原值并在 PR 里说明）。
2. 新建目录 `xiongbao/desktop-device/src-tauri/installer/`，放上面两张 BMP，再放一张同尺寸的 PNG 源图方便以后修改。
3. 欢迎页和完成页的文字（NSIS 语言文件里的默认句子）保持中文默认，不要另写；完成页勾选「运行 熊宝数字员工」默认开启。
4. macOS 的 `dmg`（以后做 macOS 时）：在 `tauri.macos.conf.json` 加 `bundle.macOS.dmg.background`（660×400 PNG，小熊 + 「拖到应用程序」箭头），本次只留说明，不必实现。
5. 验证：Windows CI 任务「device app unsigned NSIS installer (windows-latest)」能构建通过；PR 里附安装向导欢迎页、安装中、完成页三张截图（可在 Windows 虚拟机里截）。

## 5. 员工动态形象

### 5.1 现状

- 用户给员工用的是**自己上传的视频头像**（用 Muse 制作的 MP4/WebM，≤2 MB、≤6 秒），存在服务器数据库的 `portrait_media` 表里。上传的视频优先于自带动画（`usePortraitVideo` 先取 `videoUrl`），下面的播放策略对上传视频和自带动画一视同仁。
- 5 个表情各有 7 种状态的视频（`app/src/components/portraits/preset-animations.ts`）；45 个角色形象只有 CSS 动画。
- `Face` 组件只在传了 `motion` 时播放视频，列表组件都没传，所以列表里全是静态图。

### 5.2 改法

1. 新增头像播放策略 `motionPolicy: "always" | "hover" | "never"`，默认 `never`（保持现有行为），以下位置改为：
   - 员工详情页、工作台 hero 下的在岗员工条：`always`，按员工状态选 `idle` / `working` / `waiting_for_subagents`。
   - 消息列表、通讯录卡片：`hover`，鼠标悬停时播放 `idle`（卡片播放 `working`），离开后回到封面。
2. 性能：同一屏同时播放的视频不超过 8 个；用 `IntersectionObserver`，不在视口里的暂停；尺寸 ≤ 32px 的头像永远静态。
3. 继续遵守 `prefers-reduced-motion`。

## 6. 实施顺序与提交

1. 设计变量（第 3 节）：`skin.css`，一个 PR。
2. 登录页（4.1）。
3. 图标栏、二级菜单（4.2、4.3）。
4. 工作台首页（4.4）+ 动态头像策略（第 5 节）。
5. 消息、对话、通讯录（4.5、4.6）。
6. Windows 安装向导（4.7），单独一个 PR，因为它只影响设备端安装包。

每个 PR 描述里放改动前后的截图（1440×900 和 1024×700 两个尺寸，亮色和暗色各一张）。

## 7. 验收标准

- 1024×700 窗口下登录页能看到左侧小熊动画；768px 以下只显示表单。
- 工作台首页在 1280×800 内首屏能看到 hero、6 个统计和在岗员工条。
- 员工详情页和在岗员工条的头像在动；列表里悬停时动；系统开启「减少动态效果」时都不动。
- 亮色、暗色都没有对比度不足的文字（正文对比度 ≥ 4.5:1）。
- 以下命令全部通过（在 `xiongbao/` 目录下）：
  - `bun run typecheck`
  - `bun run lint`
  - `bun run format:check`
  - `bun test app/`
  - `bun run i18n:scan` 和 `bun run i18n:coverage`
- 不改任何 `server/` 下的文件。

## 8. 素材清单

| 素材 | 位置 |
| --- | --- |
| 宝小熊 5 个表情的 7 种状态视频 | `app/src/assets/brand/bao-xiaoxiong/videos/` |
| 登录页 hero 图（5 套服装） | `app/src/assets/brand/ip/hero-*.webp` |
| 45 个角色形象 | `app/src/assets/brand/bao-presets/` |
| Logo | `app/src/assets/brand/xiongbao-logo-*.png`、`app/src/assets/brand/ip/logo-gold.webp` |

如果需要新素材（例如登录页专用的大尺寸小熊动画、空状态插画），先列出清单交给用户，不要自己生成或从网上找图。
