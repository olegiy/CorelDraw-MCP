using System;
using System.Collections.Generic;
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
    private CdrAnalysisEngine activeEngine;
    private bool reviewActive;
    private bool priorityActive;
    private bool updatingRows;
    private IReadOnlyList<QueueOrder> orders = [];
    private TabItem? tabBeforeSettings;

    internal event Action? DismissRequested;
    internal event Action? PinRequested;
    internal event Action? Updated;
    internal event Action? AddRequested;
    internal event Action<string[]>? FilesDropped;
    internal event Action<string>? RemoveRequested;
    internal event Action<string, bool>? PriorityRequested;
    internal event Action? ClearRequested;
    internal event Action<QueueOrder>? AnalysisRequested;
    internal event Action<QueueOrder>? VgCoreAnalysisRequested;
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
            AddButton.ToolTip = "Добавить демозаказ";
        else
        {
            ModeLabel.Text = "Локальная очередь CDR";
            DemoPicker.Visibility = DemoTotal.Visibility = AutoRun.Visibility = Queue.Visibility =
                QuestionsTab.Visibility = HistoryTab.Visibility = Visibility.Collapsed;
            QueueControls.Visibility = RealQueue.Visibility = RemoveButton.Visibility = AnalyzeButton.Visibility =
                AnalyzeVgCoreButton.Visibility = ClearButton.Visibility = Visibility.Visible;
        }
        WidgetTransparency.Value = preferences.WidgetTransparency;
        AutomaticModelReview.Visibility = demoMode ? Visibility.Collapsed : Visibility.Visible;
        ModelSettingsButton.Visibility = AutomaticModelReview.Visibility;
        AutomaticModelReview.IsChecked = preferences.AutomaticModelReview;
        UpdateTransparencyLabel();
    }

    internal bool IsEditing => Draft.IsKeyboardFocusWithin || QuestionReview.IsKeyboardFocusWithin;
    internal bool SettingsOpen => Tabs.SelectedItem == SettingsTab;
    internal bool HasOpenStatePicker => States.IsDropDownOpen || OrderFilter.IsDropDownOpen;

    internal void Render(bool pinned)
    {
        rendering = true;
        string pinLabel = pinned ? "Открепить панель" : "Закрепить панель";
        PinButton.ToolTip = pinLabel;
        System.Windows.Automation.AutomationProperties.SetName(PinButton, pinLabel);
        PinIcon.Data = Geometry.Parse(pinned
            ? "M4 8H16V17H4Z M7 8V5A3 3 0 0 1 13 5V8 M10 11V14"
            : "M4 8H16V17H4Z M7 8V5A3 3 0 0 1 13 5 M10 11V14");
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
    private QueueFilter ActiveFilter => OrderFilter.SelectedValue is QueueFilter filter ? filter : QueueFilter.All;

    internal string[] OrderIds => RealQueue.Items.Cast<OrderRow>().Select(row => row.Order.OrderId).ToArray();

    internal void ShowOrders(QueueContents contents, string? preferredId = null)
    {
        orders = contents.Orders;
        ModeLabel.Text = contents.UnreadableDrafts.Count == 0 ? "Локальная очередь CDR" :
            $"Не удалось прочитать черновики: {contents.UnreadableDrafts.Count}";
        ModeLabel.ToolTip = contents.UnreadableDrafts.Count == 0 ? null : string.Join("\n", contents.UnreadableDrafts);
        RenderQueue(preferredId, reveal: preferredId is not null);
    }

    private static OrderRow ToRow(QueueOrder order) =>
        new(order, $"{(order.IsPriority ? "Срочно · " : "")}{SourceName(order.Paths[0])} · {order.Paths.Count} · {AnalysisLabel(order)}");

    internal void UpdateOrder(QueueOrder order)
    {
        orders = orders.Select(current => current.OrderId == order.OrderId ? order : current).ToArray();
        RenderQueue();
    }

    private void RenderQueue(string? preferredId = null, bool reveal = false)
    {
        string? selected = preferredId ?? SelectedOrder?.OrderId;
        updatingRows = true;
        try
        {
            if (reveal && orders.FirstOrDefault(order => order.OrderId == selected) is { } target &&
                !Presentation.MatchesQueueFilter(target, ActiveFilter))
                OrderFilter.SelectedValue = QueueFilter.All;
            var rows = orders.Where(order => Presentation.MatchesQueueFilter(order, ActiveFilter)).Select(ToRow).ToArray();
            RealQueue.ItemsSource = rows;
            RealQueue.SelectedItem = rows.FirstOrDefault(row => row.Order.OrderId == selected) ?? rows.FirstOrDefault();
            PendingCount.Text = ActiveFilter == QueueFilter.All
                ? rows.Length.ToString(CultureInfo.CurrentCulture)
                : $"{rows.Length} из {orders.Count}";
        }
        finally { updatingRows = false; }
        RenderOrder();
    }

    internal void SetAnalysisActive(bool active, CdrAnalysisEngine engine = CdrAnalysisEngine.TraceDraw)
    {
        analysisActive = active;
        activeEngine = engine;
        RenderOrder();
    }

    internal void SetReviewActive(bool active)
    {
        reviewActive = active;
        QuestionReview.IsEnabled = !active;
        RenderOrder();
    }

    internal void SetPriorityActive(bool active)
    {
        priorityActive = active;
        UpdatePriorityButton();
    }

    internal void ShowQuestions(string orderId)
    {
        if (SelectedOrder?.OrderId == orderId)
            Tabs.SelectedItem = ReviewTab;
    }

    internal void ShowWork() => Tabs.SelectedItem = WorkTab;

    internal void SelectQueueOrder(string orderId) => RenderQueue(orderId, reveal: true);

    internal void ShowNotice(string? message)
    {
        Notice.Text = message;
        Notice.Visibility = string.IsNullOrEmpty(message) ? Visibility.Collapsed : Visibility.Visible;
    }

    private static string AnalysisLabel(QueueOrder order) => order.Status is DraftStatus.Unavailable or DraftStatus.Unsupported
        ? StatusLabel(order.Status) : order.Decision is OrderDecision decision
        ? decision.Questions == 0 ? "Разбор ожидает проверки" : $"Уточнить · {decision.Questions}"
        : order.Analysis?.State switch
    {
        CdrAnalysisState.Running => order.Analysis.Engine == CdrAnalysisEngine.VgCore ? "Анализ через VGCore" : "Анализ CDR",
        CdrAnalysisState.Analyzed => "CDR прочитаны",
        CdrAnalysisState.Review => "CDR прочитаны с замечаниями",
        CdrAnalysisState.Failed => "Анализ остановлен",
        CdrAnalysisState.Blocked => order.Analysis.Engine == CdrAnalysisEngine.VgCore
            ? "Задание VGCore требует проверки" : "Требуется проверка задания MCP",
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
        Status.Text = analysisActive && activeEngine == CdrAnalysisEngine.VgCore ? "Идёт анализ через VGCore" :
            preferences.Paused ? "Очередь на паузе" : "Черновики заказов";
        OrderName.Text = order is null ? orders.Count == 0 ? "Очередь пуста" : "Нет заказов по фильтру" : SourceName(order.Paths[0]);
        var analysis = order?.Analysis;
        Summary.Text = order is null ? orders.Count == 0 ? "Добавьте CDR или папку." : "Выберите другой фильтр." :
            analysis?.State == CdrAnalysisState.Running
            ? $"Прочитано {analysis.Completed} из {order.Paths.Count} файлов" : AnalysisLabel(order);
        if (analysis is { State: CdrAnalysisState.Running, Engine: CdrAnalysisEngine.VgCore, Message: { } vgcore })
            Summary.Text += $"\n{vgcore}";
        if (order?.Decision is { } decision)
        {
            var positions = decision.Positions.Where(position => position.VersionRole != "assignment").ToArray();
            if (positions.Length > 0 && positions.All(position => position.OrderArea.HasValue))
                Summary.Text += $"\nПлощадь заказа · {Area(positions.Sum(position => position.OrderArea!.Value))}";
            else
            {
                int measured = positions.Count(position => position.PrintArea.HasValue);
                if (measured > 0)
                    Summary.Text += $"\nИзмерено позиций · {measured} из {positions.Length}. Площадь заказа требует проверки.";
            }
        }
        if (analysis?.Files is { Count: > 0 } files)
            Summary.Text += $"\nСтраниц · {files.Sum(file => file.Pages)}    Объектов · {files.Sum(file => file.Objects)}";
        var measurements = analysis?.Files?.Select((file, i) =>
            $"{SourceName(order!.Paths[i])} · страниц {file.Pages} · объектов {file.Objects} · предупреждений {file.Warnings}") ?? [];
        Details.Text = order is null ? "Перетащите CDR на шайбу или нажмите «+»." :
            string.Join("\n", order.Paths.Concat(order.Questions).Concat(measurements)
                .Concat(order.Decision?.Positions.Where(position => position.VersionRole != "assignment" && position.PrintArea.HasValue)
                    .Select(position => $"{position.FileName} · стр. {position.Binding.PageIndex} · " +
                        $"{(position.OrderArea.HasValue ? "площадь заказа" : "по макету")} · {Area(position.OrderArea ?? position.PrintArea!.Value)}") ?? [])
                .Concat(analysis?.Message is string message &&
                    analysis is not { State: CdrAnalysisState.Running, Engine: CdrAnalysisEngine.VgCore } ? [message] : [])
                .Concat(order.ActiveJobId is string jobId ? [$"Задание MCP · {jobId}"] : [])
                .Concat(analysis?.Engine == CdrAnalysisEngine.VgCore ? [$"Задание VGCore · {analysis.RequestId}"] : [])
                .Concat(order.ResultRefs));
        Progress.Visibility = analysis?.State == CdrAnalysisState.Running ? Visibility.Visible : Visibility.Collapsed;
        Progress.Value = order is not null && analysis is not null ? Presentation.Progress(analysis.Completed, order.Paths.Count) ?? 0 : 0;
        AnalyzeButton.IsEnabled = !analysisActive && !reviewActive && !preferences.Paused && order is not null && OrderAnalysis.CanStart(order);
        AnalyzeVgCoreButton.IsEnabled = AnalyzeButton.IsEnabled;
        AnalyzeButton.Content = analysis?.State == CdrAnalysisState.Failed ? "Анализ новой ревизии" : "Анализировать CDR";
        bool canReview = OrderDecision.CanReview(order);
        ReviewButton.Visibility = canReview ? Visibility.Visible : Visibility.Collapsed;
        ReviewButton.Content = order?.Decision is null ? "Разобрать заказ" : "Повторить разбор снимков";
        ReviewButton.IsEnabled = !analysisActive && !reviewActive && canReview;
        PricingButton.Visibility = order?.Decision is null ? Visibility.Collapsed : Visibility.Visible;
        PricingButton.IsEnabled = !analysisActive && !reviewActive;
        ReviewTab.Visibility = canReview ? Visibility.Visible : Visibility.Collapsed;
        ReviewTab.Header = order?.Decision is { Questions: > 0 } review ? $"Уточнить {review.Questions}" : "Уточнения";
        QuestionReview.ShowDecision(order?.Decision);
        if (!canReview && Tabs.SelectedItem == ReviewTab)
            Tabs.SelectedItem = WorkTab;
        RemoveButton.IsEnabled = !analysisActive && !reviewActive && order is not null;
        ClearButton.IsEnabled = !analysisActive && !reviewActive && RealQueue.HasItems;
        UpdatePriorityButton();
    }

    private void UpdatePriorityButton()
    {
        var order = SelectedOrder;
        PriorityButton.Content = order?.IsPriority == true ? "Снять приоритет" : "Сделать срочным";
        PriorityButton.IsEnabled = order is not null && !analysisActive && !reviewActive && !priorityActive;
    }

    private static string Area(double squareMetres) => Presentation.Measurement(squareMetres) + " м²";

    private void SelectOrder(object sender, SelectionChangedEventArgs args)
    {
        if (updatingRows) return;
        ShowNotice(null);
        RenderOrder();
    }

    private void ChangeQueueFilter(object sender, SelectionChangedEventArgs args)
    {
        if (!IsLoaded || updatingRows) return;
        ShowNotice(null);
        RenderQueue();
    }

    private void ChangePriority(object sender, RoutedEventArgs args)
    {
        if (SelectedOrder is { } order) PriorityRequested?.Invoke(order.OrderId, !order.IsPriority);
    }

    private void AnalyzeOrder(object sender, RoutedEventArgs args)
    {
        if (RealQueue.SelectedItem is OrderRow row)
            AnalysisRequested?.Invoke(row.Order);
    }

    private void AnalyzeVgCore(object sender, RoutedEventArgs args)
    {
        if (SelectedOrder is { } order) VgCoreAnalysisRequested?.Invoke(order);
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

    private void ClearOrders(object sender, RoutedEventArgs args) => ClearRequested?.Invoke();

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
        if (SettingsOpen)
        {
            Tabs.SelectedItem = tabBeforeSettings is { Visibility: Visibility.Visible } ? tabBeforeSettings : WorkTab;
            return;
        }
        tabBeforeSettings = Tabs.SelectedItem as TabItem;
        Tabs.SelectedItem = SettingsTab;
        AutoRun.IsChecked = demo.Auto;
        AboveWindows.IsChecked = preferences.Topmost;
        OpaqueBackground.IsChecked = preferences.Opaque;
        EnableMotion.IsChecked = preferences.Motion;
    }

    private void OpenModelSettings(object sender, RoutedEventArgs args) =>
        new ModelSettingsWindow { Owner = this, Topmost = Topmost }.ShowDialog();

    private void ChangeTransparency(object sender, RoutedPropertyChangedEventArgs<double> args)
    {
        if (!IsLoaded || preferences.WidgetTransparency == (int)args.NewValue) return;
        preferences.WidgetTransparency = (int)args.NewValue;
        UpdateTransparencyLabel();
        preferences.Save();
        Updated?.Invoke();
    }

    private void UpdateTransparencyLabel() => TransparencyLabel.Text = $"Прозрачность шайбы · {preferences.WidgetTransparency}%";

    private void ChangeSettings(object sender, RoutedEventArgs args)
    {
        demo.Auto = AutoRun.IsChecked == true;
        preferences.Topmost = AboveWindows.IsChecked == true;
        preferences.Opaque = OpaqueBackground.IsChecked == true;
        preferences.Motion = EnableMotion.IsChecked == true;
        preferences.AutomaticModelReview = !demoMode && AutomaticModelReview.IsChecked == true;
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
