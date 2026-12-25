#Requires -Version 7.0
# The installer of the last published device release older than this checkout's version, for
# device-upgrade-windows.ps1. Prints its tag and writes setup=<path> to GITHUB_OUTPUT.
#
#   device-older-installer.ps1 -Directory DIR      (from xiongbao/, with GH_TOKEN and GITHUB_REPOSITORY)
#
# Older, since two installers of one version cannot be told apart. It also takes GitHub's API away from this
# machine: left running for a minute and a half, a published version updates itself, and not during a rehearsal.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Directory)
$ErrorActionPreference = 'Stop'

$version = [version](Get-Content -LiteralPath package.json -Raw -Encoding utf8 | ConvertFrom-Json).version
$tags = gh api "repos/$env:GITHUB_REPOSITORY/releases?per_page=100" --jq '.[]|select(.draft|not)|.tag_name'
if ($LASTEXITCODE -ne 0) { throw 'The releases could not be listed.' }
$tag = $tags | Where-Object { $_ -match '^device-v(\d+\.\d+\.\d+)(-rc\.\d+)?$' -and [version]$Matches[1] -lt $version } |
    Sort-Object { $null = $_ -match '^device-v(\d+\.\d+\.\d+)'; [version]$Matches[1] } | Select-Object -Last 1
if (-not $tag) { throw "No published device release is older than $version." }
gh release download $tag -R $env:GITHUB_REPOSITORY --pattern '*_x64-setup.exe' --pattern SHA256SUMS --dir $Directory
if ($LASTEXITCODE -ne 0) { throw "$tag could not be downloaded." }
$setup = Get-ChildItem -LiteralPath $Directory -Filter '*_x64-setup.exe'
$line = "$((Get-FileHash -LiteralPath $setup.FullName).Hash.ToLowerInvariant())  $($setup.Name)"
if ((Get-Content -LiteralPath (Join-Path $Directory 'SHA256SUMS')) -cnotcontains $line) { throw "$tag's SHA256SUMS does not hold: $line" }
Add-Content -LiteralPath "$env:SystemRoot/System32/drivers/etc/hosts" -Value "`n127.0.0.1 api.github.com"
"Upgrading from $tag"
"setup=$($setup.FullName)" | Out-File -FilePath $env:GITHUB_OUTPUT -Append -Encoding utf8
