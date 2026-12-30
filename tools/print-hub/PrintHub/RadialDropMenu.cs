using System;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;
using DrawingRectangle = System.Drawing.Rectangle;
using Path = System.Windows.Shapes.Path;

namespace PrintHub;

internal enum DropAction { Queue, Area, Review, Cost, Reports }

internal sealed class RadialDropMenu : Window
{
    private const int MenuWidth = 254;
    private const int MenuHeight = 218;
    private const double PetalWidth = 124;
    private const double PetalHeight = 40;
    private static readonly Brush Glass = new SolidColorBrush(Color.FromArgb(248, 239, 244, 255));
    private static readonly Brush Accent = new SolidColorBrush(Color.FromRgb(84, 70, 170));
    private static readonly Brush Stroke = new SolidColorBrush(Color.FromRgb(158, 175, 212));
    private readonly Canvas surface = new() { Background = new SolidColorBrush(Color.FromArgb(1, 0, 0, 0)) };
    private readonly (DropAction Action, Border View)[] petals;
    private readonly DispatcherTimer watch = new() { Interval = TimeSpan.FromMilliseconds(35) };
    private DrawingRectangle bounds;
    private Point center;
    private double centerRadius;
    private DateTime releasedAt;
    private DateTime leftAt;
    private DropAction? highlighted;

    internal event Action<string[], DropAction>? Chosen;
    internal event Action? Dismissed;

    internal RadialDropMenu(WidgetWindow owner)
    {
        Owner = owner;
        Title = "Действия с CDR · Print Hub";
        Width = MenuWidth;
        Height = MenuHeight;
        WindowStyle = WindowStyle.None;
        ResizeMode = ResizeMode.NoResize;
        AllowsTransparency = true;
        Background = Brushes.Transparent;
        ShowInTaskbar = ShowActivated = false;
        Topmost = true;
        AllowDrop = true;
        Content = surface;
        petals =
        [
            (DropAction.Area, Petal("Площадь", "M3 3H17V17H3Z M6 13L13 6 M10 6H13V9")),
            (DropAction.Review, Petal("Проверка", "M5 2H15V18H5Z M7 10L9 12L13 7")),
            (DropAction.Cost, Petal("Стоимость", "M4 3H16V17H4Z M7 6H13 M7 10H8 M12 10H13 M7 14H8 M12 14H13")),
            (DropAction.Reports, Petal("Отчёты", "M5 2H12L16 6V18H5Z M12 2V6H16 M8 10H13 M8 14H13"))
        ];
        foreach (var (_, view) in petals) surface.Children.Add(view);
        PreviewDragEnter += SetEffect;
        PreviewDragOver += SetEffect;
        PreviewDragLeave += (_, _) => leftAt = DateTime.UtcNow;
        PreviewDrop += DropOnAction;
        watch.Tick += WatchPointer;
        Closed += (_, _) => watch.Stop();
    }

    private static Border Petal(string label, string icon)
    {
        var content = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        content.Children.Add(new Path { Data = Geometry.Parse(icon), Stroke = Accent, StrokeThickness = 1.65,
            Width = 18, Height = 18, Stretch = Stretch.Uniform, Margin = new Thickness(0,0,9,0) });
        content.Children.Add(new TextBlock { Text = label, FontFamily = new FontFamily("Segoe UI"), FontSize = 13,
            FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center });
        var border = new Border { Width = PetalWidth, Height = PetalHeight, Background = Glass, BorderBrush = Stroke,
            BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(20), Padding = new Thickness(12,0,8,0),
            Child = content };
        System.Windows.Automation.AutomationProperties.SetName(border, label);
        return border;
    }

    internal void Open(DrawingRectangle widget, DisplayArea display, bool widgetOnRight)
    {
        if (IsVisible) return;
        var work = display.WorkArea;
        var scale = display.Scale;
        int Px(double dip) => (int)Math.Round(dip * scale);
        int width = Math.Min(Px(MenuWidth), work.Width);
        int height = Math.Min(Px(MenuHeight), work.Height);
        int x = widgetOnRight ? widget.Right - width : widget.Left;
        int y = widget.Top + widget.Height / 2 - height / 2;
        bounds = new(Math.Clamp(x, work.Left, work.Right - width), Math.Clamp(y, work.Top, work.Bottom - height), width, height);
        center = new((widget.Left + widget.Width / 2.0 - bounds.Left) / scale,
            (widget.Top + widget.Height / 2.0 - bounds.Top) / scale);
        centerRadius = widget.Width / (2 * scale);
        double menuCenter = Math.Clamp(center.Y, 104, Math.Max(104, height / scale - 104));
        for (int i = 0; i < petals.Length; i++)
        {
            double gap = i is 1 or 2 ? 18 : 6;
            double offset = centerRadius + gap;
            double left = widgetOnRight ? center.X - offset - PetalWidth : center.X + offset;
            Canvas.SetLeft(petals[i].View, Math.Clamp(left, 0, Math.Max(0, width / scale - PetalWidth)));
            Canvas.SetTop(petals[i].View, menuCenter + (i - 1.5) * 49 - PetalHeight / 2);
        }
        releasedAt = default;
        leftAt = default;
        Highlight(null);
        Desktop.Place(this, bounds, scale);
        Show();
        watch.Start();
    }

    private DropAction? ActionAt(Point point)
    {
        foreach (var (action, view) in petals)
            if (new Rect(Canvas.GetLeft(view), Canvas.GetTop(view), PetalWidth, PetalHeight).Contains(point))
                return action;
        return (point - center).Length <= centerRadius ? DropAction.Queue : null;
    }

    private static bool CanCopy(DragEventArgs args) =>
        (args.AllowedEffects & DragDropEffects.Copy) != 0 && args.Data.GetDataPresent(DataFormats.FileDrop, false);

    private void SetEffect(object sender, DragEventArgs args)
    {
        var selected = CanCopy(args) ? ActionAt(args.GetPosition(surface)) : null;
        leftAt = default;
        Highlight(selected);
        args.Effects = selected.HasValue ? DragDropEffects.Copy : DragDropEffects.None;
        args.Handled = true;
    }

    private void Highlight(DropAction? selected)
    {
        if (highlighted == selected) return;
        highlighted = selected;
        foreach (var (action, view) in petals)
        {
            bool active = action == selected;
            view.Background = active ? Accent : Glass;
            ((Panel)view.Child).Children.OfType<TextBlock>().Single().Foreground = active ? Brushes.White : Brushes.Black;
            ((Panel)view.Child).Children.OfType<Path>().Single().Stroke = active ? Brushes.White : Accent;
        }
    }

    private void DropOnAction(object sender, DragEventArgs args)
    {
        var action = CanCopy(args) ? ActionAt(args.GetPosition(surface)) : null;
        args.Effects = DragDropEffects.None;
        args.Handled = true;
        Dismiss();
        if (action is not DropAction choice || args.Data.GetData(DataFormats.FileDrop, false) is not string[] paths)
            return;
        args.Effects = DragDropEffects.Copy;
        Dispatcher.BeginInvoke(() => Chosen?.Invoke(paths, choice));
    }

    internal void Dismiss()
    {
        watch.Stop();
        if (!IsVisible) return;
        Hide();
        Dismissed?.Invoke();
    }

    private void WatchPointer(object? sender, EventArgs args)
    {
        var now = DateTime.UtcNow;
        if (Desktop.EscapeDown || !bounds.Contains(Desktop.Cursor) ||
            leftAt != default && now - leftAt > TimeSpan.FromMilliseconds(110))
        {
            Dismiss();
            return;
        }
        if (Desktop.LeftButtonDown)
            releasedAt = default;
        else if (releasedAt == default)
            releasedAt = now;
        else if (now - releasedAt > TimeSpan.FromMilliseconds(150))
            Dismiss();
    }
}
