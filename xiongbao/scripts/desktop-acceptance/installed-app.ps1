#Requires -Version 7.0
# The local desktop acceptance on a CI machine: the installed device app, already paired to the stand-in
# server (the pairing form is not part of it), and nobody at the mouse (`--auto`).
#
#   installed-app.ps1 -InstallDir DIR -Out DIR [-Items 1,2] [-Crowd 400]
#
# For a clean machine only: it refuses to start over an existing pairing, and removes its own.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$InstallDir,
    [Parameter(Mandatory)][string]$Out,
    [int[]]$Items = 1..8,
    [int]$Crowd = 0
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$port = 4780
$data = Join-Path $env:APPDATA 'com.xiongbao.device'
if (Test-Path -LiteralPath $data) { throw "$data already exists: this is not a clean machine." }
New-Item -ItemType Directory -Path (Join-Path $data 'runner') -Force | Out-Null
$pairing = @{ server = "http://127.0.0.1:$port"; name = 'desktop-acceptance' }
$pairing | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $data 'device.json') -Encoding utf8NoBOM
@{ deviceId = 'desktop-acceptance'; token = 'any-token-will-do'; server = $pairing.server } | ConvertTo-Json |
    Set-Content -LiteralPath (Join-Path $data 'runner/runner-state.json') -Encoding utf8NoBOM

$env:XIONGBAO_DESKTOP_ENGINE = 'agent-desktop'
$app = Start-Process -FilePath (Join-Path $InstallDir 'xiongbao-device.exe') -PassThru
try {
    bun (Join-Path $PSScriptRoot 'run.ts') --auto --port $port --out $Out --items ($Items -join ',') --crowd $Crowd
    $code = $LASTEXITCODE
} finally {
    Stop-Process -Id $app.Id -Force -ErrorAction SilentlyContinue
    $app.WaitForExit(30000) | Out-Null
}
if ($code -ne 0) {
    $log = Join-Path $env:LOCALAPPDATA 'com.xiongbao.device\logs\runner.log'
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 100 -Encoding utf8 }
    throw "the desktop acceptance exited $code"
}
foreach ($second in 1..15) {
    if (-not (Get-Process -Name xiongbao-runner, xiongbao-device-runner -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Seconds 1
}
Remove-Item -LiteralPath $data -Recurse -Force
