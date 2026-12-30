using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;

namespace PrintHub;

public partial class DockWindow : Window
{
    private readonly DemoOrders demo;
    private readonly DemoPreferences preferences;
    private readonly bool demoMode;
    private bool rendering;
    private bool analysisActive;
    private bool reviewActive;
    private bool updatingRows;

    internal event Action? DismissRequested;
    internal event Action? PinRequested;
    internal event Action? Updated;
    internal event Action? AddRequested;
    internal event Action<string[]>? FilesDropped;
    internal event Action<string>? RemoveRequested;
    internal event Action<QueueOrder>? AnalysisRequested;
    internal event Action<QueueOrder, PositionBinding?, PositionAnswer?, VersionAnswer?>? ReviewRequested;
    internal event Action? ExitRequested;

    internal DockWindow(DemoOrders demo, DemoPreferences preferences, bool demoMode)
    {
        this.demo = demo;
        this.preferences = preferences;
        this.demoMode = demoMode;
        InitializeComponent();
        States.ItemsSource = DemoOrders.Labels;
        QuestionReview.AnswerRequested += (binding, answer) =>
        {
            if (SelectedOrder is QueueOrder order)
                ReviewRequested?.Invoke(order, binding, answer, null);
        };
        QuestionReview.VersionRequested += answer =>
        {
            if (SelectedOrder is QueueOrder order)
                ReviewRequested?.Invoke(order, null, null, answer);
        };
        AllowDrop = !demoMode;
        if (demoMode)
            AddButton.Content = "＋ Добавить демозаказ";
        else
        {
            ModeLabel.Text = "Локальная очередь CDR";
            DemoPicker.Visibility = DemoTotal.Visibility = AutoRun.Visibility = Queue.Visibility =
                QuestionsTab.Visibility = HistoryTab.Visibility = Visibility.Collapsed;
            RealQueue.Visibility = RemoveButton.Visibility = AnalyzeButton.Visibility = Visibility.Visible;
        }
    }

    internal bool IsEditing => Draft.IsKeyboardFocusWithin || QuestionReview.IsKeyboardFocusWithin;
    internal bool SettingsOpen => Settings.Visibility == Visibility.Visible;
    internal bool HasOpenStatePicker => States.IsDropDownOpen;

    internal void Render(bool pinned)
    {
        rendering = true;
        PinButton.Content = pinned ? "Открепить" : "Закрепить";
        PauseButton.Content = (demoMode ? demo.Paused : preferences.Paused) ? "Продолжить" : "Пауза";
        Shell.Background = new SolidColorBrush(preferences.Opaque ? Color.FromRgb(245, 248, 255) : Color.FromArgb(234, 240, 245, 255));
        if (!demoMode)
        {
            RenderOrder();
            rendering = false;
            return;
        }
        States.SelectedIndex = (int)demo.State;
        Status.Text = DemoOrders.Labels[(int)demo.State];
        OrderName.Text = demo.State == HubViewState.Idle ? "Ожидает заказ" : demo.Order;
        var progress = Presentation.Progress(demo.Done, demo.Total);
        Summary.Text = demo.State switch
        {
            HubViewState.Idle => "Добавьте демозаказ или выберите состояние.",
            HubViewState.Intake => "Макеты готовы к добавлению в очередь.",
            HubViewState.Analysis when progress.HasValue => $"Прочитано {demo.Done} из {demo.Total} файлов · {progress}%",
            HubViewState.Analysis => "Читаю список файлов…",
            HubViewState.Review => "Сопоставление задания и печатной версии",
            HubViewState.Calculation => "Площадь печати · 14,25 м²",
            HubViewState.Complete when demo.Amount is decimal amount => amount.ToString("N0", CultureInfo.GetCultureInfo("ru-RU")) + " ₽",
            HubViewState.Questions => $"{demo.Questions} вопроса · сумма ожидает уточнения",
            HubViewState.Error => "Демо · макет недоступен. Проверьте путь.",
            _ => ""
        };
        Details.Text = demo.State switch
        {
            HubViewState.Idle => "Выберите демонстрационное состояние.",
            HubViewState.Error => "Номер задания DEMO-12. Источник недоступен.",
            _ => "Задание.cdr → Печать.cdr\nМатовая плёнка · контурная резка\nПлощадь изделий 11,80 м² · печати 14,25 м²"
        };
        Progress.Visibility = demo.State == HubViewState.Analysis && progress.HasValue
            ? Visibility.Visible : Visibility.Collapsed;
        Progress.Value = progress ?? 0;
        Queue.ItemsSource = demo.Pending.Count == 0 ? new[] { "Очередь пуста" } : demo.Pending.ToArray();
        PendingCount.Text = demo.Pending.Count.ToString(CultureInfo.InvariantCulture);
        rendering = false;
    }

    private sealed record OrderRow(QueueOrder Order, string Label);
    private QueueOrder? SelectedOrder => (RealQueue.SelectedItem as OrderRow)?.Order;

    internal void ShowOrders(QueueContents contents)
    {
        var selected = (RealQueue.SelectedItem as OrderRow)?.Order.OrderId;
        var rows = contents.Orders.Select(ToRow).ToArray();
        SetRows(rows, rows.FirstOrDefault(row => row.Order.OrderId == selected) ?? rows.FirstOrDefault());
        PendingCount.Text = rows.Length.ToString(CultureInfo.InvariantCulture);
        ModeLabel.Text = contents.UnreadableDrafts.Count == 0 ? "Локальная очередь CDR" :
            $"Не удалось прочитать черновики: {contents.UnreadableDrafts.Count}";
        ModeLabel.ToolTip = contents.UnreadableDrafts.Count == 0 ? null : string.Join("\n", contents.UnreadableDrafts);
        RenderOrder();
    }

    private static OrderRow ToRow(QueueOrder order) =>
        new(order, $"{SourceName(order.Paths[0])} · {order.Paths.Count} · {AnalysisLabel(order)}");

    internal void UpdateOrder(QueueOrder order)
    {
        var selected = (RealQueue.SelectedItem as OrderRow)?.Order.OrderId;
        var rows = RealQueue.Items.Cast<OrderRow>().Select(row => row.Order.OrderId == order.OrderId ? ToRow(order) : row).ToArray();
        SetRows(rows, rows.FirstOrDefault(row => row.Order.OrderId == selected));
        RenderOrder();
    }

    private void SetRows(OrderRow[] rows, OrderRow? selected)
    {
        updatingRows = true;
        try
        {
            RealQueue.ItemsSource = rows;
            RealQueue.SelectedItem = selected;
        }
        finally { updatingRows = false; }
    }

    internal void SetAnalysisActive(bool active)
    {
        analysisActive = active;
        RenderOrder();
    }

    internal void SetReviewActive(bool active)
    {
        reviewActive = active;
        QuestionReview.IsEnabled = !active;
        RenderOrder();
    }

    internal void ShowQuestions(string orderId)
    {
        if (SelectedOrder?.OrderId == orderId)
            Tabs.SelectedItem = ReviewTab;
    }

    private static string AnalysisLabel(QueueOrder order) => order.Decision is OrderDecision decision
        ? decision.Questions == 0 ? "Разбор ожидает проверки" : $"Уточнить · {decision.Questions}"
        : order.Analysis?.State switch
    {
        CdrAnalysisState.Running => "Анализ CDR",
        CdrAnalysisState.Analyzed => "CDR прочитаны",
        CdrAnalysisState.Review => "CDR прочитаны с замечаниями",
        CdrAnalysisState.Failed => "Анализ остановлен",
        CdrAnalysisState.Blocked => "Требуется проверка задания MCP",
        _ => StatusLabel(order.Status)
    };

    private static string SourceName(string source) => Intake.IsUrl(source) ? source : Path.GetFileName(source.TrimEnd('\\', '/'));

    internal static string StatusLabel(DraftStatus status) => status switch
    {
        DraftStatus.Ready => "Сохранён",
        DraftStatus.Waiting => "Файл изменяется",
        DraftStatus.Unavailable => "Источник недоступен",
        _ => "Источник не поддерживается",
    };

    private void RenderOrder()
    {
        var order = SelectedOrder;
        Status.Text = preferences.Paused ? "Очередь на паузе" : "Черновики заказов";
        OrderName.Text = order is null ? "Очередь пуста" : SourceName(order.Paths[0]);
        var analysis = order?.Analysis;
        Summary.Text = order is null ? "Добавьте CDR или папку." : analysis?.State == CdrAnalysisState.Running
            ? $"Прочитано {analysis.Completed} из {order.Paths.Count} файлов" : AnalysisLabel(order);
        if (analysis?.Files is { Count: > 0 } files)
            Summary.Text += $"\nСтраниц · {files.Sum(file => file.Pages)}    Объектов · {files.Sum(file => file.Objects)}";
        var measurements = analysis?.Files?.Select((file, i) =>
            $"{SourceName(order!.Paths[i])} · страниц {file.Pages} · объектов {file.Objects} · предупреждений {file.Warnings}") ?? [];
        Details.Text = order is null ? "Сохраните черновик, затем выберите «Анализировать CDR»." :
            string.Join("\n", order.Paths.Concat(order.Questions).Concat(measurements)
                .Concat(analysis?.Message is string message ? [message] : [])
                .Concat(order.ActiveJobId is string jobId ? [$"Задание MCP · {jobId}"] : [])
                .Concat(order.ResultRefs));
        Progress.Visibility = analysis?.State == CdrAnalysisState.Running ? Visibility.Visible : Visibility.Collapsed;
        Progress.Value = order is not null && analysis is not null ? Presentation.Progress(analysis.Completed, order.Paths.Count) ?? 0 : 0;
        AnalyzeButton.IsEnabled = !analysisActive && !reviewActive && !preferences.Paused && order is not null && OrderAnalysis.CanStart(order);
        AnalyzeButton.Content = analysis?.State == CdrAnalysisState.Failed ? "Анализ новой ревизии" : "Анализировать CDR";
        bool canReview = OrderDecision.CanReview(order);
        ReviewButton.Visibility = canReview ? Visibility.Visible : Visibility.Collapsed;
        ReviewButton.Content = order?.Decision is null ? "Разобрать заказ" : "Повторить разбор снимков";
        ReviewButton.IsEnabled = !analysisActive && !reviewActive && canReview;
        PricingButton.Visibility = order?.Decision is null ? Visibility.Collapsed : Visibility.Visible;
        PricingButton.IsEnabled = !analysisActive && !reviewActive;
        ReviewTab.Visibility = canReview ? Visibility.Visible : Visibility.Collapsed;
        ReviewTab.Header = order?.Decision is { Questions: > 0 } decision ? $"Уточнить {decision.Questions}" : "Уточнения";
        QuestionReview.ShowDecision(order?.Decision);
        if (!canReview && Tabs.SelectedItem == ReviewTab)
            Tabs.SelectedItem = WorkTab;
        RemoveButton.IsEnabled = !analysisActive && !reviewActive && order is not null;
    }

    private void SelectOrder(object sender, SelectionChangedEventArgs args)
    {
        if (!updatingRows) RenderOrder();
    }

    private void AnalyzeOrder(object sender, RoutedEventArgs args)
    {
        if (RealQueue.SelectedItem is OrderRow row)
            AnalysisRequested?.Invoke(row.Order);
    }

    private void ReviewOrder(object sender, RoutedEventArgs args)
    {
        if (SelectedOrder is QueueOrder order)
            ReviewRequested?.Invoke(order, null, null, null);
    }

    private void OpenPricing(object sender, RoutedEventArgs args)
    {
        if (SelectedOrder is { Decision: not null } order)
        {
            if (Application.Current is App app)
                app.ShowPricing(this, order);
        }
    }

    private void RemoveOrder(object sender, RoutedEventArgs args)
    {
        if (RealQueue.SelectedItem is OrderRow row)
            RemoveRequested?.Invoke(row.Order.OrderId);
    }

    internal void Reveal(bool right)
    {
        Slide.BeginAnimation(TranslateTransform.XProperty, null);
        Shell.BeginAnimation(OpacityProperty, null);
        if (!preferences.Motion || !SystemParameters.ClientAreaAnimation)
            return;

        var duration = TimeSpan.FromMilliseconds(170);
        Slide.BeginAnimation(TranslateTransform.XProperty, new DoubleAnimation(right ? 14 : -14, 0, duration)
        {
            EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
            FillBehavior = FillBehavior.Stop
        });
        Shell.BeginAnimation(OpacityProperty, new DoubleAnimation(.55, 1, duration) { FillBehavior = FillBehavior.Stop });
    }

    internal void FocusPanel() => (demoMode ? (Control)States : AddButton).Focus();

    private void HidePanel(object sender, RoutedEventArgs args) => DismissRequested?.Invoke();
    private void PinPanel(object sender, RoutedEventArgs args) => PinRequested?.Invoke();

    private void HandleFilesDropped(object sender, DragEventArgs args)
    {
        args.Effects = DragDropEffects.None;
        args.Handled = true;
        if (demoMode || (args.AllowedEffects & DragDropEffects.Copy) == 0 ||
            args.Data.GetData(DataFormats.FileDrop, false) is not string[] paths)
            return;
        args.Effects = DragDropEffects.Copy;
        Dispatcher.BeginInvoke(() => FilesDropped?.Invoke(paths));
    }

    private void HandleDragOver(object sender, DragEventArgs args)
    {
        args.Effects = !demoMode && (args.AllowedEffects & DragDropEffects.Copy) != 0 &&
            args.Data.GetDataPresent(DataFormats.FileDrop, false) ? DragDropEffects.Copy : DragDropEffects.None;
        args.Handled = true;
    }

    private void SaveDraft(object sender, TextChangedEventArgs args) => demo.Draft = Draft.Text;

    private void SelectState(object sender, SelectionChangedEventArgs args)
    {
        if (rendering || States.SelectedIndex < 0)
            return;
        demo.Select((HubViewState)States.SelectedIndex);
        if (demo.State == HubViewState.Questions)
            Tabs.SelectedItem = QuestionsTab;
        else if (Tabs.SelectedItem == QuestionsTab)
            Tabs.SelectedItem = WorkTab;
        Updated?.Invoke();
    }

    private void RequestAdd(object sender, RoutedEventArgs args)
    {
        if (!demoMode)
            AddRequested?.Invoke();
        else
        {
            demo.Pending.Add("Пробный тираж");
            Tabs.SelectedItem = WorkTab;
            Updated?.Invoke();
        }
    }

    private void PauseQueue(object sender, RoutedEventArgs args)
    {
        if (demoMode)
            demo.Paused = !demo.Paused;
        else
        {
            preferences.Paused = !preferences.Paused;
            preferences.Save();
        }
        Updated?.Invoke();
    }

    private void OpenSettings(object sender, RoutedEventArgs args)
    {
        bool show = !SettingsOpen;
        Settings.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
        Tabs.Visibility = show ? Visibility.Collapsed : Visibility.Visible;
        AutoRun.IsChecked = demo.Auto;
        AboveWindows.IsChecked = preferences.Topmost;
        OpaqueBackground.IsChecked = preferences.Opaque;
        EnableMotion.IsChecked = preferences.Motion;
    }

    private void ChangeSettings(object sender, RoutedEventArgs args)
    {
        demo.Auto = AutoRun.IsChecked == true;
        preferences.Topmost = AboveWindows.IsChecked == true;
        preferences.Opaque = OpaqueBackground.IsChecked == true;
        preferences.Motion = EnableMotion.IsChecked == true;
        preferences.Save();
        Updated?.Invoke();
    }

    private void ChangeDiameter(object sender, RoutedEventArgs args)
    {
        preferences.Diameter = int.Parse((string)((Button)sender).Tag, CultureInfo.InvariantCulture);
        preferences.Save();
        Updated?.Invoke();
    }

    private void ExitDemo(object sender, RoutedEventArgs args) => ExitRequested?.Invoke();
}
