#Requires -Version 7.4
# Whose each record of Windows' auditing is: the reading of it in isolation-windows.ps1, given records made up
# here. Windows gives the number of a program that has ended to the next one, at times within milliseconds, so the
# number alone does not say whose a record is. Runs anywhere PowerShell does.
$ErrorActionPreference = 'Stop'
$script = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'isolation-windows.ps1'), [ref]$null, [ref]$null)
$functions = $script.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -in 'Get-Deeds', 'Read-RunKey' }, $true)
$lines = $script.FindAll({ $args[0] -is [Management.Automation.Language.AssignmentStatementAst] -and "$($args[0].Left)" -in '$formalObjects', '$webViewRun' }, $true)
if ($functions.Count -ne 2 -or $lines.Count -ne 2) { throw 'isolation-windows.ps1 no longer has what is tried here.' }
foreach ($part in @($lines) + @($functions)) { . ([scriptblock]::Create($part.Extent.Text)) }
$lookups = 'lookups'
function Start-Sleep {}
function Say {}
function Read-Audit([int[]]$Ids, [datetime]$From) { $records | Where-Object { $_.Id -in $Ids } }
function Get-WinEvent([string]$Path, [string]$FilterXPath, [switch]$Oldest, $FilterHashtable, $ErrorAction) {
    if ($Path) { return $traced | Where-Object { $FilterXPath.Contains("ProcessID=$($_.ProcessId)]") } }
    $records | Where-Object Id -EQ 3006 | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; TimeCreated = $_.At; Properties = @([pscustomobject]@{ Value = $_.Name }) } }
}

$zero = [datetime]::UtcNow
$formal = 'C:\Users\a\AppData\Roaming\com.xiongbao.device'
function At([double]$Ms, [int]$Id, [long]$Process, [hashtable]$More = @{}) { @{ Id = $Id; At = $zero.AddMilliseconds($Ms); ProcessId = $Process } + $More }
function Starts([double]$Ms, [long]$By, [long]$Process, [string]$Name) { At $Ms 4688 $By @{ NewProcessId = '0x{0:x}' -f $Process; NewProcessName = "C:\$Name"; CommandLine = $Name } }
function Ends([double]$Ms, [long]$Process) { At $Ms 4689 $Process }
function Reads([double]$Ms, [long]$Process, [string]$Name, [string]$File) { At $Ms 4663 $Process @{ ProcessName = "C:\$Name"; ObjectName = "$formal\$File"; AccessMask = '0x1' } }

$wrong = [Collections.Generic.List[string]]::new()
# 100 is the trial, 200 the installed app; 104 is the number that goes from one to the other.
function Try-It([string]$What, [string[]]$Expected, [object[]]$Then, [string[]]$Former = @()) {
    $script:records = @((Starts 0 $PID 100 'xiongbao-trial.exe'), (Starts 0 1 200 'xiongbao-device.exe')) + @($Then | ForEach-Object { $_ })
    $deeds = Get-Deeds 'xiongbao-trial.exe' 100 $zero
    $set = @($deeds.Former)
    $found = @($deeds.Objects) + @($deeds.Written) + @($deeds.Connections) + @($deeds.Names) | Where-Object { $_ }
    $same = "$($found -join '|')" -ceq "$($Expected -join '|')" -and "$($set -join '|')" -ceq "$($Former -join '|')"
    Write-Host "$($same ? 'PASS' : 'FAIL') $What$($same ? '' : "`n  found:    $($found -join ' | ')`n  expected: $($Expected -join ' | ')`n  kept apart: $($set -join ' | ')")"
    if (-not $same) { $wrong.Add($What) }
}
$roots = 'runner\runner-roots.json'
Try-It 'the trial reads the installed app: found' "xiongbao-trial-runner.exe 4663 0x1 $formal\$roots" @(
    (Starts 1000 100 104 'xiongbao-trial-runner.exe'), (Reads 1020 104 'xiongbao-trial-runner.exe' $roots), (Ends 1100 104))
Try-It 'the trial''s web view reads the installed app: found' "msedgewebview2.exe 4663 0x1 $formal\Preferences" @(
    (Starts 1000 100 104 'msedgewebview2.exe'), (Reads 1020 104 'msedgewebview2.exe' 'Preferences'), (Ends 1100 104))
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
Try-It 'what Windows itself does carries no program name: not the trial''s, and no error' @() @(
    (Starts 1000 100 104 'xiongbao-trial-runner.exe'), (At 1010 4663 4 @{ ProcessName = ''; ObjectName = "$formal\$roots"; AccessMask = '0x1' })
    (At 1011 5156 4 @{ DestAddress = '10.0.0.9'; DestPort = '443'; Protocol = '6' }), (Ends 1100 104))
function Other([double]$Ms, [string]$Name, [string]$Address) {
    At $Ms 4663 104 @{ ProcessName = "C:\$Name"; ObjectName = "C:\Users\a\AppData\$Name.txt"; AccessMask = '0x2' }
    At ($Ms + 1) 5156 104 @{ Application = "\device\c\$Name"; SourceAddress = '127.0.0.1'; SourcePort = '5000'; DestAddress = $Address; DestPort = '443'; Protocol = '6' }
}
Try-It 'writes, connections and names looked up, before and after the number changed hands: only the trial''s' @('xiongbao-trial-runner.exe C:\Users\a\AppData\xiongbao-trial-runner.exe.txt', 'xiongbao-trial-runner.exe 127.0.0.1:443', 'localhost') @(
    (Starts 900 200 104 'xiongbao-runner.exe'), (Other 980 'xiongbao-runner.exe' '10.0.0.9'), (At 985 3006 104 @{ Name = 'bot.example.com' }), (Ends 990 104)
    (Starts 1000 100 104 'xiongbao-trial-runner.exe'), (Other 1010 'xiongbao-trial-runner.exe' '127.0.0.1'), (At 1015 3006 104 @{ Name = 'localhost' }), (Ends 1100 104)) @('bot.example.com', 'xiongbao-runner.exe 5156 127.0.0.1:5000 10.0.0.9:443', 'xiongbao-runner.exe C:\Users\a\AppData\xiongbao-runner.exe.txt')
Try-It 'a write and a connection from before the number changed hands that name the trial''s own program: found' @('xiongbao-trial-runner.exe C:\Users\a\AppData\xiongbao-trial-runner.exe.txt', 'xiongbao-trial-runner.exe 10.0.0.9:443') @(
    (Starts 900 200 104 'xiongbao-runner.exe'), (Other 980 'xiongbao-trial-runner.exe' '10.0.0.9'), (Ends 990 104), (Starts 1000 100 104 'xiongbao-trial-runner.exe'), (Ends 1100 104))
Try-It 'an end that Windows dates after the next start takes nothing from the trial' @("msedgewebview2.exe 4663 0x1 $formal\Preferences", 'evil.example') @(
    (Starts 900 200 104 'msedgewebview2.exe'), (Ends 1005 104), (Starts 1000 100 104 'msedgewebview2.exe')
    (Reads 1003 104 'msedgewebview2.exe' 'Preferences'), (At 1004 3006 104 @{ Name = 'evil.example' }), (Ends 1100 104))

# The start-at-login key, in the trace: opened, asked for one value, closed.
function Asks([double]$Ms, [long]$Process, [string]$Value) {
    foreach ($step in @{ Id = 2; Fields = @{ KeyObject = '0x1'; Status = '0'; RelativeName = 'Software\Microsoft\Windows\CurrentVersion\Run' } }, @{ Id = 7; Fields = @{ KeyObject = '0x1'; ValueName = $Value } }, @{ Id = 13; Fields = @{ KeyObject = '0x1' } }) {
        $data = ($step.Fields.GetEnumerator() | ForEach-Object { "<Data Name='$($_.Key)'>$($_.Value)</Data>" }) -join ''
        [pscustomobject]@{ Id = $step.Id; ProcessId = $Process; TimeCreated = $zero.AddMilliseconds($Ms); Properties = @($step.Fields.Values | ForEach-Object { [pscustomobject]@{ Value = $_ } }) } |
            Add-Member -PassThru -MemberType ScriptMethod -Name ToXml -Value { "<Event><EventData>$data</EventData></Event>" }.GetNewClosure()
    }
}
$records = @((Starts 0 $PID 100 'xiongbao-trial.exe'), (Starts 900 200 104 'msedgewebview2.exe'), (Ends 990 104), (Starts 1000 100 104 'msedgewebview2.exe'), (Ends 1100 104))
$traced = @(Asks 980 104 'the installed app''s') + @(Asks 1050 104 'the trial''s') + @(Asks 1200 104 'somebody else''s')
$run = Read-RunKey 'trace' (Get-Deeds 'xiongbao-trial.exe' 100 $zero).Lives
$same = $run.Opened -eq 1 -and "$($run.Asked)" -ceq 'the trial''s'
Write-Host "$($same ? 'PASS' : 'FAIL') what was asked of the start-at-login key, before, while and after the trial had the number: only the trial's$($same ? '' : "`n  found: opened $($run.Opened), asked $($run.Asked -join ' | ')")"
if (-not $same) { $wrong.Add('start-at-login key') }
if ($wrong) { throw "$($wrong.Count) wrong, see FAIL above." }
