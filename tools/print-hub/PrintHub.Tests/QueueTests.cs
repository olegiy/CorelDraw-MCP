using System;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using PrintHub;
using Xunit;

namespace PrintHub.Tests;

public sealed class QueueTests
{
    [Fact]
    public async Task RepeatedNotificationReplacesOneOrderAtomically()
    {
        using var temp = new TempFolder();
        var store = new OrderStore(temp.Path);
        var order = NewOrder("order-1", revision: 1);
        await store.SaveAsync(order);
        await store.SaveAsync(order with { Revision = 2, Status = DraftStatus.Waiting });

        var saved = await store.LoadAsync(order.OrderId);
        var files = Directory.GetFiles(temp.Path, "*.json");
        Assert.NotNull(saved);
        Assert.Equal(2, saved!.Revision);
        Assert.Single(files);
        Assert.DoesNotContain("original", File.ReadAllText(files[0]), StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task QueueSurvivesRestartAndKeepsOrderData()
    {
        using var temp = new TempFolder();
        var order = NewOrder("order-2", revision: 3);
        await new OrderStore(temp.Path).SaveAsync(order);

        var loaded = await new OrderStore(temp.Path).LoadAsync(order.OrderId);

        Assert.NotNull(loaded);
        Assert.Equal(order.SchemaVersion, loaded!.SchemaVersion);
        Assert.Equal(order.OrderId, loaded.OrderId);
        Assert.Equal(order.Revision, loaded.Revision);
        Assert.Equal(order.Paths, loaded.Paths);
        Assert.Equal(order.Status, loaded.Status);
        Assert.Equal(order.ActiveJobId, loaded.ActiveJobId);
        Assert.Equal(order.Questions, loaded.Questions);
        Assert.Equal(order.ResultRefs, loaded.ResultRefs);
    }

    [Fact]
    public async Task MissingSourceCanBeMarkedUnavailableWithoutDeletingOriginal()
    {
        using var temp = new TempFolder();
        var source = Path.Combine(temp.Path, "original.cdr");
        File.WriteAllText(source, "original");
        var store = new OrderStore(Path.Combine(temp.Path, "queue"));
        var order = NewOrder("order-3", revision: 1) with { Paths = [source], Status = DraftStatus.Unavailable };

        await store.SaveAsync(order);
        var loaded = await store.LoadAsync(order.OrderId);

        Assert.Equal(DraftStatus.Unavailable, loaded!.Status);
        Assert.Equal("original", File.ReadAllText(source));
        var queueFiles = Directory.GetFiles(Path.Combine(temp.Path, "queue"), "*.json");
        Assert.Single(queueFiles);
        Assert.Empty(Directory.GetFiles(Path.Combine(temp.Path, "queue"), "*.cdr", SearchOption.AllDirectories));
    }

    [Fact]
    public void PausedQueueDoesNotStartNextOrder()
    {
        var orders = new DemoOrders { Auto = true, Paused = true };
        orders.Select(HubViewState.Complete);

        orders.Tick();

        Assert.Equal(HubViewState.Complete, orders.State);
        Assert.Equal("ООО Вектор", orders.Order);
    }

    [Fact]
    public async Task QueueCoordinatorPersistsOneOrderPerTopLevelGesture()
    {
        using var temp = new TempFolder();
        var first = Path.Combine(temp.Path, "one.cdr");
        var second = Path.Combine(temp.Path, "two.cdr");
        File.WriteAllText(first, "one");
        File.WriteAllText(second, "two");
        var store = new OrderStore(Path.Combine(temp.Path, "queue"));
        var coordinator = new QueueCoordinator(new Intake(TimeSpan.Zero), store);

        var added = await coordinator.AddAsync([first, second]);

        Assert.Equal(2, added.Count);
        var reopened = new OrderStore(Path.Combine(temp.Path, "queue"));
        Assert.Equal(new[] { first, second }, (await reopened.ListAsync()).Select(order => Assert.Single(order.Paths)));
    }

    [Fact]
    public async Task SamePathMergesOnlyInsideOneOrderAndDuplicateConfirmationDoesNotAddRows()
    {
        using var temp = new TempFolder();
        var source = Path.Combine(temp.Path, "layout.cdr");
        File.WriteAllText(source, "source");
        var store = new OrderStore(Path.Combine(temp.Path, "queue"));
        var coordinator = new QueueCoordinator(new Intake(TimeSpan.Zero), store);
        var preview = await coordinator.PreviewAsync([source, source]);
        var grouped = QueueCoordinator.Group(preview);
        Assert.Equal(source, Assert.Single(grouped.SourcePaths));
        Assert.Empty(await store.ListAsync());

        await coordinator.SaveAsync([grouped]);
        await coordinator.SaveAsync([grouped]);
        Assert.Single(await store.ListAsync());

        await coordinator.AddAsync([source]);
        Assert.Equal(2, (await store.ListAsync()).Count);
    }

    [Fact]
    public async Task FolderPreviewCanSplitNestedOrdersWithoutDroppingRootFiles()
    {
        using var temp = new TempFolder();
        var folder = Directory.CreateDirectory(Path.Combine(temp.Path, "incoming")).FullName;
        var rootFile = Path.Combine(folder, "root.cdr");
        File.WriteAllText(rootFile, "root");
        var sub = Directory.CreateDirectory(Path.Combine(folder, "client", "layout")).FullName;
        var childFile = Path.Combine(sub, "leaf.cdr");
        File.WriteAllText(childFile, "child");

        var draft = Assert.Single(await new Intake(TimeSpan.Zero).InspectAsync([folder], default));
        var parts = QueueCoordinator.SplitFolders([draft]);

        Assert.Equal(2, parts.Length);
        Assert.Contains(parts, part => part.SourcePaths.SequenceEqual([rootFile]));
        Assert.Contains(parts, part => part.SourcePaths.SequenceEqual([childFile]));
    }

    [Fact]
    public async Task DeletingDraftDoesNotTouchLargeSourceOrKeepItsBytes()
    {
        using var temp = new TempFolder();
        var source = Path.Combine(temp.Path, "large.cdr");
        const long size = 128L * 1024 * 1024;
        using (var file = File.Create(source))
            file.SetLength(size);
        var root = Path.Combine(temp.Path, "queue");
        var coordinator = new QueueCoordinator(new Intake(TimeSpan.Zero), new OrderStore(root));

        var draft = Assert.Single(await coordinator.AddAsync([source]));
        var saved = Assert.Single(Directory.GetFiles(root));
        Assert.EndsWith(".json", saved);
        Assert.InRange(new FileInfo(saved).Length, 1, 4096);
        await coordinator.DeleteAsync(draft.OrderId);

        Assert.Empty(await coordinator.ListAsync());
        Assert.Equal(size, new FileInfo(source).Length);
    }

    [Fact]
    public async Task RestartMarksVanishedSourceUnavailableAndKeepsItsPath()
    {
        using var temp = new TempFolder();
        var source = Path.Combine(temp.Path, "vanishing.cdr");
        File.WriteAllText(source, "source");
        var root = Path.Combine(temp.Path, "queue");
        var intake = new Intake(TimeSpan.Zero);
        await new QueueCoordinator(intake, new OrderStore(root)).AddAsync([source]);
        File.Delete(source);

        var order = Assert.Single(await new QueueCoordinator(intake, new OrderStore(root)).ListAsync());
        Assert.Equal(DraftStatus.Unavailable, order.Status);
        Assert.Equal(source, Assert.Single(order.Paths));
    }

    [Fact]
    public async Task StableSourceMovesOutOfWaitingAfterRestart()
    {
        using var temp = new TempFolder();
        var source = Path.Combine(temp.Path, "stable.cdr");
        File.WriteAllText(source, "source");
        var root = Path.Combine(temp.Path, "queue");
        var store = new OrderStore(root);
        var intake = new Intake(TimeSpan.Zero);
        await new QueueCoordinator(intake, store).SaveAsync([
            new Draft("waiting", [source], DraftStatus.Waiting, ["Файл ещё изменяется."])
        ]);

        var order = Assert.Single(await new QueueCoordinator(intake, new OrderStore(root)).ListAsync());
        var saved = await store.LoadAsync(order.OrderId);

        Assert.Equal(DraftStatus.Ready, order.Status);
        Assert.Empty(order.Questions);
        Assert.Equal([source], order.Paths);
        Assert.Equal(DraftStatus.Ready, saved!.Status);
    }

    [Fact]
    public async Task ChangedFolderCompositionRequiresReviewWithoutChangingSelectedFiles()
    {
        using var temp = new TempFolder();
        var folder = Directory.CreateDirectory(Path.Combine(temp.Path, "incoming")).FullName;
        var selected = Path.Combine(folder, "selected.cdr");
        var excluded = Path.Combine(folder, "excluded.cdr");
        File.WriteAllText(selected, "source");
        File.WriteAllText(excluded, "excluded");
        var store = new OrderStore(Path.Combine(temp.Path, "queue"));
        var coordinator = new QueueCoordinator(new Intake(TimeSpan.Zero), store);
        var preview = Assert.Single(await coordinator.PreviewAsync([folder]));
        var other = Path.Combine(folder, "new.cdr");
        File.WriteAllText(other, "new");
        await coordinator.SaveAsync([preview with { SourcePaths = [selected], Status = DraftStatus.Waiting }]);

        var order = Assert.Single(await coordinator.ListAsync());

        Assert.Equal(DraftStatus.Waiting, order.Status);
        Assert.Equal([selected], order.Paths);
        Assert.Contains("Состав папки изменился", Assert.Single(order.Questions));
        File.Delete(other);
        order = Assert.Single(await coordinator.ListAsync());
        Assert.Equal(DraftStatus.Ready, order.Status);
        Assert.Equal([selected], order.Paths);
    }

    [Fact]
    public async Task CorruptDraftDoesNotHideHealthyOrderAndIsPreserved()
    {
        using var temp = new TempFolder();
        var store = new OrderStore(temp.Path);
        await store.SaveAsync(NewOrder("healthy", revision: 1));
        var malformed = Path.Combine(temp.Path, "malformed.json");
        File.WriteAllText(malformed, "{");

        var contents = await new QueueCoordinator(new Intake(TimeSpan.Zero), store).ReadQueueAsync();

        Assert.Equal("healthy", Assert.Single(contents.Orders).OrderId);
        Assert.Equal(["malformed.json"], contents.UnreadableDrafts);
        Assert.Equal("{", File.ReadAllText(malformed));
    }

    [Fact]
    public async Task ClearingVisibleOrdersKeepsSourceSnapshotsReportsAndUnreadableDrafts()
    {
        using var temp = new TempFolder();
        var source = Path.Combine(temp.Path, "test.cdr");
        var root = Path.Combine(temp.Path, "queue");
        var snapshots = Directory.CreateDirectory(Path.Combine(root, "analysis", "first")).FullName;
        var reports = Directory.CreateDirectory(Path.Combine(root, "reports", "first")).FullName;
        var snapshot = Path.Combine(snapshots, "snapshot.json");
        var report = Path.Combine(reports, "report.json");
        var unreadable = Path.Combine(root, "unreadable.json");
        foreach (var path in new[] { source, snapshot, report, unreadable }) File.WriteAllText(path, "Контрольные данные");

        var store = new OrderStore(root);
        await store.SaveAsync(NewOrder("first", 1) with { Paths = [source], ResultRefs = [snapshot] });
        await store.SaveAsync(NewOrder("second", 1) with { Paths = [source] });
        var queue = new QueueCoordinator(new Intake(TimeSpan.Zero), store);
        var visible = (await queue.ListAsync()).Select(order => order.OrderId).ToArray();

        await queue.DeleteAsync(visible);
        await queue.DeleteAsync(visible);

        Assert.Empty(await store.ListAsync());
        Assert.Equal(["unreadable.json"], (await store.ReadQueueAsync()).UnreadableDrafts);
        foreach (var path in new[] { source, snapshot, report, unreadable })
            Assert.Equal("Контрольные данные", File.ReadAllText(path));
    }

    [Fact]
    public async Task PriorityPersistsAndKeepsArrivalOrderWithinEachGroup()
    {
        using var temp = new TempFolder();
        var source = Path.Combine(temp.Path, "test.cdr");
        File.WriteAllText(source, "Контрольные данные");
        var start = DateTimeOffset.UtcNow;
        var store = new OrderStore(temp.Path);
        File.WriteAllText(Path.Combine(temp.Path, "old.json"), System.Text.Json.JsonSerializer.Serialize(new
        {
            schemaVersion = 1, orderId = "old", revision = 1, paths = new[] { source }, status = 0,
            questions = Array.Empty<string>(), resultRefs = Array.Empty<string>(), addedAt = start,
        }));
        await store.SaveAsync(NewOrder("second", 2) with { Paths = [source], AddedAt = start.AddSeconds(1) });
        await store.SaveAsync(NewOrder("third", 3) with { Paths = [source], AddedAt = start.AddSeconds(2) });

        var queue = new QueueCoordinator(new Intake(TimeSpan.Zero), store);
        await queue.SetPriorityAsync("third", true);
        await queue.SetPriorityAsync("second", true);
        var reopened = new QueueCoordinator(new Intake(TimeSpan.Zero), new OrderStore(temp.Path));
        var orders = await reopened.ListAsync();
        Assert.Equal(["second", "third", "old"], orders.Select(order => order.OrderId));
        Assert.Equal(2, orders[0].Revision);
        Assert.True(orders[0].IsPriority);
        Assert.False(orders[2].IsPriority);

        await reopened.SetPriorityAsync("second", false);
        Assert.Equal(["third", "old", "second"], (await store.ListAsync()).Select(order => order.OrderId));
        await queue.SetPriorityAsync("missing", true);
        Assert.Null(await store.LoadAsync("missing"));
    }

    [Fact]
    public void QueueFiltersUseCurrentDecisionAndPreferSourceOrAnalysisErrors()
    {
        var draft = NewOrder("order", 1);
        var analyzed = draft with
        {
            Analysis = new("request", CdrAnalysisState.Analyzed, 1, Files: [new("cdr-1.json", 1, 1, 0, "sha")]),
            ResultRefs = ["cdr-1.json"],
        };
        var decision = new OrderDecision(draft.OrderId, 1, "review", 1, [], [], []);
        var questions = analyzed with { Decision = decision };
        var ready = analyzed with { Decision = decision with { Questions = 0 } };
        Assert.True(Presentation.MatchesQueueFilter(draft, QueueFilter.All));
        Assert.False(Presentation.MatchesQueueFilter(analyzed, QueueFilter.ReadyForPricing));
        Assert.True(Presentation.MatchesQueueFilter(questions, QueueFilter.NeedsClarification));
        Assert.False(Presentation.MatchesQueueFilter(questions with { Revision = 2 }, QueueFilter.NeedsClarification));
        Assert.True(Presentation.MatchesQueueFilter(ready, QueueFilter.ReadyForPricing));
        Assert.False(Presentation.MatchesQueueFilter(ready, QueueFilter.NeedsClarification));
        foreach (var error in new[]
        {
            ready with { Status = DraftStatus.Unavailable },
            draft with { Status = DraftStatus.Unsupported },
            ready with { Analysis = new("request", CdrAnalysisState.Failed, 0) },
            ready with { Analysis = new("request", CdrAnalysisState.Blocked, 0) },
        })
        {
            Assert.True(Presentation.MatchesQueueFilter(error, QueueFilter.Errors));
            Assert.False(Presentation.MatchesQueueFilter(error, QueueFilter.ReadyForPricing));
        }
        Assert.False(Presentation.MatchesQueueFilter(draft with { Status = DraftStatus.Waiting }, QueueFilter.Errors));
    }

    private static QueueOrder NewOrder(string id, int revision) => new(
        1, id, revision, ["C:\\orders\\job.cdr"], DraftStatus.Ready, null, [], []);

    private sealed class TempFolder : IDisposable
    {
        public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "PrintHubTests", Guid.NewGuid().ToString("N"));

        public TempFolder() => Directory.CreateDirectory(Path);

        public void Dispose()
        {
            if (Directory.Exists(Path))
                Directory.Delete(Path, recursive: true);
        }
    }
}
