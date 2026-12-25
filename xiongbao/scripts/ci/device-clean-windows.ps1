#Requires -Version 7.0
# The device app's NSIS installer on a fresh Windows machine, from checksum to uninstall (F2 stage 3,
# HUMAN-STEPS 12.6: the manual-steps checklist in the operations repository
# canquedehuiyi-cpu/xiongbao-ops, human-steps/HUMAN-STEPS.md), as far as one can go without a server
# there (no pgvector PostgreSQL on windows-latest). The one Windows implementation:
# device-release.yml's clean-windows job runs it on the installer the release will publish, and
# ci.yml's device-clean-windows job on every pull request's unsigned installer. Each workflow step
# runs one -Phase, in this order:
#
#   sums        the installer is the one <Dist>/SHA256SUMS names (Get-FileHash); this also starts
#               the evidence file with the machine's details;
#   signature   Get-AuthenticodeSignature: Valid from exactly -ExpectedPublisher when -ExpectedSigned
#               is true, NotSigned when it is false;
#   install     silent install (NSIS /S), the uninstall entry, the installed files and their version,
#               and their Authenticode state as for the installer: uninstall.exe is signed by a command
#               of its own whose failure NSIS ignores, and it exists only once installed;
#               the install directory goes to $env:GITHUB_ENV as INSTALL_DIR for the later phases;
#   selfcheck   the installed runner's own one-shot commands, with no network;
#   app         the installed app starts the installed runner, and no xiongbao-device-runner outlives it;
#   uninstall   silent uninstall (/S) removes the files, the uninstall entry and every process;
#   result      no FAIL line in the evidence, then `RESULT: PASS` as its last line.
#
#   device-clean-windows.ps1 -Phase sums [-Dist DIR] [-Version X.Y.Z] [-Evidence FILE] [-Tag T] [-Commit SHA]
#   device-clean-windows.ps1 -Phase signature|install -ExpectedSigned true|false [-ExpectedPublisher CN]
#
# -Dist, -Version, -Evidence, -Product and -InstallDir default to $env:DIST, $env:VERSION,
# $env:EVIDENCE, $env:PRODUCT (else 熊宝数字员工 设备端) and $env:INSTALL_DIR.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('sums', 'signature', 'install', 'selfcheck', 'app', 'uninstall', 'result')]
    [string]$Phase,
    [string]$Dist = $env:DIST,
    [string]$Version = $env:VERSION,
    [string]$Evidence = $env:EVIDENCE,
    [string]$Product = $(if ($env:PRODUCT) { $env:PRODUCT } else { '熊宝数字员工 设备端' }),
    [string]$InstallDir = $env:INSTALL_DIR,
    [string]$ExpectedSigned,
    [string]$ExpectedPublisher,
    [string]$Tag,
    [string]$Commit
)

$ErrorActionPreference = 'Stop'

function Assert-Value([string]$Name, [string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value)) { throw "-$Name is required for -Phase $Phase." }
}

function Add-Evidence([string[]]$Lines) {
    $Lines | Add-Content -LiteralPath $Evidence -Encoding utf8NoBOM
}

function Get-InstallerPath {
    Assert-Value 'Dist' $Dist
    Assert-Value 'Version' $Version
    Join-Path $Dist "xiongbao-device_$($Version)_x64-setup.exe"
}

# Tauri's NSIS installer registers itself under ...\Uninstall with DisplayName = productName;
# the default installMode is currentUser (HKCU, %LOCALAPPDATA%\<productName>).
$UninstallRoots = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
)

function Invoke-Sums {
    $path = Get-InstallerPath
    $installer = Split-Path -Leaf $path
    New-Item -ItemType Directory -Path (Split-Path $Evidence) -Force | Out-Null
    $os = Get-CimInstance Win32_OperatingSystem
    $build = if ($Tag) { "标签 $Tag，提交 $Commit" } else { "CI 构建的未签名安装包（不发布），提交 $Commit" }
    @(
        "熊宝数字员工 设备端 $($Version)：全新 Windows 机器检查（HUMAN-STEPS 12.6）"
        $build
        "系统：$($os.Caption) $($os.Version)（build $($os.BuildNumber)），$($os.OSArchitecture)，托管镜像 $($env:ImageOS) $($env:ImageVersion)"
    ) | Set-Content -LiteralPath $Evidence -Encoding utf8NoBOM
    $listed = @(Get-Content -LiteralPath (Join-Path $Dist 'SHA256SUMS') | ForEach-Object {
            $hash, $name = $_ -split '  ', 2
            if ($name -ceq $installer) { $hash }
        })
    if ($listed.Count -ne 1 -or $listed[0] -notmatch '^[0-9a-f]{64}$') { throw "SHA256SUMS does not list $installer exactly once." }
    $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -cne $listed[0]) { throw "SHA256 mismatch for ${installer}: $actual, SHA256SUMS says $($listed[0])." }
    Add-Evidence @(
        "安装包：$installer"
        "SHA256：$actual"
        "PASS Get-FileHash 与 SHA256SUMS 一致"
    )
}

# The file's Authenticode state, which has to be what the release says of itself: Valid from exactly
# -ExpectedPublisher, with a timestamp (else the signature dies with the certificate), or NotSigned.
function Assert-Signature([string]$Path, [string]$Name) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    $status = [string]$signature.Status
    if ($ExpectedSigned -eq 'true') {
        if ($status -ne 'Valid') { throw "The release is signed, but $Name has the Authenticode status $status." }
        $publisher = $signature.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
        if ($publisher -cne $ExpectedPublisher) { throw "$Name is signed by '$publisher', expected '$ExpectedPublisher'." }
        if ($null -eq $signature.TimeStamperCertificate) { throw "The signature of $Name has no timestamp." }
    } elseif ($ExpectedSigned -eq 'false') {
        if ($status -ne 'NotSigned') { throw "The release is labelled unsigned, but $Name has the Authenticode status $status." }
    } else {
        throw "ExpectedSigned is '$ExpectedSigned', expected true or false."
    }
    $signature
}

function Invoke-Signature {
    $signature = Assert-Signature (Get-InstallerPath) 'the installer'
    $line = if ($ExpectedSigned -eq 'true') {
        "签名：Valid，发布者 $ExpectedPublisher，证书指纹 $($signature.SignerCertificate.Thumbprint)"
    } else {
        '签名：NotSigned（未签名内测版，SmartScreen 会提示）'
    }
    Add-Evidence @($line, "PASS Get-AuthenticodeSignature：$($signature.Status)")
}

function Invoke-Install {
    $setup = Start-Process -FilePath (Get-InstallerPath) -ArgumentList '/S' -Wait -PassThru
    if ($setup.ExitCode -ne 0) { throw "The installer exited $($setup.ExitCode)." }
    $all = @(Get-ItemProperty -Path $UninstallRoots -ErrorAction SilentlyContinue)
    $entries = @($all | Where-Object { $_.DisplayName -ceq $Product })
    if ($entries.Count -eq 0) { $entries = @($all | Where-Object { [string]$_.DisplayIcon -like '*\xiongbao-device.exe*' }) }
    if ($entries.Count -ne 1) {
        $all | Where-Object { $_.DisplayName } | ForEach-Object { Write-Host "uninstall entry: $($_.PSChildName) = $($_.DisplayName)" }
        throw "Expected one uninstall entry for $Product, found $($entries.Count)."
    }
    $entry = $entries[0]
    if ($entry.DisplayVersion -cne $Version) { throw "Installed version $($entry.DisplayVersion), expected $Version." }
    $directory = ([string]$entry.InstallLocation).Trim().Trim('"').TrimEnd('\')
    if (-not $directory) { $directory = Split-Path -Parent ([string]$entry.UninstallString).Trim().Trim('"') }
    $uninstaller = Join-Path $directory 'uninstall.exe'
    $app = Join-Path $directory 'xiongbao-device.exe'
    $sidecar = Join-Path $directory 'xiongbao-device-runner.exe'
    $agentDesktop = Join-Path $directory 'agent-desktop.exe'
    $installed = @($app, $sidecar, $agentDesktop, $uninstaller)
    foreach ($file in $installed) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "$file is missing after the install." }
    }
    $files = @($installed | ForEach-Object {
            $name = Split-Path -Leaf $_
            $signature = Assert-Signature $_ $name
            "已安装 $name，SHA256 $((Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash.ToLowerInvariant())，签名 $($signature.Status)"
        })
    $info = (Get-Item -LiteralPath $app).VersionInfo
    if ($info.ProductName -cne $Product -or $info.ProductVersion -cne $Version) {
        throw "The installed app says $($info.ProductName) $($info.ProductVersion)."
    }
    $scope = if ($entry.PSPath -like '*HKEY_CURRENT_USER*') { '当前用户（HKCU）' } else { '本机所有用户（HKLM）' }
    $default = Join-Path $env:LOCALAPPDATA $Product
    if ($env:GITHUB_ENV) { "INSTALL_DIR=$directory" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8 }
    Add-Evidence (@(
            "安装方式：$scope，安装目录 $directory$(if ($directory -eq $default) { '（Tauri 默认的 %LOCALAPPDATA%\<产品名>）' })"
        ) + $files + @(
            "PASS 静默安装（/S，退出码 0）：xiongbao-device.exe、xiongbao-device-runner.exe、agent-desktop.exe、uninstall.exe 都在安装目录，卸载项版本 $($entry.DisplayVersion)"
            "PASS 装好的这四个文件的签名状态与安装包一致：$(if ($ExpectedSigned -eq 'true') { "都是 $ExpectedPublisher 签的，带时间戳" } else { '都未签名' })"
        ))
}

function Invoke-Selfcheck {
    Assert-Value 'InstallDir' $InstallDir
    $sidecar = Join-Path $InstallDir 'xiongbao-device-runner.exe'
    $temp = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
    $scratch = Join-Path $temp 'runner-selfcheck'
    New-Item -ItemType Directory -Path (Join-Path $scratch 'folder') -Force | Out-Null
    $help = Start-Process -FilePath $sidecar -ArgumentList '--help' -Wait -PassThru -NoNewWindow `
        -RedirectStandardOutput (Join-Path $scratch 'help.out') -RedirectStandardError (Join-Path $scratch 'help.err')
    $usage = (Get-Content -Raw (Join-Path $scratch 'help.out')) + (Get-Content -Raw (Join-Path $scratch 'help.err'))
    if ($help.ExitCode -ne 2 -or $usage -notmatch '--pair CODE') { throw "--help exited $($help.ExitCode) without the usage." }
    $data = Join-Path $scratch 'data'
    $added = & $sidecar --data-dir $data --add-root "selfcheck=$(Join-Path $scratch 'folder')" | ConvertFrom-Json
    if (-not $added.ok -or @($added.roots).Count -ne 1) { throw "--add-root: $($added | ConvertTo-Json -Compress)" }
    $listed = & $sidecar --data-dir $data --list-roots | ConvertFrom-Json
    if (-not $listed.ok -or $listed.roots[0].name -cne 'selfcheck') { throw "--list-roots: $($listed | ConvertTo-Json -Compress)" }
    $removed = & $sidecar --data-dir $data --remove-root selfcheck | ConvertFrom-Json
    if (-not $removed.ok -or @($removed.roots).Count -ne 0) { throw "--remove-root: $($removed | ConvertTo-Json -Compress)" }
    if (Get-Process -Name xiongbao-device-runner -ErrorAction SilentlyContinue) { throw 'xiongbao-device-runner is still running after the one-shot commands.' }
    Remove-Item -LiteralPath $scratch -Recurse -Force
    Add-Evidence 'PASS 已安装的 xiongbao-device-runner.exe 自检：--help 退出码 2 并打印用法；--add-root / --list-roots / --remove-root 正常；之后没有残留进程'
}

# Written to the job log when the app phase fails, because the evidence file only says that it
# failed: what the app has running now, how the watched runner ended (this script holds its handle,
# so the exit code survives it), and the runner's own output, which the app appends to
# runner.log under Tauri's app_log_dir (%LOCALAPPDATA%\<identifier>\logs, sidecar.rs RunnerLauncher).
function Write-AppDiagnostics($App, $Runner, [datetime]$Since) {
    Write-Host '::group::app phase diagnostics'
    try {
        if ($App.HasExited) { Write-Host "app pid $($App.Id) exited $($App.ExitCode)" } else { Write-Host "app pid $($App.Id) is running" }
        if ($Runner) {
            if ($Runner.HasExited) { Write-Host "watched runner pid $($Runner.Id) exited $($Runner.ExitCode) at $($Runner.ExitTime.ToString('o'))" }
            else { Write-Host "watched runner pid $($Runner.Id) has not exited" }
        }
        Write-Host "children of the app (pid $($App.Id)):"
        Get-CimInstance Win32_Process -Filter "ParentProcessId = $($App.Id)" | ForEach-Object {
            Write-Host "  $($_.ProcessId) $($_.Name) started $($_.CreationDate.ToString('o')): $($_.CommandLine)"
        }
        Write-Host 'every xiongbao-device-runner.exe:'
        Get-CimInstance Win32_Process -Filter "Name = 'xiongbao-device-runner.exe'" | ForEach-Object {
            Write-Host "  $($_.ProcessId) parent $($_.ParentProcessId) started $($_.CreationDate.ToString('o')): $($_.CommandLine)"
        }
        foreach ($root in @((Join-Path $env:LOCALAPPDATA 'com.xiongbao.device'), (Join-Path $env:APPDATA 'com.xiongbao.device'))) {
            Write-Host "files under ${root}:"
            Get-ChildItem -LiteralPath $root -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
                Write-Host "  $($_.FullName) ($($_.Length) bytes)"
            }
        }
        $log = Join-Path $env:LOCALAPPDATA 'com.xiongbao.device\logs\runner.log'
        if (Test-Path -LiteralPath $log -PathType Leaf) {
            Write-Host "last 200 lines of ${log}:"
            Get-Content -LiteralPath $log -Tail 200 -Encoding utf8 | ForEach-Object { Write-Host "  | $_" }
        } else {
            Write-Host "no runner log at $log"
        }
        # A runtime that crashed outright (no stderr) leaves an Application Error / WER entry instead.
        Write-Host 'Application event log entries naming xiongbao since the app started:'
        Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $Since } -ErrorAction SilentlyContinue |
            Where-Object { $_.Message -match 'xiongbao' } | Select-Object -First 20 | ForEach-Object {
                Write-Host "  $($_.TimeCreated.ToString('o')) $($_.ProviderName) $($_.Id): $(($_.Message -split "`r?`n") -join ' / ')"
            }
    } catch {
        Write-Host "diagnostics stopped: $_"
    }
    Write-Host '::endgroup::'
}

# The file a process runs, which is asked of Windows until it says. In a process's first moments Win32_Process
# already has the command line, which the parent wrote, and no ExecutablePath, which it reads from what the
# process itself has loaded so far. Only the same process (same pid, same start) is asked again, and when it is
# gone or never says, the answer is empty, which is no path anyone expects.
function Get-RunningFile($Process, [int]$Seconds = 15) {
    $asked = [System.Diagnostics.Stopwatch]::StartNew()
    $now = $Process
    while ($now -and -not $now.ExecutablePath -and $asked.Elapsed.TotalSeconds -lt $Seconds) {
        Start-Sleep -Milliseconds 100
        $now = Get-CimInstance Win32_Process -Filter "ProcessId = $($Process.ProcessId)" |
            Where-Object { $_.CreationDate -eq $Process.CreationDate }
    }
    if ($now -ne $Process) { Write-Host "pid $($Process.ProcessId) had no ExecutablePath at first; $($asked.ElapsedMilliseconds) ms later it was '$($now.ExecutablePath)'" }
    $now.ExecutablePath
}

# No server on this machine, so the app is given a pairing that cannot connect: the runner it
# starts keeps retrying, which is enough to see whose child it is and that it dies with the app.
function Invoke-App {
    Assert-Value 'InstallDir' $InstallDir
    $sidecar = Join-Path $InstallDir 'xiongbao-device-runner.exe'
    $data = Join-Path $env:APPDATA 'com.xiongbao.device'
    if (Test-Path -LiteralPath $data) { throw "$data already exists: this is not a clean machine." }
    New-Item -ItemType Directory -Path (Join-Path $data 'runner') -Force | Out-Null
    '{"server": "http://127.0.0.1:9", "name": "clean-windows"}' | Set-Content -LiteralPath (Join-Path $data 'device.json') -Encoding utf8NoBOM
    '{"deviceId": "clean-windows", "token": "not-a-device-token", "server": "http://127.0.0.1:9"}' |
        Set-Content -LiteralPath (Join-Path $data 'runner/runner-state.json') -Encoding utf8NoBOM
    if (Get-Process -Name xiongbao-device-runner -ErrorAction SilentlyContinue) { throw 'An xiongbao-device-runner is already running.' }
    $since = Get-Date
    $app = Start-Process -FilePath (Join-Path $InstallDir 'xiongbao-device.exe') -PassThru
    $child = $null
    foreach ($second in 1..60) {
        # The supervised runner, not one of the one-shot commands the window runs as it opens
        # (--list-roots, --list-apps, --discover-apps: roots.rs, apps.rs), which exit within a second
        # or two. Only the supervised run is given --server (sidecar.rs runner_args); the one-shots
        # never are. Naming them instead went stale when the window gained the apps sections, and
        # the first start now lists legacy runners before spawning (stop_legacy_runners), so the
        # one-shots can be up before the supervised runner is.
        $child = Get-CimInstance Win32_Process -Filter "Name = 'xiongbao-device-runner.exe' AND ParentProcessId = $($app.Id)" |
            Where-Object { $_.CommandLine -like '* --server *' } | Select-Object -First 1
        if ($child) { break }
        if ($app.HasExited) { throw "The app exited $($app.ExitCode) before starting the runner." }
        Start-Sleep -Seconds 1
    }
    if (-not $child) {
        Write-AppDiagnostics $app $null $since
        throw 'The app did not start xiongbao-device-runner within 60s.'
    }
    Write-Host "watching runner pid $($child.ProcessId), started $($child.CreationDate.ToString('o')): $($child.CommandLine)"
    # Held from here, so that if it exits its exit code can still be read for the diagnostics.
    $runner = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
    if ($runner) { $null = $runner.Handle }
    $file = Get-RunningFile $child
    if ($file -ne $sidecar) {
        Write-AppDiagnostics $app $runner $since
        throw "The app started '$file', not the installed $sidecar."
    }
    # And that file is still the one the install phase wrote down.
    $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not (Select-String -LiteralPath $Evidence -SimpleMatch "已安装 xiongbao-device-runner.exe，SHA256 $hash，" -Quiet)) {
        throw "$file is no longer the file that was installed: its SHA-256 is $hash."
    }
    if ($child.CommandLine -match '--pair') { throw 'The app passed --pair without a pairing code.' }
    Start-Sleep -Seconds 5
    if (-not $runner -or $runner.HasExited -or -not (Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue)) {
        Write-AppDiagnostics $app $runner $since
        throw 'The runner did not keep running.'
    }
    # The hardest way out: the app is killed outright, and the job object it holds
    # (process_tree.rs, KILL_ON_JOB_CLOSE) has to take the runner with it.
    Stop-Process -Id $app.Id -Force
    $app.WaitForExit(30000) | Out-Null
    $left = $null
    foreach ($second in 1..15) {
        $left = Get-Process -Name xiongbao-device-runner -ErrorAction SilentlyContinue
        if (-not $left) { break }
        Start-Sleep -Seconds 1
    }
    if ($left) { throw "xiongbao-device-runner is still running after the app ended: $($left.Id -join ', ')" }
    Remove-Item -LiteralPath $data -Recurse -Force
    Add-Evidence @(
        "PASS 启动已安装的 xiongbao-device.exe：它拉起安装目录里的 xiongbao-device-runner.exe（PID $($child.ProcessId)，SHA256 与安装时一致，命令行不带 --pair）"
        'PASS 结束应用进程（Stop-Process -Force，比托盘「退出」更粗暴）后 15 秒内没有任何 xiongbao-device-runner 进程（Get-Process）'
    )
}

function Invoke-Uninstall {
    Assert-Value 'InstallDir' $InstallDir
    $uninstaller = Join-Path $InstallDir 'uninstall.exe'
    $run = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru
    if ($run.ExitCode -ne 0) { throw "The uninstaller exited $($run.ExitCode)." }
    # An NSIS uninstaller copies itself to %TEMP% and finishes from there.
    $files = @('xiongbao-device.exe', 'xiongbao-device-runner.exe', 'uninstall.exe') | ForEach-Object { Join-Path $InstallDir $_ }
    $remaining = @()
    foreach ($second in 1..60) {
        $remaining = @($files | Where-Object { Test-Path -LiteralPath $_ })
        if ($remaining.Count -eq 0) { break }
        Start-Sleep -Seconds 1
    }
    if ($remaining.Count -ne 0) { throw "Still there after uninstall: $($remaining -join ', ')" }
    if (@(Get-ItemProperty -Path $UninstallRoots -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -ceq $Product }).Count -ne 0) {
        throw 'The uninstall entry is still registered.'
    }
    if (Get-Process -Name xiongbao-device-runner, xiongbao-device -ErrorAction SilentlyContinue) { throw 'A device process is still running after uninstall.' }
    $folder = if (Test-Path -LiteralPath $InstallDir) { '安装目录仍在（只剩空目录或非安装文件）' } else { '安装目录已删除' }
    Add-Evidence "PASS 静默卸载（uninstall.exe /S）：xiongbao-device.exe、xiongbao-device-runner.exe、uninstall.exe 与卸载项都已删除，$folder，没有残留进程"
}

# RESULT: PASS only when every check before it wrote its PASS and none wrote FAIL.
function Invoke-Result {
    if (-not (Test-Path -LiteralPath $Evidence -PathType Leaf)) { throw "There is no evidence file at $Evidence." }
    if (Select-String -LiteralPath $Evidence -Pattern '^FAIL ' -Quiet) { throw 'A check failed.' }
    'RESULT: PASS' | Add-Content -LiteralPath $Evidence -Encoding utf8NoBOM
    Get-Content -LiteralPath $Evidence -Encoding utf8
}

Assert-Value 'Evidence' $Evidence
switch ($Phase) {
    'sums' { Invoke-Sums }
    'signature' { Invoke-Signature }
    'install' { Invoke-Install }
    'selfcheck' { Invoke-Selfcheck }
    'app' { Invoke-App }
    'uninstall' { Invoke-Uninstall }
    'result' { Invoke-Result }
}
