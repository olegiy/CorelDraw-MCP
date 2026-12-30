using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace PrintHub;

public enum CdrAnalysisState { Running, Analyzed, Review, Failed, Blocked }
public enum CdrAnalysisEngine { TraceDraw, VgCore }

public sealed record OrderAnalysis(string RequestId, CdrAnalysisState State, int Completed,
    string? Message = null, IReadOnlyList<AnalyzedFile>? Files = null, CdrAnalysisEngine Engine = CdrAnalysisEngine.TraceDraw)
{
    public static bool CanStart(QueueOrder order) =>
        order.Status == DraftStatus.Ready && order.ActiveJobId is null &&
        (order.Analysis is null || order.Analysis.State == CdrAnalysisState.Failed);

    public static QueueOrder Interrupt(QueueOrder order) =>
        order.Analysis?.State != CdrAnalysisState.Running ? order :
        order with { Analysis = order.Analysis with
        {
            State = CdrAnalysisState.Blocked,
            Message = order.Analysis.Engine == CdrAnalysisEngine.VgCore
                ? "Сеанс Print Hub прервался во время чтения через VGCore. Проверьте CorelDRAW и диагностику задания."
                : "Предыдущий сеанс прервался. Проверьте сохранённые задания MCP.",
        }};
}

internal sealed class OrderAnalyzer(OrderStore store)
{
    internal async Task<string?> RecoverAsync(CancellationToken token)
    {
        string? interruptedVgCoreOrder = null;
        foreach (var order in await store.ListAsync(token))
        {
            if (order.Analysis?.State != CdrAnalysisState.Running) continue;
            await store.SaveAsync(OrderAnalysis.Interrupt(order), token);
            if (order.Analysis.Engine == CdrAnalysisEngine.VgCore)
                interruptedVgCoreOrder ??= order.OrderId;
        }
        return interruptedVgCoreOrder;
    }

    internal async Task<QueueOrder?> AnalyzeAsync(QueueOrder selected, Func<QueueOrder, Task> display,
        CdrAnalysisEngine engine = CdrAnalysisEngine.TraceDraw)
    {
        var current = await store.LoadAsync(selected.OrderId);
        if (current is null || current.Revision != selected.Revision || !OrderAnalysis.CanStart(current))
            return null;

        if (await Task.Run(() => current.Paths.Any(path =>
            !Path.GetExtension(path).Equals(".cdr", StringComparison.OrdinalIgnoreCase) || Intake.IsMissingLocalSource(path))))
            throw new BridgeFailure("SOURCE_UNAVAILABLE", "Проверьте доступность всех исходных CDR заказа.");

        var id = Guid.NewGuid().ToString("N");
        string directory = store.AnalysisDirectory(current.OrderId, id);
        Directory.CreateDirectory(directory);
        current = current with {
            Revision = current.Analysis is null ? current.Revision : checked(current.Revision + 1),
            Analysis = new(id, CdrAnalysisState.Running, 0, Engine: engine), ResultRefs = [], Decision = null,
        };
        var running = current.Analysis!;
        await store.SaveAsync(current);
        await display(current);

        try
        {
            var result = await BridgeClient.RunAsync(current, id, directory, async update =>
            {
                running = running with
                {
                    Completed = update.Completed,
                    Message = update.Message ?? (update.Phase == "timed_out" ? "MCP продолжает выполнение. Проверяю тот же номер задания." : null),
                };
                current = current with
                {
                    ActiveJobId = update.Phase == "reading" ? null : update.JobId ?? current.ActiveJobId,
                    Analysis = running,
                };
                await store.SaveAsync(current);
                await display(current);
            }, engine == CdrAnalysisEngine.VgCore);

            bool warnings = result.Files.Any(file => file.Warnings > 0);
            current = current with
            {
                ActiveJobId = null,
                Analysis = running with
                {
                    State = warnings ? CdrAnalysisState.Review : CdrAnalysisState.Analyzed,
                    Message = warnings ? "Проверьте предупреждения в снимках перед расчётом." : null,
                    Files = result.Files,
                },
                ResultRefs = result.Files.Select(file => Path.Combine(directory, "snapshots", file.Name)).ToArray(),
            };
        }
        catch (BridgeFailure error)
        {
            bool blocked = error.Code is "OUTCOME_UNCERTAIN" or "INCOMPLETE_REPORT" or "BRIDGE_FAILED" or "ABANDONED_MUTEX";
            current = current with
            {
                ActiveJobId = blocked ? current.ActiveJobId : null,
                Analysis = running with
                {
                    State = blocked ? CdrAnalysisState.Blocked : CdrAnalysisState.Failed,
                    Message = error.Message + (error.Code == "CDR_CHANGED" ? " Запустите анализ новой ревизии." : ""),
                }
            };
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or
            InvalidOperationException or FormatException or KeyNotFoundException)
        {
            current = current with
            {
                Analysis = running with { State = CdrAnalysisState.Blocked,
                    Message = "Адаптер прервался. Проверьте сохранённые задания и диагностику." },
            };
        }

        await store.SaveAsync(current);
        await display(current);
        return current;
    }
}
