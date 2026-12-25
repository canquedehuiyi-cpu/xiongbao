#Requires -Version 7.0
# The device app replaced in place on Windows, there and back: an older published release, the newer one over
# it, the older one over that (the way back from a bad release), and the newer one again. After every step
# every program the installer holds has to be the one installed, byte for byte, the app has to start its own
# runner, and it has to come online with the pairing, the folders and the start-at-login entry it had before.
#
#   device-upgrade-windows.ps1 -Older SETUP.exe -Newer SETUP.exe -Evidence FILE [-Rounds N] [-SelfUpdate]
#
# The ways back, each followed by the upgrade again:
#   - the older installer straight over the running newer app, -Rounds times. Installers up to 0.2.28 end
#     only the app, wait half a second and leave out a file still in use, and this went wrong or not by how
#     fast the runner ended;
#   - the same with the newer runner held open throughout, which is that race always lost. An older installer
#     that names its runner the same has to refuse instead: it is from after 0.2.28 and waits for the files;
#   - the newer version uninstalled first, as the older installer does for a person unless they choose not to.
# While another program holds the runner, the newer installer and its uninstaller have to refuse, with every
# file as it was (installer/hooks.nsh). Run as the app's own update runs it, the newer installer has to open
# the app again by itself: the new version after it worked, and the old one after it refused. An old version
# up to 0.2.28 is opened again once: refused a second time, the installer stays with its message instead.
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
    [ValidateRange(1, 20)][int]$Rounds = 3,
    [switch]$SelfUpdate
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$product = '熊宝数字员工 设备端'
$installed = Join-Path $env:LOCALAPPDATA $product
$exe = Join-Path $installed 'xiongbao-device.exe'
$uninstaller = Join-Path $installed 'uninstall.exe'
$data = Join-Path $env:APPDATA 'com.xiongbao.device'
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$product"
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$token = 'device-upgrade-token'
# The runner's name up to 0.2.28 and since (sidecar.rs, SIDECAR).
$runnerNames = 'xiongbao-runner', 'xiongbao-device-runner'
# For each version, the programs its installer holds and the SHA-256 of each.
$holds = @{}
if (Test-Path -LiteralPath $data) { throw "$data already exists: this is not a clean machine." }
if (Test-Path -LiteralPath $installed) { throw "$installed already exists: this is not a clean machine." }
New-Item -ItemType Directory -Path (Split-Path $Evidence) -Force | Out-Null

function Say([string]$Line) { $Line | Tee-Object -FilePath $Evidence -Append -Encoding utf8NoBOM | Write-Host }
function Get-Version([string]$Setup) { (Get-Item -LiteralPath $Setup).VersionInfo.ProductVersion.Trim() }
function Get-Running { @(Get-Process -Name (@('xiongbao-device', 'agent-desktop') + $runnerNames) -ErrorAction SilentlyContinue) }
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

# Read out of the installer itself, so that nothing installed is ever taken for right because it was there first.
function Read-Installer([string]$Setup) {
    $version = Get-Version $Setup
    $payload = Join-Path ([IO.Path]::GetTempPath()) "device-payload-$([Guid]::NewGuid())"
    & 7z x $Setup "-o$payload" '-x!$PLUGINSDIR' -y | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "$Setup could not be unpacked." }
    $programs = @{}
    Get-ChildItem -LiteralPath $payload -Filter *.exe -File | Where-Object Name -ne 'uninstall.exe' |
        ForEach-Object { $programs[$_.Name] = (Get-FileHash -LiteralPath $_.FullName).Hash }
    Remove-Item -LiteralPath $payload -Recurse -Force
    $own = @($runnerNames | Where-Object { $programs["$_.exe"] })
    if (-not $programs['xiongbao-device.exe'] -or $own.Count -ne 1) { throw "$Setup holds: $($programs.Keys -join ', ')" }
    $holds[$version] = @{ programs = $programs; runner = $own[0] }
    Say "INFO $version 的安装包里有：$(($programs.GetEnumerator() | Sort-Object Name | ForEach-Object { "$($_.Name) $($_.Value.Substring(0, 12))" }) -join '，')"
}
function Get-Runner([string]$Version) { Join-Path $installed "$($holds[$Version].runner).exe" }

# What is wrong with the version installed: the uninstall entry, the app's own version, and every program
# against the one in the installer. Nothing when it is exactly that version.
function Get-Wrong([string]$Version) {
    $entry = Get-ItemProperty -LiteralPath $uninstallKey -ErrorAction SilentlyContinue
    if ($entry.DisplayVersion -cne $Version) { "the uninstall entry says '$($entry.DisplayVersion)'" }
    foreach ($name in $holds[$Version].programs.Keys) {
        $file = Join-Path $installed $name
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { "$name is missing"; continue }
        $hash = (Get-FileHash -LiteralPath $file).Hash
        if ($hash -ceq $holds[$Version].programs[$name]) { continue }
        $from = $holds.Keys | Where-Object { $holds[$_].programs[$name] -ceq $hash }
        "$name is $(if ($from) { "$($from -join ', ')'s" } else { "of no version here ($hash)" })"
    }
}
function Assert-Installed([string]$Version) {
    $wrong = @(Get-Wrong $Version)
    if ($wrong) { throw "Not $Version as its installer has it: $($wrong -join '; ')." }
    $actual = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    if ($actual -cne $Version) { throw "xiongbao-device.exe says $actual, expected $Version." }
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
    $apps = @(Get-RunningFiles 'xiongbao-device')
    if ($apps.Count -ne 1 -or $apps[0] -ne $exe) { throw "Expected one running $exe, found: $($apps -join ', ')" }
    # The runner that came online is this version's own: another version's file may still lie beside it.
    $started = @(Get-RunningFiles $runnerNames)
    if (-not $started -or @($started -ne (Get-Runner $Version)).Count) { throw "Expected $(Get-Runner $Version) running, found: $($started -join ', ')" }
}

# The file each of these programs runs. The window starts short runner commands of its own, and Windows cannot
# say in a process's first moments, or after its last, which file it runs: asked again until it can for every
# one there is. One it never says for is in the answer as an empty path, which is no path anyone expects.
function Get-RunningFiles([string[]]$Name) {
    $until = (Get-Date).AddSeconds(15)
    do {
        $files = @(Get-Process -Name $Name -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.Path })
        if ($files -and $files -notcontains '') { return $files }
        Start-Sleep -Milliseconds 100
    } while ((Get-Date) -lt $until)
    $files
}

function Get-Now { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

function Start-App([string]$Version, [string]$What, [string]$Before) {
    $since = Get-Now
    Start-Process -FilePath $exe | Out-Null
    Assert-Online $Version $since
    if ($Before -and (Get-Kept) -cne $Before) { throw "${What}: $Version changed what the person set up: $Before -> $(Get-Kept)" }
}

function Stop-App {
    Get-Running | Stop-Process -Force -ErrorAction SilentlyContinue
    if (-not (Wait-Until 15 { if ((Get-Running).Count -eq 0) { 'none' } })) { throw "Still running: $((Get-Running).Name -join ', ')" }
}

# Over a running app, as a person who double-clicks the installer has it. /S asks nothing. With -Hold, another
# program has that file open for reading from before the installer starts until after it has ended.
function Install-Over([string]$Setup, [string]$What, [string]$Hold) {
    $version = Get-Version $Setup
    $before = Get-Kept
    # Held on to, so that Windows still says when each one ended after it has.
    $running = @(Get-Running | ForEach-Object { $null = $_.Handle; $_ })
    $from = Get-Date
    $file = if ($Hold) { [IO.File]::Open($Hold, 'Open', 'Read', 'Read') }
    try { $run = Start-Process -FilePath $Setup -ArgumentList '/S' -Wait -PassThru } finally { if ($file) { $file.Dispose() } }
    $took = [math]::Round(((Get-Date) - $from).TotalMilliseconds)
    $ended = $running | ForEach-Object { "$($_.Name) $(if ($_.HasExited) { "$([math]::Round(($_.ExitTime - $from).TotalMilliseconds)) ms" } else { '还在运行' })" }
    Say "INFO ${What}：安装用了 $took ms；从开始安装算起，各程序结束于：$($ended -join '，')"
    if ($run.ExitCode -ne 0) { throw "${What}: the installer exited $($run.ExitCode)." }
    Assert-Installed $version
    if (-not (Wait-Until 15 { if ((Get-Running).Count -eq 0) { 'none' } })) { throw "${What}: still running after the install: $((Get-Running).Name -join ', ')" }
    if ((Get-Kept) -cne $before) { throw "${What}: the installer changed what the person set up: $before -> $(Get-Kept)" }
    Start-App $version $What $before
    Say "PASS ${What}：装的是 $version，每个程序都和安装包里的一致，原来的配对、文件夹、开机启动都在，已连上"
}

# -Setup has to refuse while another program holds -File, and leave $Version exactly as it was.
function Assert-Refused([string]$Setup, [string[]]$Arguments, [string]$File, [string]$Version, [string]$What) {
    $before = Get-Kept
    Stop-App
    $hold = [IO.File]::Open($File, 'Open', 'Read', 'Read')
    try { $run = Start-Process -FilePath $Setup -ArgumentList $Arguments -Wait -PassThru } finally { $hold.Dispose() }
    if ($run.ExitCode -eq 0) { throw "${What}: it reported success while another program held $(Split-Path -Leaf $File)." }
    Assert-Installed $Version
    if ((Get-Kept) -cne $before) { throw "${What}: what the person set up changed: $before -> $(Get-Kept)" }
    Start-App $Version $What $before
    Say "PASS ${What}：$(Split-Path -Leaf $File) 被别的程序占用时报错退出（$($run.ExitCode)），$Version 原样留着，照常连上"
}

# As the app's own update runs the installer (tauri-plugin-updater, passive): it opens the app again by itself,
# with what comes after /ARGS. With -Hold, another program has that file open until the installer has ended, so
# it has to refuse and open the version that is still there. Nothing here opens the app.
function Install-AsUpdate([string]$Setup, [string]$From, [string]$What, [string]$Hold) {
    $to = if ($Hold) { $From } else { Get-Version $Setup }
    $before = Get-Kept
    $since = Get-Now
    $file = if ($Hold) { [IO.File]::Open($Hold, 'Open', 'Read', 'Read') }
    try {
        # Not -Wait, which also waits for the app the installer opens.
        $run = Start-Process -FilePath $Setup -ArgumentList '/P', '/UPDATE', '/R', '/ARGS', '--autostart' -PassThru
        $null = $run.Handle
        if (-not $run.WaitForExit(180000)) { throw "${What}: the installer was still there after 3 minutes, waiting for somebody." }
    } finally { if ($file) { $file.Dispose() } }
    if ([bool]$Hold -ne ($run.ExitCode -ne 0)) { throw "${What}: the installer exited $($run.ExitCode)." }
    Assert-Online $to $since
    Assert-Installed $to
    if ((Get-Kept) -cne $before) { throw "${What}: what the person set up changed: $before -> $(Get-Kept)" }
    Say "PASS ${What}：安装包退出码 $($run.ExitCode)，它自己重新打开了 $to，已连上，原来的设置都在"
}

# The installer's note, in its own registry key, that an update over a version up to 0.2.28 was refused.
function Test-RefusalNoted {
    [bool](Get-Item -Path "HKCU:\Software\*\$product" -ErrorAction SilentlyContinue | Where-Object { $_.GetValueNames() -contains 'UpdateRefused' })
}

# The same once more over a version up to 0.2.28, which does not remember that it was refused: opened again, it
# would start this installer again every few minutes. So the installer stays, with nothing opened and nothing
# changed. Nobody is here to close it: this ends it, and opens the app as the person would.
function Assert-UpdateStays([string]$Setup, [string]$From, [string]$What, [string]$Hold) {
    $before = Get-Kept
    $file = [IO.File]::Open($Hold, 'Open', 'Read', 'Read')
    try {
        $run = Start-Process -FilePath $Setup -ArgumentList '/P', '/UPDATE', '/R', '/ARGS', '--autostart' -PassThru
        $null = $run.Handle
        if (-not (Wait-Until 30 { if (-not (Get-Process -Name 'xiongbao-device' -ErrorAction SilentlyContinue)) { 'ended' } })) { throw "${What}: the installer did not end the app." }
        # It waits 15 seconds for the file and would open the app right after.
        $opened = Wait-Until 45 { Get-Process -Name 'xiongbao-device' -ErrorAction SilentlyContinue }
        if ($opened) { throw "${What}: the installer opened $From again, which would go on for as long as the file is held." }
        if ($run.HasExited) { throw "${What}: the installer ended ($($run.ExitCode)) with the app closed and no message left." }
        $run | Stop-Process -Force
        $run.WaitForExit()
    } finally { $file.Dispose() }
    Assert-Installed $From
    Start-App $From $What $before
    Say "PASS ${What}：安装包留在提示上，没有再打开 $From，什么都没换；手动打开后照常连上"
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
if ($old -ceq $new) { throw "Both installers are $new." }
$server = Start-Process -FilePath bun -ArgumentList (Join-Path $PSScriptRoot 'device-upgrade-server.ts'), $Port -PassThru -NoNewWindow
try {
    if (-not (Wait-Until 20 { try { Get-Seen | Out-Null; $true } catch { $false } })) { throw 'The stand-in server did not start.' }
    Say "设备端原地升级与回退：旧 $old，新 $new"
    Read-Installer $Older
    Read-Installer $Newer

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
    & (Get-Runner $old) --data-dir (Join-Path $data 'runner') --add-root "work=$folder" | Write-Host
    if ($LASTEXITCODE -ne 0) { throw "--add-root exited $LASTEXITCODE" }
    '{ "apps": [] }' | Set-Content -LiteralPath (Join-Path $data 'runner/runner-apps.json') -Encoding utf8NoBOM
    if (-not (Test-Path -LiteralPath $runKey)) { New-Item -Path $runKey | Out-Null }
    New-ItemProperty -LiteralPath $runKey -Name 'xiongbao-device' -Value "`"$exe`" --autostart" -Force | Out-Null
    Start-App $old '全新安装'
    Say "PASS 全新安装 $old：已连上"

    if ($SelfUpdate) {
        Wait-SelfUpdate $old '自动更新'
        Install-Over $Older '装回旧版（旧安装包直接装在新版上）'
        Wait-SelfUpdate $old '装回旧版之后什么都不做'
        Install-Over $Older '自动更新之后再装回旧版'
    }
    Install-AsUpdate $Newer $old '自动更新，旧版的 runner 一直被占用' -Hold (Get-Runner $old)
    if ((Get-Runner $old) -cne (Get-Runner $new)) {
        if (-not (Test-RefusalNoted)) { throw "The installer of $new did not note that it was refused." }
        Assert-UpdateStays $Newer $old '自动更新，第二次还是被占用' (Get-Runner $old)
    }
    Install-AsUpdate $Newer $old '自动更新'
    # Forgotten once it worked, or a later refusal would leave the app closed at once.
    if (Test-RefusalNoted) { throw "$new left the note of a refused update behind." }
    Install-Over $Older '自动更新之后回退'
    Assert-Refused $Newer '/S' (Get-Runner $old) $old '升级'
    Install-Over $Newer '升级（新安装包直接装在旧版上）'
    # The old name's file goes with the old version, or every upgrade would leave a runner nothing starts.
    if ((Get-Runner $old) -cne (Get-Runner $new) -and (Test-Path -LiteralPath (Get-Runner $old))) { throw "$new left $(Get-Runner $old) behind." }
    Assert-Refused $Newer '/S' (Get-Runner $new) $new '重装同一版'

    foreach ($round in 1..$Rounds) {
        Install-Over $Older "回退 $round/$Rounds（旧安装包直接装在运行着的新版上）"
        Install-Over $Newer "回退后再升级 $round/$Rounds"
    }
    if ((Get-Runner $old) -ceq (Get-Runner $new)) {
        Assert-Refused $Older '/S' (Get-Runner $new) $new '回退'
    } else {
        Install-Over $Older '回退，新版的 runner 一直被占用' -Hold (Get-Runner $new)
        Install-Over $Newer '再升级'
    }

    # As the older installer does for a person, unless they choose not to: this version's uninstaller, in
    # place (_?=), and then the older version. The pairing stays; the uninstaller only drops it when asked.
    Assert-Refused $uninstaller '/S', "_?=$installed" (Get-Runner $new) $new '卸载'
    $before = Get-Kept
    $run = Start-Process -FilePath $uninstaller -ArgumentList '/S', "_?=$installed" -Wait -PassThru
    if ($run.ExitCode -ne 0) { throw "The uninstaller exited $($run.ExitCode)." }
    $left = @(Get-ChildItem -LiteralPath $installed -Filter *.exe -ErrorAction SilentlyContinue | Where-Object Name -ne 'uninstall.exe')
    if ($left) { throw "The uninstaller of $new left: $($left.Name -join ', ')" }
    if ((Get-Kept) -cne $before) { throw "The uninstaller of $new changed what the person set up: $before -> $(Get-Kept)" }
    Say "PASS 正在运行时先卸载 ${new}：程序全部删除，配对、文件夹、开机启动都在"
    Install-Over $Older '回退（先卸载新版，再装旧版）'
    Install-Over $Newer '先卸载的回退之后再升级'
    Say 'RESULT: PASS'
} catch {
    Say "FAIL $_"
    throw
} finally {
    Get-Running | Stop-Process -Force -ErrorAction SilentlyContinue
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
}
