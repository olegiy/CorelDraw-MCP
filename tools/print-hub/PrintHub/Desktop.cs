using System;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using Point = System.Drawing.Point;
using Forms = System.Windows.Forms;

namespace PrintHub;

internal static class Desktop
{
    private const uint NoActivate = 0x0010;
    private const uint NoZOrder = 0x0004;
    private const uint NoSize = 0x0001;

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    private static extern nint MonitorFromPoint(Point point, uint flags);

    [DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(nint window);

    [DllImport("shcore.dll")]
    private static extern int GetDpiForMonitor(nint monitor, int type, out uint dpiX, out uint dpiY);

    public static DisplayArea[] Displays() => Forms.Screen.AllScreens.Select(screen =>
    {
        var area = screen.WorkingArea;
        var center = new Point(area.Left + area.Width / 2, area.Top + area.Height / 2);
        var scale = GetDpiForMonitor(MonitorFromPoint(center, 2), 0, out uint dpi, out _) == 0 ? dpi / 96.0 : 1;
        return new DisplayArea(screen.DeviceName, area, scale, screen.Primary);
    }).ToArray();

    public static Point Cursor => Forms.Cursor.Position;

    public static bool LeftButtonDown => (GetAsyncKeyState(1) & 0x8000) != 0;
    public static bool EscapeDown => (GetAsyncKeyState(0x1B) & 0x8000) != 0;

    public static nint Foreground => GetForegroundWindow();

    public static void RestoreForeground(nint window)
    {
        if (window != 0)
            SetForegroundWindow(window);
    }

    public static string DisplayAt(Point point) => Forms.Screen.FromPoint(point).DeviceName;

    public static void Move(Window window, Point point)
    {
        var handle = new WindowInteropHelper(window).EnsureHandle();
        SetWindowPos(handle, 0, point.X, point.Y, 0, 0, NoSize | NoActivate | NoZOrder);
    }

    public static void Place(Window window, Rectangle rect, double scale)
    {
        var handle = new WindowInteropHelper(window).EnsureHandle();
        Move(window, rect.Location);
        window.Width = rect.Width / scale;
        window.Height = rect.Height / scale;
        SetWindowPos(handle, 0, rect.X, rect.Y, rect.Width, rect.Height, NoActivate | NoZOrder);
    }
}
