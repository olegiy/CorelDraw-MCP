using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using PrintHub;
using Xunit;

namespace PrintHub.Tests;

public sealed class IntakeTests
{
    [Fact]
    public async Task OneCdrCreatesOneDraftWithoutReadingTheFile()
    {
        using var temp = new TempFolder();
        var cdr = temp.Write("заказ.cdr", "not a Corel document");

        var drafts = await new Intake(TimeSpan.Zero).InspectAsync([cdr], CancellationToken.None);

        var draft = Assert.Single(drafts);
        Assert.Equal(DraftStatus.Ready, draft.Status);
        Assert.Equal([cdr], draft.SourcePaths);
        Assert.Null(draft.Sha256);
    }

    [Fact]
    public async Task FolderCreatesOneDraftWithNestedCdrsAndExcludesTemporaryExports()
    {
        using var temp = new TempFolder();
        var folder = Directory.CreateDirectory(Path.Combine(temp.Path, "Клиент"));
        var first = temp.Write("Клиент\\лист.cdr", "a");
        var second = temp.Write("Клиент\\вложение\\афиша.CDR", "b");
        temp.Write("Клиент\\~$черновик.cdr", "temporary");
        temp.Write("Клиент\\резерв.bak", "backup");
        temp.Write("Клиент\\выгрузка\\Расчёт.json", "old export");
        temp.Write("Клиент\\выгрузка\\копия.cdr", "old copy");

        var drafts = await new Intake(TimeSpan.Zero).InspectAsync([folder.FullName], CancellationToken.None);

        var draft = Assert.Single(drafts);
        Assert.Equal(
            new[] { first, second }.OrderBy(x => x, StringComparer.OrdinalIgnoreCase).ToArray(),
            draft.SourcePaths.OrderBy(x => x, StringComparer.OrdinalIgnoreCase).ToArray(),
            StringComparer.OrdinalIgnoreCase);
        Assert.Equal(DraftStatus.Ready, draft.Status);
    }

    [Fact]
    public async Task EachTopLevelInputRemainsItsOwnDraftEvenWhenContentMatches()
    {
        using var temp = new TempFolder();
        var first = temp.Write("one.cdr", "same");
        var second = temp.Write("two.cdr", "same");

        var drafts = await new Intake(TimeSpan.Zero).InspectAsync([first, second], CancellationToken.None);

        Assert.Equal(2, drafts.Length);
        Assert.NotEqual(drafts[0].OrderId, drafts[1].OrderId);
    }

    [Fact]
    public async Task UrlIsReportedAsUnsupportedWithoutNetworkAccess()
    {
        var drafts = await new Intake(TimeSpan.Zero).InspectAsync(["https://example.invalid/order.cdr"], CancellationToken.None);

        var draft = Assert.Single(drafts);
        Assert.Equal(DraftStatus.Unsupported, draft.Status);
        Assert.Contains("URL", draft.Issues[0], StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ShortcutUsesTheSameLocalCdrPathAsDirectInput()
    {
        using var temp = new TempFolder();
        var cdr = temp.Write("макет.cdr", "data");
        var link = temp.Shortcut("linked.lnk", cdr, absolute: true);

        var drafts = await new Intake(TimeSpan.Zero).InspectAsync([cdr, link], CancellationToken.None);

        Assert.All(drafts, draft =>
        {
            Assert.Equal(DraftStatus.Ready, draft.Status);
            Assert.Equal([cdr], draft.SourcePaths);
        });
        Assert.Equal(cdr, Assert.Single(QueueCoordinator.Group(drafts).SourcePaths));
    }

    [Fact]
    public async Task ShortcutToProgramIsUnsupportedInsteadOfExecuted()
    {
        using var temp = new TempFolder();
        temp.Write("viewer.exe", "not executable");
        var link = temp.Shortcut("program.lnk", "viewer.exe", "--open linked.cdr");

        var drafts = await new Intake(TimeSpan.Zero).InspectAsync([link], CancellationToken.None);

        var draft = Assert.Single(drafts);
        Assert.Equal(DraftStatus.Unsupported, draft.Status);
    }

    [Fact]
    public async Task GrowingFileStaysWaitingWhenStabilityCheckChanges()
    {
        using var temp = new TempFolder();
        var cdr = temp.Write("growing.cdr", "first");
        var inspection = new Intake(TimeSpan.FromMilliseconds(60)).InspectAsync([cdr], CancellationToken.None);
        await Task.Delay(10);
        await File.AppendAllTextAsync(cdr, "second");

        var draft = Assert.Single(await inspection);

        Assert.Equal(DraftStatus.Waiting, draft.Status);
    }

    [Fact]
    public async Task FolderReceivingNewFileIsNotMarkedReadyWithIncompleteMembership()
    {
        using var temp = new TempFolder();
        var first = temp.Write("incoming\\first.cdr", "first");
        var folder = Path.GetDirectoryName(first)!;
        var inspection = new Intake(TimeSpan.FromSeconds(1)).InspectAsync([folder], CancellationToken.None);
        await Task.Delay(200);
        var second = temp.Write("incoming\\second.cdr", "second");

        var draft = Assert.Single(await inspection);

        Assert.Equal(DraftStatus.Waiting, draft.Status);
        Assert.Equal([first, second], draft.SourcePaths);
    }

    [Fact]
    public async Task UnavailableNetworkPathIsKeptAsDraftInsteadOfBeingRead()
    {
        const string path = "\\\\print-server.invalid\\orders\\job.cdr";

        var drafts = await new Intake(TimeSpan.Zero).InspectAsync([path], CancellationToken.None);

        var draft = Assert.Single(drafts);
        Assert.Equal(DraftStatus.Unavailable, draft.Status);
        Assert.Equal([path], draft.SourcePaths);
    }

    [Fact]
    public async Task CancellationDoesNotCreateDrafts()
    {
        using var temp = new TempFolder();
        var cdr = temp.Write("cancelled.cdr", "data");
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();

        var drafts = await new Intake(TimeSpan.Zero).InspectAsync([cdr], cancellation.Token);

        Assert.Empty(drafts);
    }

    [Fact]
    public async Task ReparsePointCycleIsNotFollowed()
    {
        using var temp = new TempFolder();
        var root = Directory.CreateDirectory(Path.Combine(temp.Path, "cycle"));
        temp.Write("cycle\\leaf.cdr", "data");
        var link = Path.Combine(root.FullName, "back");
        var command = new ProcessStartInfo("cmd.exe", "/d /c mklink /J back .")
        {
            WorkingDirectory = root.FullName, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
        };
        using var process = Process.Start(command)!;
        await process.WaitForExitAsync();
        Assert.Equal(0, process.ExitCode);
        try
        {
            var drafts = await new Intake(TimeSpan.Zero).InspectAsync([root.FullName], CancellationToken.None);
            Assert.Single(drafts);
            Assert.Single(drafts[0].SourcePaths);
        }
        finally { Directory.Delete(link); }
    }

    private sealed class TempFolder : IDisposable
    {
        public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "PrintHubTests", Guid.NewGuid().ToString("N"));

        public TempFolder() => Directory.CreateDirectory(Path);

        public string Write(string relativePath, string content)
        {
            var path = System.IO.Path.Combine(Path, relativePath);
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
            File.WriteAllText(path, content);
            return path;
        }

        public string Shortcut(string name, string target, string arguments = "", bool absolute = false)
        {
            var path = System.IO.Path.Combine(Path, name);
            using var writer = new BinaryWriter(File.Create(path));
            writer.Write(76u);
            writer.Write(new Guid("00021401-0000-0000-c000-000000000046").ToByteArray());
            writer.Write((absolute ? 0x82u : 0x88u) | (arguments.Length == 0 ? 0u : 0x20u));
            writer.Write(new byte[52]);
            if (absolute)
            {
                var ansi = Encoding.ASCII.GetBytes(target + "\0");
                var unicode = Encoding.Unicode.GetBytes(target + "\0");
                writer.Write(36 + 17 + ansi.Length + 1 + unicode.Length + 2);
                writer.Write(36);
                writer.Write(1);
                writer.Write(36);
                writer.Write(53);
                writer.Write(0);
                writer.Write(53 + ansi.Length);
                writer.Write(54 + ansi.Length);
                writer.Write(54 + ansi.Length + unicode.Length);
                writer.Write(17);
                writer.Write(3);
                writer.Write(0);
                writer.Write(16);
                writer.Write((byte)0);
                writer.Write(ansi);
                writer.Write((byte)0);
                writer.Write(unicode);
                writer.Write((ushort)0);
            }
            else
            {
                writer.Write((ushort)target.Length);
                writer.Write(Encoding.Unicode.GetBytes(target));
            }
            if (arguments.Length > 0)
            {
                writer.Write((ushort)arguments.Length);
                writer.Write(Encoding.Unicode.GetBytes(arguments));
            }
            writer.Write(0u);
            return path;
        }

        public void Dispose()
        {
            if (Directory.Exists(Path))
                Directory.Delete(Path, recursive: true);
        }
    }
}
