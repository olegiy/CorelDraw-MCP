using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;

namespace PrintHub;

public sealed record AnalyzedFile(string Name, int Pages, int Objects, int Warnings, string SourceSha256);
internal sealed record BridgeProgress(string Phase, int Completed, string? JobId);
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
        Func<BridgeProgress, Task> progress)
    {
        var start = CreateStartInfo("main.mjs", directory);
        if (!File.Exists(Path.Combine(start.WorkingDirectory, "dist", "index.js")))
            throw new BridgeFailure("BRIDGE_CONNECT", "Соберите локальный CorelDRAW MCP командой npm run build.");
        if (!File.Exists(Path.Combine(start.WorkingDirectory, "node_modules", "@modelcontextprotocol", "client", "package.json")))
            throw new BridgeFailure("BRIDGE_CONNECT", "Локальная зависимость MCP-клиента отсутствует. Подготовьте зависимости проекта.");

        using var process = new Process { StartInfo = start };
        try
        {
            if (!process.Start())
                throw new BridgeFailure("BRIDGE_CONNECT", "Не удалось запустить локальный адаптер анализа.");
        }
        catch (System.ComponentModel.Win32Exception)
        {
            throw new BridgeFailure("BRIDGE_CONNECT", "Не удалось запустить Node.js для локального анализа.");
        }
        var diagnostics = CopyDiagnosticsAsync(process.StandardError, Path.Combine(directory, "bridge-stderr.log"));

        var request = new { version = 1, requestId, orderId = order.OrderId, order.Revision, kind = "analyze",
            payload = new { paths = order.Paths } };
        await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(request, Json)).ConfigureAwait(false);
        process.StandardInput.Close();

        BridgeResult? result = null;
        BridgeError? error = null;
        int completed = 0;
        while (await process.StandardOutput.ReadLineAsync().ConfigureAwait(false) is string line)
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

    private static DirectoryInfo FindProject()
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
