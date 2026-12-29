using System;
using System.Windows;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Threading;
using Microsoft.Win32;
using DrawingPoint = System.Drawing.Point;
using DrawingRectangle = System.Drawing.Rectangle;

namespace PrintHub;

public partial class App : Application
{
    private readonly DemoOrders demo = new();
    private DemoPreferences preferences = null!;
    private DockController controller = null!;
    private WidgetWindow widget = null!;
    private DockWindow panel = null!;
    private DispatcherTimer queueTimer = null!;
    private DispatcherTimer hoverTimer = null!;
    private DispatcherTimer leaveTimer = null!;
    private DockLayout layout;
    private nint previousForeground;
    private DrawingRectangle dragStart;
    private bool dragging;

    protected override void OnStartup(StartupEventArgs args)
    {
        base.OnStartup(args);
        preferences = DemoPreferences.Load();
        controller = new DockController(preferences.Pinned);
        widget = new WidgetWindow();
        panel = new DockWindow(demo, preferences);
        MainWindow = widget;

        hoverTimer = CreateTimer(350, () =>
        {
            hoverTimer.Stop();
            if (widget.IsMouseOver && !widget.IsGripping && preferences.Diameter == 44)
            {
                previousForeground = Desktop.Foreground;
                controller.Preview();
                ApplyVisibility();
            }
        });
        leaveTimer = CreateTimer(600, () =>
        {
            leaveTimer.Stop();
            controller.PointerLeft(widget.IsMouseOver || panel.IsMouseOver || panel.IsEditing ||
                widget.IsGripping || Mouse.Captured is not null);
            ApplyVisibility();
        });
        queueTimer = CreateTimer(1500, () =>
        {
            if (!panel.IsEditing && !panel.SettingsOpen && demo.Auto)
            {
                demo.Tick();
                Render();
            }
        });

        widget.SourceInitialized += (_, _) =>
        {
            var handle = new WindowInteropHelper(widget).Handle;
            HwndSource.FromHwnd(handle)?.AddHook(WidgetMessage);
        };
        widget.MouseEnter += (_, _) =>
        {
            leaveTimer.Stop();
            if (preferences.Diameter == 44 && controller.Mode == DockMode.Hidden)
                Restart(hoverTimer);
        };
        widget.MouseLeave += (_, _) =>
        {
            hoverTimer.Stop();
            ScheduleHide();
        };
        widget.OpenRequested += TogglePanel;
        widget.Moved += MoveWidget;
        widget.GripReleased += SnapWidget;
        panel.MouseEnter += (_, _) => leaveTimer.Stop();
        panel.MouseLeave += (_, _) => ScheduleHide();
        panel.Activated += (_, _) =>
        {
            if (controller.Mode == DockMode.Preview)
                controller.Open();
        };
        panel.Deactivated += (_, _) =>
            Dispatcher.BeginInvoke(DispatcherPriority.Background, () =>
            {
                if (!panel.IsActive && !panel.HasOpenStatePicker && !layout.Widget.Contains(Desktop.Cursor))
                {
                    controller.ClickOutside();
                    ApplyVisibility();
                }
            });
        panel.PreviewKeyDown += (_, key) =>
        {
            if (key.Key == Key.Escape && !panel.HasOpenStatePicker && Mouse.Captured is null)
            {
                DismissPanel();
                key.Handled = true;
            }
        };
        panel.DismissRequested += DismissPanel;
        panel.PinRequested += () =>
        {
            controller.TogglePin();
            preferences.Pinned = controller.IsPinned;
            preferences.Save();
            Render();
        };
        panel.Updated += () =>
        {
            PlaceWindows();
            Render();
        };
        SystemEvents.DisplaySettingsChanged += DisplaySettingsChanged;
        SystemEvents.UserPreferenceChanged += DesktopPreferenceChanged;
        PlaceWindows();
        Render();
        widget.Show();
        if (controller.IsPinned)
        {
            controller.Open();
            ApplyVisibility();
        }
        queueTimer.Start();
    }

    protected override void OnExit(ExitEventArgs args)
    {
        SystemEvents.DisplaySettingsChanged -= DisplaySettingsChanged;
        SystemEvents.UserPreferenceChanged -= DesktopPreferenceChanged;
        queueTimer?.Stop();
        hoverTimer?.Stop();
        leaveTimer?.Stop();
        preferences?.Save();
        base.OnExit(args);
    }

    private nint WidgetMessage(nint hwnd, int message, nint wParam, nint lParam, ref bool handled)
    {
        if (message == 0x0021) // WM_MOUSEACTIVATE
        {
            handled = true;
            return 3; // MA_NOACTIVATE, deliver the click
        }
        if (message == 0x02E0) // WM_DPICHANGED
            Dispatcher.BeginInvoke(DispatcherPriority.Background, () => { if (!dragging) PlaceWindows(); });
        return 0;
    }

    private void DesktopPreferenceChanged(object sender, UserPreferenceChangedEventArgs args)
    {
        if (args.Category is UserPreferenceCategory.Desktop or UserPreferenceCategory.General)
            DisplaySettingsChanged(sender, EventArgs.Empty);
    }

    private void DisplaySettingsChanged(object? sender, EventArgs args) =>
        Dispatcher.BeginInvoke(() => { if (!dragging) PlaceWindows(); });

    private static DispatcherTimer CreateTimer(int milliseconds, Action callback)
    {
        var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(milliseconds) };
        timer.Tick += (_, _) => callback();
        return timer;
    }

    private static void Restart(DispatcherTimer timer)
    {
        timer.Stop();
        timer.Start();
    }

    private void ScheduleHide()
    {
        if (controller.Mode == DockMode.Preview)
            Restart(leaveTimer);
    }

    private void TogglePanel()
    {
        hoverTimer.Stop();
        if (controller.Mode is DockMode.Open or DockMode.Pinned)
        {
            DismissPanel();
            return;
        }
        previousForeground = Desktop.Foreground;
        controller.Open();
        ApplyVisibility();
        panel.Activate();
        panel.FocusPanel();
    }

    private void DismissPanel()
    {
        bool restore = panel.IsActive;
        controller.Dismiss();
        ApplyVisibility();
        if (restore)
            Desktop.RestoreForeground(previousForeground);
    }

    private void ApplyVisibility()
    {
        if (controller.Mode == DockMode.Hidden)
        {
            panel.Hide();
            return;
        }
        if (panel.IsVisible)
            return;

        panel.Show();
        PlaceWindows();
        panel.Reveal(preferences.Right);
    }

    private void PlaceWindows()
    {
        var display = DockController.FindDisplay(Desktop.Displays(), preferences.Display);
        layout = DockController.Layout(display, preferences.Right, preferences.HeightFraction, preferences.Diameter);
        Desktop.Place(widget, layout.Widget, display.Scale);
        Desktop.Place(panel, layout.Panel, display.Scale);
    }

    private void Render()
    {
        widget.Topmost = panel.Topmost = preferences.Topmost;
        widget.Render(demo, preferences);
        panel.Render(controller.IsPinned);
    }

    private void MoveWidget(DrawingPoint offset)
    {
        if (!dragging)
        {
            if (Math.Abs(offset.X) < 4 && Math.Abs(offset.Y) < 4)
                return;
            dragging = true;
            dragStart = layout.Widget;
            hoverTimer.Stop();
            if (controller.Mode == DockMode.Preview)
                DismissPanel();
        }
        Desktop.Move(widget, new DrawingPoint(dragStart.X + offset.X, dragStart.Y + offset.Y));
    }

    private void SnapWidget()
    {
        if (!dragging)
            return;
        dragging = false;
        var cursor = Desktop.Cursor;
        var display = DockController.FindDisplay(Desktop.Displays(), Desktop.DisplayAt(cursor));
        var work = display.WorkArea;
        int inset = (int)Math.Round(12 * display.Scale + preferences.Diameter * display.Scale / 2);
        preferences.Display = display.Name;
        preferences.Right = cursor.X >= work.Left + work.Width / 2;
        preferences.HeightFraction = Math.Clamp((cursor.Y - work.Top - inset) / (double)Math.Max(1, work.Height - 2 * inset), 0, 1);
        preferences.Save();
        PlaceWindows();
    }
}
