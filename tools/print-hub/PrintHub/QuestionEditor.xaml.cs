using System;
using System.Globalization;
using System.Linq;
using System.Windows;
using System.Windows.Controls;

namespace PrintHub;

public partial class QuestionEditor : UserControl
{
    private sealed record PositionRow(PositionDecision Position, string Label);
    private sealed record VersionRow(VersionReview Version, string Label);
    private OrderDecision? decision;

    internal event Action<PositionBinding, PositionAnswer?>? AnswerRequested;
    internal event Action<VersionAnswer>? VersionRequested;

    public QuestionEditor() => InitializeComponent();

    internal void ShowDecision(OrderDecision? value)
    {
        if (value is not null && decision?.OrderId == value.OrderId && decision.Revision == value.Revision &&
            decision.SavedAt == value.SavedAt)
            return;
        var selected = decision?.OrderId == value?.OrderId ? Selected?.Binding.PositionId : null;
        var selectedVersion = decision?.OrderId == value?.OrderId ? (VersionChoices.SelectedItem as VersionRow)?.Label : null;
        decision = value;
        Header.Text = value is null ? "Выберите «Разобрать заказ» после чтения CDR." :
            value.Questions > 0 ? $"Вопросов по заказу · {value.Questions}" : "Данные подготовлены к проверке";
        Header.Text += value?.ModelStatus switch
        {
            "applied" => "\nМодель подтвердила часть параметров по техпометкам.",
            "unavailable" => "\nМодель недоступна. Сохранён локальный разбор.",
            "noEvidence" or "unconfirmed" when value.Questions > 0 => "\nДля оставшихся вопросов нужны данные заказа.",
            _ => ""
        };
        Fields.Visibility = value is null ? Visibility.Collapsed : Visibility.Visible;
        if (value is null)
        {
            Positions.ItemsSource = null;
            return;
        }

        var rows = value.Positions.Select(p =>
            new PositionRow(p, $"{p.FileName} · стр. {p.Binding.PageIndex} · {p.Binding.PositionId.Split(':').Last()}")).ToArray();
        Positions.ItemsSource = rows;
        Positions.SelectedItem = rows.FirstOrDefault(row => row.Position.Binding.PositionId == selected) ??
            rows.FirstOrDefault(row => row.Position.Issues.Count > 0) ?? rows.FirstOrDefault();
        VersionSection.Visibility = value.Versions.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        var versionRows = value.Versions.Select(version =>
        {
            string Name(int index) => value.Positions.FirstOrDefault(p => p.Binding.FileIndex == index)?.FileName ?? "Снимок";
            return new VersionRow(version, $"{Name(version.SourceFile)} · стр. {version.SourcePage} → {Name(version.PrintFile)} · стр. {version.PrintPage}");
        }).ToArray();
        VersionChoices.ItemsSource = versionRows;
        VersionChoices.SelectedItem = versionRows.FirstOrDefault(row => row.Label == selectedVersion) ?? versionRows.FirstOrDefault();
    }

    private PositionDecision? Selected => (Positions.SelectedItem as PositionRow)?.Position;

    private void PositionChanged(object sender, SelectionChangedEventArgs args)
    {
        var position = Selected;
        if (position is null) return;
        var answer = decision?.Answers.FirstOrDefault(item => item.Binding == position.Binding);
        Quantity.Text = answer?.Quantity?.ToString(CultureInfo.InvariantCulture) ?? "";
        Material.Text = answer?.Material ?? "";
        Cut.SelectedIndex = answer?.Cut switch { "yes" => 1, "no" => 2, _ => 0 };
        Note.Text = answer?.Note ?? "";
        ResetButton.IsEnabled = answer is not null;
        QuantityLabel.Text = position.QuantityUnit == "block" ? "Тираж целых листов или блоков" : "Тираж в штуках";
        Source.Text = $"{position.FileName} · страница {position.Binding.PageIndex}" +
            (string.IsNullOrWhiteSpace(position.PageName) ? "" : $" · {position.PageName}") +
            $" · ревизия {position.Binding.Revision}";
        Current.Text = string.Join("\n", new[]
        {
            Describe("Тираж", position.Quantity?.ToString(CultureInfo.CurrentCulture), position.QuantitySource),
            Describe("Материал", position.Material, position.MaterialSource),
            Describe("Резка", position.Cut switch { "yes" => "С резкой", "no" => "Без резки", _ => null }, position.CutSource),
        });
        Questions.Text = string.Join("\n", position.Issues.Select(issue => issue.Message));
        Feedback.Text = "";
        var dimensions = position.WidthMm is double width && position.HeightMm is double height
            ? $"\nГабариты · {Presentation.Measurement(width)} × {Presentation.Measurement(height)} мм" : "";
        var areas = position.ProductsArea is double products && position.PrintArea is double print
            ? $"\nПлощадь изделий / площадь печати · {Presentation.Measurement(products)} / {Presentation.Measurement(print)} м²" : "";
        var orderArea = position.VersionRole == "assignment" ? "\nЗадание учтено в печатной версии." :
            position.OrderArea is double total ? $"\nПлощадь заказа для проверки · {Presentation.Measurement(total)} м²" : "";
        var excluded = position.ExcludedMethods.Count > 0
            ? "\nОтклонены\n" + string.Join("\n", position.ExcludedMethods.Select(MethodLabel)) : "";
        Rules.Text = MethodLabel(position.Method) + "\n" + position.Reason + dimensions + areas + orderArea + excluded +
            "\n\n" + string.Join("\n\n", position.Rules.Select(rule => $"{rule.Number}. {rule.Reason}"));
    }

    private void VersionChanged(object sender, SelectionChangedEventArgs args)
    {
        if (VersionChoices.SelectedItem is not VersionRow row) return;
        var version = row.Version;
        var area = version.Comparison is VersionComparison comparison
            ? $"\nОтклонение площади · {Presentation.Measurement(comparison.Delta)} м²" +
                (comparison.Percent is double percent ? $" ({percent:0.##}%)." : ".")
            : "";
        Versions.Text = row.Label + "\n" +
            (version.ContourCount is int count ? $"Контуров · {count}. " : "") +
            (version.MaxDeviationMm is double deviation ? $"Отклонение габаритов · {Presentation.Measurement(deviation)} мм. " : "") +
            (version.Evidence is string evidence ? evidence + " " : "") + version.Reason + area;
        VersionFields.Visibility = version.SourceBinding is null || version.PrintBinding is null
            ? Visibility.Collapsed : Visibility.Visible;
        VersionNote.Text = version.Note ?? "";
        VersionNote.IsEnabled = version.CanConfirm;
        ConfirmVersionButton.IsEnabled = version.CanConfirm;
        ResetVersionButton.IsEnabled = version.Note is not null;
        VersionFeedback.Text = version.CanConfirm || VersionFields.Visibility == Visibility.Collapsed ? "" :
            "Сначала уточните данные обеих позиций и проверьте границы.";
    }

    private void ConfirmVersion(object sender, RoutedEventArgs args)
    {
        if (VersionChoices.SelectedItem is not VersionRow { Version: { CanConfirm: true, SourceBinding: { } source, PrintBinding: { } print } })
            return;
        if (string.IsNullOrWhiteSpace(VersionNote.Text))
        {
            VersionFeedback.Text = "Опишите, как проверили состав заказа.";
            return;
        }
        VersionRequested?.Invoke(new(source,print,VersionNote.Text.Trim()));
    }

    private void ResetVersion(object sender, RoutedEventArgs args)
    {
        if (VersionChoices.SelectedItem is VersionRow { Version: { SourceBinding: { } source, PrintBinding: { } print } })
            VersionRequested?.Invoke(new(source,print,null));
    }

    private static string Describe(string field, string? value, string? source) =>
        $"{field} · {value ?? "уточнить"}" + (source is null ? "" : $" ({source})");

    private static string MethodLabel(string? method) => method switch
    {
        "page" => "Вся подготовленная страница",
        "bounds" => "Общий габарит блока",
        "single" => "Одиночное изделие",
        "independent" => "Самостоятельные изделия",
        _ => "Метод требует уточнения",
    };

    private void Save(object sender, RoutedEventArgs args)
    {
        if (Selected is not PositionDecision position) return;
        int? quantity = null;
        var input = Quantity.Text.Trim();
        if (input.Length != 0)
        {
            if (!int.TryParse(input, NumberStyles.None, CultureInfo.InvariantCulture, out int parsed) || parsed <= 0)
            {
                Feedback.Text = "Введите целое положительное число для тиража.";
                return;
            }
            quantity = parsed;
        }
        var material = string.IsNullOrWhiteSpace(Material.Text) ? null : Material.Text.Trim();
        var cut = Cut.SelectedIndex switch { 1 => "yes", 2 => "no", _ => null };
        if (quantity is null && material is null && cut is null)
        {
            Feedback.Text = "Введите уточнение хотя бы в одном поле.";
            return;
        }
        if (string.IsNullOrWhiteSpace(Note.Text))
        {
            Feedback.Text = "Укажите, откуда известно уточнение.";
            return;
        }
        Feedback.Text = "";
        AnswerRequested?.Invoke(position.Binding, new(position.Binding, quantity, material, cut, Note.Text.Trim()));
    }

    private void Reset(object sender, RoutedEventArgs args)
    {
        if (Selected is PositionDecision position)
            AnswerRequested?.Invoke(position.Binding, null);
    }
}
