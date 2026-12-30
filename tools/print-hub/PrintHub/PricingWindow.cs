using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Win32;

namespace PrintHub;

internal sealed class PricingWindow : Window
{
    private sealed record SavedReport(string Id, string Directory, DateTimeOffset GeneratedAt, int Revision,
        string PriceVersion, decimal? Total)
    {
        public string Label => $"{GeneratedAt.ToLocalTime():dd.MM HH:mm:ss} · рев. {Revision} · {PriceVersion} · " +
            (Total is decimal sum ? $"{sum:N2} ₽" : "Требует проверки");
    }

    private sealed record Reply(string OrderId, int Revision, SavedReport[] History, string[] Issues,
        long? Bytes, decimal Daily, string? Destination);

    private readonly QueueOrder order;
    private readonly StackPanel form = new() { Margin = new Thickness(18) };
    private readonly TextBox pricePath = new() { IsReadOnly = true };
    private readonly CheckBox approved = new() { Content = "Проверка разбора завершена", Margin = new Thickness(0,8,0,8) };
    private readonly ListBox versions = new() { DisplayMemberPath = "Label", MinHeight = 110, MaxHeight = 190 };
    private readonly TextBlock status = new() { TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0,8,0,8) };
    private readonly TextBlock daily = new() { Margin = new Thickness(0,8,0,4) };
    private bool busy;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal PricingWindow(QueueOrder order)
    {
        this.order = order;
        Title = "Стоимость заказа · Print Hub";
        Width = 560;
        Height = 560;
        MinWidth = 370;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        Content = new ScrollViewer { Content = form, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        form.Children.Add(new TextBlock { Text = $"Прайс JSON · ревизия {order.Revision}", FontWeight = FontWeights.SemiBold });
        form.Children.Add(pricePath);
        form.Children.Add(Button("Выбрать прайс JSON", async () =>
        {
            var dialog = new OpenFileDialog { Filter = "Прайс JSON (*.json)|*.json", CheckFileExists = true, DereferenceLinks = false };
            if (dialog.ShowDialog(this) == true) pricePath.Text = dialog.FileName;
            await Task.CompletedTask;
        }));
        form.Children.Add(approved);
        form.Children.Add(Button("Рассчитать и сохранить HTML и JSON", async () =>
        {
            if (string.IsNullOrEmpty(pricePath.Text)) throw new InvalidOperationException("Выберите прайс JSON.");
            ShowReply(await RunAsync("calculate", pricePath.Text, approved.IsChecked == true));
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
        Loaded += async (_,_) => await Work(async () => ShowReply(await RunAsync("history")));
        Closing += (_,e) => { if (busy) e.Cancel = true; };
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
        versions.ItemsSource = reply.History;
        versions.SelectedIndex = reply.History.Length > 0 ? 0 : -1;
        daily.Text = $"Сегодня подтверждено · {reply.Daily:N2} ₽";
        status.Text = reply.Destination ?? string.Join("\n",reply.Issues.Take(8));
    }

    private async Task<Reply> RunAsync(string action,string? price=null,bool approve=false,string? reportId=null,string? destination=null)
    {
        using var process = new Process { StartInfo = BridgeClient.CreateStartInfo("pricing-main.mjs") };
        if (!process.Start()) throw new BridgeFailure("PRICING","Не удалось запустить расчёт.");
        var output = process.StandardOutput.ReadToEndAsync();
        var errors = process.StandardError.ReadToEndAsync();
        JsonSerializerOptions input = new(Json) { DefaultIgnoreCondition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };
        await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new {version=1,order.OrderId,order.Revision,
            queue=QueuePath,action,pricePath=price,approved=approve,reportId,destination},input));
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
