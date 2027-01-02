#Requires -Version 7.4
# The trial beside the installed 0.2.28, on one Windows account: what the trial touches, and what is left of
# it. For a clean machine only, as administrator; it leaves nothing installed.
#
#   isolation-windows.ps1 -Package TRIAL.zip -Formal SETUP.exe -Evidence FILE [-Shots DIR]
#
# The installed app is the published installer, paired with a stand-in server, with a folder, its web view's
# profile and its start-at-login entry. Both apps run with an ordinary program's rights, not this script's
# (ordinary.cs says why). Windows' own auditing then says of every program the trial starts
# which files and registry keys of the installed app it opened, and where it connected to; a program that
# does open them has to show up first, or an empty list would prove nothing. Next to that, everything the
# installed app and the account keep is compared before and after.
#
#   Round A, the installed app closed: the trial is unpacked, opened against a hostile environment (a proxy,
#   the variables that name another data folder), used and closed. Nothing of the installed app may differ,
#   times included.
#   Round B, both open: neither ends, disconnects or opens the other; 0.2.28 installed again over itself
#   leaves the trial alone; the trial opened beside a running 0.2.28, closed, and its folder deleted leaves
#   the installed app connected.
#
# Not covered here: SmartScreen and antivirus prompts on a downloaded file, and a person's own eyes.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Package,
    [Parameter(Mandatory)][string]$Formal,
    [Parameter(Mandatory)][string]$Evidence,
    [string]$Shots = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$product = '熊宝数字员工 设备端'
$installed = Join-Path $env:LOCALAPPDATA $product
$exe = Join-Path $installed 'xiongbao-device.exe'
$data = Join-Path $env:APPDATA 'com.xiongbao.device'
$local = Join-Path $env:LOCALAPPDATA 'com.xiongbao.device'
$version = 'Software\Microsoft\Windows\CurrentVersion'
$formalPort = 4790
$cdp = 9333
$server = 'http://localhost:3775'
$trapPort = 3776
$everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$desktop = Join-Path $env:USERPROFILE 'Desktop\熊宝 试用'
$work = Join-Path $env:SystemDrive '\trial-work'
foreach ($path in $data, $local, $installed, $desktop, $work) {
    if (Test-Path -LiteralPath $path) { throw "$path already exists: this is not a clean machine." }
}
New-Item -ItemType Directory -Path (Split-Path $Evidence) -Force | Out-Null

function Say([string]$Line) { $Line | Tee-Object -FilePath $Evidence -Append -Encoding utf8NoBOM | Write-Host }
function Assert-That($Holds, [string]$Line, $Found) {
    if (-not $Holds) { throw "$Line（实际：$($Found | Out-String)）" }
    Say "PASS $Line"
}
# For what is read at the end: all of it is said, and the run fails after that.
$failed = [Collections.Generic.List[string]]::new()
function Test-That($Holds, [string]$Line, $Found) {
    if ($Holds) { Say "PASS $Line"; return }
    $failed.Add($Line)
    Say "FAIL $Line（实际：$($Found | Out-String)）"
}
function Wait-Until([int]$Seconds, [scriptblock]$Is) {
    $until = (Get-Date).AddSeconds($Seconds)
    do {
        $value = & $Is
        if ($value) { return $value }
        Start-Sleep -Milliseconds 300
    } while ((Get-Date) -lt $until)
}

# --- the account, as it has to stay ---

function Get-Files([string[]]$Folders) {
    foreach ($folder in $Folders) {
        foreach ($item in @(Get-Item -LiteralPath $folder -Force) + @(Get-ChildItem -LiteralPath $folder -Recurse -Force)) {
            $hash = if (-not $item.PSIsContainer) { (Get-FileHash -LiteralPath $item.FullName).Hash }
            "file|$($item.FullName)|$($item.CreationTimeUtc.Ticks)|$($item.LastWriteTimeUtc.Ticks)|$hash"
        }
    }
}
function Get-Key([string]$Path, [switch]$Recurse) {
    $keys = @(Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue)
    if ($keys -and $Recurse) { $keys += @(Get-ChildItem -LiteralPath $Path -Recurse -ErrorAction SilentlyContinue) }
    foreach ($key in $keys) {
        "key|$($key.Name)"
        foreach ($name in $key.GetValueNames()) {
            "value|$($key.Name)|$name|$($key.GetValueKind($name))|$($key.GetValue($name, $null, 'DoNotExpandEnvironmentNames') -join ' ')"
        }
    }
}
function Get-MakerKey {
    Get-ChildItem -Path 'HKCU:\Software' -ErrorAction SilentlyContinue |
        ForEach-Object { Get-Item -LiteralPath "$($_.PSPath)\$product" -ErrorAction SilentlyContinue }
}
# Everything about starting, links and credentials that a program could have put on the account.
function Get-Account {
    foreach ($hive in 'HKCU:', 'HKLM:') { foreach ($key in 'Run', 'RunOnce', 'Explorer\StartupApproved') { Get-Key "$hive\$version\$key" -Recurse } }
    Get-Key "HKCU:\$version\Uninstall" -Recurse
    Get-MakerKey | ForEach-Object { Get-Key $_.PSPath -Recurse }
    Get-ChildItem -LiteralPath 'HKCU:\Software\Classes' -ErrorAction SilentlyContinue | ForEach-Object { "class|$($_.PSChildName)|$((Get-Item -LiteralPath "$($_.PSPath)\shell\open\command" -ErrorAction SilentlyContinue)?.GetValue(''))" }
    cmdkey /list | Where-Object { $_.Trim() } | ForEach-Object { "credential|$($_.Trim())" }
    foreach ($folder in 'Startup', 'CommonStartup', 'Programs', 'Desktop') {
        Get-ChildItem -LiteralPath ([Environment]::GetFolderPath($folder)) -Force -File | ForEach-Object { "shortcut|$($_.FullName)|$($_.LastWriteTimeUtc.Ticks)|$((Get-FileHash -LiteralPath $_.FullName).Hash)" }
    }
    Get-ScheduledTask | Where-Object { ($_.Actions | Out-String) -match 'xiongbao|熊宝' } | ForEach-Object { "task|$($_.TaskPath)$($_.TaskName)" }
}
function Assert-Same([string[]]$Before, [string[]]$After, [string]$Line) {
    $differs = @(Compare-Object -ReferenceObject $Before -DifferenceObject $After -CaseSensitive | ForEach-Object { "$($_.SideIndicator) $($_.InputObject)" })
    Assert-That (-not $differs) "$Line（$($Before.Count) 项）" $differs
}
# What of the installed app stays the same while it is itself open: its programs and what the person set up.
function Get-Kept {
    Get-ChildItem -LiteralPath $installed -File | ForEach-Object { "$($_.Name)|$((Get-FileHash -LiteralPath $_.FullName).Hash)" }
    foreach ($file in 'device.json', 'runner\runner-state.json', 'runner\runner-roots.json', 'runner\runner-apps.json') {
        "$file|$((Get-FileHash -LiteralPath (Join-Path $data $file)).Hash)"
    }
}
# Every key of the account's registry with the lines under it, for a list of what changed at all.
function Export-Account {
    $file = Join-Path ([IO.Path]::GetTempPath()) "account-$([Guid]::NewGuid()).reg"
    & reg.exe export HKCU $file /y | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'HKCU could not be exported.' }
    $keys = [Collections.Generic.Dictionary[string, string]]::new()
    $key = ''
    $lines = [Text.StringBuilder]::new()
    foreach ($line in [IO.File]::ReadLines($file)) {
        if ($line.StartsWith('[')) {
            if ($key) { $keys[$key] = $lines.ToString() }
            $key = $line.Trim('[', ']')
            $null = $lines.Clear()
        } else { $null = $lines.AppendLine($line) }
    }
    if ($key) { $keys[$key] = $lines.ToString() }
    Remove-Item -LiteralPath $file
    $keys
}

# --- Windows' own record of who opened what ---

function Start-Audit {
    & wevtutil.exe sl Security /ms:1073741824
    if ($LASTEXITCODE -ne 0 -or (Get-WinEvent -ListLog Security).MaximumSizeInBytes -lt 1GB) { throw 'The security log could not be made larger.' }
    # Names are looked up by a service, so the connections do not say whose they are; this log does.
    & wevtutil.exe sl $lookups /e:true /ms:268435456 /q:true
    if ($LASTEXITCODE -ne 0 -or (Get-WinEvent -ListLog $lookups).MaximumSizeInBytes -lt 256MB) { throw 'The log of name lookups could not be turned on.' }
    # File system, registry, handles, processes started and ended, connections. By number: names are translated.
    foreach ($kind in '921D', '921E', '9223', '922B', '922C', '9226') {
        & auditpol.exe /set "/subcategory:{0CCE$kind-69AE-11D9-BED3-505054503030}" /success:enable /failure:enable | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Auditing $kind could not be turned on." }
    }
    New-ItemProperty -Path (New-Item -Path "HKLM:\$version\Policies\System\Audit" -Force).PSPath -Name ProcessCreationIncludeCmdLine_Enabled -Value 1 -PropertyType DWord -Force | Out-Null
    # Whatever is done to the installed app's own folders, and whatever is written anywhere in AppData.
    foreach ($folder in $installed, $data, $local) { Set-FolderAudit $folder 'FullControl' }
    foreach ($folder in $env:APPDATA, $env:LOCALAPPDATA) { Set-FolderAudit $folder 'CreateFiles, CreateDirectories, Delete, DeleteSubdirectoriesAndFiles' }
    # The two keys above the installed app's own, for it makes its own anew when it is installed again.
    $keys = @("HKCU:\$version\Run", "HKCU:\$version\Uninstall") + @(Get-MakerKey | ForEach-Object PSParentPath)
    foreach ($path in $keys) {
        $acl = Get-Acl -LiteralPath $path -Audit
        $acl.AddAuditRule([Security.AccessControl.RegistryAuditRule]::new($everyone, 'FullControl', 'ContainerInherit', 'None', 'Success, Failure'))
        # Not `-LiteralPath`: with it, Set-Acl looks for a registry key under the name of its drive twice.
        Set-Acl -Path $path -AclObject $acl
    }
}
function Set-FolderAudit([string]$Folder, [Security.AccessControl.FileSystemRights]$Rights) {
    $item = [IO.DirectoryInfo]::new($Folder)
    $acl = [IO.FileSystemAclExtensions]::GetAccessControl($item, 'Audit')
    $acl.AddAuditRule([Security.AccessControl.FileSystemAuditRule]::new($everyone, $Rights, 'ContainerInherit, ObjectInherit', 'None', 'Success, Failure'))
    [IO.FileSystemAclExtensions]::SetAccessControl($item, $acl)
}

$lookups = 'Microsoft-Windows-DNS-Client/Operational'
$fields = 'ProcessId', 'ProcessID', 'NewProcessId', 'ProcessName', 'NewProcessName', 'CommandLine', 'ObjectName', 'ObjectValueName', 'AccessMask', 'Application', 'DestAddress', 'DestPort', 'SourceAddress', 'SourcePort', 'Protocol'
function Read-Audit([int[]]$Ids, [datetime]$From) {
    $selector = [Diagnostics.Eventing.Reader.EventLogPropertySelector]::new([string[]]($fields | ForEach-Object { "Event/EventData/Data[@Name='$_']" }))
    $query = "*[System[($(($Ids | ForEach-Object { "EventID=$_" }) -join ' or ')) and TimeCreated[@SystemTime>='$($From.ToUniversalTime().ToString('o'))']]]"
    $reader = [Diagnostics.Eventing.Reader.EventLogReader]::new([Diagnostics.Eventing.Reader.EventLogQuery]::new('Security', 'LogName', $query))
    try {
        while ($record = $reader.ReadEvent()) {
            $values = $record.GetPropertyValues($selector)
            $entry = @{ Id = $record.Id; At = $record.TimeCreated.ToUniversalTime() }
            foreach ($i in 0..($fields.Count - 1)) { if ($null -ne $values[$i]) { $entry[$fields[$i]] = $values[$i] } }
            # A hash table does not tell ProcessId from ProcessID, which is what the connections call it.
            $entry.ProcessId = [long]"$($values[0] ?? $values[1])"
            $entry
            $record.Dispose()
        }
    } finally { $reader.Dispose() }
}

# What `Program`, started from here as `Roots`, and everything it started did: the installed app's files and keys it
# opened, the connections it made, the names it looked up, the programs, and what it wrote elsewhere in AppData.
# `Running` are processes seen running as theirs, which have to be among them.
$formalObjects = 'com\.xiongbao\.device(\\|$)|熊宝数字员工 设备端(\\|\.lnk|$)|\\CurrentVersion\\Run(\\|$)'
# The start-at-login entries of all the account's programs are values of one key. Microsoft's web view opens it
# to ask for its own, whoever it works for and whatever switch it is given; so that is counted apart, and
# Read-RunKey says which values were asked for. Any other way into the key is a finding.
$webViewRun = '^msedgewebview2\.exe 46(56|63) 0x1 \\REGISTRY\\USER\\[^\\]+\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run$'
function Get-Deeds([string]$Program, [int[]]$Roots, [datetime]$From, [int[]]$Running = @()) {
    Start-Sleep -Seconds 2
    # A process number is used again once its process has ended, so each is one only between two moments. A record
    # may be a little older than the start it belongs to, but not older than the end of whoever had the number
    # before: what that one did last, a few milliseconds earlier, is not this one's.
    $alive = @{}
    $ended = @{}
    $gaps = [Collections.Generic.List[double]]::new()
    $back = [Collections.Generic.List[double]]::new()
    $at = [datetime]::MinValue
    $lives = [Collections.Generic.List[object]]::new()
    $programs = [Collections.Generic.List[object]]::new()
    foreach ($event in Read-Audit 4688, 4689 $From) {
        if ($event.At -lt $at) { $back.Add(($at - $event.At).TotalMilliseconds) }
        $at = $event.At
        if ($event.Id -eq 4689) {
            $ended[$event.ProcessId] = $event.At
            if ($alive[$event.ProcessId]) { $alive[$event.ProcessId].To = $event.At; $alive.Remove($event.ProcessId) }
            continue
        }
        $new = [long]"$($event.NewProcessId)"
        $early = $event.At.AddMilliseconds(-50)
        $since = $early
        if ($ended[$new]) {
            $gaps.Add(($event.At - $ended[$new]).TotalMilliseconds)
            if ($ended[$new] -ge $early -and $ended[$new] -le $event.At) { $since = $ended[$new].AddTicks(1) }
        }
        if (-not ($new -in $Roots -and $event.ProcessId -eq $PID -and (Split-Path -Leaf $event.NewProcessName) -eq $Program) -and -not $alive[$event.ProcessId]) { continue }
        $life = @{ Process = $new; Early = $early; From = $since; To = [datetime]::MaxValue }
        $alive[$new] = $life
        $lives.Add($life)
        $programs.Add(@{ Path = $event.NewProcessName; Command = $event.CommandLine })
    }
    $of = @{}
    foreach ($life in $lives) { $of[$life.Process] = @($of[$life.Process]) + $life }
    $lost = @($Roots) + @($Running) | Where-Object { -not $of[[long]$_] }
    if ($lost) { throw "Windows recorded no start of $($lost -join ', ') by these programs." }
    # Whether a record is theirs: true, or false if it is a little older than their start and was left by whoever
    # had the number before, or nothing. One that itself names one of these programs is theirs either way.
    $own = "$([IO.Path]::GetFileNameWithoutExtension($Program))*"
    $its = {
        param($event, [string]$by)
        $before = $false
        foreach ($life in $of[$event.ProcessId]) {
            if (-not $life -or $event.At -lt $life.Early -or $event.At -gt $life.To) { continue }
            if ($event.At -ge $life.From -or $by -like $own) { return $true }
            $before = $true
        }
        if ($before) { return $false }
    }
    $former = [Collections.Generic.HashSet[string]]::new()
    $objects = [Collections.Generic.HashSet[string]]::new()
    $written = [Collections.Generic.HashSet[string]]::new()
    $seen = 0
    $runs = 0
    foreach ($event in Read-Audit 4656, 4657, 4663 $From) {
        $seen++
        # Not `Split-Path`, which throws on no name: what Windows itself does to a file has none.
        $by = "$($event.ProcessName)" -replace '^.*\\'
        $theirs = & $its $event $by
        if ($null -eq $theirs) { continue }
        $mask = [long]"$($event.AccessMask ?? 0)"
        if ("$($event.ObjectName)" -match $formalObjects) {
            $deed = ('{0} {1} 0x{2:x} {3} {4}' -f $by, $event.Id, $mask, $event.ObjectName, $event.ObjectValueName).Trim()
            if (-not $theirs) { $null = $former.Add($deed) }
            elseif ($deed -notmatch $webViewRun) { $null = $objects.Add($deed) } elseif ($event.Id -eq 4656) { $runs++ }
        }
        elseif ($event.Id -eq 4663 -and ($mask -band 0x10046)) { $null = ($theirs ? $written : $former).Add("$by $($event.ObjectName)") }
    }
    $connections = [Collections.Generic.HashSet[string]]::new()
    $open = [Collections.Generic.HashSet[string]]::new()
    $taken = [Collections.Generic.HashSet[string]]::new()
    $talk = [Collections.Generic.HashSet[string]]::new()
    foreach ($event in Read-Audit 5154, 5156, 5157, 5158 $From) {
        $by = "$($event.Application)" -replace '^.*\\'
        $theirs = & $its $event $by
        if ($null -eq $theirs) { continue }
        if (-not $theirs) { $null = $former.Add("$by $($event.Id) $($event.SourceAddress):$($event.SourcePort) $($event.DestAddress):$($event.DestPort)") }
        elseif ($event.Id -in 5156, 5157) {
            $null = $connections.Add("$by $($event.DestAddress):$($event.DestPort)")
            if ("$($event.Protocol)" -eq '17') { $null = $talk.Add("$by UDP $($event.DestAddress):$($event.DestPort)") }
        }
        elseif ($event.Id -eq 5154) { $null = $open.Add("$by $($event.SourceAddress):$($event.SourcePort)") }
        # For UDP there is no listening, only the port taken.
        elseif ("$($event.Protocol)" -eq '17') { $null = $taken.Add("$by UDP $($event.SourceAddress):$($event.SourcePort)") }
    }
    $names = [Collections.Generic.HashSet[string]]::new()
    foreach ($record in Get-WinEvent -FilterHashtable @{ LogName = $lookups; Id = 3006; StartTime = $From } -ErrorAction SilentlyContinue) {
        $theirs = & $its @{ ProcessId = [long]$record.ProcessId; At = $record.TimeCreated.ToUniversalTime() }
        if ($null -ne $theirs) { $null = ($theirs ? $names : $former).Add("$($record.Properties[0].Value)") }
    }
    if ($former.Count) {
        Say "INFO 审计：有 $($former.Count) 条记录，是 $Program 这边的程序接手进程号以前、上一个程序留下的，不算在它头上："
        $former | Sort-Object | ForEach-Object { Say "       $_" }
    }
    [pscustomobject]@{ Lives = $lives; Programs = $programs; RunOpened = $runs; Objects = @($objects | Sort-Object); Written = @($written | Sort-Object); Connections = @($connections | Sort-Object); Listening = @($open | Sort-Object); Udp = @($taken | Sort-Object); UdpTalk = @($talk | Sort-Object); Names = @($names | Sort-Object); Seen = $seen; Gaps = @($gaps | Sort-Object); Back = @($back | Sort-Object -Descending); Former = @($former | Sort-Object) }
}
# What these processes asked of the start-at-login key while `Trace` was written: how often it was opened, and each
# value asked for by name. Anything else done to it is named by its event's number. `Lives` are as in Get-Deeds.
function Read-RunKey([string]$Trace, $Lives) {
    $opened = 0
    $asked = [Collections.Generic.List[string]]::new()
    foreach ($life in $Lives) {
        $held = [Collections.Generic.HashSet[string]]::new()
        foreach ($record in Get-WinEvent -Path $Trace -Oldest -FilterXPath "*[System[Execution[@ProcessID=$($life.Process)]]]" -ErrorAction SilentlyContinue) {
            $at = $record.TimeCreated.ToUniversalTime()
            if ($at -lt $life.From -or $at -gt $life.To) { continue }
            $opens = $record.Id -in 1, 2 -and @($record.Properties | Where-Object { "$($_.Value)" -match '(^|\\)CurrentVersion\\Run$' })
            if (-not $opens -and -not $held.Count) { continue }
            $of = @{}
            foreach ($field in ([xml]$record.ToXml()).Event.EventData.Data) { $of[$field.Name] = $field.'#text' }
            if ($opens) { if ($of.Status -eq '0') { $opened++; $null = $held.Add($of.KeyObject) } }
            elseif (-not $held.Contains("$($of.KeyObject)")) { continue }
            elseif ($record.Id -eq 13) { $null = $held.Remove($of.KeyObject) }
            else { $asked.Add(($record.Id -eq 7 ? "$($of.ValueName)" : "事件 $($record.Id)")) }
        }
    }
    [pscustomobject]@{ Opened = $opened; Asked = @($asked) }
}
# No port anyone could reach. The client's network library takes a UDP port of this computer's own address for
# a moment to wake Windows' sockets, and the web view one of any address, to ask Windows whether there is a way
# out by IPv6: neither has a switch, and neither sends anything, which is what is looked at.
function Test-Ports($Deeds, [string[]]$Expected, [string]$Line) {
    $more = @($Deeds.Listening | Where-Object { $_ -notin $Expected })
    $wide = @($Deeds.Udp | Where-Object { $_ -notmatch ' UDP 127\.0\.0\.1:\d+$' -and $_ -notmatch '^msedgewebview2\.exe UDP ::' })
    $missing = @($Expected | Where-Object { $_ -notin $Deeds.Listening })
    Test-That (-not $more -and -not $wide -and -not $missing -and -not $Deeds.UdpTalk) $Line (@('多开的') + $more + $wide + '没开的' + $missing + 'UDP 收发' + $Deeds.UdpTalk)
}
# Who else opened the installed app's files since then. What a program has through a share, Windows itself
# (process 4, which has no name) opens for it, and connects to port 445 for it.
function Get-Others([datetime]$From) {
    Read-Audit 4663, 5156 $From | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object {
        $by = $_.ProcessId -eq 4 ? 'Windows' : "$($_.ProcessId) $(("$($_.Application ?? $_.ProcessName)" -split '\\')[-1])"
        if ($_.Id -eq 5156) { if ("$($_.DestPort)" -eq '445') { "$by 共享 $($_.DestAddress)" } }
        elseif ("$($_.ObjectName)" -match $formalObjects) { $_.ProcessId -eq 4 ? "$by $($_.ObjectName)" : $by }
    } | Group-Object | ForEach-Object { "$($_.Name)（$($_.Count) 次）" }
}
# The control: a program that does what the trial must not has to be found out, or finding nothing says nothing.
function Assert-Recorded([string]$When) {
    $from = Get-Date
    $script = Join-Path ([IO.Path]::GetTempPath()) 'trial-control.cmd'
    @(
        '@type "%APPDATA%\com.xiongbao.device\device.json" >nul', '@type "%CONTROL_PROFILE%" >nul', '@type "%CONTROL_PROGRAM%" >nul'
        "@reg query `"HKCU\$version\Run`" >nul", "@reg query `"HKCU\$version\Uninstall\%CONTROL_PRODUCT%`" >nul", '@reg query "%CONTROL_MAKER%" >nul'
        '@ping -n 1 trial-control.invalid >nul', "@curl -s --noproxy * $trap/control >nul"
    ) | Set-Content -LiteralPath $script -Encoding ascii
    $control = Start-Process -FilePath cmd.exe -ArgumentList '/c', $script -PassThru -Wait -WindowStyle Hidden -Environment @{
        CONTROL_PROFILE = (Get-ChildItem -LiteralPath (Join-Path $local 'EBWebView\Default') -File | Select-Object -First 1 -ExpandProperty FullName)
        CONTROL_PROGRAM = Join-Path $installed 'uninstall.exe'
        CONTROL_PRODUCT = $product
        CONTROL_MAKER   = (Get-MakerKey).Name
    }
    $found = Get-Deeds 'cmd.exe' $control.Id $from
    $all = $found.Objects + $found.Connections + $found.Names
    $missed = @(
        'cmd\.exe 4663 0x1 .*\\device\.json$', 'cmd\.exe 4663 0x1 .*\\EBWebView\\Default\\', 'cmd\.exe 4663 0x1 .*\\uninstall\.exe$'
        'reg\.exe 46(56|63) .*\\CurrentVersion\\Run$', "reg\.exe 46(56|63) .*\\Uninstall\\$product`$", "reg\.exe 46(56|63) .*(?<!Uninstall)\\$product`$"
        '^trial-control\.invalid$', "curl\.exe $([regex]::Escape($address)):$trapPort`$"
    ) | Where-Object { -not ($all -match $_) }
    Assert-That (-not $missed) "对照（$When）：另一个程序读正式版的配对、网页数据、程序和三处注册表，查外部域名，连外部地址，样样都被 Windows 记下来了" ($missed + '---' + $all)
}

# --- the two apps ---

# What 「全部解压缩」 does. It goes on by itself, so it is done when every byte is there.
function Expand-ByExplorer {
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    $whole = ($archive.Entries | Measure-Object Length -Sum).Sum
    $archive.Dispose()
    $shell = New-Object -ComObject Shell.Application
    $shell.NameSpace([string]$desktop).CopyHere($shell.NameSpace([string]$zip).Items(), 0x614)
    $size = { (Get-ChildItem -LiteralPath $desktop -Recurse -File | Measure-Object Length -Sum).Sum }
    if (-not (Wait-Until 60 { (& $size) -eq $whole })) { throw "Explorer unpacked $(& $size) of $whole bytes." }
}

function Get-Seen { (Invoke-RestMethod -NoProxy -Uri "http://127.0.0.1:$formalPort/seen" -TimeoutSec 5) | ForEach-Object { $_ } }
function Get-Trial { Invoke-RestMethod -NoProxy -Uri "http://127.0.0.1:3775/__seen" -TimeoutSec 5 }
function Get-Ids([string]$Name) { @(Get-Process -Name $Name -ErrorAction SilentlyContinue | ForEach-Object Id | Sort-Object) }
# The runner that keeps the connection, not the short commands the window starts of the same file.
function Get-Connected([string]$Name) {
    @(Get-CimInstance Win32_Process -Filter "Name='$Name.exe'" | Where-Object { $_.CommandLine -match ' --server ' } | ForEach-Object { [int]$_.ProcessId } | Sort-Object)
}
function Get-FormalIds { @(Get-Ids 'xiongbao-device') + @(Get-Connected 'xiongbao-runner') }
function Get-TrialIds { @(Get-Ids 'xiongbao-trial') + @(Get-Connected 'xiongbao-trial-runner') }
function Get-WebViews([string]$Folder) {
    @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { "$($_.CommandLine)".Contains($Folder, 'OrdinalIgnoreCase') })
}

function Start-Formal {
    $since = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $formals.Add([Ordinary]::Open($exe, @{}).Id)
    $link = Wait-Until 90 { Get-Seen | Where-Object { $_.at -gt $since -and $_.up } | Select-Object -Last 1 }
    if (-not $link) { throw 'The installed 0.2.28 did not come online within 90 s.' }
    $link
}
function Stop-Formal {
    Get-Process -Name 'xiongbao-device', 'xiongbao-runner', 'agent-desktop' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    if (-not (Wait-Until 20 { -not (Get-Ids 'xiongbao-device') -and -not (Get-Ids 'xiongbao-runner') -and -not (Get-WebViews 'com.xiongbao.device') })) { throw 'The installed app did not end.' }
}
# With what a computer could have set that would lead it astray, and the port its buttons are pressed through.
function Start-Trial {
    $process = [Ordinary]::Open($trial, @{
            HTTP_PROXY                            = $trap
            HTTPS_PROXY                           = $trap
            ALL_PROXY                             = $trap
            XIONGBAO_RUNNER_DATA_DIR              = Join-Path $data 'runner'
            XIONGBAO_SERVER_URL                   = $trap
            WEBVIEW2_USER_DATA_FOLDER             = $local
            WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$cdp"
        })
    $trials.Add($process.Id)
    $process
}
# The trial's processes as they are now. Windows' record of what they started has to have every one.
function Save-Running {
    foreach ($id in @(Get-Process -Name 'xiongbao-trial*' | ForEach-Object Id) + @(Get-WebViews $folder | ForEach-Object { [int]$_.ProcessId })) { $null = $running.Add($id) }
}
function Invoke-Driver([string]$Scenario) {
    & bun (Join-Path $PSScriptRoot 'drive-windows.ts') $Scenario --cdp $cdp --server $server --away $trap --work $work --trial $folder --installed $data --refuse ($refused -join '|') --shots $Shots | ForEach-Object { Say $_ }
    if ($LASTEXITCODE -ne 0) { throw "The trial's window: '$Scenario' did not go as it should." }
    if ($Scenario -ne 'quit') { Save-Running }
}
function Stop-Trial {
    Invoke-Driver quit
    $gone = Wait-Until 20 { if (-not (Get-Ids 'xiongbao-trial') -and -not (Get-Ids 'xiongbao-trial-runner') -and -not (Get-WebViews $folder)) { 'gone' } }
    Assert-That $gone '点「退出试用版」：客户端、runner、网页进程都结束了' (Get-Process -Name 'xiongbao-trial*' -ErrorAction SilentlyContinue)
}
function Assert-Opens-Once([string]$File, [string]$Name, [string]$Line) {
    $before = Get-Ids $Name
    $second = if ($Name -ceq 'xiongbao-trial') { Start-Trial } else { [Ordinary]::Open($File, @{}) }
    $ended = $second.WaitForExit(20000)
    Assert-That ($ended -and -not (Compare-Object $before (Get-Ids $Name))) $Line (Get-Ids $Name)
}

# When something failed: what there was to see of the trial.
function Show-Trial {
    Get-Process -Name 'xiongbao*' -ErrorAction SilentlyContinue | Format-List Id, Name, StartTime, Path, Responding, MainWindowTitle | Out-String | Write-Host
    Get-CimInstance Win32_Process | Where-Object Name -match '^(xiongbao|msedgewebview2)' | ForEach-Object { "$($_.ProcessId) of $($_.ParentProcessId): $($_.CommandLine)" } | Write-Host
    Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -in $cdp, 3775, $trapPort, $formalPort | Format-Table LocalAddress, LocalPort, OwningProcess | Out-String | Write-Host
    if ($folder -and (Test-Path -LiteralPath $folder)) {
        Get-ChildItem -LiteralPath $folder -Recurse -Depth 3 -Force | Select-Object -First 80 | ForEach-Object { "$($_.Length) $($_.FullName)" } | Write-Host
        $log = Join-Path $folder 'data\logs\runner.log'
        if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 40 -Encoding utf8 | Write-Host }
    }
    if ($Shots) {
        Add-Type -AssemblyName System.Windows.Forms, System.Drawing
        $screen = [Windows.Forms.SystemInformation]::VirtualScreen
        $picture = [Drawing.Bitmap]::new($screen.Width, $screen.Height)
        [Drawing.Graphics]::FromImage($picture).CopyFromScreen($screen.Location, [Drawing.Point]::Empty, $screen.Size)
        $picture.Save((Join-Path $Shots 'failed.png'))
    }
}

Add-Type -Path (Join-Path $PSScriptRoot 'ordinary.cs')
$started = [Collections.Generic.List[object]]::new()
$trials = [Collections.Generic.List[int]]::new()
$formals = [Collections.Generic.List[int]]::new()
$running = [Collections.Generic.HashSet[int]]::new()
$settings = "HKCU:\$version\Internet Settings"
$loopback = ' (127\.\d+\.\d+\.\d+|::1):\d+$'
$proxy = Get-ItemProperty -LiteralPath $settings
try {
    # Another address of this very computer: whatever reaches it did not stay on localhost.
    $address = Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.AddressState -eq 'Preferred' -and $_.IPAddress -notmatch '^(127|169\.254)\.' } | Select-Object -First 1 -ExpandProperty IPAddress
    $trap = "http://${address}:$trapPort"
    $standIn = Join-Path $PSScriptRoot 'stand-in.ts'
    $started.Add((Start-Process -FilePath bun -ArgumentList $standIn, '--port', '3775' -PassThru -NoNewWindow))
    $started.Add((Start-Process -FilePath bun -ArgumentList $standIn, '--port', $trapPort, '--host', $address -PassThru -NoNewWindow))
    $started.Add((Start-Process -FilePath bun -ArgumentList (Join-Path $PSScriptRoot '../../../scripts/ci/device-upgrade-server.ts'), $formalPort -PassThru -NoNewWindow))
    foreach ($up in { Get-Trial }, { Get-Seen; $true }, { Invoke-RestMethod -NoProxy -Uri "$trap/__seen" -TimeoutSec 5 }) {
        if (-not (Wait-Until 20 { try { & $up } catch { $null } })) { throw "A stand-in server did not start: $up" }
    }

    # --- the installed app, set up and used ---
    $run = Start-Process -FilePath $Formal -ArgumentList '/S' -Wait -PassThru
    if ($run.ExitCode -ne 0) { throw "The installer of 0.2.28 exited $($run.ExitCode)." }
    $actual = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion.Trim()
    if ($actual -cne '0.2.28') { throw "$exe is $actual, not 0.2.28." }
    New-Item -ItemType Directory -Path (Join-Path $data 'runner'), (Join-Path $env:SystemDrive '\formal-work'), $work -Force | Out-Null
    @{ server = "http://127.0.0.1:$formalPort"; name = 'formal' } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $data 'device.json') -Encoding utf8NoBOM
    @{ deviceId = 'formal'; token = 'formal-token'; server = "http://127.0.0.1:$formalPort" } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $data 'runner\runner-state.json') -Encoding utf8NoBOM
    & (Join-Path $installed 'xiongbao-runner.exe') --data-dir (Join-Path $data 'runner') --add-root "work=$(Join-Path $env:SystemDrive '\formal-work')" | Write-Host
    if ($LASTEXITCODE -ne 0) { throw "--add-root exited $LASTEXITCODE" }
    '{ "apps": [] }' | Set-Content -LiteralPath (Join-Path $data 'runner\runner-apps.json') -Encoding utf8NoBOM
    if (-not (Test-Path -LiteralPath "HKCU:\$version\Run")) { New-Item -Path "HKCU:\$version\Run" | Out-Null }
    New-ItemProperty -LiteralPath "HKCU:\$version\Run" -Name 'xiongbao-device' -Value "`"$exe`" --autostart" -Force | Out-Null
    & cmdkey.exe /generic:xiongbao-formal-canary /user:formal /pass:canary | Out-Null
    $null = Start-Formal
    if (-not (Wait-Until 30 { Test-Path -LiteralPath (Join-Path $local 'EBWebView\Default') })) { throw 'The installed app has no web view profile.' }
    Start-Sleep -Seconds 3
    Say "PASS 正式版 0.2.28（发布页的安装包，$((Get-FileHash -LiteralPath $Formal).Hash.ToLowerInvariant())）：已安装、配对、上线，有文件夹、网页数据、开机启动"
    Stop-Formal

    # --- the trial, unpacked as a person does it ---
    New-Item -ItemType Directory -Path $desktop -Force | Out-Null
    $zip = (Get-Item -LiteralPath $Package).FullName
    Say "INFO 试用包 $(Split-Path -Leaf $zip)，SHA-256 $((Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant())"
    Expand-ByExplorer
    $folder = (Get-ChildItem -LiteralPath $desktop -Directory).FullName
    $trial = Join-Path $folder 'xiongbao-trial.exe'
    $names = (Get-ChildItem -LiteralPath $folder | ForEach-Object Name | Sort-Object) -join '，'
    Assert-That ((Test-Path -LiteralPath $trial) -and (Test-Path -LiteralPath (Join-Path $folder '说明.txt'))) "用资源管理器解压到带中文和空格的文件夹：$names" $names
    $refused = $data, $installed, $local, $env:APPDATA, $env:LOCALAPPDATA, $env:USERPROFILE, "$env:SystemDrive\", "\\localhost\$($data.Replace(':', '$'))", $folder

    $formals.Clear()
    $audited = Get-Date
    Start-Audit
    # A person's own proxy, set for the whole account.
    Set-ItemProperty -LiteralPath $settings -Name ProxyServer -Value "${address}:$trapPort"
    Set-ItemProperty -LiteralPath $settings -Name ProxyEnable -Value 1

    Assert-Recorded '开始时'

    # --- Round A: the installed app closed ---
    $files = Get-Files $installed, $data, $local
    $account = Get-Account
    $registry = Export-Account
    Say "INFO 甲轮：正式版关着，只开试用版"
    $from = Get-Date
    $null = Start-Trial
    Invoke-Driver first
    Assert-Opens-Once $trial 'xiongbao-trial' '再双击一次试用版：不会开出第二个'
    Assert-That (-not (Get-Ids 'xiongbao-device') -and -not (Get-Ids 'xiongbao-runner')) '试用版没有把正式版叫起来' (Get-Process -Name 'xiongbao*')
    Assert-That ((Get-WebViews (Join-Path $folder 'data\webview')).Count -gt 0 -and -not (Get-WebViews 'com.xiongbao.device')) '试用版的网页数据在它自己的文件夹里' (Get-WebViews 'xiongbao' | ForEach-Object CommandLine)
    Stop-Trial
    $others = @(Get-Others $from)
    Assert-Same $files (Get-Files $installed, $data, $local) '甲轮之后，正式版的程序、配对、登录、网页数据逐个文件一致，连修改时间都没变'
    Assert-Same $account (Get-Account) '甲轮之后，开机启动、卸载信息、凭据、链接协议、快捷方式、计划任务都没变'
    $after = Export-Account
    $touched = @($after.Keys | Where-Object { -not $registry.ContainsKey($_) -or $registry[$_] -cne $after[$_] } | Sort-Object)
    Say "INFO 甲轮期间，这个账户的注册表里变过的项（$($touched.Count) 个，Windows 自己写的也算）："
    $touched | Select-Object -First 80 | ForEach-Object { Say "       $($registry.ContainsKey($_) ? '改' : '新') $_" }
    Assert-That (-not ($others -match '^Windows |共享')) '甲轮期间，没有谁经过共享文件夹（\\localhost\C$ 这样的路径）碰到正式版的文件' $others
    Say "INFO 甲轮期间，别的程序碰过正式版文件的（试用版自己的在后面的审计里）：$($others.Count) 个"
    $others | ForEach-Object { Say "       $_" }

    # --- Round B: both open ---
    Say "INFO 乙轮：两个一起开"
    Set-ItemProperty -LiteralPath $settings -Name ProxyEnable -Value ([int]($proxy.ProxyEnable ?? 0))
    $kept = Get-Kept
    $null = Start-Trial
    Invoke-Driver again
    $link = Start-Formal
    $formalIds = Get-FormalIds
    $trialIds = Get-TrialIds
    if ($formalIds.Count -ne 2 -or $trialIds.Count -ne 2) { throw "Expected one app and one runner of each: $formalIds / $trialIds" }
    # A web view's helpers (`--type=`) are held to less than that.
    $views = @(Get-WebViews $folder | Where-Object CommandLine -notmatch ' --type=' | ForEach-Object { [int]$_.ProcessId })
    $raised = @($formalIds + $trialIds + $views | Where-Object { -not [Ordinary]::Has($_) })
    Assert-That ($views -and -not $raised) '两个客户端、它们的 runner 和试用版的网页组件都以普通权限运行，和双击打开一样，不是管理员权限' "$views / $raised"
    Assert-That ((Get-Trial).connected -and $link.token -ceq 'formal-token') '两个同时在线：正式版连着它的服务，试用版连着本机试用服务' (Get-Trial)
    Assert-Opens-Once $exe 'xiongbao-device' '再双击一次正式版：打开的还是正式版，不会开出第二个'
    Assert-Opens-Once $trial 'xiongbao-trial' '再双击一次试用版：打开的还是试用版，不会开出第二个'
    $now = @(Get-FormalIds) + @(Get-TrialIds)
    Assert-That (-not (Compare-Object ($formalIds + $trialIds) $now)) '互相都没有把对方关掉或重开' $now

    Assert-Same $account (Get-Account) '两个一起开着时，开机启动、卸载信息、凭据、链接协议、快捷方式、计划任务都没变'

    $run = Start-Process -FilePath $Formal -ArgumentList '/S' -Wait -PassThru
    if ($run.ExitCode -ne 0) { throw "Installing 0.2.28 again exited $($run.ExitCode)." }
    $now = Get-TrialIds
    Assert-That (-not (Compare-Object $trialIds $now) -and (Get-Trial).connected) '试用版开着时重装正式版 0.2.28：试用版不受影响，还在线' $now
    if (-not (Get-Ids 'xiongbao-device')) { $link = Start-Formal } else { $link = Get-Seen | Select-Object -Last 1 }
    $formalIds = Get-FormalIds
    # The installer writes its own entries again; everything else has to be as it was.
    $rest = { $args[0] | Where-Object { $_ -notmatch $product } }
    $now = Get-Account
    Assert-Same (& $rest $account) (& $rest $now) '重装正式版之后，除了安装包重写的正式版自己那几项，账户里别的都没变'
    $account = $now

    Stop-Trial
    # As a person opens it: nothing of this script's in its environment. The port its buttons were pressed
    # through came from there, and nothing in the package asks for one.
    $plain = Get-Date
    $trace = Join-Path ([IO.Path]::GetTempPath()) "trial-keys-$PID.etl"
    & logman.exe start trial-keys -p Microsoft-Windows-Kernel-Registry 0xffff 5 -o $trace -ets -bs 1024 -nb 64 256 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "logman start exited $LASTEXITCODE" }
    $control = Start-Process -FilePath reg.exe -ArgumentList 'query', "HKCU\$version\Run", '/v', 'xiongbao-device' -PassThru -Wait -WindowStyle Hidden
    $last = [Ordinary]::Open($trial, @{})
    if (-not (Wait-Until 45 { (Get-Trial).connected -and (Get-WebViews $folder) })) { throw 'Opened as a person opens it, the trial did not come online within 45 s.' }
    Start-Sleep -Seconds 5
    $asked = @(Get-WebViews $folder | Where-Object CommandLine -match 'remote-debugging' | ForEach-Object CommandLine)
    $inside = [Text.Encoding]::Latin1.GetString([IO.File]::ReadAllBytes($trial)).Replace("`0", '').Contains('remote-debugging')
    $deeds = Get-Deeds 'xiongbao-trial.exe' $last.Id $plain
    Get-Process -Name 'xiongbao-trial', 'xiongbao-trial-runner' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    if (-not (Wait-Until 20 { -not (Get-Ids 'xiongbao-trial') -and -not (Get-Ids 'xiongbao-trial-runner') -and -not (Get-WebViews $folder) })) { throw 'The trial did not end.' }
    & logman.exe stop trial-keys -ets | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "logman stop exited $LASTEXITCODE" }
    Test-That (-not $asked -and -not $inside) '不带任何测试设置、照平常那样打开：能上线，网页组件没有调试端口，客户端程序里也没有这个开关' ($asked + $inside)
    Test-Ports $deeds @() '审计：照平常那样打开时，没有监听任何端口，也没有收发过 UDP'
    Test-That (-not $deeds.Objects -and -not ($deeds.Connections -notmatch $loopback)) '审计：照平常那样打开时，同样没有碰正式版，只连本机' ($deeds.Objects + $deeds.Connections)
    $known = Read-RunKey $trace @{ Process = $control.Id; From = $plain.ToUniversalTime(); To = [datetime]::MaxValue }
    $run = Read-RunKey $trace $deeds.Lives
    Remove-Item -LiteralPath $trace
    Test-That ($known.Asked -ccontains 'xiongbao-device' -and $run.Opened -eq $deeds.RunOpened -and -not ($run.Asked -cnotmatch '^MicrosoftEdgeAutoLaunch_[0-9A-F]{32}$')) "跟踪：开机启动那一项是全账户共用的，微软的网页组件打开过 $($run.Opened) 次，只问它自己的 MicrosoftEdgeAutoLaunch_…，没有问正式版那一条；对照程序问正式版那一条，被记下来了" (@("审计记下 $($deeds.RunOpened) 次") + $run.Asked + '对照' + $known.Asked)
    # The usual order: the installed app starts at login, and the trial is opened later. This time after a
    # trial that was ended from outside.
    $null = Start-Trial
    Invoke-Driver again
    $now = Get-FormalIds
    Assert-That (-not (Compare-Object $formalIds $now) -and (Get-Seen | Where-Object { $_.at -eq $link.at }).up) '正式版开着时再打开试用版：正式版还是原来那个进程、原来那条连接' $now
    # Another account gets this computer, the trial is opened again, and the first account comes back.
    Invoke-Driver change
    Stop-Trial
    $null = Start-Trial
    Invoke-Driver back
    Stop-Trial
    Remove-Item -LiteralPath $folder -Recurse -Force
    Assert-That (-not (Test-Path -LiteralPath $folder)) '删掉试用版的文件夹：一次删干净，没有文件被占用' (Get-ChildItem -LiteralPath $desktop -Recurse)
    Start-Sleep -Seconds 3
    $still = Get-Seen | Where-Object { $_.at -eq $link.at }
    $now = Get-FormalIds
    Assert-That ($still.up -and -not (Compare-Object $formalIds $now)) '试用版退出、删除之后：正式版还是原来那个进程、原来那条连接' $now
    Stop-Formal
    Assert-Same $kept (Get-Kept) '乙轮之后，正式版的程序、配对、文件夹、应用设置都没变'
    Assert-Same $account (Get-Account) '乙轮之后，开机启动、卸载信息、凭据、链接协议、快捷方式、计划任务都没变'

    # --- what Windows recorded of the trial, both rounds ---
    Assert-Recorded '结束时'
    $first = @(Get-WinEvent -FilterHashtable @{ LogName = $lookups; Id = 3006; StartTime = $audited; EndTime = $from } -ErrorAction SilentlyContinue | Where-Object { $_.Properties[0].Value -eq 'trial-control.invalid' })
    $gaps = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 1101, 1102, 1104, 4612; StartTime = $audited } -ErrorAction SilentlyContinue)
    $oldest = (Get-WinEvent -LogName Security -Oldest -MaxEvents 1).TimeCreated
    Assert-That ($first -and -not $gaps -and $oldest -lt $audited) '审计和域名查询的记录从头到尾都在，没有丢过' ($gaps + $oldest + $first.Count)
    $deeds = Get-Deeds 'xiongbao-trial.exe' $trials $from $running
    Say "INFO 审计：甲乙两轮里试用版打开 $($trials.Count) 次，一共启动了 $($deeds.Programs.Count) 个进程，这段时间 Windows 记下 $($deeds.Seen) 条文件和注册表访问"
    $deeds.Programs | Group-Object { Split-Path -Leaf $_.Path } | ForEach-Object { Say "       $($_.Count) 个 $($_.Name)" }
    Say "INFO 审计：进程号在前一个程序结束后又给了别的程序 $($deeds.Gaps.Count) 回，其中 50 毫秒内的 $(@($deeds.Gaps -lt 50).Count) 回$(if ($deeds.Gaps) { "，最快的几回隔 $(($deeds.Gaps | Select-Object -First 5 | ForEach-Object { '{0:0.0}' -f $_ }) -join '、') 毫秒" })"
    # What whose a record is rests on: every one of these programs has ended by now, and the log is in the order of time.
    Say "INFO 审计：试用版的进程里，Windows 没有记下结束的 $(@($deeds.Lives | Where-Object { $_.To -eq [datetime]::MaxValue }).Count) 个；启动和结束的记录里，比前一条时间早的 $($deeds.Back.Count) 条$(if ($deeds.Back) { '，最多早 {0:0.0} 毫秒' -f $deeds.Back[0] })"
    Test-That (-not $deeds.Objects) '审计：试用版的所有进程没有打开过正式版的任何文件、文件夹和注册表项；开机启动那一项，客户端和 runner 没有碰过' $deeds.Objects
    $parts = 'xiongbao-trial.exe', 'xiongbao-trial-runner.exe', 'msedgewebview2.exe'
    $names = @($deeds.Programs | ForEach-Object { Split-Path -Leaf $_.Path })
    Test-That (-not ($names | Where-Object { $_ -notin $parts -and $_ -ne 'conhost.exe' })) '审计：除了自己的客户端、runner 和 Windows 的网页组件，试用版没有启动别的程序' ($names | Sort-Object -Unique)
    # A web view's own helpers (`--type=`) belong to the one that started them.
    $elsewhere = @($deeds.Programs | Where-Object { $_.Path -like '*\msedgewebview2.exe' -and $_.Command -notmatch ' --type=' -and -not "$($_.Command)".Contains((Join-Path $folder 'data\webview'), 'OrdinalIgnoreCase') } | ForEach-Object Command)
    Test-That (-not $elsewhere) '审计：试用版的每个网页组件用的都是它自己文件夹里的数据' $elsewhere
    $silent = @($parts | Where-Object { -not ($deeds.Connections -match "^$([regex]::Escape($_)) .*:3775`$") })
    Test-That (-not $silent) '审计：客户端、runner、网页组件连试用服务，都被记下来了' ($silent + '---' + $deeds.Connections)
    Test-That (-not ($deeds.Connections -notmatch $loopback)) "审计：试用版只连过本机回环地址（$($deeds.Connections.Count) 个不同的地址和端口）" ($deeds.Connections -notmatch $loopback)
    Test-That (-not ($deeds.Names -ne 'localhost')) '审计：除了 localhost，试用版没有查过别的域名' $deeds.Names
    Test-Ports $deeds "msedgewebview2.exe 127.0.0.1:$cdp" '审计：除了验证用的调试端口，试用版没有监听任何端口，也没有收发过 UDP'
    $usual = Get-Deeds 'xiongbao-device.exe' $formals $from
    Say "INFO 审计：网页组件自己的习惯，两边比一比。打开开机启动那一项：试用版 $($deeds.RunOpened) 次（开了 $($trials.Count) 回），正式版 $($usual.RunOpened) 次（开了 $($formals.Count) 回）；临时占用 UDP 口：试用版 $($deeds.Udp.Count) 个，正式版 $($usual.Udp.Count) 个"
    Say 'INFO 审计：正式版自己的 runner 打开过正式版的这些：'
    $usual.Objects -match '^xiongbao-runner\.exe ' | ForEach-Object { Say "       $_" }
    $reached = @((Invoke-RestMethod -NoProxy -Uri "$trap/__seen" -TimeoutSec 5).seen | Where-Object path -ne '/control')
    Say "INFO 外部地址那一头收到的请求（系统代理指着它，别的程序的也在里面；试用版的看上面的审计）：$($reached.Count) 个"
    $reached | Select-Object -First 20 | ForEach-Object { Say "       $($_.method) $($_.path) $($_.agent)" }
    # By the client or the runner, anything; by the web view, what is named for the trial.
    $own = @($deeds.Written | Where-Object { $_ -match '^xiongbao' -or $_ -replace '^\S+ ' -match 'xiongbao|熊宝' })
    Test-That (-not $own) '审计：客户端和 runner 没有在 AppData 里写过任何东西，网页组件也没有留下试用版名字的文件' $own
    $shares = @((Get-Others $from) -match '共享')
    Test-That (-not $shares) '审计：两轮里都没有谁连过共享文件夹' $shares
    Say "INFO 审计：试用版在 AppData 里写过的地方（$($deeds.Written.Count) 个）："
    $deeds.Written | Select-Object -First 60 | ForEach-Object { Say "       $_$(if (-not (Test-Path -LiteralPath ($_ -replace '^\S+ '))) { '（已经不在了）' })" }

    # A link that leads to the installed app's data: the name says nothing, so where it leads is looked up.
    Expand-ByExplorer
    $link = Join-Path $env:SystemDrive '\trial-link'
    New-Item -ItemType Junction -Path $link -Target $data | Out-Null
    $from = Get-Date
    $answer = Join-Path ([IO.Path]::GetTempPath()) 'trial-link.txt'
    $asked = Start-Process -FilePath (Join-Path $folder 'xiongbao-trial-runner.exe') -ArgumentList '--data-dir', "`"$(Join-Path $folder 'data\runner')`"", '--add-root', "link=$link" -PassThru -Wait -NoNewWindow -RedirectStandardOutput $answer -RedirectStandardError "$answer.err"
    $said = "$(Get-Content -LiteralPath $answer, "$answer.err" -Raw -Encoding utf8)"
    Assert-That ($asked.ExitCode -ne 0 -and $said.Contains('试用版不能添加')) '添加一个指向正式版数据的链接：拒绝' "$($asked.ExitCode) $said"
    # SYNCHRONIZE, READ_CONTROL and FILE_READ_ATTRIBUTES: finding out where it leads, and nothing in it.
    $more = @((Get-Deeds 'xiongbao-trial-runner.exe' $asked.Id $from).Objects | Where-Object { $_ -match ' 0x([0-9a-f]+) ' -and ([Convert]::ToInt64($Matches[1], 16) -band -bnot 0x120080) })
    Assert-That (-not $more) '审计：查这个链接指向哪里时，没有读里面的内容' $more
    [IO.Directory]::Delete($link)

    # A page's call. The web view then takes ports and finds out this computer's own address, so it is looked
    # at apart from the rounds above.
    $from = Get-Date
    $last = Start-Trial
    Invoke-Driver call
    Stop-Trial
    $deeds = Get-Deeds 'xiongbao-trial.exe' $last.Id $from
    Test-That (-not ($deeds.Connections -match " $([regex]::Escape($address)):") -and -not $deeds.Objects) '审计：网页用实时通话时也没有连本机的局域网地址，没有碰正式版' ($deeds.Connections + $deeds.Objects)
    Say 'INFO 审计：网页用实时通话时，网页组件开的端口和问过路的地址（只问走哪块网卡，不发数据）：'
    @($deeds.Listening) + @($deeds.Udp) + @($deeds.Connections -notmatch $loopback) | ForEach-Object { Say "       $_" }

    # Opened from inside the zip, Explorer unpacks that one file somewhere of its own.
    $alone = Join-Path ([IO.Path]::GetTempPath()) 'trial-alone'
    New-Item -ItemType Directory -Path $alone | Out-Null
    Copy-Item -LiteralPath $trial -Destination $alone
    $process = [Ordinary]::Open((Join-Path $alone 'xiongbao-trial.exe'), @{})
    $title = Wait-Until 20 { $process.Refresh(); $process.MainWindowTitle }
    $null = $process.CloseMainWindow()
    if (-not $process.WaitForExit(10000)) { Stop-Process -Id $process.Id -Force }
    Assert-That ($title -and $process.ExitCode -eq 1 -and -not (Test-Path -LiteralPath (Join-Path $alone 'data'))) "没解压就打开：提示「$title」后退出，什么都不写" "$title $($process.ExitCode)"

    Remove-Item -LiteralPath $desktop, $alone, $work -Recurse -Force
    $own = @(Get-ChildItem -LiteralPath $env:APPDATA, $env:LOCALAPPDATA, ([IO.Path]::GetTempPath()) -Force | Where-Object Name -match 'xiongbao[.-]trial')
    Test-That (-not $own) '删掉文件夹之后，AppData 和临时文件夹里没有试用版的文件夹' ($own | ForEach-Object FullName)
    $left = @((Export-Account).GetEnumerator() | Where-Object { "$($_.Key)$($_.Value)" -match 'xiongbao-trial|com\.xiongbao\.trial|kvbatonb-gevny|pbz\.kvbatonb\.gevny' } | ForEach-Object Key)
    $foreign = @($left | Where-Object { $_ -notmatch '\\Software\\(Microsoft|Classes\\Local Settings)\\' })
    Test-That (-not $foreign) '删掉之后，注册表里除了 Windows 自己的使用记录，没有提到试用版的地方' $foreign
    Say "INFO Windows 自己的使用记录里还提到试用版的项（$($left.Count) 个）："
    $left | ForEach-Object { Say "       $_" }
    if ($failed) { throw "$($failed.Count) 项没有通过，见上面的 FAIL。" }
    Say 'RESULT: PASS'
} catch {
    Say "FAIL $_"
    try { Show-Trial } catch { Write-Host "Nothing more to show: $_" }
    throw
} finally {
    Set-ItemProperty -LiteralPath $settings -Name ProxyEnable -Value ([int]($proxy.ProxyEnable ?? 0))
    Get-Process -Name 'xiongbao-trial', 'xiongbao-trial-runner', 'xiongbao-device', 'xiongbao-runner' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    $started | Stop-Process -Force -ErrorAction SilentlyContinue
    & cmdkey.exe /delete:xiongbao-formal-canary | Out-Null
}
