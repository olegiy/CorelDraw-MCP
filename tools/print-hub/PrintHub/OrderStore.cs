using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace PrintHub;

public sealed record QueueOrder(
    int SchemaVersion,
    string OrderId,
    int Revision,
    IReadOnlyList<string> Paths,
    DraftStatus Status,
    string? ActiveJobId,
    IReadOnlyList<string> Questions,
    IReadOnlyList<string> ResultRefs,
    DateTimeOffset AddedAt = default,
    IReadOnlyList<FolderSnapshot>? Folders = null, OrderAnalysis? Analysis = null, OrderDecision? Decision = null,
    bool IsPriority = false);

public sealed record QueueContents(IReadOnlyList<QueueOrder> Orders, IReadOnlyList<string> UnreadableDrafts,
    bool HasWaitingOrders = false);

public sealed class OrderStore(string? root = null)
{
    private readonly string root = root ?? Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PrintHub", "orders");
    private readonly SemaphoreSlim writer = new(1, 1);
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    internal FileStream OpenWriterLease()
    {
        Directory.CreateDirectory(root);
        return new FileStream(Path.Combine(root, "queue.lock"), FileMode.OpenOrCreate, FileAccess.Write, FileShare.None);
    }

    internal string AnalysisDirectory(string orderId, string requestId)
    {
        if (!IsOrderId(orderId) || !Guid.TryParseExact(requestId, "N", out _))
            throw new ArgumentException("Некорректный идентификатор анализа.");
        return Path.Combine(root, "analysis", orderId, requestId);
    }

    public async Task SaveAsync(QueueOrder order, CancellationToken token = default)
    {
        ArgumentNullException.ThrowIfNull(order);
        await writer.WaitAsync(token).ConfigureAwait(false);
        try
        {
            Directory.CreateDirectory(root);
            var target = FilePath(order.OrderId);
            var temporary = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                await File.WriteAllTextAsync(temporary, JsonSerializer.Serialize(order, JsonOptions), token).ConfigureAwait(false);
                File.Move(temporary, target, overwrite: true);
            }
            finally { File.Delete(temporary); }
        }
        finally { writer.Release(); }
    }

    public async Task<QueueOrder?> LoadAsync(string orderId, CancellationToken token = default)
    {
        var target = FilePath(orderId);
        if (!File.Exists(target))
            return null;
        await using var stream = File.OpenRead(target);
        return await JsonSerializer.DeserializeAsync<QueueOrder>(stream, JsonOptions, token).ConfigureAwait(false);
    }

    public async Task<IReadOnlyList<QueueOrder>> ListAsync(CancellationToken token = default) =>
        (await ReadQueueAsync(token).ConfigureAwait(false)).Orders;

    public async Task<QueueContents> ReadQueueAsync(CancellationToken token = default)
    {
        if (!Directory.Exists(root))
            return new([], []);
        var result = new List<QueueOrder>();
        var unreadable = new List<string>();
        foreach (var path in Directory.EnumerateFiles(root, "*.json", SearchOption.TopDirectoryOnly))
        {
            token.ThrowIfCancellationRequested();
            try
            {
                await using var stream = File.OpenRead(path);
                var order = await JsonSerializer.DeserializeAsync<QueueOrder>(stream, JsonOptions, token).ConfigureAwait(false);
                if (order is null || order.SchemaVersion != 1 || order.Paths is not { Count: > 0 } ||
                    order.Paths.Any(string.IsNullOrWhiteSpace) || order.Questions is null ||
                    order.ResultRefs is null || !Enum.IsDefined(order.Status) || !IsOrderId(order.OrderId) ||
                    !string.Equals(order.OrderId, Path.GetFileNameWithoutExtension(path), StringComparison.Ordinal) ||
                    order.Folders?.Any(folder => folder is null || string.IsNullOrWhiteSpace(folder.Root) ||
                        folder.Files is not { Count: > 0 } || folder.Files.Any(string.IsNullOrWhiteSpace)) == true)
                    throw new JsonException("Некорректный файл черновика.");
                result.Add(order);
            }
            catch (Exception error) when (error is JsonException or IOException or UnauthorizedAccessException)
            {
                unreadable.Add(Path.GetFileName(path));
            }
        }
        return new(result.OrderByDescending(x => x.IsPriority).ThenBy(x => x.AddedAt)
            .ThenBy(x => x.OrderId, StringComparer.Ordinal).ToArray(),
            unreadable.Order(StringComparer.OrdinalIgnoreCase).ToArray());
    }

    public async Task DeleteAsync(string orderId, CancellationToken token = default)
    {
        await writer.WaitAsync(token).ConfigureAwait(false);
        try
        {
            var path = FilePath(orderId);
            if (Directory.Exists(root))
                File.Delete(path);
        }
        finally { writer.Release(); }
    }

    private string FilePath(string orderId)
    {
        if (!IsOrderId(orderId))
            throw new ArgumentException("Некорректный идентификатор заказа.", nameof(orderId));
        return Path.Combine(root, orderId + ".json");
    }

    private static bool IsOrderId(string? orderId) =>
        orderId is { Length: > 0 and <= 64 } && orderId.All(c => char.IsAsciiLetterOrDigit(c) || c == '-');
}
