# What Windows itself says about the window in front, for scripts/ci/desktop-places.ts: a witness that
# shares nothing with agent-desktop or the runner. One call answers one question, as one line of JSON.
param(
  [Parameter(Mandatory = $true)][ValidateSet('frame', 'word', 'selection', 'maximize', 'minimize', 'cover')][string]$Op,
  [string]$Text = '',
  [int]$X = 0,
  [int]$Y = 0
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Win {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Rect rect, int size);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window, ref Point point);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string kind, string title);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern IntPtr SendMessageW(IntPtr window, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll", EntryPoint = "SendMessageW", CharSet = CharSet.Unicode)] static extern IntPtr ReadText(IntPtr window, uint message, IntPtr size, StringBuilder text);

  static int Ask(IntPtr box, uint message, int w) {
    return unchecked((int)SendMessageW(box, message, new IntPtr(w), IntPtr.Zero).ToInt64());
  }
  public static IntPtr TextBox(IntPtr window) { return FindWindowExW(window, IntPtr.Zero, "Edit", null); }
  public static string[] Children(IntPtr window) {
    var kinds = new List<string>();
    IntPtr child = IntPtr.Zero;
    while ((child = FindWindowExW(window, child, null, null)) != IntPtr.Zero) {
      var name = new StringBuilder(256);
      GetClassNameW(child, name, name.Capacity);
      kinds.Add(name.ToString());
    }
    return kinds.ToArray();
  }
  // WM_GETTEXTLENGTH, WM_GETTEXT
  public static string Text(IntPtr box) {
    var text = new StringBuilder(Ask(box, 0x000E, 0) + 1);
    ReadText(box, 0x000D, new IntPtr(text.Capacity), text);
    return text.ToString();
  }
  // EM_GETSEL, whose answer holds both ends while the text is under 64K
  public static int[] Selection(IntPtr box) {
    int held = Ask(box, 0x00B0, 0);
    return new int[] { held & 0xFFFF, (held >> 16) & 0xFFFF };
  }
  // EM_LINEFROMCHAR, EM_LINEINDEX
  public static int NextLine(IntPtr box, int at) { return Ask(box, 0x00BB, Ask(box, 0x00C9, at) + 1); }
  // EM_POSFROMCHAR: in the box's own pixels, negative when scrolled past
  public static int[] PlaceOf(IntPtr box, int at) {
    int place = Ask(box, 0x00D6, at);
    return place == -1 ? null : new int[] { (short)(place & 0xFFFF), (short)((place >> 16) & 0xFFFF) };
  }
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
  # Started hidden (no console over the page), a program's first window is hidden too: shown again.
  $form.Show()
  [void][Win]::ShowWindow($form.Handle, 4)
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
if ($Op -eq 'minimize') {
  [void][Win]::ShowWindow($window, 6)
  Start-Sleep -Milliseconds 800
  Say @{ iconic = [Win]::IsIconic($window) }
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

# Notepad's text box answers for itself: a classic Edit control, by the messages it has always had.
$box = [Win]::TextBox($window)
if ($box -eq [IntPtr]::Zero) { Say @{ error = 'no text box'; children = [Win]::Children($window) }; exit 0 }
$all = [Win]::Text($box)
if ($Op -eq 'selection') {
  $held = [Win]::Selection($box)
  Say @{ text = $all.Substring($held[0], $held[1] - $held[0]) }
  exit 0
}
$at = $all.IndexOf($Text, [StringComparison]::Ordinal)
if ($at -lt 0) { Say @{ error = 'the text is not there'; length = $all.Length }; exit 0 }
$from = [Win]::PlaceOf($box, $at)
$to = [Win]::PlaceOf($box, $at + $Text.Length)
$below = [Win]::PlaceOf($box, [Win]::NextLine($box, $at))
if ($null -eq $from -or $null -eq $to -or $null -eq $below) { Say @{ error = 'the text has no place' }; exit 0 }
$inner = [Win+Rect]::new()
[void][Win]::GetClientRect($box, [ref]$inner)
# Scrolled out of sight.
if ($from[1] -lt 0 -or $below[1] -gt $inner.Bottom) { Say @{ hidden = $true; y = $from[1] }; exit 0 }
$corner = [Win+Point]::new()
[void][Win]::ClientToScreen($box, [ref]$corner)
Say @{ x = $corner.X + $from[0]; y = $corner.Y + $from[1]; width = $to[0] - $from[0]; height = $below[1] - $from[1] }
