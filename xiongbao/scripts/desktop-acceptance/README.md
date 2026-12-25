# 桌面操作本机验收

在一台 Windows 电脑上，用装好的设备端测 8 项桌面验收里由设备端负责的部分。不连真正的服务器，不用模型，截图不离开这台电脑。

脚本在本机开一个替身服务器（只监听 `127.0.0.1`），让设备端连上来，再打开一个测试窗口，让设备端在里面打字、点击、滚动、画线。每一步有没有做成，由测试窗口自己报告，不只听设备端的说法。

## 会动到什么

- 只操作自己打开的测试窗口。里面的「发送」只计数，什么都不发。
- 设备端一次只连一个服务器，所以要先把现在的配对挪开，测完改回来。这段时间真正的服务器会显示这台电脑不在线。
- 不要点「更换服务器」，它会清掉现在的配对。

## 步骤

需要 [Bun](https://bun.sh)，不用装依赖。以下命令在 PowerShell 里执行。

**1. 挪开现在的配对。** 先右键托盘里的熊宝图标，点「退出」，再执行：

```powershell
Rename-Item "$env:APPDATA\com.xiongbao.device" com.xiongbao.device.prod
```

提示文件被占用，说明设备端还没退出。

**2. 启动脚本。** 在仓库的 `xiongbao` 目录里：

```powershell
bun scripts/desktop-acceptance/run.ts
```

**3. 配对到本机。** 打开设备端，服务器填 `http://127.0.0.1:4780`，配对码填 `test`，点「配对」。连上后验收自动开始。

**4. 看着屏幕。** 脚本没让你动的时候，不要碰鼠标和键盘。第 6、7 项会请你按 Ctrl+Alt+Esc、动一下鼠标、连续晃动鼠标。

**5. 改回原来的配对。** 先从托盘退出设备端，再执行：

```powershell
$d = "$env:APPDATA\com.xiongbao.device"
if (Test-Path "$d.prod") { Rename-Item $d com.xiongbao.device.test; Rename-Item "$d.prod" com.xiongbao.device }
```

重新打开设备端，托盘里应显示已连接到原来的服务器。确认没问题后，`com.xiongbao.device.test` 可以删掉。

## 看结果

最后一行是 `DESKTOP_ACCEPTANCE_PASS` 就是全部通过，`DESKTOP_ACCEPTANCE_FAIL` 是有没通过的。脚本会显示结果文件夹：

| 文件 | 内容 | 能不能发给别人 |
|---|---|---|
| `report.txt` | 每一项的结论 | 能 |
| `details.jsonl` | 每一步的原始回答，不含图片，也不含其他窗口的标题 | 能 |
| `图片` | 测试窗口的截图 | 自己看；让 AI 助手打开，图片就会发给它的厂商 |

## 参数

- `--items 6,7`：只跑这几项。
- `--auto`：由脚本自己按停止键、动鼠标，旁边不用有人。
- `--port 4780`：换端口，设备端里填的地址也要跟着换。
- `--out 目录`：结果放在哪里，默认在临时目录。

## 测不到什么

- 员工能不能看懂截图、自己找到要点的位置。
- 网页上的批准卡、「允许」和「拒绝」按钮。审批规则另有测试：`server/tests/desktop-write-tools.integration.test.ts`。
- 真实的画图、记事本和微信。`scripts/ci/desktop-probe.ts` 会操作真实的记事本和计算器。
- 断线后重连。

这些要在真正的服务器上验收。
