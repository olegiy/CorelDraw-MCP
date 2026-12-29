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
    DateTimeOffset AddedAt = default);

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

    public async Task<IReadOnlyList<QueueOrder>> ListAsync(CancellationToken token = default)
    {
        if (!Directory.Exists(root))
            return [];
        var result = new List<QueueOrder>();
        foreach (var path in Directory.EnumerateFiles(root, "*.json", SearchOption.TopDirectoryOnly))
        {
            token.ThrowIfCancellationRequested();
            await using var stream = File.OpenRead(path);
            var order = await JsonSerializer.DeserializeAsync<QueueOrder>(stream, JsonOptions, token).ConfigureAwait(false);
            if (order is null || order.SchemaVersion != 1 || order.Paths is not { Count: > 0 } ||
                order.Paths.Any(string.IsNullOrWhiteSpace) || order.Questions is null ||
                !string.Equals(order.OrderId, Path.GetFileNameWithoutExtension(path), StringComparison.Ordinal))
                throw new JsonException("Некорректный файл черновика.");
            result.Add(order);
        }
        return result.OrderBy(x => x.AddedAt).ThenBy(x => x.OrderId, StringComparer.Ordinal).ToArray();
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
        if (string.IsNullOrEmpty(orderId) || orderId.Length > 64 ||
            orderId.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '-'))
            throw new ArgumentException("Некорректный идентификатор заказа.", nameof(orderId));
        return Path.Combine(root, orderId + ".json");
    }
}
