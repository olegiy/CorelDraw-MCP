using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;

namespace PrintHub;

public sealed record AnalyzedFile(string Name, int Pages, int Objects, int Warnings, string SourceSha256);
internal sealed record BridgeProgress(string Phase, int Completed, string? JobId, string? Message = null);
internal sealed record BridgeError(string Code, string Message, string? JobId);
internal sealed record BridgeResult(AnalyzedFile[] Files);

internal sealed class BridgeFailure(string code, string message) : Exception(message)
{
    internal string Code { get; } = code;
}

internal sealed class BridgeClient
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal static async Task<BridgeResult> RunAsync(QueueOrder order, string requestId, string directory,
        Func<BridgeProgress, Task> progress, bool vgcore = false)
    {
        var start = vgcore ? CreateVgCoreStart(order, requestId, directory) : CreateStartInfo("main.mjs", directory);
        if (!vgcore && !File.Exists(Path.Combine(start.WorkingDirectory, "dist", "index.js")))
            throw new BridgeFailure("BRIDGE_CONNECT", "Соберите локальный CorelDRAW MCP командой npm run build.");
        if (!vgcore && !File.Exists(Path.Combine(start.WorkingDirectory, "node_modules", "@modelcontextprotocol", "client", "package.json")))
            throw new BridgeFailure("BRIDGE_CONNECT", "Локальная зависимость MCP-клиента отсутствует. Подготовьте зависимости проекта.");

        using var process = new Process { StartInfo = start };
        try
        {
            if (!process.Start())
                throw new BridgeFailure("BRIDGE_CONNECT", "Не удалось запустить локальный исполнитель анализа.");
        }
        catch (System.ComponentModel.Win32Exception)
        {
            throw new BridgeFailure("BRIDGE_CONNECT", vgcore ? "Не удалось запустить исполнитель VGCore." : "Не удалось запустить Node.js для локального анализа.");
        }
        using var vgcoreClient = vgcore ? new VgCoreClientLifetime(process, directory) : null;
        var diagnostics = CopyDiagnosticsAsync(process.StandardError, Path.Combine(directory, "bridge-stderr.log"));

        var request = new { version = 1, requestId, orderId = order.OrderId, order.Revision, kind = "analyze",
            payload = new { paths = order.Paths } };
        if (!vgcore) await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(request, Json)).ConfigureAwait(false);
        process.StandardInput.Close();

        BridgeResult? result = null;
        BridgeError? error = null;
        int completed = 0;
        string? lastInputPhase = null;
        while (await ReadLine().ConfigureAwait(false) is string line)
        {
            using var document = JsonDocument.Parse(line);
            var message = document.RootElement;
            Require(result is null && error is null && message.GetProperty("version").GetInt32() == 1 &&
                message.GetProperty("orderId").GetString() == order.OrderId &&
                message.GetProperty("revision").GetInt32() == order.Revision &&
                message.GetProperty("requestId").GetString() == requestId &&
                message.GetProperty("kind").GetString() == "analyze");
            var data = message.GetProperty("data");
            switch (message.GetProperty("event").GetString())
            {
                case "progress":
                    var update = data.Deserialize<BridgeProgress>(Json);
                    Require(update is not null && update.Phase is "reading" or "accepted" or "running" or "timed_out" or "saved" &&
                        update.Completed >= completed && update.Completed <= order.Paths.Count &&
                        ValidJobId(update.JobId));
                    completed = update!.Completed;
                    lastInputPhase = null;
                    await progress(update).ConfigureAwait(false);
                    break;
                case "result":
                    result = data.Deserialize<BridgeResult>(Json);
                    Require(result?.Files is not null && result.Files.Length == order.Paths.Count &&
                        completed == order.Paths.Count);
                    for (int i = 0; i < result!.Files.Length; i++)
                    {
                        var file = result.Files[i];
                        Require(file is not null && file.Name == $"cdr-{i + 1}.json" && file.Pages > 0 &&
                            file.Objects >= 0 && file.Warnings >= 0 && IsSha256(file.SourceSha256) &&
                            File.Exists(Path.Combine(directory, "snapshots", file.Name)));
                    }
                    break;
                case "error":
                    error = data.Deserialize<BridgeError>(Json);
                    Require(error is not null && !string.IsNullOrWhiteSpace(error.Code) &&
                        !string.IsNullOrWhiteSpace(error.Message) && ValidJobId(error.JobId));
                    if (error!.JobId is not null)
                        await progress(new BridgeProgress("error", completed, error.JobId)).ConfigureAwait(false);
                    break;
                default:
                    Require(false);
                    break;
            }
        }
        await process.WaitForExitAsync().ConfigureAwait(false);
        await diagnostics.ConfigureAwait(false);
        Require(process.ExitCode == 0 && (result is not null || error is not null));
        return error is null ? result! : throw new BridgeFailure(error.Code, error.Message);

        async Task<string?> ReadLine()
        {
            var pending = process.StandardOutput.ReadLineAsync();
            if (vgcore)
                while (await Task.WhenAny(pending, Task.Delay(350)).ConfigureAwait(false) != pending)
                {
                    if (completed >= order.Paths.Count) continue;
                    string? phase = null, message = null;
                    try
                    {
                        var statusPath = Path.Combine(directory, $"vgcore-{completed + 1}", "vgcore-input.json");
                        using var stream = new FileStream(statusPath, FileMode.Open, FileAccess.Read,
                            FileShare.ReadWrite | FileShare.Delete);
                        var state = await JsonSerializer.DeserializeAsync<VgCoreInputState>(stream, Json).ConfigureAwait(false);
                        phase = state?.Phase;
                        if (state is not null && phase is not null)
                        {
                            phase += ":" + state.Reason;
                            message = state.Phase switch
                            {
                                "locked" => "VGCore читает CDR. Редактирование в CorelDRAW заблокировано.",
                                "dialog" => "Ответьте на диалог CorelDRAW, чтобы продолжить анализ.",
                                "releasing" when !state.Responsive => "CorelDRAW не отвечает. Снятие блокировки ввода ещё не подтверждено.",
                                "releasing" => "Завершается снятие блокировки ввода CorelDRAW.",
                                "released" when state.InputEnabled && !state.Responsive =>
                                    "Запрет ввода снят. Ответ CorelDRAW пока не подтверждён.",
                                "released" when state.InputEnabled && state.Reason != "finished" =>
                                    "Блокировка снята. Исход задания VGCore ещё не подтверждён.",
                                _ => null
                            };
                        }
                    }
                    catch (Exception failure) when (failure is IOException or UnauthorizedAccessException or JsonException) { }
                    if (message is null || lastInputPhase == phase) continue;
                    lastInputPhase = phase;
                    await progress(new BridgeProgress("vgcore_input", completed, null, message)).ConfigureAwait(false);
                }
            return await pending.ConfigureAwait(false);
        }
    }

    private sealed record VgCoreInputState(string Phase, bool InputEnabled, bool Responsive, string Reason);

    private sealed class VgCoreClientLifetime(Process process, string directory) : IDisposable
    {
        public void Dispose()
        {
            if (process.HasExited) return;
            try { File.WriteAllText(Path.Combine(directory, "vgcore-panel-detached"), ""); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }

    private static ProcessStartInfo CreateVgCoreStart(QueueOrder order, string requestId, string directory)
    {
        var root = FindProject().FullName;
        var configured = Environment.GetEnvironmentVariable("CORELDRAW_MCP_CSHARP_WORKER");
        var candidates = string.IsNullOrWhiteSpace(configured)
            ? new[] { Path.Combine(root, "worker", "CorelMcp.Worker", "bin", "Release", "net10.0-windows", "CorelMcp.Worker.exe"),
                Path.Combine(root, "worker", "publish", "win-x64", "CorelMcp.Worker.exe") }
            : [configured];
        var executable = candidates.FirstOrDefault(path => Path.IsPathFullyQualified(path) && File.Exists(path));
        if (executable is null)
            throw new BridgeFailure("BRIDGE_CONNECT", "Для анализа через VGCore соберите C#-исполнитель CorelDRAW MCP.");
        using var panel = Process.GetCurrentProcess();
        File.WriteAllText(Path.Combine(directory, "vgcore-request.json"), JsonSerializer.Serialize(new
        {
            requestId, order.OrderId, order.Revision, order.Paths,
            panel = new { panel.Id, StartTicks = panel.StartTime.ToUniversalTime().Ticks }
        }, Json));
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        start.ArgumentList.Add("--print-hub-vgcore");
        start.ArgumentList.Add(directory);
        return start;
    }

    internal static ProcessStartInfo CreateStartInfo(string script, params string[] arguments)
    {
        var root = FindProject();
        var start = new ProcessStartInfo(FindNode(root.FullName))
        {
            WorkingDirectory = root.FullName,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false),
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        start.ArgumentList.Add(Path.Combine(root.FullName,"tools","print-hub","bridge",script));
        foreach (var argument in arguments)
            start.ArgumentList.Add(argument);
        start.Environment.Remove("NODE_OPTIONS");
        start.Environment.Remove("NODE_PATH");
        return start;
    }

    private static async Task CopyDiagnosticsAsync(StreamReader reader, string path)
    {
        // Keep draining even when the filesystem cannot save diagnostics.
        StreamWriter? log = null;
        try { log = File.CreateText(path); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        using (log)
        {
            var buffer = new char[4096];
            int remaining = 128 * 1024;
            int read;
            while ((read = await reader.ReadAsync(buffer).ConfigureAwait(false)) != 0)
            {
                if (log is null || remaining == 0) continue;
                int count = Math.Min(remaining, read);
                await log.WriteAsync(buffer.AsMemory(0, count)).ConfigureAwait(false);
                remaining -= count;
            }
        }
    }

    private static bool ValidJobId(string? value) => value is null || Guid.TryParseExact(value, "D", out _) ||
        (value.StartsWith("req-", StringComparison.Ordinal) && IsSha256(value[4..]));

    private static bool IsSha256(string? value) => value is { Length: 64 } &&
        value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static void Require(bool valid)
    {
        if (!valid)
            throw new BridgeFailure("OUTCOME_UNCERTAIN", "Получен неполный или несогласованный ответ адаптера.");
    }

    internal static DirectoryInfo FindProject()
    {
        for (DirectoryInfo? directory = new(AppContext.BaseDirectory); directory is not null; directory = directory.Parent)
        {
            if (File.Exists(Path.Combine(directory.FullName, "tools", "print-hub", "bridge", "main.mjs")))
                return directory;
        }
        throw new BridgeFailure("BRIDGE_CONNECT", "Запустите Print Hub из сборки в каталоге проекта.");
    }

    private static string FindNode(string root)
    {
        var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        var candidates = new[] { Path.Combine(programFiles, "nodejs") }.Concat(
            (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries));
        foreach (var candidate in candidates)
        {
            var directory = candidate.Trim('"');
            if (!Path.IsPathFullyQualified(directory)) continue;
            var executable = Path.GetFullPath(Path.Combine(directory, "node.exe"));
            if (!executable.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) && File.Exists(executable))
                return executable;
        }
        throw new BridgeFailure("BRIDGE_CONNECT", "Нужен Node.js 24 в Windows PATH.");
    }
}
