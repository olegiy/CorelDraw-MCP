using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Windows;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Threading;
using Microsoft.Win32;
using System.Threading;
using System.Threading.Tasks;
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
    private QueueCoordinator queue = null!;
    private OrderAnalyzer analyzer = null!;
    private OrderQualifier qualifier = null!;
    private FileStream? queueLease;
    private bool demoMode;
    private bool adding;
    private bool analysisActive;
    private bool reviewActive;
    private bool checkingWaitingOrders;
    private bool hasWaitingOrders;
    private readonly CancellationTokenSource lifetime = new();

    protected override void OnStartup(StartupEventArgs args)
    {
        base.OnStartup(args);
        demoMode = args.Args.Contains("--demo", StringComparer.Ordinal);
        preferences = DemoPreferences.Load(demoMode);
        if (!demoMode)
        {
            try
            {
                var store = new OrderStore();
                queueLease = store.OpenWriterLease();
                queue = new QueueCoordinator(new Intake(), store);
                analyzer = new OrderAnalyzer(store);
                qualifier = new OrderQualifier(store);
                demo.Select(HubViewState.Idle);
                demo.Pending.Clear();
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                MessageBox.Show("Не удалось открыть очередь. Проверьте, не запущен ли уже Print Hub.", "Print Hub");
                Shutdown(1);
                return;
            }
        }
        controller = new DockController(preferences.Pinned);
        widget = new WidgetWindow { AllowDrop = !demoMode };
        panel = new DockWindow(demo, preferences, demoMode);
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
        queueTimer = CreateTimer(demoMode ? 1500 : 5000, async () =>
        {
            if (demoMode)
            {
                if (!panel.IsEditing && !panel.SettingsOpen && demo.Auto)
                {
                    demo.Tick();
                    Render();
                }
                return;
            }

            if (!hasWaitingOrders || adding || checkingWaitingOrders || reviewActive)
                return;
            checkingWaitingOrders = true;
            try { await RefreshOrders(background: true); }
            finally { checkingWaitingOrders = false; }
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
        widget.Closing += (_, e) => { if (analysisActive) e.Cancel = true; };
        widget.FilesDropped += AddSources;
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
                if (!adding && !panel.IsActive && !panel.HasOpenStatePicker && !layout.Widget.Contains(Desktop.Cursor))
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
        panel.AddRequested += AddFromDialog;
        panel.FilesDropped += AddSources;
        panel.RemoveRequested += RemoveOrder;
        panel.AnalysisRequested += AnalyzeOrder;
        panel.ReviewRequested += ReviewOrder;
        panel.ExitRequested += () =>
        {
            if (analysisActive)
                MessageBox.Show(panel, "Дождитесь окончания чтения CDR. Панель можно скрыть.", "Print Hub");
            else
                Shutdown();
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
        if (!demoMode)
            _ = RestoreQueue();
    }

    protected override void OnExit(ExitEventArgs args)
    {
        SystemEvents.DisplaySettingsChanged -= DisplaySettingsChanged;
        SystemEvents.UserPreferenceChanged -= DesktopPreferenceChanged;
        queueTimer?.Stop();
        hoverTimer?.Stop();
        leaveTimer?.Stop();
        lifetime.Cancel();
        queueLease?.Dispose();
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
        widget.Render(demo, preferences, demoMode);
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

    private async void AddFromDialog()
    {
        if (adding)
            return;
        adding = true;
        try
        {
            var choice = MessageBox.Show(panel, "Да: выбрать файлы. Нет: выбрать папки.", "Добавить источники", MessageBoxButton.YesNoCancel);
            if (choice == MessageBoxResult.No)
            {
                var folders = new OpenFolderDialog { Title = "Выбрать папки заказов", Multiselect = true };
                if (folders.ShowDialog(panel) == true)
                    await PreviewSources(folders.FolderNames);
                return;
            }
            if (choice != MessageBoxResult.Yes)
                return;
            var dialog = new OpenFileDialog
            {
                Title = "Добавить CDR в Print Hub",
                Filter = "CorelDRAW и ярлыки (*.cdr;*.lnk)|*.cdr;*.lnk|Все файлы (*.*)|*.*",
                Multiselect = true,
                CheckFileExists = true,
                DereferenceLinks = false,
            };
            if (dialog.ShowDialog(panel) == true)
                await PreviewSources(dialog.FileNames);
        }
        finally { adding = false; }
    }

    private async void AddSources(string[] paths)
    {
        if (adding || demoMode)
            return;
        adding = true;
        try { await PreviewSources(paths); }
        finally { adding = false; }
    }

    private async Task PreviewSources(string[] paths)
    {
        if (paths.Length == 0)
            return;
        if (!panel.IsVisible)
            TogglePanel();
        try
        {
            var drafts = await queue.PreviewAsync(paths, lifetime.Token);
            if (drafts.Length == 0 || lifetime.IsCancellationRequested)
                return;

            var preview = new IntakePreview(drafts) { Owner = panel };
            if (preview.ShowDialog() != true)
                return;
            await queue.SaveAsync(preview.Selection, lifetime.Token);
            await RefreshOrders();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            MessageBox.Show(panel, "Не удалось сохранить все черновики. Проверьте очередь и доступ к хранилищу.", "Print Hub");
            await RefreshOrders();
        }
    }

    private async Task RefreshOrders(bool background = false)
    {
        try
        {
            var contents = await queue.ReadQueueAsync(lifetime.Token);
            hasWaitingOrders = contents.HasWaitingOrders;
            panel.ShowOrders(contents);
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            if (!background)
                MessageBox.Show("Не удалось прочитать очередь.", "Print Hub");
        }
    }

    private async Task RestoreQueue()
    {
        try { await analyzer.RecoverAsync(lifetime.Token); }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { return; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            MessageBox.Show("Не удалось восстановить историю анализа. Проверьте доступ к очереди.", "Print Hub");
        }
        await RefreshOrders();
    }

    private async void AnalyzeOrder(QueueOrder order)
    {
        if (demoMode || adding || analysisActive || reviewActive || preferences.Paused)
            return;
        analysisActive = true;
        panel.SetAnalysisActive(true);
        try
        {
            await analyzer.AnalyzeAsync(order, updated => Dispatcher.InvokeAsync(() => panel.UpdateOrder(updated)).Task);
        }
        catch (BridgeFailure error) { MessageBox.Show(panel, error.Message, "Print Hub"); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            MessageBox.Show(panel, "Не удалось записать состояние анализа. Проверьте очередь и диагностику.", "Print Hub");
        }
        finally
        {
            analysisActive = false;
            panel.SetAnalysisActive(false);
            await RefreshOrders();
        }
    }

    private async void ReviewOrder(QueueOrder order, PositionBinding? binding, PositionAnswer? answer, VersionAnswer? versionAnswer)
    {
        if (demoMode || adding || analysisActive || reviewActive)
            return;
        reviewActive = true;
        panel.SetReviewActive(true);
        try
        {
            var updated = await qualifier.ReviewAsync(order, binding, answer, versionAnswer, lifetime.Token);
            panel.UpdateOrder(updated);
            panel.ShowQuestions(updated.OrderId);
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (BridgeFailure error) { MessageBox.Show(panel, error.Message, "Print Hub"); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or
            InvalidOperationException or System.Collections.Generic.KeyNotFoundException)
        {
            MessageBox.Show(panel, "Не удалось прочитать или сохранить разбор заказа.", "Print Hub");
        }
        finally
        {
            reviewActive = false;
            panel.SetReviewActive(false);
        }
    }

    internal void ShowPricing(Window owner, QueueOrder order)
    {
        if (adding || analysisActive || reviewActive) return;
        adding = true;
        try { new PricingWindow(order) { Owner = owner }.ShowDialog(); }
        finally { adding = false; }
    }

    private async void RemoveOrder(string orderId)
    {
        if (adding || analysisActive || reviewActive || MessageBox.Show(panel, "Удалить только черновик? Исходные файлы останутся на месте.",
            "Print Hub", MessageBoxButton.OKCancel) != MessageBoxResult.OK)
            return;
        try
        {
            await queue.DeleteAsync(orderId, lifetime.Token);
            await RefreshOrders();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            MessageBox.Show(panel, "Не удалось удалить черновик.", "Print Hub");
        }
    }
}
