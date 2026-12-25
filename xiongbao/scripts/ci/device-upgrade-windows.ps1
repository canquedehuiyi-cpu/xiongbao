#Requires -Version 7.0
# The device app replaced in place on Windows, there and back: an older published release, the newer one over
# it, the older one over that (the way back from a bad release), and the newer one again. After every step
# the app that is installed has to be the one just installed, start its runner, and come online with the
# pairing, the folders and the start-at-login entry it had before.
#
#   device-upgrade-windows.ps1 -Older SETUP.exe -Newer SETUP.exe -Evidence FILE [-HeldFile] [-SelfUpdate]
#
# -HeldFile: the newer installer also has to refuse, with every file as it was, while another program holds
# the runner (installer/hooks.nsh). Releases up to 0.2.28 do not: they leave the old runner in the new app.
# -SelfUpdate (by hand, not in CI: it depends on GitHub's release list): the installed older version is left
# running until its own updater has replaced it with the newest published release, before and after going back.
#
# For a clean machine only: it refuses to start over an existing pairing, and leaves nothing installed.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Older,
    [Parameter(Mandatory)][string]$Newer,
    [Parameter(Mandatory)][string]$Evidence,
    [int]$Port = 4790,
    [switch]$HeldFile,
    [switch]$SelfUpdate
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$product = '熊宝数字员工 设备端'
$installed = Join-Path $env:LOCALAPPDATA $product
$exe = Join-Path $installed 'xiongbao-device.exe'
$runner = Join-Path $installed 'xiongbao-runner.exe'
$data = Join-Path $env:APPDATA 'com.xiongbao.device'
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$product"
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$token = 'device-upgrade-token'
$runners = @{}
if (Test-Path -LiteralPath $data) { throw "$data already exists: this is not a clean machine." }
if (Test-Path -LiteralPath $installed) { throw "$installed already exists: this is not a clean machine." }
New-Item -ItemType Directory -Path (Split-Path $Evidence) -Force | Out-Null

function Say([string]$Line) { $Line | Tee-Object -FilePath $Evidence -Append -Encoding utf8NoBOM | Write-Host }
function Get-Version([string]$Setup) { (Get-Item -LiteralPath $Setup).VersionInfo.ProductVersion.Trim() }
function Get-Running { @(Get-Process -Name xiongbao-device, xiongbao-runner, agent-desktop -ErrorAction SilentlyContinue) }
# Invoke-RestMethod hands a JSON array on as one object; this hands on its entries.
function Get-Seen { (Invoke-RestMethod -Uri "http://127.0.0.1:$Port/seen" -TimeoutSec 5) | ForEach-Object { $_ } }

function Wait-Until([int]$Seconds, [scriptblock]$Is) {
    $until = (Get-Date).AddSeconds($Seconds)
    do {
        $value = & $Is
        if ($value) { return $value }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $until)
}

# What the person set up, as it has to be after every step.
function Get-Kept {
    [ordered]@{
        'device.json'       = (Get-FileHash -LiteralPath (Join-Path $data 'device.json')).Hash
        'runner-state.json' = (Get-FileHash -LiteralPath (Join-Path $data 'runner/runner-state.json')).Hash
        'runner-roots.json' = (Get-FileHash -LiteralPath (Join-Path $data 'runner/runner-roots.json')).Hash
        'runner-apps.json'  = (Get-FileHash -LiteralPath (Join-Path $data 'runner/runner-apps.json')).Hash
        'Run\xiongbao-device' = (Get-ItemProperty -LiteralPath $runKey).'xiongbao-device'
    } | ConvertTo-Json -Compress
}

# The version installed, as the uninstall entry, the app and (by its start) the runner have it.
function Assert-Installed([string]$Version) {
    $entry = Get-ItemProperty -LiteralPath $uninstallKey
    if ($entry.DisplayVersion -cne $Version) { throw "The uninstall entry says $($entry.DisplayVersion), expected $Version." }
    $actual = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    if ($actual -cne $Version) { throw "xiongbao-device.exe says $actual, expected $Version." }
    # The runner carries no version of its own: each version's is known by its hash, from its first install.
    $hash = (Get-FileHash -LiteralPath $runner).Hash
    if (-not $runners[$Version]) { $runners[$Version] = $hash }
    if ($hash -cne $runners[$Version]) { throw "The runner installed is not $Version's." }
    if (@($runners.Values | Sort-Object -Unique).Count -ne $runners.Count) { throw "Two versions have the same runner: $($runners | ConvertTo-Json -Compress)" }
}

function Assert-Online([string]$Version, [long]$Since) {
    $link = Wait-Until 90 { Get-Seen | Where-Object { $_.at -gt $Since -and $_.up } | Select-Object -Last 1 }
    if (-not $link) {
        $log = Join-Path $env:LOCALAPPDATA 'com.xiongbao.device\logs\runner.log'
        if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 60 -Encoding utf8 | Write-Host }
        Get-Running | Format-Table Id, Name, StartTime, Path | Out-String | Write-Host
        throw "$Version did not come online within 90 s."
    }
    if ($link.token -cne $token) { throw 'The device came online with another token: the pairing was not kept.' }
    if (@($link.roots).Count -ne 1 -or $link.roots[0].name -cne 'work') { throw "The folders were not kept: $($link.roots | ConvertTo-Json -Compress)" }
    $apps = @(Get-Process -Name xiongbao-device)
    if ($apps.Count -ne 1 -or $apps[0].Path -ne $exe) { throw "Expected one running $exe, found: $($apps.Path -join ', ')" }
}

function Get-Now { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

# Over a running app, as a person who double-clicks the installer has it. /S asks nothing.
function Install-Over([string]$Setup, [string]$What) {
    $version = Get-Version $Setup
    $before = if (Test-Path -LiteralPath $data) { Get-Kept }
    $run = Start-Process -FilePath $Setup -ArgumentList '/S' -Wait -PassThru
    if ($run.ExitCode -ne 0) { throw "${What}: the installer exited $($run.ExitCode)." }
    Assert-Installed $version
    $left = Wait-Until 15 { if ((Get-Running).Count -eq 0) { 'none' } }
    if (-not $left) { throw "${What}: still running after the install: $((Get-Running).Name -join ', ')" }
    if ($before -and (Get-Kept) -cne $before) { throw "${What}: the installer changed what the person set up: $before -> $(Get-Kept)" }
    $since = Get-Now
    Start-Process -FilePath $exe | Out-Null
    Assert-Online $version $since
    if ($before -and (Get-Kept) -cne $before) { throw "${What}: $version changed what the person set up: $before -> $(Get-Kept)" }
    Say "PASS ${What}：装的是 $version，原来的配对、文件夹、开机启动都在，已连上"
}

function Wait-SelfUpdate([string]$From, [string]$What) {
    $before = Get-Kept
    $since = Get-Now
    $to = Wait-Until 420 {
        $now = (Get-ItemProperty -LiteralPath $uninstallKey -ErrorAction SilentlyContinue).DisplayVersion
        if ($now -and $now -cne $From) { $now }
    }
    if (-not $to) { throw "${What}: $From had not updated itself within 7 minutes." }
    $seconds = [math]::Round(((Get-Now) - $since) / 1000)
    Assert-Online $to $since
    Assert-Installed $to
    if ((Get-Kept) -cne $before) { throw "${What}: the update changed what the person set up." }
    Say "PASS ${What}：$From 自己更新到 $to（等了 $seconds 秒），重新打开后已连上，原来的设置都在"
}

$old = Get-Version $Older
$new = Get-Version $Newer
$server = Start-Process -FilePath bun -ArgumentList (Join-Path $PSScriptRoot 'device-upgrade-server.ts'), $Port -PassThru -NoNewWindow
try {
    if (-not (Wait-Until 20 { try { Get-Seen | Out-Null; $true } catch { $false } })) { throw 'The stand-in server did not start.' }
    Say "设备端原地升级与回退：旧 $old，新 $new"

    New-Item -ItemType Directory -Path (Join-Path $data 'runner') -Force | Out-Null
    $folder = Join-Path ($env:RUNNER_TEMP ?? [IO.Path]::GetTempPath()) 'device-upgrade-work'
    New-Item -ItemType Directory -Path $folder -Force | Out-Null
    @{ server = "http://127.0.0.1:$Port"; name = 'device-upgrade' } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $data 'device.json') -Encoding utf8NoBOM
    @{ deviceId = 'device-upgrade'; token = $token; server = "http://127.0.0.1:$Port" } | ConvertTo-Json |
        Set-Content -LiteralPath (Join-Path $data 'runner/runner-state.json') -Encoding utf8NoBOM
    # Written by the older version's own runner, as the app does when a person adds a folder.
    $run = Start-Process -FilePath $Older -ArgumentList '/S' -Wait -PassThru
    if ($run.ExitCode -ne 0) { throw "The older installer exited $($run.ExitCode)." }
    Assert-Installed $old
    & $runner --data-dir (Join-Path $data 'runner') --add-root "work=$folder" | Write-Host
    if ($LASTEXITCODE -ne 0) { throw "--add-root exited $LASTEXITCODE" }
    '{ "apps": [] }' | Set-Content -LiteralPath (Join-Path $data 'runner/runner-apps.json') -Encoding utf8NoBOM
    if (-not (Test-Path -LiteralPath $runKey)) { New-Item -Path $runKey | Out-Null }
    New-ItemProperty -LiteralPath $runKey -Name 'xiongbao-device' -Value "`"$exe`" --autostart" -Force | Out-Null
    $since = Get-Now
    Start-Process -FilePath $exe | Out-Null
    Assert-Online $old $since
    Say "PASS 全新安装 $old：已连上"

    if ($SelfUpdate) {
        Wait-SelfUpdate $old '自动更新'
        Install-Over $Older '装回旧版（旧安装包直接装在新版上）'
        Wait-SelfUpdate $old '装回旧版之后什么都不做'
    }
    if ($HeldFile) {
        Get-Running | Stop-Process -Force
        if (-not (Wait-Until 15 { if ((Get-Running).Count -eq 0) { 'none' } })) { throw 'The app did not end.' }
        $hold = [System.IO.File]::Open($runner, 'Open', 'Read', 'Read')
        try { $run = Start-Process -FilePath $Newer -ArgumentList '/S' -Wait -PassThru } finally { $hold.Dispose() }
        if ($run.ExitCode -eq 0) { throw 'The installer reported success while another program held the runner.' }
        Assert-Installed $old
        Say "PASS 设备端服务的文件被别的程序占用时，新安装包报错退出（$($run.ExitCode)），旧版 $old 原样留着"
    }
    Install-Over $Newer '升级（新安装包直接装在旧版上）'
    Install-Over $Older '回退（旧安装包直接装在新版上）'
    Install-Over $Newer '回退后再升级'

    # The way back when the older installer will not go over the newer one: uninstall, install, still paired.
    $before = Get-Kept
    $run = Start-Process -FilePath (Join-Path $installed 'uninstall.exe') -ArgumentList '/S' -Wait -PassThru
    if ($run.ExitCode -ne 0) { throw "The uninstaller exited $($run.ExitCode)." }
    if (-not (Wait-Until 60 { -not (Test-Path -LiteralPath $exe) })) { throw 'xiongbao-device.exe is still there after the uninstall.' }
    $kept = @('device.json', 'runner/runner-state.json', 'runner/runner-roots.json') | Where-Object { Test-Path -LiteralPath (Join-Path $data $_) }
    Say "INFO 静默卸载 $new 之后，还在的设置：$($kept -join '、')；开机启动项：$((Get-ItemProperty -LiteralPath $runKey).'xiongbao-device' ?? '没有了')"
    Say 'RESULT: PASS'
} catch {
    Say "FAIL $_"
    throw
} finally {
    Get-Running | Stop-Process -Force -ErrorAction SilentlyContinue
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
}
