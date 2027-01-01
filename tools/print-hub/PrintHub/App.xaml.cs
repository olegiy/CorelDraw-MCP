using System;
using System.Collections.Generic;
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
    private QueueOrder? activeAnalysisOrder;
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
        widget = new WidgetWindow { AllowDrop = !demoMode,
            CanReceiveFiles = () => !demoMode && !adding && !analysisActive && !reviewActive };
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
        widget.FilesDropped += RunWidgetDrop;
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
        panel.PriorityRequested += SetOrderPriority;
        panel.ClearRequested += ClearOrders;
        panel.AnalysisRequested += AnalyzeOrder;
        panel.VgCoreAnalysisRequested += AnalyzeVgCoreOrder;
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
        widget.Render(demo, preferences, demoMode, activeAnalysisOrder);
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
        var display = DockController.FindDisplay(Desktop.Displays(), preferences.Display);
        var work = display.WorkArea;
        int margin = (int)Math.Round(12 * display.Scale);
        int x = Math.Abs(offset.X) < 24 * display.Scale ? dragStart.X : dragStart.X + offset.X;
        int minY = work.Top + margin;
        int maxY = Math.Max(minY, work.Bottom - margin - dragStart.Height);
        int y = x == dragStart.X ? Math.Clamp(dragStart.Y + offset.Y, minY, maxY) : dragStart.Y + offset.Y;
        Desktop.Move(widget, new DrawingPoint(x, y));
    }

    private void SnapWidget(DrawingPoint offset)
    {
        if (!dragging)
            return;
        dragging = false;
        var cursor = Desktop.Cursor;
        var display = DockController.FindDisplay(Desktop.Displays(), Desktop.DisplayAt(cursor));
        var work = display.WorkArea;
        var edge = DockController.Layout(display, preferences.Right, 0, preferences.Diameter).Widget;
        double centerY = dragStart.Y + dragStart.Height / 2.0 + offset.Y;
        int travel = work.Height - 2 * (edge.Top - work.Top) - edge.Height;
        preferences.Display = display.Name;
        preferences.Right = cursor.X >= work.Left + work.Width / 2;
        preferences.HeightFraction = Math.Clamp((centerY - edge.Top - edge.Height / 2.0) / Math.Max(1, travel), 0, 1);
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
            var choice = new ChoiceWindow(panel, "Выбрать папку или файл", null, "Файл", "Папка");
            if (choice.ShowDialog() != true)
                return;
            if (choice.Choice == 1)
            {
                var folders = new OpenFolderDialog { Title = "Выбрать папки заказов", Multiselect = true };
                if (folders.ShowDialog(panel) == true)
                    await SaveSources(folders.FolderNames, previewMultiple: true);
                return;
            }
            var dialog = new OpenFileDialog
            {
                Title = "Добавить CDR в Print Hub",
                Filter = "CorelDRAW и ярлыки (*.cdr;*.lnk)|*.cdr;*.lnk|Все файлы (*.*)|*.*",
                Multiselect = true,
                CheckFileExists = true,
                DereferenceLinks = false,
            };
            if (dialog.ShowDialog(panel) == true)
                await SaveSources(dialog.FileNames, previewMultiple: true);
        }
        finally { adding = false; }
    }

    private async void AddSources(string[] paths)
    {
        if (adding || demoMode)
            return;
        adding = true;
        try { await SaveSources(paths, previewMultiple: true); }
        finally { adding = false; }
    }

    private async Task<QueueOrder[]> SaveSources(string[] paths, bool previewMultiple)
    {
        if (paths.Length == 0)
            return [];
        if (!panel.IsVisible)
            TogglePanel();
        panel.ShowWork();
        panel.ShowNotice("Проверяю источники…");
        try
        {
            var drafts = await queue.PreviewAsync(paths, lifetime.Token);
            if (drafts.Length == 0 || lifetime.IsCancellationRequested)
                return [];
            IReadOnlyList<Draft> selection = drafts;
            if (previewMultiple && (drafts.Length > 1 || drafts[0].SourcePaths.Count > 1))
            {
                var preview = new IntakePreview(drafts) { Owner = panel };
                if (preview.ShowDialog() != true)
                    return [];
                selection = preview.Selection;
            }
            await queue.SaveAsync(selection, lifetime.Token);
            var contents = await RefreshOrders(preferredId: selection[0].OrderId);
            var saved = selection.Select(draft => draft.OrderId).ToHashSet(StringComparer.Ordinal);
            return contents?.Orders.Where(order => saved.Contains(order.OrderId)).ToArray() ?? [];
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            MessageBox.Show(panel, "Не удалось сохранить все черновики. Проверьте очередь и доступ к хранилищу.", "Print Hub");
            await RefreshOrders();
        }
        finally { panel.ShowNotice(null); }
        return [];
    }

    private async void RunWidgetDrop(string[] paths, DropAction action)
    {
        if (demoMode || adding || analysisActive || reviewActive) return;
        adding = true;
        QueueOrder? firstReviewed = null;
        try
        {
            var orders = await SaveSources(paths, previewMultiple: false);
            if (action == DropAction.Queue || orders.Length == 0) return;
            if (preferences.Paused)
            {
                panel.ShowNotice("Заказ добавлен. Возобновите очередь для анализа.");
                return;
            }
            foreach (var order in orders)
            {
                if (preferences.Paused) break;
                if (!OrderAnalysis.CanStart(order)) continue;
                var analyzed = await AnalyzeOrderAsync(order);
                if (OrderDecision.CanReview(analyzed))
                {
                    var reviewed = analyzed!.Decision is not null ? analyzed :
                        await ReviewOrderAsync(analyzed, null, null, null, showQuestions: false);
                    firstReviewed ??= reviewed;
                }
            }
            if (firstReviewed is null) return;
            panel.SelectQueueOrder(firstReviewed.OrderId);
            if (action == DropAction.Review)
                panel.ShowQuestions(firstReviewed.OrderId);
            else
                panel.ShowWork();
        }
        finally { adding = false; }
        if (firstReviewed is not null && action is DropAction.Cost or DropAction.Reports)
            ShowPricing(panel, firstReviewed, reports: action == DropAction.Reports);
    }

    private async Task<QueueContents?> RefreshOrders(bool background = false, string? preferredId = null)
    {
        try
        {
            var contents = await queue.ReadQueueAsync(lifetime.Token);
            hasWaitingOrders = contents.HasWaitingOrders;
            panel.ShowOrders(contents, preferredId);
            return contents;
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            if (!background)
                MessageBox.Show("Не удалось прочитать очередь.", "Print Hub");
        }
        return null;
    }

    private async Task RestoreQueue()
    {
        string? interrupted = null;
        try { interrupted = await analyzer.RecoverAsync(lifetime.Token); }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { return; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            MessageBox.Show("Не удалось восстановить историю анализа. Проверьте доступ к очереди.", "Print Hub");
        }
        await RefreshOrders(preferredId: interrupted);
    }

    private async void AnalyzeOrder(QueueOrder order)
    {
        if (demoMode || adding || analysisActive || reviewActive || preferences.Paused)
            return;
        await AnalyzeOrderAsync(order);
    }

    private async void AnalyzeVgCoreOrder(QueueOrder order)
    {
        if (demoMode || adding || analysisActive || reviewActive || preferences.Paused) return;
        if (MessageBox.Show(panel,
            "VGCore откроет временную копию CDR в CorelDRAW. На время чтения редактирование в CorelDRAW будет заблокировано. Начать анализ?",
            "Анализ через VGCore", MessageBoxButton.OKCancel) != MessageBoxResult.OK) return;
        if (!adding && !analysisActive && !reviewActive && !preferences.Paused)
            await AnalyzeOrderAsync(order, CdrAnalysisEngine.VgCore);
    }

    private async Task<QueueOrder?> AnalyzeOrderAsync(QueueOrder order, CdrAnalysisEngine engine = CdrAnalysisEngine.TraceDraw)
    {
        analysisActive = true;
        panel.SetAnalysisActive(true, engine);
        try
        {
            var analyzed = await analyzer.AnalyzeAsync(order, updated => Dispatcher.InvokeAsync(() =>
            {
                activeAnalysisOrder = updated.Analysis?.State == CdrAnalysisState.Running ? updated : null;
                panel.UpdateOrder(updated);
                Render();
            }).Task, engine);
            return preferences.AutomaticModelReview && !preferences.Paused && OrderDecision.CanReview(analyzed)
                ? await ReviewOrderAsync(analyzed!, null, null, null, showQuestions: false) ?? analyzed
                : analyzed;
        }
        catch (BridgeFailure error) { MessageBox.Show(panel, error.Message, "Print Hub"); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            MessageBox.Show(panel, "Не удалось записать состояние анализа. Проверьте очередь и диагностику.", "Print Hub");
        }
        finally
        {
            analysisActive = false;
            activeAnalysisOrder = null;
            panel.SetAnalysisActive(false);
            Render();
            await RefreshOrders();
        }
        return null;
    }

    private async void ReviewOrder(QueueOrder order, PositionBinding? binding, PositionAnswer? answer, VersionAnswer? versionAnswer)
    {
        if (demoMode || adding || analysisActive || reviewActive)
            return;
        await ReviewOrderAsync(order, binding, answer, versionAnswer, showQuestions: true);
    }

    private async Task<QueueOrder?> ReviewOrderAsync(QueueOrder order, PositionBinding? binding,
        PositionAnswer? answer, VersionAnswer? versionAnswer, bool showQuestions)
    {
        reviewActive = true;
        panel.SetReviewActive(true);
        try
        {
            var updated = await qualifier.ReviewAsync(order, binding, answer, versionAnswer, lifetime.Token,
                useModel: preferences.AutomaticModelReview && binding is null && versionAnswer is null);
            panel.UpdateOrder(updated);
            if (showQuestions) panel.ShowQuestions(updated.OrderId);
            return updated;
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
        return null;
    }

    internal void ShowPricing(Window owner, QueueOrder order, bool reports = false)
    {
        if (adding || analysisActive || reviewActive) return;
        adding = true;
        try { new PricingWindow(order, reports) { Owner = owner }.ShowDialog(); }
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

    private async void SetOrderPriority(string orderId, bool priority)
    {
        if (demoMode || adding || analysisActive || reviewActive) return;
        adding = true;
        panel.SetPriorityActive(true);
        try
        {
            await queue.SetPriorityAsync(orderId, priority, lifetime.Token);
            await RefreshOrders();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            MessageBox.Show(panel, "Не удалось сохранить приоритет заказа.", "Print Hub");
        }
        finally
        {
            adding = false;
            panel.SetPriorityActive(false);
        }
    }

    private async void ClearOrders()
    {
        if (demoMode || adding || analysisActive || reviewActive) return;
        var orders = panel.OrderIds;
        if (orders.Length == 0) return;
        adding = true;
        bool confirmed = false;
        try
        {
            var confirmation = new ChoiceWindow(panel, "Очистить очередь",
                $"Удалить показанные черновики из очереди? Показано записей {orders.Length}. Исходники, снимки CDR и отчёты сохранятся.",
                "Очистить всё");
            if (confirmation.ShowDialog() != true) return;
            confirmed = true;
            await queue.DeleteAsync(orders, lifetime.Token);
            panel.ShowNotice(null);
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            MessageBox.Show(panel, "Не удалось удалить все выбранные черновики. Проверьте оставшиеся записи в очереди.", "Print Hub");
        }
        finally
        {
            try { if (confirmed) await RefreshOrders(); }
            finally { adding = false; }
        }
    }
}
