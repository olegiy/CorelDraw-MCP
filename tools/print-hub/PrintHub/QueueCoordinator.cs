using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace PrintHub;

public sealed class QueueCoordinator(Intake intake, OrderStore store)
{
    private readonly SemaphoreSlim queueAccess = new(1, 1);

    public Task<Draft[]> PreviewAsync(string[] paths, CancellationToken token = default) => intake.InspectAsync(paths, token);

    public async Task<IReadOnlyList<Draft>> AddAsync(string[] paths, CancellationToken token = default)
    {
        var drafts = await PreviewAsync(paths, token).ConfigureAwait(false);
        await SaveAsync(drafts, token).ConfigureAwait(false);
        return drafts;
    }

    public static Draft Group(IReadOnlyList<Draft> drafts) => new(drafts[0].OrderId,
        drafts.SelectMany(d => d.SourcePaths).Distinct(StringComparer.OrdinalIgnoreCase).ToArray(),
        drafts.Max(d => d.Status), drafts.SelectMany(d => d.Issues).Distinct().ToArray(),
        Folders: drafts.SelectMany(d => d.Folders ?? []).ToArray());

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
        await queueAccess.WaitAsync(token).ConfigureAwait(false);
        try { await SaveDraftsAsync(drafts, token).ConfigureAwait(false); }
        finally { queueAccess.Release(); }
    }

    private async Task SaveDraftsAsync(IReadOnlyList<Draft> drafts, CancellationToken token)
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
                [], start.AddTicks(position++), draft.Folders);
            await store.SaveAsync(order, token).ConfigureAwait(false);
        }
    }

    public async Task<IReadOnlyList<QueueOrder>> ListAsync(CancellationToken token = default) =>
        (await ReadQueueAsync(token).ConfigureAwait(false)).Orders;

    public async Task<QueueContents> ReadQueueAsync(CancellationToken token = default)
    {
        await queueAccess.WaitAsync(token).ConfigureAwait(false);
        try
        {
            var contents = await store.ReadQueueAsync(token).ConfigureAwait(false);
            var orders = await Task.WhenAll(contents.Orders.Select(order =>
                Task.Run(() => CheckOrderAsync(order, token), token))).ConfigureAwait(false);
            return contents with
            {
                Orders = orders.Select(result => result.Order).ToArray(),
                HasWaitingOrders = orders.Any(result => result.NeedsRecheck)
            };
        }
        finally { queueAccess.Release(); }
    }

    private async Task<(QueueOrder Order, bool NeedsRecheck)> CheckOrderAsync(QueueOrder order, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (order.Status == DraftStatus.Waiting)
        {
            var (status, issue) = await intake.RecheckWaitingAsync(order, token).ConfigureAwait(false);
            if (status == DraftStatus.Ready)
            {
                var ready = order with { Status = status, Questions = [] };
                await store.SaveAsync(ready, token).ConfigureAwait(false);
                return (ready, false);
            }
            return (order with { Status = status, Questions = [issue!] }, true);
        }

        return order.Status == DraftStatus.Ready && order.Paths.Any(Intake.IsMissingLocalSource)
            ? (order with { Status = DraftStatus.Unavailable, Questions = [Intake.SourceUnavailable] }, false)
            : (order, false);
    }

    public async Task SetPriorityAsync(string orderId, bool priority, CancellationToken token = default)
    {
        await queueAccess.WaitAsync(token).ConfigureAwait(false);
        try
        {
            var order = await store.LoadAsync(orderId, token).ConfigureAwait(false);
            if (order is not null && order.IsPriority != priority)
                await store.SaveAsync(order with { IsPriority = priority }, token).ConfigureAwait(false);
        }
        finally { queueAccess.Release(); }
    }

    public Task DeleteAsync(string orderId, CancellationToken token = default) => DeleteAsync([orderId], token);

    public async Task DeleteAsync(IReadOnlyList<string> orderIds, CancellationToken token = default)
    {
        await queueAccess.WaitAsync(token).ConfigureAwait(false);
        try
        {
            foreach (var orderId in orderIds)
                await store.DeleteAsync(orderId, token).ConfigureAwait(false);
        }
        finally { queueAccess.Release(); }
    }
}
