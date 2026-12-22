# What Windows itself says about the window in front, for scripts/ci/desktop-places.ts: a witness that
# shares nothing with agent-desktop or the runner. One call answers one question, as one line of JSON.
param(
  [Parameter(Mandatory = $true)][ValidateSet('frame', 'word', 'selection', 'maximize', 'cover')][string]$Op,
  [string]$Text = '',
  [int]$X = 0,
  [int]$Y = 0
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Win {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr window);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Rect rect, int size);
}
'@
# Per monitor v2: the coordinates below are the screen's own pixels, as agent-desktop's are.
[void][Win]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))

function Say($value) { [Console]::Out.WriteLine((ConvertTo-Json $value -Compress -Depth 5)) }
function Box($rect) {
  @{ x = $rect.Left; y = $rect.Top; width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top }
}

if ($Op -eq 'cover') {
  # A small window that stays over the others without being the one in front. It runs until it is ended.
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $form = [System.Windows.Forms.Form]::new()
  $form.Text = 'desktop-probe cover'
  $form.StartPosition = 'Manual'
  $form.TopMost = $true
  $form.Size = [System.Drawing.Size]::new(160, 120)
  $form.Location = [System.Drawing.Point]::new($X - 80, $Y - 60)
  [System.Windows.Forms.Application]::Run($form)
  exit 0
}

$window = [Win]::GetForegroundWindow()
if ($Op -eq 'maximize') {
  [void][Win]::ShowWindow($window, 3)
  Start-Sleep -Milliseconds 800
  Say @{ zoomed = [Win]::IsZoomed($window) }
  exit 0
}
if ($Op -eq 'frame') {
  $outer = [Win+Rect]::new()
  $frame = [Win+Rect]::new()
  [void][Win]::GetWindowRect($window, [ref]$outer)
  # 9: DWMWA_EXTENDED_FRAME_BOUNDS, the window as it is seen, without the invisible resize border.
  $code = [Win]::DwmGetWindowAttribute($window, 9, [ref]$frame, 16)
  Say @{ code = $code; outer = (Box $outer); frame = (Box $frame) }
  exit 0
}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
$holdsText = [System.Windows.Automation.PropertyCondition]::new(
  [System.Windows.Automation.AutomationElement]::IsTextPatternAvailableProperty, $true)
$page = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $holdsText)
if ($null -eq $page) { Say @{ error = 'no control with text' }; exit 0 }
$pattern = $page.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
if ($Op -eq 'selection') {
  $held = @($pattern.GetSelection())
  Say @{ text = $(if ($held.Count -gt 0) { $held[0].GetText(200) } else { '' }) }
  exit 0
}
$range = $pattern.DocumentRange.FindText($Text, $false, $false)
if ($null -eq $range) { Say @{ error = 'the text is not there' }; exit 0 }
# Empty when the text is scrolled out of sight.
$seen = @($range.GetBoundingRectangles())
if ($seen.Count -eq 0) { Say @{ hidden = $true }; exit 0 }
$first = $seen[0]
Say @{ x = $first.X; y = $first.Y; width = $first.Width; height = $first.Height }
