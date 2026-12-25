// Temporary: a window of a chosen kind, to see what agent-desktop lists and when focusing fails.
using System; using System.Drawing; using System.Runtime.InteropServices; using System.Windows.Forms; using System.Threading;
class Cover : Form {
  [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr w, int a, ref int v, int s);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr w, uint k, byte a, uint f);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  readonly string kinds;
  bool Is(string k) { return ("," + kinds + ",").Contains("," + k + ","); }
  Cover(string kinds, Rectangle at, string title) {
    this.kinds = kinds; Text = title; StartPosition = FormStartPosition.Manual; Bounds = at;
    if (!Is("framed")) FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = !Is("tool"); BackColor = Color.Khaki;
    Shown += delegate {
      if (Is("layered")) SetLayeredWindowAttributes(Handle, 0, (byte)(Is("clear") ? 0 : 128), 2);
      if (Is("cloaked")) { int on = 1; DwmSetWindowAttribute(Handle, 13, ref on, 4); }
      if (Is("click")) { // take the foreground the way a person does
        SetCursorPos(at.X + at.Width / 2, at.Y + at.Height / 2); Thread.Sleep(50);
        mouse_event(2, 0, 0, 0, UIntPtr.Zero); mouse_event(4, 0, 0, 0, UIntPtr.Zero);
      }
      if (Is("typing")) { // recent input, over and over
        var t = new System.Windows.Forms.Timer { Interval = 100 };
        t.Tick += delegate { mouse_event(1, 1, 0, 0, UIntPtr.Zero); mouse_event(1, -1, 0, 0, UIntPtr.Zero); };
        t.Start();
      }
      Console.WriteLine("shown");
      if (Is("hung")) { Console.Out.Flush(); Thread.Sleep(600000); }
    };
  }
  protected override bool ShowWithoutActivation { get { return Is("noactivate"); } }
  protected override CreateParams CreateParams { get {
    var p = base.CreateParams;
    if (kinds == null) return p;
    if (Is("topmost")) p.ExStyle |= 0x8;
    if (Is("transparent")) p.ExStyle |= 0x20;
    if (Is("tool")) p.ExStyle |= 0x80;
    if (Is("layered")) p.ExStyle |= 0x80000;
    if (Is("noactivate")) p.ExStyle |= 0x8000000;
    return p;
  } }
  [STAThread] static void Main(string[] a) {
    int many = a.Length > 6 ? int.Parse(a[6]) : 1;
    for (int i = 1; i < many; i++) new Cover(a[0], new Rectangle(int.Parse(a[1]), int.Parse(a[2]), int.Parse(a[3]), int.Parse(a[4])), a[5] + i).Show();
    Application.Run(new Cover(a[0], new Rectangle(int.Parse(a[1]), int.Parse(a[2]), int.Parse(a[3]), int.Parse(a[4])), a.Length > 5 ? a[5] : ""));
  }
}
