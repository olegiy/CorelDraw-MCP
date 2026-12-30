using System;
using System.Globalization;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;
using DrawingPoint = System.Drawing.Point;
using DrawingRectangle = System.Drawing.Rectangle;

namespace PrintHub;

public partial class WidgetWindow : Window
{
    internal event Action? OpenRequested;
    internal event Action<DrawingPoint>? Moved;
    internal event Action<DrawingPoint>? GripReleased;
    internal event Action<string[], DropAction>? FilesDropped;
    internal Func<bool>? CanReceiveFiles { get; set; }
    internal bool IsGripping { get; private set; }
    private DrawingPoint pointerStart;
    private bool gripMoved;
    private readonly Brush glass;
    private readonly DispatcherTimer gripTimer;
    private bool dropTarget;
    private DemoOrders? lastOrders;
    private DemoPreferences? lastPreferences;
    private QueueOrder? lastAnalysis;
    private bool demoMode;
    private RadialDropMenu? dropMenu;

    public WidgetWindow()
    {
        InitializeComponent();
        glass = Rim.Fill;
        gripTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(16) };
        gripTimer.Tick += TrackGrip;
        Closed += (_, _) => gripTimer.Stop();
    }

    private void ActivatePanel(object sender, RoutedEventArgs args) => OpenRequested?.Invoke();

    private void HandleFilesDropped(object sender, DragEventArgs args)
    {
        SetDropTarget(false);
        args.Effects = DragDropEffects.None;
        args.Handled = true;
        if (CanReceiveFiles?.Invoke() != true || !IsDropCenter(args) || (args.AllowedEffects & DragDropEffects.Copy) == 0 ||
            args.Data.GetData(DataFormats.FileDrop, false) is not string[] paths)
            return;
        args.Effects = DragDropEffects.Copy;
        Dispatcher.BeginInvoke(() => FilesDropped?.Invoke(paths, DropAction.Queue));
    }

    private void ShowDropTarget(object sender, DragEventArgs args)
    {
        var accepted = CanReceiveFiles?.Invoke() == true && IsDropCenter(args) && (args.AllowedEffects & DragDropEffects.Copy) != 0 &&
            args.Data.GetDataPresent(DataFormats.FileDrop, false);
        SetDropTarget(accepted);
        if (accepted && dropMenu?.IsVisible != true)
            Dispatcher.BeginInvoke(DispatcherPriority.Input, OpenDropMenu);
        args.Effects = accepted ? DragDropEffects.Copy : DragDropEffects.None;
        args.Handled = true;
    }

    private bool IsDropCenter(DragEventArgs args)
    {
        var center = new Point(Launcher.ActualWidth / 2, Launcher.ActualHeight / 2);
        return (args.GetPosition(Launcher) - center).Length <= center.X;
    }

    private void HideDropTarget(object sender, DragEventArgs args)
    {
        if (dropMenu?.IsVisible != true) SetDropTarget(false);
    }

    private void OpenDropMenu()
    {
        if (!dropTarget || lastPreferences is null || !Desktop.LeftButtonDown || Desktop.EscapeDown) return;
        var origin = PointToScreen(new Point(0,0));
        var edge = PointToScreen(new Point(ActualWidth, ActualHeight));
        var rectangle = new DrawingRectangle((int)origin.X, (int)origin.Y,
            (int)(edge.X - origin.X), (int)(edge.Y - origin.Y));
        if (!rectangle.Contains(Desktop.Cursor)) return;
        if (dropMenu is null)
        {
            dropMenu = new RadialDropMenu(this);
            dropMenu.Chosen += (paths, action) => FilesDropped?.Invoke(paths, action);
            dropMenu.Dismissed += () => SetDropTarget(false);
        }
        var display = DockController.FindDisplay(Desktop.Displays(), Desktop.DisplayAt(Desktop.Cursor));
        dropMenu.Open(rectangle, display, lastPreferences.Right);
    }

    private void SetDropTarget(bool active)
    {
        if (dropTarget == active)
            return;
        dropTarget = active;
        if (lastOrders is not null && lastPreferences is not null)
            Render(lastOrders, lastPreferences, demoMode, lastAnalysis);
    }

    private void StartGrip(object sender, MouseButtonEventArgs args)
    {
        pointerStart = Desktop.Cursor;
        gripMoved = false;
        IsGripping = true;
        gripTimer.Start();
    }

    private void FinishGrip(object sender, MouseButtonEventArgs args)
    {
        if (!gripMoved) return;
        Launcher.ReleaseMouseCapture();
        args.Handled = true;
    }

    private void TrackGrip(object? sender, EventArgs args)
    {
        var current = Desktop.Cursor;
        var offset = new DrawingPoint(current.X - pointerStart.X, current.Y - pointerStart.Y);
        if (!Desktop.LeftButtonDown)
        {
            gripTimer.Stop();
            IsGripping = false;
            GripReleased?.Invoke(offset);
            return;
        }
        if (Math.Abs(offset.X) >= 4 || Math.Abs(offset.Y) >= 4) gripMoved = true;
        if (gripMoved) Moved?.Invoke(offset);
    }

    internal void Render(DemoOrders demo, DemoPreferences preferences, bool isDemo, QueueOrder? analysisOrder = null)
    {
        lastOrders = demo;
        lastPreferences = preferences;
        lastAnalysis = analysisOrder;
        demoMode = isDemo;
        Opacity = 1 - preferences.WidgetTransparency / 100.0;
        var state = analysisOrder is not null ? HubViewState.Analysis : dropTarget ? HubViewState.Intake : demo.State;
        bool compact = preferences.Diameter == 44;
        var progress = analysisOrder?.Analysis is { } running
            ? Presentation.Progress(running.Completed, analysisOrder.Paths.Count)
            : Presentation.Progress(demo.Done, demo.Total);
        string amount = demo.Amount?.ToString("N0", CultureInfo.GetCultureInfo("ru-RU")) + " ₽";
        var ink = new SolidColorBrush((Color)ColorConverter.ConvertFromString(state switch
        {
            HubViewState.Intake => "#1463CF",
            HubViewState.Analysis => "#6550CD",
            HubViewState.Review => "#A45218",
            HubViewState.Calculation => "#067D87",
            HubViewState.Complete => "#13784E",
            HubViewState.Questions => "#985900",
            HubViewState.Error => "#BA3154",
            _ => "#61769E"
        }));
        Ring.Stroke = ink;
        Ring.Opacity = state == HubViewState.Analysis ? .25 : .85;
        Ring.StrokeDashArray = state == HubViewState.Intake ? new DoubleCollection([2, 2]) : null;
        Rim.Opacity = preferences.Opaque ? 1 : .9;
        Rim.Fill = preferences.Opaque ? new SolidColorBrush(Color.FromRgb(237, 243, 255)) : glass;

        Arc.Data = state == HubViewState.Analysis && progress is > 0 and < 100
            ? ProgressArc(progress.Value) : null;
        Arc.Stroke = ink;
        if (state == HubViewState.Analysis && progress == 100)
            Ring.Opacity = 1;

        Metric.Text = state switch
        {
            HubViewState.Analysis when !compact && progress.HasValue => $"{progress}%",
            HubViewState.Calculation when !compact => "14,25",
            HubViewState.Complete when !compact && demo.Amount.HasValue && amount.Length <= 9 => amount,
            HubViewState.Questions => "?",
            _ => ""
        };
        Metric.FontSize = state switch { HubViewState.Complete => 14, HubViewState.Questions => 38, _ => 25 };
        Unit.Text = state == HubViewState.Calculation && !compact ? "м²" : "";
        Unit.Visibility = Unit.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        Metric.Visibility = Metric.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        Logo.Visibility = state == HubViewState.Idle ? Visibility.Visible : Visibility.Collapsed;

        string? glyph = state switch
        {
            HubViewState.Intake => "M17 3 L17 21 M10 14 L17 21 24 14 M3 22 L3 31 31 31 31 22",
            HubViewState.Analysis when Metric.Text.Length == 0 => "M5 28 L5 20 M16 28 L16 13 M27 28 L27 4",
            HubViewState.Review => "M23 15 L23 3 6 3 6 27 13 27 M27 26 L34 33 M29 21 A8 8 0 1 1 13 21 A8 8 0 1 1 29 21",
            HubViewState.Calculation when compact => "M4 4 L30 4 30 30 4 30Z M4 13 L30 13 M13 13 L13 30 M22 13 L22 30 M4 22 L30 22",
            HubViewState.Complete when demo.Amount.HasValue => "M4 18 L13 27 31 7",
            HubViewState.Error => "M6 6 L28 28 M28 6 L6 28",
            _ => null
        };
        StateIcon.Data = glyph is null ? null : Geometry.Parse(glyph);
        StateIcon.Stroke = ink;
        StateIcon.Width = StateIcon.Height = state == HubViewState.Complete && Metric.Text.Length > 0 ? 17 : 32;
        StateIcon.Visibility = glyph is null ? Visibility.Collapsed : Visibility.Visible;

        int count = state == HubViewState.Questions ? demo.Questions : demo.Pending.Count;
        Badge.Visibility = !compact && count > 0 && state is HubViewState.Questions or HubViewState.Analysis
            ? Visibility.Visible : Visibility.Collapsed;
        Badge.Background = ink;
        BadgeText.Text = count > 9 ? "9+" : count.ToString(CultureInfo.InvariantCulture);
        string detail = state switch
        {
            HubViewState.Analysis when progress.HasValue => $" · {progress}% · очередь {demo.Pending.Count}",
            HubViewState.Complete when demo.Amount.HasValue => $" · {amount}",
            HubViewState.Questions => $" · {demo.Questions} вопроса",
            HubViewState.Calculation => " · 14,25 м²",
            _ => ""
        };
        Launcher.ToolTip = analysisOrder?.Analysis is { Engine: CdrAnalysisEngine.VgCore } vgcore
            ? $"Анализ через VGCore · {vgcore.Completed} из {analysisOrder.Paths.Count} файлов" +
                (vgcore.Message is null ? "" : $"\n{vgcore.Message}")
            : $"{DemoOrders.Labels[(int)state]}{detail}{(isDemo ? " · Демо" : " · Локальная очередь")}";
        System.Windows.Automation.AutomationProperties.SetName(Launcher, $"Открыть панель · {Launcher.ToolTip}");
    }

    private static Geometry ProgressArc(int progress)
    {
        double angle = 2 * Math.PI * progress / 100;
        var end = new Point(48 + 42 * Math.Sin(angle), 48 - 42 * Math.Cos(angle));
        var arc = new ArcSegment(end, new Size(42, 42), 0, progress > 50, SweepDirection.Clockwise, true);
        return new PathGeometry([new PathFigure(new Point(48, 6), [arc], false)]);
    }
}
