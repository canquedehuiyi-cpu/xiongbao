#Requires -Version 7.0
# The bundler downloads NSIS and nsis_tauri_utils.dll itself, once per attempt, and GitHub's release
# downloads answered 504 for minutes at a time, longer than any retry of the build. Seed the exact cache it
# checks first (%LOCALAPPDATA%\tauri\NSIS, the files and SHA-1s pinned by tauri-bundler 2.11.4)
# with curl retrying for up to ten minutes per file. If the layout ever stops matching, the
# bundler only logs "missing some files" and downloads them as before.
$ErrorActionPreference = 'Stop'

$tools = Join-Path $env:LOCALAPPDATA 'tauri'
$nsis = Join-Path $tools 'NSIS'
$dll = Join-Path $nsis 'Plugins\x86-unicode\additional\nsis_tauri_utils.dll'
function Fetch($url, $out, $sha1) {
  curl.exe -fsSL --retry 40 --retry-all-errors --retry-delay 15 --retry-max-time 600 -o $out $url
  if ($LASTEXITCODE -ne 0) { throw "download failed: $url" }
  $got = (Get-FileHash -Algorithm SHA1 $out).Hash
  if ($got -ne $sha1) { throw "SHA-1 mismatch for $url ($got)" }
}
if (-not (Test-Path (Join-Path $nsis 'Bin\makensis.exe'))) {
  New-Item -ItemType Directory -Force $tools | Out-Null
  $zip = Join-Path $tools 'nsis-3.11.zip'
  Fetch 'https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.11/nsis-3.11.zip' $zip 'EF7FF767E5CBD9EDD22ADD3A32C9B8F4500BB10D'
  if (Test-Path $nsis) { Remove-Item -Recurse -Force $nsis }
  Expand-Archive -Force $zip $tools
  Rename-Item (Join-Path $tools 'nsis-3.11') 'NSIS'
  Remove-Item $zip
}
New-Item -ItemType Directory -Force (Split-Path $dll) | Out-Null
Fetch 'https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.5.3/nsis_tauri_utils.dll' $dll '75197FEE3C6A814FE035788D1C34EAD39349B860'
