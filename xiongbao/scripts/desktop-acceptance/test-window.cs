// The window the local desktop acceptance works in (README.md in this directory). window.ts compiles it
// with the C# compiler every Windows has (.NET Framework 4, C# 5) and talks to it over stdin and stdout,
// one JSON object a line.
//
// It is also the witness: what was typed, drawn, scrolled, saved and "sent" is said by the window itself,
// never by the device under test. Its 「发送」 only counts; nothing leaves this program. It closes when
// stdin ends, so it never outlives the run.
//
// A program of its own, not a script in powershell.exe: the device asks before every step in a terminal.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

static class Native {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct Spot { public int X, Y; }
  public delegate bool EachWindow(IntPtr window, IntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out Spot spot);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EachWindow each, IntPtr extra);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr window, int index);
  [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr window, out uint colour, out byte alpha, out uint flags);
  [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW")] public static extern bool SystemParametersInfo(uint action, uint extra, out uint value, uint flags);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Rect rect, int size);
  [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] public static extern int DwmGetWindowNumber(IntPtr window, int attribute, out int value, int size);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);

  public static string Title(IntPtr window) {
    var text = new StringBuilder(512);
    GetWindowTextW(window, text, text.Capacity);
    return text.ToString();
  }
  public static string ClassName(IntPtr window) {
    var text = new StringBuilder(256);
    GetClassNameW(window, text, text.Capacity);
    return text.ToString();
  }
}

/// A white sheet with two marks on it; a drag with the left button draws a line.
class Sheet : Panel {
  public readonly List<Point[]> Lines = new List<Point[]>();
  public static readonly Point Red = new Point(60, 60);
  public static readonly Point Blue = new Point(160, 60);
  Point? from;
  Point to;

  public Sheet() {
    DoubleBuffered = true;
    BackColor = Color.White;
    BorderStyle = BorderStyle.FixedSingle;
  }
  protected override void OnPaint(PaintEventArgs e) {
    base.OnPaint(e);
    e.Graphics.FillEllipse(Brushes.Red, Red.X - 30, Red.Y - 30, 60, 60);
    e.Graphics.FillRectangle(Brushes.Blue, Blue.X - 30, Blue.Y - 30, 60, 60);
    using (var pen = new Pen(Color.Black, 3)) {
      foreach (var line in Lines) e.Graphics.DrawLine(pen, line[0], line[1]);
      if (from != null) e.Graphics.DrawLine(pen, from.Value, to);
    }
  }
  protected override void OnMouseDown(MouseEventArgs e) {
    if (e.Button == MouseButtons.Left) { from = e.Location; to = e.Location; }
  }
  protected override void OnMouseMove(MouseEventArgs e) {
    if (from != null) { to = e.Location; Invalidate(); }
  }
  protected override void OnMouseUp(MouseEventArgs e) {
    if (from == null) return;
    Lines.Add(new Point[] { from.Value, e.Location });
    from = null;
    Invalidate();
  }
}

/// A button that is only a picture, as chat programs draw theirs: Windows knows nothing about it.
class DrawnButton : Panel {
  public int Presses;
  protected override void OnPaint(PaintEventArgs e) {
    e.Graphics.FillRectangle(Brushes.SeaGreen, ClientRectangle);
    using (var middle = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
      e.Graphics.DrawString("发送", Font, Brushes.White, ClientRectangle, middle);
  }
  protected override void OnMouseDown(MouseEventArgs e) { Presses++; }
}

/// One of many windows open at once, as on a busy desktop: behind every other one, never in front.
class Bystander : Form {
  public Bystander(Point at) {
    Text = "桌面验收陪衬窗口";
    StartPosition = FormStartPosition.Manual;
    Bounds = new Rectangle(at, new Size(200, 100));
  }
  protected override void OnShown(EventArgs e) {
    base.OnShown(e);
    // To the bottom (1), leaving its place, its size and what is in front as they are.
    Native.SetWindowPos(Handle, new IntPtr(1), 0, 0, 0, 0, 0x1 | 0x2 | 0x10);
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get {
    var its = base.CreateParams;
    its.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE: not in the taskbar either.
    return its;
  } }
}

class TestWindow : Form {
  public const string WindowTitle = "桌面验收测试窗口";
  readonly string savedTo;
  readonly TextBox editor, page, message;
  readonly Sheet sheet;
  readonly Button send;
  readonly DrawnButton drawn;
  int saves, presses;
  volatile bool moving;

  public TestWindow(string savedTo) {
    this.savedTo = savedTo;
    Text = WindowTitle;
    AutoScaleMode = AutoScaleMode.None;
    // In pixels: the same layout at every display scale.
    Font = new Font("Microsoft YaHei", 18, GraphicsUnit.Pixel);
    StartPosition = FormStartPosition.Manual;
    ClientSize = new Size(960, 560);
    // At the bottom of the desktop, in the middle: below the device's banner, which is at the top, also on
    // a 1024 x 768 screen, and away from the corners, where other programs like to float.
    Rectangle desktop = Screen.PrimaryScreen.WorkingArea;
    Location = new Point(Math.Max(desktop.Left, desktop.Left + (desktop.Width - Width) / 2), Math.Max(desktop.Top, desktop.Bottom - Height));
    KeyPreview = true;

    Controls.Add(new Label {
      Text = "本机验收用的测试窗口，内容不会发到任何地方。测试时请不要在这里点击或打字。",
      Bounds = new Rectangle(10, 6, 940, 28),
    });
    editor = Box("文字", new Rectangle(10, 40, 460, 200));
    sheet = new Sheet { Bounds = new Rectangle(490, 40, 460, 200) };
    page = Box("长文", new Rectangle(10, 260, 460, 280));
    page.ReadOnly = true;
    page.BackColor = Color.White;
    message = new TextBox { AccessibleName = "消息", Bounds = new Rectangle(490, 260, 460, 32) };
    send = new Button { Text = "发送", Bounds = new Rectangle(490, 310, 140, 48) };
    send.Click += delegate { presses++; };
    drawn = new DrawnButton { Bounds = new Rectangle(660, 310, 140, 48) };
    Controls.AddRange(new Control[] { editor, sheet, page, message, send, drawn });
    KeyDown += delegate(object sender, KeyEventArgs e) {
      if (e.KeyData != (Keys.Control | Keys.S)) return;
      e.SuppressKeyPress = true;
      File.WriteAllBytes(savedTo, new UTF8Encoding(false).GetBytes(editor.Text));
      saves++;
    };
  }

  static TextBox Box(string name, Rectangle bounds) {
    return new TextBox {
      AccessibleName = name, Bounds = bounds, Multiline = true, WordWrap = false,
      ScrollBars = ScrollBars.Vertical, HideSelection = false, MaxLength = 0,
    };
  }

  static Dictionary<string, object> Place(Rectangle r) {
    return new Dictionary<string, object> { { "x", r.X }, { "y", r.Y }, { "width", r.Width }, { "height", r.Height } };
  }
  static Dictionary<string, object> Place(Point p) {
    return new Dictionary<string, object> { { "x", p.X }, { "y", p.Y } };
  }
  static Dictionary<string, object> OnScreen(Control control) {
    return Place(control.RectangleToScreen(control.ClientRectangle));
  }

  /// Where `text` stands on the screen, or null when it is not in the box or not in view.
  static object WordIn(TextBox box, string text) {
    int at = box.Text.IndexOf(text, StringComparison.Ordinal);
    if (text.Length == 0 || at < 0) return null;
    // The position of a text's very last character has no next one to end at.
    int end = Math.Min(at + text.Length, box.Text.Length - 1);
    Point from = box.GetPositionFromCharIndex(at), to = box.GetPositionFromCharIndex(end);
    int width = end < at + text.Length ? box.Font.Height / 2 + to.X - from.X : to.X - from.X;
    var place = new Rectangle(from, new Size(width, box.Font.Height));
    if (!box.ClientRectangle.Contains(place)) return null;
    return Place(box.RectangleToScreen(place));
  }

  static string ProcessName(IntPtr window) {
    uint id;
    Native.GetWindowThreadProcessId(window, out id);
    try { using (var process = Process.GetProcessById((int)id)) return process.ProcessName; }
    catch (Exception) { return ""; }
  }

  /// What bears on bringing this window to the front and on pointing at it: the windows above it that lie
  /// over it, top first, and how busy the desktop is. Programs, window classes and places only. This is for
  /// sending on: never a title, never a picture.
  Dictionary<string, object> Around() {
    Native.Rect own;
    Native.DwmGetWindowAttribute(Handle, 9, out own, 16);
    Rectangle mine = Rectangle.FromLTRB(own.Left, own.Top, own.Right, own.Bottom);
    var over = new List<object>();
    int windows = 0;
    bool above = true;
    Native.EnumWindows(delegate(IntPtr window, IntPtr extra) { // front to back
      if (Native.IsWindowVisible(window)) windows++;
      if (window == Handle) above = false;
      Native.Rect its;
      if (!above || !Native.IsWindowVisible(window) || Native.IsIconic(window) || !Native.GetWindowRect(window, out its)) return true;
      Rectangle place = Rectangle.FromLTRB(its.Left, its.Top, its.Right, its.Bottom);
      if (Rectangle.Intersect(place, mine).IsEmpty) return true;
      over.Add(Above(window, place));
      return true;
    }, IntPtr.Zero);
    IntPtr front = Native.GetForegroundWindow();
    uint wait;
    Native.SystemParametersInfo(0x2000, 0, out wait, 0); // SPI_GETFOREGROUNDLOCKTIMEOUT
    float dpi;
    using (Graphics graphics = CreateGraphics()) dpi = graphics.DpiX;
    int processes = 0;
    foreach (Process process in Process.GetProcesses()) { processes++; process.Dispose(); }
    return new Dictionary<string, object> {
      { "frame", Place(mine) }, { "over", over },
      { "front", new Dictionary<string, object> {
        { "program", ProcessName(front) }, { "kind", Native.ClassName(front) }, { "testWindow", front == Handle },
      } },
      { "minimized", Native.IsIconic(Handle) },
      { "windows", windows }, { "processes", processes },
      { "desktop", Place(Screen.PrimaryScreen.WorkingArea) }, { "screens", Screen.AllScreens.Length },
      { "scale", Math.Round(dpi / 96 * 100) }, { "foregroundLockMs", wait },
    };
  }

  Dictionary<string, object> Above(IntPtr window, Rectangle place) {
    var covers = new List<string>();
    var parts = new Dictionary<string, Control> {
      { "文字", editor }, { "画布", sheet }, { "长文", page }, { "消息", message }, { "发送", send }, { "画的发送", drawn },
    };
    foreach (var part in parts)
      if (part.Value.RectangleToScreen(part.Value.ClientRectangle).IntersectsWith(place)) covers.Add(part.Key);
    int style = Native.GetWindowLongW(window, -20), cloaked;
    var traits = new List<string>();
    if ((style & 0x8) != 0) traits.Add("置顶");
    if ((style & 0x20) != 0) traits.Add("点击穿透");
    if ((style & 0x80) != 0) traits.Add("工具窗口");
    if ((style & 0x08000000) != 0) traits.Add("不抢焦点");
    // 14: DWMWA_CLOAKED, there but not drawn, as a window on another virtual desktop is.
    if (Native.DwmGetWindowNumber(window, 14, out cloaked, 4) == 0 && cloaked != 0) traits.Add("被系统隐藏");
    if ((style & 0x80000) != 0) {
      uint colour, flags; byte alpha;
      bool told = Native.GetLayeredWindowAttributes(window, out colour, out alpha, out flags) && (flags & 2) != 0;
      traits.Add(!told ? "分层" : alpha == 0 ? "全透明" : "不透明度 " + alpha * 100 / 255 + "%");
    }
    return new Dictionary<string, object> {
      { "program", ProcessName(window) }, { "kind", Native.ClassName(window) }, { "place", Place(place) },
      { "traits", traits }, { "covers", covers },
    };
  }

  /// The words of the device app's banner while it shows, or null.
  static string Banner(string starts) {
    string found = null;
    Native.EnumWindows(delegate(IntPtr window, IntPtr extra) {
      string title = Native.Title(window);
      if (!title.StartsWith(starts, StringComparison.Ordinal) || !Native.IsWindowVisible(window)) return true;
      if (!string.Equals(ProcessName(window), "xiongbao-device", StringComparison.OrdinalIgnoreCase)) return true;
      found = title;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  static string DeviceVersion() {
    foreach (var process in Process.GetProcessesByName("xiongbao-device"))
      using (process) try { return process.MainModule.FileVersionInfo.ProductVersion; } catch (Exception) { }
    return null;
  }

  static string Asked(IDictionary<string, object> command, string name) {
    object value;
    return command.TryGetValue(name, out value) && value is string ? (string)value : "";
  }
  static int Number(IDictionary<string, object> command, string name) { return Convert.ToInt32(command[name]); }

  Dictionary<string, object> State(IDictionary<string, object> command) {
    var frame = new Native.Rect();
    // 9: DWMWA_EXTENDED_FRAME_BOUNDS, the window as it is seen, without the invisible resize border.
    Native.DwmGetWindowAttribute(Handle, 9, out frame, 16);
    Native.Spot cursor;
    Native.GetCursorPos(out cursor);
    IntPtr front = Native.GetForegroundWindow();
    var lines = new List<object>();
    foreach (var line in sheet.Lines)
      lines.Add(new Dictionary<string, object> {
        { "from", Place(sheet.PointToScreen(line[0])) }, { "to", Place(sheet.PointToScreen(line[1])) },
      });
    return new Dictionary<string, object> {
      { "frame", Place(Rectangle.FromLTRB(frame.Left, frame.Top, frame.Right, frame.Bottom)) },
      { "inFront", front == Handle },
      { "front", ProcessName(front) },
      { "minimized", WindowState == FormWindowState.Minimized },
      { "text", editor.Text },
      { "selected", editor.SelectedText },
      { "word", WordIn(editor, Asked(command, "word")) },
      { "pageWord", WordIn(page, Asked(command, "pageWord")) },
      { "page", OnScreen(page) },
      { "sheet", OnScreen(sheet) },
      { "red", Place(sheet.PointToScreen(Sheet.Red)) },
      { "blue", Place(sheet.PointToScreen(Sheet.Blue)) },
      { "lines", lines },
      { "message", message.Text },
      { "send", OnScreen(send) },
      { "drawnSend", OnScreen(drawn) },
      { "sent", presses + drawn.Presses },
      { "saves", saves },
      { "cursor", Place(new Point(cursor.X, cursor.Y)) },
      { "banner", Banner(Asked(command, "banner").Length > 0 ? Asked(command, "banner") : "熊宝员工") },
    };
  }

  public object Do(IDictionary<string, object> command) {
    string verb = Asked(command, "do");
    if (verb == "state") return State(command);
    if (verb == "scene") {
      // `sent` and `saves` are never set back: a press at any time in the run stays seen.
      editor.Text = Asked(command, "text");
      editor.Select(0, 0);
      page.Text = Asked(command, "page");
      page.Select(0, 0);
      page.ScrollToCaret();
      message.Text = "";
      sheet.Lines.Clear();
      sheet.Invalidate();
      return true;
    }
    if (verb == "around") return Around();
    if (verb == "crowd") {
      for (int i = 0, count = Number(command, "count"); i < count; i++)
        new Bystander(new Point(4 * (i % 20), 4 * (i % 20))).Show();
      return true;
    }
    if (verb == "minimize") { WindowState = FormWindowState.Minimized; return true; }
    if (verb == "restore") { WindowState = FormWindowState.Normal; Activate(); return true; }
    if (verb == "device") return DeviceVersion();
    if (verb == "pixels") {
      // Read here, so that the run needs no picture library.
      var colours = new List<object>();
      using (var picture = new Bitmap(Asked(command, "path")))
        foreach (var at in (System.Collections.ArrayList)command["at"]) {
          var place = (IDictionary<string, object>)at;
          Color colour = picture.GetPixel(Number(place, "x"), Number(place, "y"));
          colours.Add(new int[] { colour.R, colour.G, colour.B });
        }
      return colours;
    }
    // The person's own part, only for a run with nobody at the machine (--auto).
    if (verb == "pressStopKey") {
      byte[] keys = { 0x11, 0x12, 0x1B }; // Ctrl, Alt, Esc
      foreach (byte key in keys) Native.keybd_event(key, 0, 0, UIntPtr.Zero);
      Thread.Sleep(60);
      Array.Reverse(keys);
      foreach (byte key in keys) Native.keybd_event(key, 0, 2, UIntPtr.Zero);
      return true;
    }
    if (verb == "moveMouse") {
      int times = Number(command, "times");
      moving = true;
      ThreadPool.QueueUserWorkItem(delegate {
        for (int i = 0; i < times && moving; i++) {
          Native.mouse_event(1, i % 2 == 0 ? 40 : -40, i % 2 == 0 ? 25 : -25, 0, UIntPtr.Zero);
          Thread.Sleep(100);
        }
      });
      return true;
    }
    if (verb == "restMouse") { moving = false; return true; }
    throw new ArgumentException("unknown command: " + verb);
  }
}

static class Program {
  [STAThread]
  static void Main(string[] args) {
    var json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
    var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    var window = new TestWindow(args[0]);
    window.Shown += delegate {
      output.WriteLine(json.Serialize(new Dictionary<string, object> { { "ready", TestWindow.WindowTitle } }));
      var reader = new Thread(delegate() {
        string line;
        while ((line = input.ReadLine()) != null) {
          string asked = line;
          window.Invoke((MethodInvoker)delegate {
            var answer = new Dictionary<string, object>();
            try {
              var command = json.Deserialize<Dictionary<string, object>>(asked);
              answer["id"] = command["id"];
              answer["value"] = window.Do(command);
            } catch (Exception error) { answer["error"] = error.ToString(); }
            output.WriteLine(json.Serialize(answer));
          });
        }
        window.BeginInvoke((MethodInvoker)delegate { window.Close(); });
      });
      reader.IsBackground = true;
      reader.Start();
    };
    Application.Run(window);
  }
}
