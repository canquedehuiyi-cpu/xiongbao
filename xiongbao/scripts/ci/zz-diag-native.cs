// Temporary: the desktop as Windows itself tells it, front to back.
using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Text;
static class N {
  [StructLayout(LayoutKind.Sequential)] struct R { public int L, T, Ri, B; }
  delegate bool E(IntPtr w, IntPtr x);
  [DllImport("user32.dll")] static extern bool EnumWindows(E e, IntPtr x);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr w);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w, out R r);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr w, int i);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowTextW(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint p);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SystemParametersInfoW(uint a, uint b, ref uint v, uint f);
  [DllImport("user32.dll", EntryPoint="SystemParametersInfoW")] static extern bool Set(uint a, uint b, UIntPtr v, uint f);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr w, int a, out int v, int s);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  static void Main(string[] a) {
    Console.OutputEncoding = new UTF8Encoding(false);
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    if (a.Length > 0) { Console.WriteLine("set lock " + a[0] + ": " + Set(0x2001, 0, new UIntPtr(uint.Parse(a[0])), 2)); }
    uint v = 0; SystemParametersInfoW(0x2000, 0, ref v, 0);
    IntPtr f = GetForegroundWindow();
    Console.WriteLine("foreground lock timeout " + v + ", front " + One(f));
    if (a.Length > 0) return;
    EnumWindows(delegate(IntPtr w, IntPtr x) { if (IsWindowVisible(w)) Console.WriteLine("  " + One(w)); return true; }, IntPtr.Zero);
  }
  static string One(IntPtr w) {
    R r; GetWindowRect(w, out r); uint p; GetWindowThreadProcessId(w, out p);
    var c = new StringBuilder(256); GetClassNameW(w, c, 256); var t = new StringBuilder(256); GetWindowTextW(w, t, 256);
    int cloak; DwmGetWindowAttribute(w, 14, out cloak, 4); string name = "";
    try { name = Process.GetProcessById((int)p).ProcessName; } catch (Exception) { }
    return String.Format("{0} {1} [{2}] '{3}' {4},{5} {6}x{7} ex={8:x} style={9:x} cloaked={10} iconic={11}", w, name, c, t, r.L, r.T, r.Ri - r.L, r.B - r.T, GetWindowLongW(w, -20), GetWindowLongW(w, -16), cloak, IsIconic(w));
  }
}
