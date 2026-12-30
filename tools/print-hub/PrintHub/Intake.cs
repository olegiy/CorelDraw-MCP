using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace PrintHub;

public enum DraftStatus { Ready, Waiting, Unavailable, Unsupported }

public sealed record FolderSnapshot(string Root, IReadOnlyList<string> Files);

public sealed record Draft(string OrderId, IReadOnlyList<string> SourcePaths, DraftStatus Status,
    IReadOnlyList<string> Issues, string? Sha256 = null, string? FolderRoot = null,
    IReadOnlyList<FolderSnapshot>? Folders = null);

public sealed class Intake(TimeSpan? stabilityWindow = null)
{
    private static readonly StringComparer PathComparer = StringComparer.OrdinalIgnoreCase;
    internal const string SourceUnavailable = "Исходный файл недоступен.";
    internal const string SourceChanging = "Файлы ещё изменяются. Проверка повторится.";
    internal const string FolderChanged = "Состав папки изменился. Добавьте папку снова и проверьте список файлов.";

    public async Task<Draft[]> InspectAsync(string[] paths, CancellationToken token)
    {
        try
        {
            return await Task.WhenAll(paths.Select(path => Task.Run(() => InspectOneAsync(path, token), token)))
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return []; }
    }

    private async Task<Draft> InspectOneAsync(string input, CancellationToken token)
    {
        var path = input;
        Draft Report(DraftStatus status, string issue) => NewDraft([path], status, issue);
        try
        {
            if (IsUrl(path))
                return Report(DraftStatus.Unsupported, "URL пока не поддерживается.");
            path = path.Replace('/', '\\');
            if (!Path.IsPathFullyQualified(path) || IsDevice(path))
                return Report(DraftStatus.Unsupported, "Нужен абсолютный путь к файлу или папке.");
            if (IsRemote(path))
                return Report(DraftStatus.Unavailable, "Сетевой источник сохранён без обращения к сети.");

            path = Path.GetFullPath(path);
            if (HasReparsePoint(path))
                return Report(DraftStatus.Unsupported, "Ссылки файловой системы не обходятся.");
            if (Path.GetExtension(path).Equals(".lnk", StringComparison.OrdinalIgnoreCase))
            {
                var target = ReadShortcut(path);
                if (target is null || IsDevice(target) || IsUrl(target) || !Path.IsPathFullyQualified(target))
                    return Report(DraftStatus.Unsupported, "Цель ярлыка не поддерживается или содержит аргументы.");
                path = target.Replace('/', '\\');
                if (IsDevice(path))
                    return Report(DraftStatus.Unsupported, "Цель ярлыка не является обычным путём.");
                if (IsRemote(path))
                    return Report(DraftStatus.Unavailable, "Сетевая цель ярлыка сохранена без обращения к сети.");
                path = Path.GetFullPath(path);
                if (HasReparsePoint(path) || Path.GetPathRoot(path) == path)
                    return Report(DraftStatus.Unsupported, "Ярлык на корень диска или ссылку файловой системы не обходится.");
            }

            string[] files;
            string? folder = null;
            if (Directory.Exists(path))
            {
                if (Path.GetPathRoot(path) == path)
                    return Report(DraftStatus.Unsupported, "Корень диска не сканируется.");
                files = FindCdrs(path, token);
                folder = path;
                if (files.Length == 0)
                    return Report(DraftStatus.Unavailable, "В папке нет доступных CDR.");
            }
            else if (!IsCdr(path))
                return Report(DraftStatus.Unsupported, "Поддерживаются только исходные CDR и папки.");
            else if (!File.Exists(path))
                return Report(DraftStatus.Unavailable, "Источник недоступен.");
            else
                files = [path];

            var before = ReadStamps(files, token);
            await Task.Delay(stabilityWindow ?? TimeSpan.FromSeconds(2), token).ConfigureAwait(false);
            var current = folder is null ? files : FindCdrs(folder, token);
            if (current.Length == 0)
                return Report(DraftStatus.Unavailable, "В папке больше нет доступных CDR.");
            var after = ReadStamps(current, token);
            var draft = files.SequenceEqual(current, PathComparer) && before.SequenceEqual(after)
                ? NewDraft(current, DraftStatus.Ready)
                : NewDraft(current, DraftStatus.Waiting, SourceChanging);
            return draft with { FolderRoot = folder, Folders = folder is null ? null : [new(folder, current)] };
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return Report(DraftStatus.Unavailable, "Источник недоступен или не удалось прочитать его метаданные.");
        }
    }

    internal async Task<(DraftStatus Status, string? Issue)> RecheckWaitingAsync(QueueOrder order,
        CancellationToken token)
    {
        try
        {
            if (order.Paths.Any(IsMissingLocalSource))
                return (DraftStatus.Unavailable, SourceUnavailable);
            if (!HasSameFolderContents(order.Folders, token))
                return (DraftStatus.Waiting, FolderChanged);

            var before = ReadStamps(order.Paths, token);
            await Task.Delay(stabilityWindow ?? TimeSpan.FromSeconds(2), token).ConfigureAwait(false);

            if (!HasSameFolderContents(order.Folders, token))
                return (DraftStatus.Waiting, FolderChanged);
            return before.SequenceEqual(ReadStamps(order.Paths, token))
                ? (DraftStatus.Ready, null)
                : (DraftStatus.Waiting, SourceChanging);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return (DraftStatus.Unavailable, SourceUnavailable);
        }
    }

    private static bool HasSameFolderContents(IReadOnlyList<FolderSnapshot>? folders, CancellationToken token)
    {
        foreach (var folder in folders ?? [])
        {
            var root = folder.Root.Replace('/', '\\');
            if (IsDevice(root) || IsUrl(root) || !Path.IsPathFullyQualified(root) || IsRemote(root) ||
                !IsOrderFolder(root))
                throw new IOException(SourceUnavailable);
            if (!folder.Files.SequenceEqual(FindCdrs(root, token), PathComparer))
                return false;
        }
        return true;
    }

    private static bool IsOrderFolder(string path)
    {
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        return Path.GetPathRoot(full) != full && !HasReparsePoint(full) && Directory.Exists(full);
    }

    private static string[] FindCdrs(string root, CancellationToken token)
    {
        var result = new List<string>();
        var dirs = new Stack<string>([root]);
        while (dirs.TryPop(out var directory))
        {
            token.ThrowIfCancellationRequested();
            if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
                throw new IOException(SourceUnavailable);
            if (File.Exists(Path.Combine(directory, "Расчёт.json")) ||
                File.Exists(Path.Combine(directory, "Сводный расчёт.xlsx")))
                continue;

            foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
            {
                token.ThrowIfCancellationRequested();
                var attributes = File.GetAttributes(entry);
                if ((attributes & FileAttributes.ReparsePoint) != 0)
                    continue;
                if ((attributes & FileAttributes.Directory) != 0)
                    dirs.Push(entry);
                else if (IsCdr(entry))
                    result.Add(entry);
            }
        }
        return result.Order(StringComparer.OrdinalIgnoreCase).ToArray();
    }

    internal static bool IsRemote(string path) => path.StartsWith("\\\\", StringComparison.Ordinal) ||
        path.StartsWith("//", StringComparison.Ordinal) ||
        (Path.GetPathRoot(path) is { Length: 3 } root && new DriveInfo(root).DriveType == DriveType.Network);

    internal static bool IsUrl(string path) => path.Contains("://", StringComparison.Ordinal) ||
        Path.GetExtension(path).Equals(".url", StringComparison.OrdinalIgnoreCase);

    internal static bool IsMissingLocalSource(string path)
    {
        path = path.Replace('/', '\\');
        try
        {
            return IsDevice(path) || IsUrl(path) || !Path.IsPathFullyQualified(path) || IsRemote(path) ||
                HasReparsePoint(path) || !File.Exists(path);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException) { return true; }
    }

    private static bool IsDevice(string path) => path.StartsWith("\\\\?\\", StringComparison.Ordinal) ||
        path.StartsWith("\\\\.\\", StringComparison.Ordinal) || path.IndexOf(':', Math.Min(path.Length, 2)) >= 0;

    internal static bool HasReparsePoint(string path)
    {
        var parents = new Stack<string>();
        for (string? current = path; current is not null; current = Path.GetDirectoryName(current))
            parents.Push(current);
        foreach (var current in parents)
        {
            try
            {
                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                    return true;
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }
        return false;
    }

    private static bool IsCdr(string path)
    {
        var name = Path.GetFileNameWithoutExtension(path);
        return Path.GetExtension(path).Equals(".cdr", StringComparison.OrdinalIgnoreCase) &&
            !name.StartsWith('~') && !name.StartsWith("Backup_of_", StringComparison.OrdinalIgnoreCase) &&
            !name.EndsWith(".bak", StringComparison.OrdinalIgnoreCase);
    }

    private static (long Length, DateTime LastWrite)[] ReadStamps(IEnumerable<string> paths, CancellationToken token) =>
        paths.Select(path =>
        {
            token.ThrowIfCancellationRequested();
            if (HasReparsePoint(path))
                throw new IOException(SourceUnavailable);
            return FileStamp(path);
        }).ToArray();

    private static (long Length, DateTime LastWrite) FileStamp(string path)
    {
        var info = new FileInfo(path);
        return (info.Length, info.LastWriteTimeUtc);
    }

    private static Draft NewDraft(IReadOnlyList<string> paths, DraftStatus status, string? issue = null) =>
        new(Guid.NewGuid().ToString("N"), paths, status, issue is null ? [] : [issue]);

    private static string? ReadShortcut(string path)
    {
        // Read only bounded Shell Link data. Never ask the shell to resolve or run a target.
        using var stream = File.OpenRead(path);
        using var reader = new BinaryReader(stream);
        if (stream.Length is < 76 or > 1024 * 1024 || reader.ReadUInt32() != 76 ||
            new Guid(reader.ReadBytes(16)) != new Guid("00021401-0000-0000-c000-000000000046"))
            return null;

        var flags = reader.ReadUInt32();
        if ((flags & 0x20) != 0) // HasArguments
            return null;
        stream.Position = 76;
        if ((flags & 1) != 0)
        {
            var length = reader.ReadUInt16();
            stream.Position += length;
        }

        string? target = null;
        if ((flags & 2) != 0)
        {
            var length = reader.ReadInt32();
            if (length < 28 || length - 4 > stream.Length - stream.Position)
                return null;
            stream.Position -= 4;
            var info = reader.ReadBytes(length);
            int Offset(int index) => BitConverter.ToInt32(info, index);
            var header = Offset(4);
            if (header < 28 || header > length)
                return null;
            string? Text(int offset, bool unicode, int minimum) => ReadNullTerminated(info, offset, unicode, minimum);
            bool extended = header >= 36;
            if ((Offset(8) & 1) != 0)
                target = extended && Offset(28) != 0 ? Text(Offset(28), true, header) : Text(Offset(16), false, header);
            else if ((Offset(8) & 2) != 0)
            {
                var network = Offset(20);
                if (network < header || network > length - 20)
                    return null;
                var name = Offset(network + 8);
                bool unicode = name > 20;
                if (unicode && network > length - 28)
                    return null;
                var offset = unicode ? Offset(network + 20) : name;
                if (offset <= 0 || offset >= length - network)
                    return null;
                var prefix = Text(network + offset, unicode, network + 20);
                var suffix = extended && Offset(32) != 0 ? Text(Offset(32), true, header) : Text(Offset(24), false, header);
                if (prefix?.StartsWith("\\\\", StringComparison.Ordinal) == true && suffix is not null && !Path.IsPathRooted(suffix))
                    target = Path.Combine(prefix, suffix);
            }
        }

        if (!string.IsNullOrEmpty(target) || (flags & 8) == 0)
            return target;
        var encoding = (flags & 0x80) != 0 ? Encoding.Unicode : Encoding.ASCII;
        string ReadString() => encoding.GetString(reader.ReadBytes(reader.ReadUInt16() * (encoding == Encoding.Unicode ? 2 : 1)));
        if ((flags & 4) != 0)
            _ = ReadString(); // NAME_STRING
        var relative = ReadString();
        return string.IsNullOrWhiteSpace(relative) || Path.IsPathRooted(relative)
            ? null : Path.GetFullPath(relative, Path.GetDirectoryName(path)!);
    }

    private static string? ReadNullTerminated(byte[] data, int offset, bool unicode, int minimum)
    {
        if (offset < minimum || offset >= data.Length)
            return null;
        if (unicode)
        {
            for (int end = offset; end < data.Length - 1; end += 2)
                if (data[end] == 0 && data[end + 1] == 0)
                    return Encoding.Unicode.GetString(data, offset, end - offset);
            return null;
        }
        var stop = Array.IndexOf(data, (byte)0, offset);
        return stop < 0 || data.AsSpan(offset, stop - offset).ContainsAnyExceptInRange((byte)0, (byte)127)
            ? null : Encoding.ASCII.GetString(data, offset, stop - offset);
    }
}
