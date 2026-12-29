using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace PrintHub;

public sealed class QueueCoordinator(Intake intake, OrderStore store)
{
    public Task<Draft[]> PreviewAsync(string[] paths, CancellationToken token = default) => intake.InspectAsync(paths, token);

    public async Task<IReadOnlyList<Draft>> AddAsync(string[] paths, CancellationToken token = default)
    {
        var drafts = await PreviewAsync(paths, token).ConfigureAwait(false);
        await SaveAsync(drafts, token).ConfigureAwait(false);
        return drafts;
    }

    public static Draft Group(IReadOnlyList<Draft> drafts) => new(drafts[0].OrderId,
        drafts.SelectMany(d => d.SourcePaths).Distinct(StringComparer.OrdinalIgnoreCase).ToArray(),
        drafts.Max(d => d.Status), drafts.SelectMany(d => d.Issues).Distinct().ToArray());

    public static Draft[] SplitFolders(IReadOnlyList<Draft> drafts) => drafts.SelectMany(draft =>
    {
        if (draft.FolderRoot is not string root)
            return [draft];
        return draft.SourcePaths.GroupBy(path =>
        {
            var relative = System.IO.Path.GetRelativePath(root, path);
            var boundary = relative.IndexOf(System.IO.Path.DirectorySeparatorChar);
            return boundary < 0 ? "" : relative[..boundary];
        }, StringComparer.OrdinalIgnoreCase).Select(group => draft with
        {
            OrderId = Guid.NewGuid().ToString("N"), SourcePaths = group.ToArray(), FolderRoot = null,
        }).ToArray();
    }).ToArray();

    public async Task SaveAsync(IReadOnlyList<Draft> drafts, CancellationToken token = default)
    {
        var start = DateTimeOffset.UtcNow;
        int position = 0;
        foreach (var draft in drafts)
        {
            if (await store.LoadAsync(draft.OrderId, token).ConfigureAwait(false) is not null)
                continue;

            var order = new QueueOrder(
                1,
                draft.OrderId,
                1,
                draft.SourcePaths.ToArray(),
                draft.Status,
                null,
                draft.Issues.ToArray(),
                [], start.AddTicks(position++));
            await store.SaveAsync(order, token).ConfigureAwait(false);
        }
    }

    public async Task<IReadOnlyList<QueueOrder>> ListAsync(CancellationToken token = default)
    {
        var orders = await store.ListAsync(token).ConfigureAwait(false);
        return await Task.Run(() => orders.Select(order =>
        {
            token.ThrowIfCancellationRequested();
            return (order.Status is DraftStatus.Ready or DraftStatus.Waiting) &&
                order.Paths.Any(path => Intake.IsMissingLocalSource(path))
                    ? order with { Status = DraftStatus.Unavailable, Questions = ["Исходный файл недоступен."] }
                    : order;
        }).ToArray(), token).ConfigureAwait(false);
    }

    public Task DeleteAsync(string orderId, CancellationToken token = default) => store.DeleteAsync(orderId, token);
}
