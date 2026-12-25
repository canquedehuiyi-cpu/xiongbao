param([switch]$Start, [switch]$Stop, [string]$Shot)
$dir = Join-Path $env:LOCALAPPDATA "$([char]0x718A)$([char]0x5B9D)$([char]0x6570)$([char]0x5B57)$([char]0x5458)$([char]0x5DE5) $([char]0x8BBE)$([char]0x5907)$([char]0x7AEF)"
if ($Start) { $p = Start-Process (Join-Path $dir 'xiongbao-device.exe') -PassThru; "app $($p.Id)" }
if ($Stop) {
  Get-Process xiongbao-device -ErrorAction SilentlyContinue | Stop-Process -Force
  foreach ($i in 1..20) { if (-not (Get-Process xiongbao-device, xiongbao-runner -ErrorAction SilentlyContinue)) { break }; Start-Sleep 1 }
}
if ($Shot) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = [System.Drawing.Bitmap]::new($b.Width, $b.Height)
  [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save($Shot)
}
