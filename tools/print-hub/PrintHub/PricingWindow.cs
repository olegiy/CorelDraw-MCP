using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using Microsoft.Win32;

namespace PrintHub;

internal sealed class PricingWindow : Window
{
    private sealed record Currency(string Code, string Name, string Symbol)
    {
        public string Label => $"{Code} · {Name}";
    }

    private sealed record RateKey(string Material, string Cut)
    {
        public string Label => $"{Material} · {(Cut == "да" ? "С резкой" : "Без резки")}";
    }

    private sealed record Rate(string Material, string Cut, decimal Amount);
    private sealed record SavedReport(string Id, string Directory, DateTimeOffset GeneratedAt, int Revision,
        string PriceVersion, string Currency, decimal? Total)
    {
        public string Label => $"{GeneratedAt.ToLocalTime():dd.MM HH:mm:ss} · рев. {Revision} · {Currency} · {PriceVersion} · " +
            (Total is decimal sum ? sum.ToString("N2", Russian) : "Требует проверки");
    }

    private sealed record Reply(string OrderId, int Revision, SavedReport[] History, string[] Issues,
        long? Bytes, Dictionary<string, decimal> DailyByCurrency, Currency[] Currencies, string DefaultCurrency,
        RateKey[] RateKeys, string? CalculatedReportId, string? Destination);

    private readonly QueueOrder order;
    private readonly StackPanel form = new() { Margin = new Thickness(18) };
    private readonly TabControl priceSource = new() { Margin = new Thickness(0,6,0,0) };
    private readonly ComboBox currencies = new() { DisplayMemberPath = "Label", MinWidth = 210, HorizontalAlignment = HorizontalAlignment.Left };
    private readonly TextBlock rateUnit = new() { FontWeight = FontWeights.SemiBold, Margin = new Thickness(0,10,0,3) };
    private readonly StackPanel rateRows = new();
    private readonly List<(RateKey Key, TextBox Input)> rateInputs = [];
    private readonly Dictionary<string, string[]> rateDrafts = new(StringComparer.Ordinal);
    private readonly TextBox pricePath = new() { IsReadOnly = true };
    private readonly CheckBox approved = new() { Content = "Проверка разбора завершена", Margin = new Thickness(0,8,0,8) };
    private readonly ListBox versions = new() { DisplayMemberPath = "Label", MinHeight = 110, MaxHeight = 190 };
    private readonly TextBlock status = new() { TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0,8,0,8) };
    private readonly TextBlock daily = new() { Margin = new Thickness(0,8,0,4), TextWrapping = TextWrapping.Wrap };
    private Currency? inputCurrency;
    private bool busy;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly CultureInfo Russian = CultureInfo.GetCultureInfo("ru-RU");

    internal PricingWindow(QueueOrder order, bool reports = false)
    {
        this.order = order;
        Title = "Стоимость заказа · Print Hub";
        Width = 560;
        Height = 680;
        MinWidth = 370;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        Content = new ScrollViewer { Content = form, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        if (reports)
            form.Children.Add(new TextBlock { Text = "Для выгрузки выберите подтверждённый расчёт в истории или рассчитайте стоимость.",
                TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0,0,0,10) });
        form.Children.Add(new TextBlock { Text = $"Ставки за печать · ревизия {order.Revision}", FontWeight = FontWeights.SemiBold });
        var manual = new StackPanel { Margin = new Thickness(8) };
        manual.Children.Add(new Label { Content = "Валюта расчёта", Target = currencies, Padding = new Thickness(0,0,0,3) });
        AutomationProperties.SetName(currencies, "Валюта расчёта");
        currencies.SelectionChanged += (_,_) => ChangeCurrency();
        manual.Children.Add(currencies);
        manual.Children.Add(rateUnit);
        manual.Children.Add(rateRows);
        priceSource.Items.Add(new TabItem { Header = "Ввести ставки", Content = manual });
        var imported = new StackPanel { Margin = new Thickness(8) };
        AutomationProperties.SetName(pricePath, "Путь к прайсу JSON");
        imported.Children.Add(pricePath);
        imported.Children.Add(Button("Выбрать прайс JSON", () =>
        {
            var dialog = new OpenFileDialog { Filter = "Прайс JSON (*.json)|*.json", CheckFileExists = true, DereferenceLinks = false };
            if (dialog.ShowDialog(this) == true) pricePath.Text = dialog.FileName;
            return Task.CompletedTask;
        }));
        priceSource.Items.Add(new TabItem { Header = "Прайс JSON", Content = imported });
        priceSource.SelectedIndex = 0;
        form.Children.Add(priceSource);
        form.Children.Add(approved);
        form.Children.Add(Button("Рассчитать и сохранить HTML и JSON", async () =>
        {
            bool import = priceSource.SelectedIndex == 1;
            if (import && string.IsNullOrEmpty(pricePath.Text)) throw new InvalidOperationException("Выберите прайс JSON.");
            ShowReply(await RunAsync("calculate", price:import ? pricePath.Text : null,
                approve:approved.IsChecked == true, priceList:import ? null : ReadRates()));
        }));
        form.Children.Add(daily);
        form.Children.Add(new TextBlock { Text = "История пересчётов", FontWeight = FontWeights.SemiBold });
        form.Children.Add(versions);
        form.Children.Add(Button("Открыть HTML", () =>
        {
            var selected = Selected();
            var directory = ReportDirectory(selected);
            var html = Path.Combine(directory,"Расчёт.html");
            if (Intake.HasReparsePoint(html))
                throw new InvalidOperationException("Проверьте локальный путь к отчёту.");
            Process.Start(new ProcessStartInfo(html) { UseShellExecute = true })?.Dispose();
            return Task.CompletedTask;
        }));
        form.Children.Add(Button("Выгрузить Excel, CDR и превью", async () =>
        {
            var selected = Selected();
            var size = await RunAsync("size", reportId:selected.Id);
            var dialog = new OpenFolderDialog { Title = $"Выберите родительскую папку. Исходники · {size.Bytes:N0} байт." };
            if (dialog.ShowDialog(this) != true) return;
            var destination = Path.Combine(dialog.FolderName, $"Print Hub {DateTime.Now:yyyyMMdd-HHmmss}-{Guid.NewGuid():N}");
            ShowReply(await RunAsync("excel", reportId:selected.Id, destination:destination));
        }));
        form.Children.Add(status);
        Loaded += async (_,_) => await Work(async () =>
        {
            var reply = await RunAsync("history");
            ShowRates(reply);
            ShowReply(reply);
        });
        Closing += (_,e) => { if (busy) e.Cancel = true; };
    }

    private void ShowRates(Reply reply)
    {
        foreach (var key in reply.RateKeys)
        {
            var input = new TextBox { Width = 100, VerticalContentAlignment = VerticalAlignment.Center,
                Margin = new Thickness(8,2,0,2), TextAlignment = TextAlignment.Right };
            AutomationProperties.SetName(input, $"Ставка · {key.Label}");
            var row = new DockPanel();
            DockPanel.SetDock(input, Dock.Right);
            row.Children.Add(input);
            row.Children.Add(new Label { Content = new TextBlock { Text = key.Label, TextWrapping = TextWrapping.Wrap },
                Target = input, VerticalAlignment = VerticalAlignment.Center, Padding = new Thickness(0,4,0,4) });
            rateRows.Children.Add(row);
            rateInputs.Add((key,input));
        }
        if (rateInputs.Count == 0)
            rateRows.Children.Add(new TextBlock { Text = "Уточните материал и резку в заказе.", TextWrapping = TextWrapping.Wrap });
        currencies.ItemsSource = reply.Currencies;
        currencies.SelectedItem = reply.Currencies.Single(currency => currency.Code == reply.DefaultCurrency);
    }

    private void ChangeCurrency()
    {
        if (inputCurrency is not null)
            rateDrafts[inputCurrency.Code] = rateInputs.Select(row => row.Input.Text).ToArray();
        inputCurrency = currencies.SelectedItem as Currency;
        if (inputCurrency is null) return;
        rateUnit.Text = $"Ставки, {inputCurrency.Symbol}/м²";
        rateDrafts.TryGetValue(inputCurrency.Code, out var saved);
        for (int i = 0; i < rateInputs.Count; i++)
            rateInputs[i].Input.Text = saved?[i] ?? "";
    }

    private object ReadRates()
    {
        var currency = inputCurrency ?? throw new InvalidOperationException("Выберите валюту расчёта.");
        var rates = new List<Rate>();
        foreach (var (key,input) in rateInputs)
        {
            var text = input.Text.Trim();
            if (text.Length == 0) continue;
            if (!decimal.TryParse(text.Replace(',','.'), NumberStyles.AllowDecimalPoint,
                CultureInfo.InvariantCulture, out var amount))
                throw new InvalidOperationException($"Введите неотрицательную ставку за м². {key.Label}.");
            rates.Add(new Rate(key.Material,key.Cut,amount));
        }
        if (rates.Count == 0) throw new InvalidOperationException("Введите хотя бы одну ставку за м².");
        return new { version = "Ручные ставки", unit = currency.Code + "/m2",
            rates = rates.Select(rate => new { rate.Material, rate.Cut, rate = rate.Amount }) };
    }

    private Button Button(string caption, Func<Task> action)
    {
        var button = new Button { Content = caption, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0,5,0,0) };
        button.Click += async (_,_) => await Work(action);
        return button;
    }

    private async Task Work(Func<Task> action)
    {
        if (busy) return;
        busy = true;
        form.IsEnabled = false;
        try { await action(); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidOperationException or
            BridgeFailure or JsonException or System.ComponentModel.Win32Exception or System.Collections.Generic.KeyNotFoundException)
        {
            status.Text = error is BridgeFailure or InvalidOperationException ? error.Message : "Не удалось выполнить операцию с отчётом.";
        }
        finally { form.IsEnabled = true; busy = false; }
    }

    private SavedReport Selected() => versions.SelectedItem as SavedReport ??
        throw new InvalidOperationException("Выберите версию расчёта.");

    private static string QueuePath => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"PrintHub","orders");

    private string ReportDirectory(SavedReport report)
    {
        var directory = Path.Combine(QueuePath,"reports",order.OrderId,report.Id);
        if (!string.Equals(directory, report.Directory, StringComparison.OrdinalIgnoreCase) || Intake.HasReparsePoint(directory))
            throw new InvalidOperationException("Некорректный путь к отчёту.");
        return directory;
    }

    private void ShowReply(Reply reply)
    {
        var selectedId = reply.CalculatedReportId ?? (versions.SelectedItem as SavedReport)?.Id;
        versions.ItemsSource = reply.History;
        versions.SelectedItem = reply.History.FirstOrDefault(report => report.Id == selectedId) ?? reply.History.FirstOrDefault();
        var totals = reply.Currencies.Where(currency => reply.DailyByCurrency.GetValueOrDefault(currency.Code) != 0)
            .Select(currency => $"{reply.DailyByCurrency[currency.Code].ToString("N2",Russian)} {currency.Code}");
        daily.Text = "Сегодня подтверждено · " + string.Join("  ·  ",totals.DefaultIfEmpty("—"));
        status.Text = reply.Destination ?? string.Join("\n",reply.Issues.Take(8));
    }

    private async Task<Reply> RunAsync(string action,string? price=null,bool approve=false,string? reportId=null,
        string? destination=null,object? priceList=null)
    {
        using var process = new Process { StartInfo = BridgeClient.CreateStartInfo("pricing-main.mjs") };
        if (!process.Start()) throw new BridgeFailure("PRICING","Не удалось запустить расчёт.");
        var output = process.StandardOutput.ReadToEndAsync();
        var errors = process.StandardError.ReadToEndAsync();
        JsonSerializerOptions input = new(Json) { DefaultIgnoreCondition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };
        await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new {version=1,order.OrderId,order.Revision,
            queue=QueuePath,action,pricePath=price,priceList,approved=approve,reportId,destination},input));
        process.StandardInput.Close();
        await process.WaitForExitAsync();
        await errors;
        if(process.ExitCode!=0) throw new BridgeFailure("PRICING","Расчёт завершился с ошибкой.");
        using var document=JsonDocument.Parse(await output);
        var data=document.RootElement;
        if(data.TryGetProperty("error",out var message))
            throw new BridgeFailure("PRICING",message.GetString() ?? "Расчёт завершился с ошибкой.");
        var reply=data.Deserialize<Reply>(Json);
        if(reply is null || reply.OrderId!=order.OrderId || reply.Revision!=order.Revision)
            throw new BridgeFailure("PRICING","Ответ относится к другой ревизии заказа.");
        return reply;
    }
}
