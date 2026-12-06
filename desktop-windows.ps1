$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class OverlayDesktopWindows
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct GuiInfo {
        public int Size, Flags;
        public IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret;
        public Rect CaretRect;
    }
    [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint thread, ref GuiInfo info);

    private delegate bool EnumProc(IntPtr handle, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr handle, out Rect bounds);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);
    [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr handle, int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr handle, StringBuilder name, int capacity);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")]
    private static extern int GetFrame(IntPtr handle, int attribute, out Rect bounds, int bytes);
    [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")]
    private static extern int GetFlags(IntPtr handle, int attribute, out int flags, int bytes);

    private static readonly object WatchLock = new object();
    private static Timer watch;
    private static IntPtr target;
    private static uint targetPid;
    private static Rect last;

    public static void Watch(long id, uint pid)
    {
        lock (WatchLock) {
            if (watch != null) watch.Dispose();
            target = new IntPtr(id);
            targetPid = pid;
            last = new Rect();
            watch = id == 0 ? null : new Timer(Sample, null, 0, 16);
        }
    }

    private static void Sample(object state)
    {
        if (!Monitor.TryEnter(WatchLock)) return;
        try {
            uint pid;
            if (target == IntPtr.Zero || IsIconic(target) || !IsWindowVisible(target) ||
                GetWindowThreadProcessId(target, out pid) == 0 || pid != targetPid) return;
            Rect rect;
            if (GetFrame(target, 9, out rect, Marshal.SizeOf(typeof(Rect))) != 0 ||
                rect.Right <= rect.Left || rect.Bottom <= rect.Top || rect.Equals(last)) return;
            last = rect;
            Console.WriteLine(System.String.Format(System.Globalization.CultureInfo.InvariantCulture,
                "{{\"id\":\"{0}:{1}\",\"x\":{2},\"y\":{3},\"width\":{4},\"height\":{5}}}",
                pid, target.ToInt64(), rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top));
        } finally { Monitor.Exit(WatchLock); }
    }

    public static string Read()
    {
        var result = new StringBuilder("[");
        var gui = new GuiInfo { Size = Marshal.SizeOf(typeof(GuiInfo)) };
        GetGUIThreadInfo(0, ref gui);
        var name = new StringBuilder(256);
        const int ExtendedFrameBounds = 9, Cloaked = 14, ExtendedStyle = -20, ToolWindow = 0x80;
        var oldContext = SetThreadDpiAwarenessContext(new IntPtr(-4)); // Per-monitor DPI aware v2
        try {
            EnumWindows(delegate(IntPtr handle, IntPtr data) {
                if (!IsWindowVisible(handle) || IsIconic(handle)) return true;
                int flags;
                if (GetFlags(handle, Cloaked, out flags, sizeof(int)) == 0 && flags != 0) return true;
                name.Clear();
                GetClassName(handle, name, name.Capacity);
                var className = name.ToString();
                bool taskbar = className == "Shell_TrayWnd" || className == "Shell_SecondaryTrayWnd";
                if (className == "Progman" || className == "WorkerW") return true;
                bool canSit = taskbar || (GetWindowLong(handle, ExtendedStyle) & ToolWindow) == 0;
                Rect rect;
                if (GetFrame(handle, ExtendedFrameBounds, out rect, Marshal.SizeOf(typeof(Rect))) != 0 &&
                    !GetWindowRect(handle, out rect)) return true;
                int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
                if (width <= 0 || height <= 0) return true;
                uint pid;
                if (GetWindowThreadProcessId(handle, out pid) == 0) return true;
                if (result.Length > 1) result.Append(',');
                result.AppendFormat(System.Globalization.CultureInfo.InvariantCulture,
                    "{{\"id\":\"{0}\",\"pid\":{1},\"kind\":\"{2}\",\"canSit\":{3},\"x\":{4},\"y\":{5},\"width\":{6},\"height\":{7},\"moving\":{8}}}",
                    handle.ToInt64(), pid, taskbar ? "taskbar" : "window", canSit ? "true" : "false",
                    rect.Left, rect.Top, width, height, gui.MoveSize == handle ? "true" : "false");
                return true;
            }, IntPtr.Zero);
        } finally {
            if (oldContext != IntPtr.Zero) SetThreadDpiAwarenessContext(oldContext);
        }
        return result.Append(']').ToString();
    }
}
'@

while ($null -ne ($command = [Console]::ReadLine())) {
    if ($command -match '^watch (\d+):(\d+)$') {
        [OverlayDesktopWindows]::Watch([long]$Matches[2], [uint32]$Matches[1])
    } else {
        [Console]::WriteLine([OverlayDesktopWindows]::Read())
    }
}
