#Requires -Version 7.4
# Whose each record of Windows' auditing is: the reading of it in isolation-windows.ps1, given records made up
# here. Windows gives the number of a program that has ended to the next one, at times within milliseconds, so the
# number alone does not say whose a record is. Runs anywhere PowerShell does.
$ErrorActionPreference = 'Stop'
$script = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'isolation-windows.ps1'), [ref]$null, [ref]$null)
$function = $script.Find({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'Get-Deeds' }, $true)
$lines = $script.FindAll({ $args[0] -is [Management.Automation.Language.AssignmentStatementAst] -and "$($args[0].Left)" -in '$formalObjects', '$webViewRun' }, $true)
if (-not $function -or $lines.Count -ne 2) { throw 'isolation-windows.ps1 no longer has what is tried here.' }
foreach ($part in @($lines) + $function) { . ([scriptblock]::Create($part.Extent.Text)) }
$lookups = 'lookups'
function Start-Sleep {}
function Read-Audit([int[]]$Ids, [datetime]$From) { $records | Where-Object { $_.Id -in $Ids } }
function Get-WinEvent { $records | Where-Object Id -EQ 3006 | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; TimeCreated = $_.At; Properties = @([pscustomobject]@{ Value = $_.Name }) } } }

$zero = [datetime]::UtcNow
$formal = 'C:\Users\a\AppData\Roaming\com.xiongbao.device'
function At([double]$Ms, [int]$Id, [long]$Process, [hashtable]$More = @{}) { @{ Id = $Id; At = $zero.AddMilliseconds($Ms); ProcessId = $Process } + $More }
function Starts([double]$Ms, [long]$By, [long]$Process, [string]$Name) { At $Ms 4688 $By @{ NewProcessId = '0x{0:x}' -f $Process; NewProcessName = "C:\$Name"; CommandLine = $Name } }
function Ends([double]$Ms, [long]$Process) { At $Ms 4689 $Process }
function Reads([double]$Ms, [long]$Process, [string]$Name, [string]$File) { At $Ms 4663 $Process @{ ProcessName = "C:\$Name"; ObjectName = "$formal\$File"; AccessMask = '0x1' } }

$wrong = [Collections.Generic.List[string]]::new()
# 100 is the trial, 200 the installed app; 104 is the number that goes from one to the other.
function Try-It([string]$What, [string[]]$Expected, [object[]]$Then, [string[]]$Former = @()) {
    $script:records = @((Starts 0 $PID 100 'xiongbao-trial.exe'), (Starts 0 1 200 'xiongbao-device.exe')) + $Then
    $deeds = Get-Deeds 'xiongbao-trial.exe' 100 $zero
    $set = @($deeds.Former)
    $found = @($deeds.Objects) + @($deeds.Connections) + @($deeds.Names) | Where-Object { $_ }
    $same = "$($found -join '|')" -ceq "$($Expected -join '|')" -and "$($set -join '|')" -ceq "$($Former -join '|')"
    Write-Host "$($same ? 'PASS' : 'FAIL') $What$($same ? '' : "`n  found:    $($found -join ' | ')`n  expected: $($Expected -join ' | ')`n  kept apart: $($set -join ' | ')")"
    if (-not $same) { $wrong.Add($What) }
}
$roots = 'runner\runner-roots.json'
Try-It 'the trial reads the installed app: found' "xiongbao-trial-runner.exe 4663 0x1 $formal\$roots" @(
    (Starts 1000 100 104 'xiongbao-trial-runner.exe'), (Reads 1020 104 'xiongbao-trial-runner.exe' $roots), (Ends 1100 104))
Try-It 'a record a little older than the start it belongs to: found' "xiongbao-trial-runner.exe 4663 0x1 $formal\$roots" @(
    (Starts 1000 100 104 'xiongbao-trial-runner.exe'), (Reads 980 104 'xiongbao-trial-runner.exe' $roots), (Ends 1100 104))
Try-It 'the same, and the number was the installed app''s before: found' "xiongbao-trial-runner.exe 4663 0x1 $formal\$roots" @(
    (Starts 900 200 104 'xiongbao-runner.exe'), (Ends 970 104), (Starts 1000 100 104 'xiongbao-trial-runner.exe'), (Reads 980 104 'xiongbao-trial-runner.exe' $roots), (Ends 1100 104))
Try-It 'the installed app reads its own file and ends, and the trial gets its number at once: not the trial''s' @() @(
    (Starts 900 200 104 'xiongbao-runner.exe'), (Reads 980 104 'xiongbao-runner.exe' $roots), (Ends 990 104), (Starts 1000 100 104 'conhost.exe'), (Ends 1100 104)) "xiongbao-runner.exe 4663 0x1 $formal\$roots"
Try-It 'a record from before the number changed hands that names the trial''s own program: found' "xiongbao-trial-runner.exe 4663 0x1 $formal\$roots" @(
    (Starts 900 200 104 'xiongbao-runner.exe'), (Reads 980 104 'xiongbao-trial-runner.exe' $roots), (Ends 990 104), (Starts 1000 100 104 'xiongbao-trial-runner.exe'), (Ends 1100 104))
Try-It 'the same between two web views, which have one name: not the trial''s' @() @(
    (Starts 900 200 104 'msedgewebview2.exe'), (Reads 980 104 'msedgewebview2.exe' 'Preferences'), (Ends 990 104), (Starts 1000 100 104 'msedgewebview2.exe'), (Ends 1100 104)) "msedgewebview2.exe 4663 0x1 $formal\Preferences"
Try-It 'the number goes from the trial to the installed app: not the trial''s' @() @(
    (Starts 900 100 104 'xiongbao-trial-runner.exe'), (Ends 990 104), (Starts 1000 200 104 'xiongbao-runner.exe'), (Reads 1010 104 'xiongbao-runner.exe' $roots), (Ends 1100 104))
Try-It 'connections and names looked up, before and after the number changed hands: only the trial''s' @('xiongbao-trial-runner.exe 127.0.0.1:3775', 'localhost') @(
    (Starts 900 200 104 'xiongbao-runner.exe')
    (At 980 5156 104 @{ Application = '\device\c\xiongbao-runner.exe'; DestAddress = '10.0.0.9'; DestPort = '443'; Protocol = '6' }), (At 981 3006 104 @{ Name = 'bot.example.com' })
    (Ends 990 104), (Starts 1000 100 104 'xiongbao-trial-runner.exe')
    (At 1010 5156 104 @{ Application = '\device\c\xiongbao-trial-runner.exe'; DestAddress = '127.0.0.1'; DestPort = '3775'; Protocol = '6' }), (At 1011 3006 104 @{ Name = 'localhost' })
    (Ends 1100 104))
if ($wrong) { throw "$($wrong.Count) wrong, see FAIL above." }
