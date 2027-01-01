using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;

namespace PrintHub;

public partial class ModelSettingsWindow : Window
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private JsonElement? profile;
    private readonly CancellationTokenSource lifetime = new();
    private bool loaded;
    private bool saving;

    public ModelSettingsWindow()
    {
        InitializeComponent();
        ContentRendered += LoadProfile;
        Closing += (_, args) => args.Cancel = saving;
        Closed += (_, _) => { ApiKey.Clear(); lifetime.Cancel(); lifetime.Dispose(); };
    }

    private async void LoadProfile(object? sender, EventArgs args)
    {
        ContentRendered -= LoadProfile;
        await RunAsync("load");
    }

    private async void Test(object sender, RoutedEventArgs args) => await RunAsync("test");
    private async void Save(object sender, RoutedEventArgs args) => await RunAsync("save");

    private async Task RunAsync(string action)
    {
        var closed = lifetime.Token;
        saving = action == "save";
        Fields.IsEnabled = false;
        Status.Text = action switch { "test" => "Проверка API на синтетическом PNG…",
            "save" => "Сохранение профиля…", _ => "Чтение профиля…" };
        try
        {
            object request = action == "load" ? new { action } : new
            {
                action, expected = profile, baseUrl = ApiUrl.Text, model = Model.Text, key = ApiKey.Password,
                useMax = UseMax.IsChecked == true, streamResponses = Stream.IsChecked == true,
                allowLanHttp = AllowLanHttp.IsChecked == true
            };
            JsonElement reply = await SendAsync(request, closed);
            if (closed.IsCancellationRequested) return;
            if (reply.TryGetProperty("error", out var error))
            {
                Status.Text = error.GetString();
                return;
            }
            if (action == "test")
            {
                Status.Text = "API отвечает. Модель распознала PNG и вернула корректный вызов инструмента.";
                return;
            }
            var value = reply.GetProperty("profile");
            profile = value.ValueKind == JsonValueKind.Null ? null : value;
            loaded = true;
            if (profile is { } saved)
            {
                ApiUrl.Text = saved.GetProperty("base_url").GetString();
                Model.Text = saved.GetProperty("model").GetString();
                UseMax.IsChecked = saved.GetProperty("reasoning_effort").GetString() == "max";
                Stream.IsChecked = saved.GetProperty("stream_responses").GetBoolean();
                AllowLanHttp.IsChecked = saved.GetProperty("allow_lan_http").GetBoolean();
            }
            ApiKey.Clear();
            Status.Text = action == "save" ? "Профиль сохранён для следующих заказов." :
                profile is null ? "Профиль ещё не настроен." : $"Текущая модель · {Model.Text}";
        }
        catch (OperationCanceledException)
        {
            if (!closed.IsCancellationRequested) Status.Text = "Срок ожидания ответа истёк.";
        }
        catch (BridgeFailure error) { if (!closed.IsCancellationRequested) Status.Text = error.Message; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or Win32Exception or JsonException)
        {
            if (!closed.IsCancellationRequested) Status.Text = "Не удалось получить ответ редактора профиля.";
        }
        finally
        {
            saving = false;
            if (!closed.IsCancellationRequested) Fields.IsEnabled = loaded;
        }
    }

    private static async Task<JsonElement> SendAsync(object request, CancellationToken closed)
    {
        string directory = Path.Combine(BridgeClient.FindProject().FullName, "webhost");
        string python = Path.Combine(directory, ".venv", "Scripts", "python.exe");
        if (!File.Exists(python))
            throw new BridgeFailure("PROFILE_RUNTIME", "Окружение модели не подготовлено. Проверьте webhost/.venv.");
        var start = new ProcessStartInfo(python)
        {
            WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8,
        };
        foreach (string argument in new[] { "-E", "-s", "-X", "utf8", "-m", "corel_agent.print_hub_profile" })
            start.ArgumentList.Add(argument);
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(closed);
        limit.CancelAfter(TimeSpan.FromSeconds(125));
        using var process = Process.Start(start) ??
            throw new BridgeFailure("PROFILE_RUNTIME", "Не удалось запустить редактор профиля.");
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        try
        {
            await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(request, Json));
            process.StandardInput.Close();
            await process.WaitForExitAsync(limit.Token);
        }
        catch (OperationCanceledException)
        {
            if (!process.HasExited)
            {
                try { process.Kill(); } catch (InvalidOperationException) when (process.HasExited) { }
            }
            throw;
        }
        await stderr;
        if (process.ExitCode != 0)
            throw new BridgeFailure("PROFILE_RUNTIME", "Редактор профиля завершился с ошибкой.");
        using var doc = JsonDocument.Parse(await stdout);
        return doc.RootElement.Clone();
    }
}
