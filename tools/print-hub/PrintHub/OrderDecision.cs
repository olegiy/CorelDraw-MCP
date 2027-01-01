using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace PrintHub;

public sealed record PositionBinding(string OrderId, int Revision, int FileIndex, string Sha256, int PageIndex, string PositionId);
public sealed record PositionAnswer(PositionBinding Binding, int? Quantity, string? Material, string? Cut, string Note,
    string? Origin = null, string? GeometryRef = null);
public sealed record VersionAnswer(PositionBinding Source, PositionBinding Print, string? Note);
public sealed record DecisionIssue(string Kind, string Message);
public sealed record DecisionRule(int Number, string Status, string Reason);
public sealed record ObjectRole(string Ref, string Role);
public sealed record VersionPart(string? Part, string? Material, string? Cut, double Area, double Base, double Delta,
    double? Percent, int? Stickers, int? ExpectedStickers);
public sealed record VersionComparison(string Action, double Base, double Delta, double? Percent,
    IReadOnlyList<string> Reasons, IReadOnlyList<VersionPart> Parts);
public sealed record VersionReview(int SourceFile, int SourcePage, int PrintFile, int PrintPage,
    bool Confirmed, string Reason, string? Evidence, int? ContourCount, double? MaxDeviationMm,
    bool CanConfirm, PositionBinding? SourceBinding, PositionBinding? PrintBinding, string? Note, VersionComparison? Comparison);
public sealed record PositionDecision(PositionBinding Binding, string FileName, string? PageName, string? Method, string Reason,
    IReadOnlyList<string> ExcludedMethods, double? WidthMm, double? HeightMm, int? Quantity, string? Material, string? Cut,
    string QuantityUnit, string? QuantitySource, string? MaterialSource, string? CutSource, bool IsSticker,
    double? PrintArea, double? ProductsArea, double? OrderArea, int AllowanceMm, IReadOnlyList<DecisionIssue> Issues,
    IReadOnlyList<ObjectRole> Roles, IReadOnlyList<DecisionRule> Rules, string? VersionRole);

public sealed record OrderDecision(string OrderId, int Revision, string Status, int Questions,
    IReadOnlyList<PositionDecision> Positions, IReadOnlyList<VersionReview> Versions,
    IReadOnlyList<PositionAnswer> Answers, IReadOnlyList<VersionAnswer>? VersionAnswers = null, DateTimeOffset SavedAt = default,
    string? RulesVersion = null, string? ModelStatus = null)
{
    internal static bool CanReview(QueueOrder? order) =>
        order?.Analysis?.State is CdrAnalysisState.Analyzed or CdrAnalysisState.Review &&
        order.Analysis.Files?.Count == order.Paths.Count && order.ResultRefs.Count == order.Paths.Count;
}

internal sealed class OrderQualifier(OrderStore store)
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull
    };

    internal async Task<QueueOrder> ReviewAsync(QueueOrder selected, PositionBinding? binding,
        PositionAnswer? replacement, VersionAnswer? versionAnswer, CancellationToken token, bool useModel = false)
    {
        var order = await store.LoadAsync(selected.OrderId, token);
        if (!OrderDecision.CanReview(order) || order!.Revision != selected.Revision ||
            order.Analysis!.RequestId != selected.Analysis?.RequestId)
            throw new BridgeFailure("STALE_DECISION", "Выбранная ревизия изменилась. Откройте актуальный снимок.");
        var analysis = order.Analysis;
        var answers = (order.Decision?.Answers ?? []).ToList();
        if (binding is not null)
        {
            if (order.Decision is null || !order.Decision.Positions.Any(position => position.Binding == binding) ||
                binding.Revision != order.Revision || replacement is not null && replacement.Binding != binding)
                throw new BridgeFailure("STALE_ANSWER", "Уточнение относится к другому снимку или позиции.");
            var previous = answers.FirstOrDefault(answer => answer.Binding == binding);
            answers.RemoveAll(answer => answer.Binding == binding);
            if (replacement is not null) answers.Add(replacement with { GeometryRef = previous?.GeometryRef });
        }
        var versionAnswers = (order.Decision?.VersionAnswers ?? []).ToList();
        if (versionAnswer is not null)
        {
            var pair = order.Decision?.Versions.FirstOrDefault(version =>
                version.SourceBinding == versionAnswer.Source && version.PrintBinding == versionAnswer.Print);
            if (pair is null || versionAnswer.Note is not null && !pair.CanConfirm)
                throw new BridgeFailure("STALE_VERSION", "Проверьте привязку версий и заполните вопросы обеих позиций.");
            versionAnswers.RemoveAll(answer => answer.Source == versionAnswer.Source && answer.Print == versionAnswer.Print);
            if (versionAnswer.Note is not null) versionAnswers.Add(versionAnswer);
        }

        string directory = Path.Combine(store.AnalysisDirectory(order.OrderId, analysis.RequestId), "snapshots");
        var sources = order.Paths.Select((path, i) =>
        {
            string snapshotPath = Path.Combine(directory, $"cdr-{i + 1}.json");
            if (!string.Equals(snapshotPath, order.ResultRefs[i], StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(snapshotPath) || Intake.HasReparsePoint(snapshotPath))
                throw new BridgeFailure("SNAPSHOT_MISSING", "Сохранённый снимок отсутствует или путь не принадлежит ревизии заказа.");
            return new { path, snapshotPath, sha256 = analysis.Files![i].SourceSha256 };
        }).ToArray();

        var requestId = Guid.NewGuid().ToString("N");
        var request = new { version = 1, requestId, orderId = order.OrderId, order.Revision, sources, answers, versionAnswers, useModel };
        var start = BridgeClient.CreateStartInfo("decision-main.mjs");
        using var process = new Process { StartInfo = start };
        try
        {
            if (!process.Start()) throw new BridgeFailure("DECISION_BRIDGE", "Не удалось запустить локальный разбор.");
        }
        catch (System.ComponentModel.Win32Exception)
        {
            throw new BridgeFailure("DECISION_BRIDGE", "Не удалось запустить Node.js для разбора.");
        }
        var output = process.StandardOutput.ReadToEndAsync();
        var errorLog = process.StandardError.ReadToEndAsync();
        await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(request, Json));
        process.StandardInput.Close();
        await process.WaitForExitAsync();
        await errorLog;
        if (process.ExitCode != 0)
            throw new BridgeFailure("DECISION_BRIDGE", "Локальный разбор завершился с ошибкой. Проверьте снимки и сборку.");

        using var message = JsonDocument.Parse(await output);
        var data = message.RootElement;
        if (data.GetProperty("version").GetInt32() != 1 || data.GetProperty("requestId").GetString() != requestId ||
            data.GetProperty("orderId").GetString() != order.OrderId || data.GetProperty("revision").GetInt32() != order.Revision)
            throw new BridgeFailure("STALE_DECISION", "Получен ответ для другого заказа или ревизии.");
        if (data.TryGetProperty("error", out var error))
            throw new BridgeFailure("DECISION_ERROR", error.GetString() ?? "Разбор не завершился.");
        var result = data.GetProperty("decision").Deserialize<OrderDecision>(Json);
        if (result is null || result.OrderId != order.OrderId || result.Revision != order.Revision ||
            result.Positions.Count == 0 || result.Questions != result.Positions.Sum(position => position.Issues.Count) ||
            result.Positions.Any(position => position.Binding.OrderId != order.OrderId ||
                position.Binding.Revision != order.Revision ||
                position.Binding.FileIndex < 0 || position.Binding.FileIndex >= sources.Length ||
                position.Binding.Sha256 != sources[position.Binding.FileIndex].sha256 ||
                !position.Rules.Select(rule => rule.Number).SequenceEqual(Enumerable.Range(1,12))))
            throw new BridgeFailure("DECISION_ERROR", "Результат не соответствует сохранённым снимкам заказа.");

        var latest = await store.LoadAsync(order.OrderId, token);
        if (latest?.Revision != order.Revision || latest.Analysis?.RequestId != analysis.RequestId ||
            latest.Decision?.SavedAt != order.Decision?.SavedAt)
            throw new BridgeFailure("STALE_DECISION", "Заказ изменился до сохранения уточнений.");
        var updated = latest with { Decision = result with
        {
            SavedAt = DateTimeOffset.UtcNow, ModelStatus = result.ModelStatus ?? latest.Decision?.ModelStatus
        } };
        await store.SaveAsync(updated, token);
        return updated;
    }
}
