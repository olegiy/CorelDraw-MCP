using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using CorelMcp.Worker.Interop;
using CorelMcp.Worker.Operations;
using VGCore;

namespace CorelMcp.Worker;

internal static class PrintHubAnalysis
{
    private const int MaxFiles = 100;
    private const int MaxObjects = 50_000;
    private const long MaxFileBytes = 256L * 1024 * 1024;
    internal sealed record Request(string RequestId, string OrderId, int Revision, string[] Paths, AnalysisProcess Panel);
    internal sealed record FileResult(string Name, int Pages, int Objects, int Warnings, string SourceSha256);

    internal static int Run(string directory)
    {
        Request? request = null;
        bool opened = false;
        void Emit(string @event, object data)
        {
            if (request is null) return;
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                version = 1, request.RequestId, request.OrderId, request.Revision, kind = "analyze", @event, data
            }, PrintHubInputGuard.Json));
        }

        try
        {
            if (!Path.IsPathFullyQualified(directory)) return 2;
            request = JsonSerializer.Deserialize<Request>(File.ReadAllText(Path.Combine(directory, "vgcore-request.json")), PrintHubInputGuard.Json);
            if (request is null || !Guid.TryParseExact(request.RequestId, "N", out _) ||
                request.OrderId is not { Length: > 0 and <= 64 } ||
                !request.OrderId.All(c => char.IsAsciiLetterOrDigit(c) || c == '-') ||
                request.Revision < 1 || request.Paths is not { Length: > 0 and <= MaxFiles }) return 2;
            using var panel = request.Panel.Open("PrintHub");
            string snapshots = Path.Combine(directory, "snapshots");
            WorkerArtifacts.EnsureDirectory(directory);
            Directory.CreateDirectory(snapshots);
            List<FileResult> results = [];
            for (int i = 0; i < request.Paths.Length; i++)
            {
                string path = request.Paths[i];
                string input = Path.Combine(directory, $"vgcore-input-{i + 1}.cdr");
                Emit("progress", new { phase = "reading", completed = i });
                bool owned = false;
                try
                {
                    if (panel.HasExited || File.Exists(Path.Combine(directory, PrintHubInputGuard.Detached))) throw Interrupted();
                    string hash;
                    long bytes;
                    using (var source = OpenSource(path))
                    {
                        bytes = source.Length;
                        using var target = new FileStream(input, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
                        owned = true;
                        source.CopyTo(target);
                        if (target.Length != bytes) throw new InvalidDataException("Размер CDR изменился.");
                        target.Position = 0;
                        hash = Convert.ToHexStringLower(SHA256.HashData(target));
                    }

                    // A distinct lease directory prevents an earlier guardian from releasing a later file's lock.
                    string leaseDirectory = Path.Combine(directory, $"vgcore-{i + 1}");
                    Directory.CreateDirectory(leaseDirectory);
                    var snapshot = ReadSnapshot(input, path, hash, bytes, request.Panel, leaseDirectory, () => opened = true);
                    string name = $"cdr-{i + 1}.json";
                    SaveSnapshot(snapshots, name, snapshot);
                    results.Add(new(name, snapshot.Pages.Length, snapshot.Items.Count, snapshot.Warnings.Length, hash));
                    Emit("progress", new { phase = "saved", completed = i + 1 });
                    opened = false;
                }
                finally { if (owned) File.Delete(input); }
            }
            Emit("result", new { files = results });
            return 0;
        }
        catch (Exception error)
        {
            string code = opened ? "OUTCOME_UNCERTAIN" : error switch
            {
                ComMutexException mutex => mutex.Code,
                OperationFailure failure => failure.Code,
                _ => "VGCORE_START_FAILED"
            };
            string message = error is ComMutexException or OperationFailure ? error.Message :
                opened ? "VGCore прервал чтение. Проверьте состояние CorelDRAW и сохранённое задание." :
                "Не удалось подготовить чтение через VGCore. Проверьте установку CorelDRAW 27, доступ к файлу и диагностику.";
            Console.Error.WriteLine($"{code}: {error.GetType().Name}; HRESULT 0x{error.HResult:X8}");
            Emit("error", new { code, message });
            return request is null ? 2 : 0;
        }
    }

    private static FileStream OpenSource(string path)
    {
        if (!Path.IsPathFullyQualified(path) || Path.GetPathRoot(path) is not { Length: 3 } root ||
            new DriveInfo(root).DriveType == DriveType.Network || path.IndexOf(':', 2) >= 0 ||
            !Path.GetExtension(path).Equals(".cdr", StringComparison.OrdinalIgnoreCase))
            throw new OperationFailure("SOURCE_UNAVAILABLE", "Для VGCore нужен локальный файл CDR.");
        WorkerArtifacts.EnsureDirectory(Path.GetDirectoryName(path)!);
        if (File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint))
            throw new OperationFailure("SOURCE_UNAVAILABLE", "VGCore не открывает ссылки файловой системы.");
        var source = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (source.Length is > 0 and <= MaxFileBytes) return source;
        source.Dispose();
        throw new OperationFailure("CDR_SIZE", "Нужен непустой CDR размером до 256 МиБ.");
    }

    private static Snapshot ReadSnapshot(string input, string original, string hash, long bytes,
        AnalysisProcess panel, string directory, Action opening)
    {
        using var mutex = ComOperationMutex.Acquire();
        using var connection = new CorelConnection();
        connection.Connect("CorelDRAW.Application.27");
        var app = connection.GetApplication();
        using var scope = new ComScope();
        var originalDocuments = Documents(app, scope);
        var originalView = View(app, scope);
        nint frame = PrintHubInputGuard.GetAncestor(scope.Track(app.AppWindow).Handle, 2);
        using var editor = Process.GetProcessById(PrintHubInputGuard.Owner(frame));
        if (!editor.ProcessName.Equals("CorelDRW", StringComparison.OrdinalIgnoreCase) || frame == 0)
            throw new OperationFailure("VGCORE_WINDOW", "Не удалось определить окно CorelDRAW для блокировки.");
        foreach (var document in originalDocuments.Values)
        {
            var windows = scope.Track(document.Windows);
            for (int i = 1; i <= windows.Count; i++)
                if (PrintHubInputGuard.GetAncestor(scope.Track(windows[i]).Handle, 2) != frame)
                    throw new OperationFailure("VGCORE_WINDOW", "У CorelDRAW несколько отдельных окон. Закройте лишние окна перед анализом.");
        }

        using var self = Process.GetCurrentProcess();
        var editorIdentity = AnalysisProcess.From(editor);
        PrintHubInputGuard.Save(directory, PrintHubInputGuard.Lease,
            new PrintHubInputGuard.Request(panel, AnalysisProcess.From(self), editorIdentity, frame.ToInt64()));
        var launch = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardError = true, RedirectStandardOutput = true };
        launch.ArgumentList.Add("--print-hub-vgcore-guard");
        launch.ArgumentList.Add(directory);
        using var guard = Process.Start(launch) ?? throw new InvalidOperationException("Не запущен наблюдатель ввода.");
        var guardRetired = guard.WaitForExitAsync();
        var backup = Task.Run(async () =>
        {
            try
            {
                await guardRetired.ConfigureAwait(false);
                PrintHubInputGuard.RecoverAfterExit(directory, frame, editorIdentity);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or
                InvalidOperationException or ArgumentException or System.ComponentModel.Win32Exception)
            {
                Console.Error.WriteLine("Восстановление ввода VGCore: " + error.GetType().Name);
            }
        });
        Document? owned = null;
        try
        {
            bool ready = SpinWait.SpinUntil(() => guard.HasExited ||
                PrintHubInputGuard.Read(directory)?.Phase is "locked" or "refused", 6000);
            if (!ready || guard.HasExited || PrintHubInputGuard.Read(directory)?.Phase != "locked" ||
                PrintHubInputGuard.IsWindowEnabled(frame))
                throw new OperationFailure("VGCORE_LOCK", "Не удалось безопасно заблокировать ввод CorelDRAW. Проверьте открытые окна и диалоги.");
            void Check()
            {
                if (guard.HasExited || File.Exists(Path.Combine(directory, PrintHubInputGuard.Release)) ||
                    PrintHubInputGuard.Read(directory) is not { Phase: "locked" or "dialog", Reason: "" })
                    throw Interrupted();
            }
            Check();
            opening();
            var candidate = scope.Track(app.OpenDocumentAsCopy(input, scope.Track(app.CreateStructOpenOptions())));
            if (originalDocuments.ContainsKey(ComScope.Identity(candidate)))
                throw Interrupted();
            owned = candidate;
            Check();
            if (PrintHubInputGuard.GetAncestor(scope.Track(owned.ActiveWindow).Handle, 2) != frame)
                throw Interrupted();
            var snapshot = Capture(app, owned, scope, original, hash, bytes, Check);
            Check();
            return snapshot;
        }
        finally
        {
            try
            {
                if (owned is not null)
                {
                    owned.Dirty = false;
                    owned.Close();
                    if (!Documents(app, scope).Keys.ToHashSet().SetEquals(originalDocuments.Keys) ||
                        !originalView.Equals(View(app, scope)))
                        throw Interrupted();
                }
            }
            finally
            {
                File.WriteAllText(Path.Combine(directory, PrintHubInputGuard.Release), "");
                if (!backup.Wait(6000))
                    throw Interrupted();
                var state = PrintHubInputGuard.Read(directory);
                if (owned is not null && (guard.ExitCode != 0 ||
                    state is not { Phase: "released", InputEnabled: true, Reason: "finished" }))
                    throw Interrupted();
            }
        }
    }

    private static void SaveSnapshot(string directory, string name, Snapshot snapshot)
    {
        var path = Path.Combine(directory, name);
        var temporary = path + ".tmp";
        using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        using (var output = new LimitedWriteStream(file, 64L * 1024 * 1024))
            JsonSerializer.Serialize(output, snapshot, PrintHubInputGuard.Json);
        File.Move(temporary, path);
    }

    private static OperationFailure Interrupted() =>
        new("OUTCOME_UNCERTAIN", "Чтение через VGCore прервалось или состояние CorelDRAW изменилось. Проверьте редактор и задание перед продолжением.");

    private static Dictionary<long, Document> Documents(VGCore.Application app, ComScope scope)
    {
        var docs = scope.Track(app.Documents);
        var result = new Dictionary<long, Document>();
        for (int i = 1; i <= docs.Count; i++)
        {
            var document = scope.Track(docs[i]);
            result.Add(ComScope.Identity(document), document);
        }
        return result;
    }

    private sealed record EditorView(long Id, int Page, string Selection, bool Dirty);
    private static EditorView View(VGCore.Application app, ComScope scope)
    {
        if (scope.Track(app.Documents).Count == 0) return new(0, 0, "", false);
        var document = scope.Track(app.ActiveDocument);
        var selection = scope.Track(document.SelectionRange);
        var ids = Enumerable.Range(1, selection.Count).Select(i => scope.Track(selection[i]).StaticID).Order();
        return new(ComScope.Identity(document), scope.Track(document.ActivePage).Index, string.Join(",", ids), document.Dirty);
    }

    private sealed record Snapshot(string Path, string Source_sha256, long Source_bytes, int Total_pages,
        PageInfo[] Pages, List<Item> Items, string[] Warnings, string Backend = "vgcore")
    {
        public object[] Version_candidates => [];
        public object[] Analysis_jobs => [];
    }
    private sealed record PageInfo(int Page_index, string Name, bool Name_truncated, double Width_mm, double Height_mm);
    private sealed record Bounds(double X0, double Y0, double X1, double Y1);
    private sealed record Item(string Ref, string? Parent, int? Page_index, string Layer, string Type, string Name,
        bool Visible, bool Printable, Bounds? Bounds_mm, string? Text, bool Text_truncated, object? Stroke, object Fill, bool Closed);

    private static Snapshot Capture(VGCore.Application app, Document document, ComScope scope,
        string path, string hash, long bytes, Action check)
    {
        var pages = scope.Track(document.Pages);
        if (pages.Count is < 1 or > 1000)
            throw new InvalidOperationException("Недопустимое число страниц CDR.");
        var factor = app.ConvertUnits(1, document.Unit, cdrUnit.cdrMillimeter);
        if (!double.IsFinite(factor) || factor <= 0) throw new InvalidDataException("Неизвестны единицы CDR.");
        List<Item> items = [];
        var warnings = new HashSet<string>();
        PageInfo[] result = new PageInfo[pages.Count];
        var master = scope.Track(document.MasterPage);
        var masterLayers = new HashSet<long>();
        ReadLayers(master, null);
        for (int i = 1; i <= result.Length; i++)
        {
            check();
            var page = scope.Track(pages[i]);
            var name = Bounded(page.Name, 256);
            result[i - 1] = new(i, name.Value, name.Truncated, page.SizeWidth * factor, page.SizeHeight * factor);
            ReadLayers(page, i);
        }
        return new(path, hash, bytes, result.Length, result, items, [.. warnings]);

        void ReadLayers(Page page, int? pageIndex)
        {
            var layers = scope.Track(page.Layers);
            for (int i = 1; i <= layers.Count; i++)
            {
                var layer = scope.Track(layers[i]);
                long id = ComScope.Identity(layer);
                if (layer.IsGuidesLayer || masterLayers.Contains(id)) continue;
                if (pageIndex is null) masterLayers.Add(id);
                Visit(scope.Track(layer.Shapes), null, 0, pageIndex, Bounded(layer.Name, 256).Value,
                    layer.Visible, layer.Printable, page.LeftX, page.BottomY);
            }
        }

        void Visit(VGCore.Shapes shapes, string? parent, int depth, int? page, string layer, bool visible, bool printable,
            double left, double bottom)
        {
            for (int i = 1; i <= shapes.Count; i++)
            {
                if ((items.Count & 31) == 0) check();
                if (items.Count >= MaxObjects || depth > 64) throw new InvalidDataException("Достигнут предел структуры CDR.");
                var shape = scope.Track(shapes[i]);
                var clip = shape.PowerClip;
                if (clip is not null) scope.Track(clip);
                var shapeType = shape.Type;
                string type = clip is not null ? "clipframe" : shapeType switch
                {
                    cdrShapeType.cdrGroupShape => "group",
                    cdrShapeType.cdrTextShape => "text",
                    cdrShapeType.cdrRectangleShape => "rect",
                    cdrShapeType.cdrEllipseShape => "ellipse",
                    cdrShapeType.cdrPolygonShape => "polygon",
                    cdrShapeType.cdrCurveShape => "curve",
                    cdrShapeType.cdrBitmapShape => "bitmap",
                    _ => "other",
                };
                string reference = $"vg:{items.Count + 1}";
                shape.GetBoundingBox(out var x, out var y, out var width, out var height, false);
                bool measurable = new[] { x, y, width, height }.All(double.IsFinite) && width > 0 && height > 0;
                var bounds = measurable ? new Bounds((x - left) * factor, (y - bottom) * factor,
                    (x - left + width) * factor, (y - bottom + height) * factor) : null;
                bool shown = visible && shape.Visible;
                if (shown && printable && bounds is null)
                    warnings.Add("Проверьте габариты перед расчётом. VGCore не подтвердил габариты отдельных объектов.");
                var text = type == "text" ? Bounded(scope.Track(scope.Track(shape.Text).Story).WideText, 4096) : ("", false);
                object? stroke = null;
                var outline = scope.Track(shape.Outline);
                if (outline.Type != cdrOutlineType.cdrNoOutline)
                {
                    var color = scope.Track(outline.Color);
                    stroke = new { color = new { model = color.IsSpot ? "spot" : "other", name = color.IsSpot ? color.SpotColorName : "" } };
                }
                var fill = new { fill = scope.Track(shape.Fill).Type == cdrFillType.cdrNoFill ? "none" : "present" };
                bool closed = shapeType == cdrShapeType.cdrCurveShape && scope.Track(shape.Curve).Closed;
                items.Add(new(reference, parent, page, layer, type, Bounded(shape.Name, 256).Value, shown, printable, bounds,
                    type == "text" ? text.Item1 : null, text.Item2, stroke, fill, closed));
                if (shapeType == cdrShapeType.cdrGroupShape)
                    Visit(scope.Track(shape.Shapes), reference, depth + 1, page, layer, shown, printable, left, bottom);
                if (clip is not null)
                    Visit(scope.Track(clip.Shapes), reference, depth + 1, page, layer, shown, printable, left, bottom);
            }
        }
    }

    private static (string Value, bool Truncated) Bounded(string? value, int max)
    {
        if (value is null || value.Length <= max) return (value ?? "", false);
        return (value[..(char.IsHighSurrogate(value[max - 1]) ? max - 1 : max)], true);
    }
}
