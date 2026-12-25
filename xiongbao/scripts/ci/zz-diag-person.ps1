param([string]$Log)
# Plays the person: does what the run asks for in its output, a moment later, with real input events.
Add-Type -Namespace N -Name I -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e); [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);'
$key = 'Ctrl+Alt+Esc'
$move = "$([char]0x52A8)$([char]0x4E00)$([char]0x4E0B)$([char]0x9F20)$([char]0x6807)"
$shake = "$([char]0x8FDE)$([char]0x7EED)$([char]0x6643)$([char]0x52A8)"
$rest = "$([char]0x677E)$([char]0x5F00)$([char]0x9F20)$([char]0x6807)"
$seen = 0; $shaking = $false; $until = (Get-Date).AddMinutes(5)
while ((Get-Date) -lt $until) {
  $lines = @(); if (Test-Path $Log) { $f = [IO.File]::Open($Log, 'Open', 'Read', 'ReadWrite'); $r = New-Object IO.StreamReader($f, [Text.Encoding]::UTF8); $lines = @($r.ReadToEnd() -split "`n"); $r.Close() }
  for (; $seen -lt $lines.Count - 1; $seen++) {
    $l = $lines[$seen]; if ($l -notmatch [char]0x2192) { continue }
    "$(Get-Date -Format HH:mm:ss.fff) asked $($seen)"
    if ($l.Contains($key)) { Start-Sleep 1; foreach ($k in 0x11,0x12,0x1B) { [N.I]::keybd_event($k,0,0,[UIntPtr]::Zero) }; Start-Sleep -m 80; foreach ($k in 0x1B,0x12,0x11) { [N.I]::keybd_event($k,0,2,[UIntPtr]::Zero) }; 'pressed' }
    elseif ($l.Contains($shake)) { $shaking = $true; 'shaking' }
    elseif ($l.Contains($rest)) { $shaking = $false; 'rest' }
    elseif ($l.Contains($move)) { Start-Sleep 1; [N.I]::mouse_event(1,30,10,0,[UIntPtr]::Zero); 'moved' }
  }
  if ($shaking) { [N.I]::mouse_event(1,25,0,0,[UIntPtr]::Zero); Start-Sleep -m 60; [N.I]::mouse_event(1,-32,0,0,[UIntPtr]::Zero) }
  Start-Sleep -m 100
}
