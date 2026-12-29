using CorelMcp.Worker.Interop;

namespace CorelMcp.Worker.Operations;

internal static class Documents
{
    public static object Status(OperationContext context)
    {
        if(context.Session.ExecutionMode==Hybrid.ExecutionMode.Hybrid)
        {
            context.Stage("native_readiness");context.Session.Native.EnsureReady(context);
        }
        var app = context.App;
        var entries = context.Registry.Sync(app, context.Scope);
        string? active = null;
        if (entries.Count > 0)
        {
            var current = ComScope.Identity(context.Track(app.ActiveDocument));
            active = entries.Single(entry => ComScope.Identity(entry.Document) == current).Id;
        }
        return Dto.Of(("version", app.Version), ("session_id", context.Session.SessionId), ("active_document_id", active),
            ("documents", entries.Select(entry => context.Registry.Info(entry, context.Scope)).ToArray()),
            ("application_state", Dto.Of(("optimization", app.Optimization), ("events_enabled", app.EventsEnabled))),
            ("executor", Dto.Of(("state", context.Session.NativeOutcomeUnknown?"blocked_unknown":"ready"), ("backend", "csharp"),
                ("execution_mode",context.Session.ExecutionMode.ToString().ToLowerInvariant()),("native_module",context.Session.NativeIdentity?.Version), ("pid", Environment.ProcessId),
                ("apartment", Thread.CurrentThread.GetApartmentState().ToString()), ("runtime", System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription), ("protocol_version", 1))),
            ("capabilities", Dto.Of(("typed_operations", true), ("arbitrary_code", false))));
    }
    public static object Create(OperationContext context, CreateDocumentArguments args)
    {
        context.Stage("creating_document"); context.Mutating();
        var doc = context.Track(context.App.CreateDocument());
        var entry = context.Registry.Register(context.App, context.Scope, doc);
        doc.Unit = VGCore.cdrUnit.cdrMillimeter;
        context.Track(doc.ActivePage).SetSize(args.WidthMm, args.HeightMm);
        return context.Registry.Info(entry, context.Scope);
    }
    public static object Open(OperationContext context, OpenDocumentArguments args)
    {
        context.Stage("opening_document");
        var path = Path.GetFullPath(args.Path);
        if (!File.Exists(path) || !string.Equals(Path.GetExtension(path), ".cdr", StringComparison.OrdinalIgnoreCase))
            throw new OperationFailure("CDR_NOT_FOUND", "Нужен существующий файл .cdr.");
        var target = args.CopyTo is null ? path : Path.GetFullPath(args.CopyTo);
        var entry = context.Registry.Sync(context.App, context.Scope).FirstOrDefault(item => string.Equals(item.Document.FullFileName, target, StringComparison.OrdinalIgnoreCase));
        if (args.CopyTo is not null)
        {
            if (entry is not null) throw new OperationFailure("DOCUMENT_ALREADY_OPEN", "Путь копии уже открыт в CorelDRAW.");
            context.Stage("verifying_cdr_copy");
            CreateVerifiedCopy(path, target, args.SourceSha256!, context.Mutating);
            context.RecordMutation([], []);
            context.Artifacts.Add(target);
            context.Stage("opening_document");
        }
        context.Mutating();
        if (entry is not null) entry.Document.Activate();
        else entry = context.Registry.Register(context.App, context.Scope, context.Track(context.App.OpenDocument(target)));
        if (args.CopyTo is not null && !string.Equals(entry.Document.FullFileName, target, StringComparison.OrdinalIgnoreCase))
            throw new OperationFailure("COPY_BINDING_UNKNOWN", "CorelDRAW не подтвердил точный путь открытой копии.");
        return context.Registry.Info(entry, context.Scope);
    }

    internal static void CreateVerifiedCopy(string source, string destination, string expected, Action beforePublish)
    {
        foreach (var path in new[] { source, destination })
        {
            if (new DriveInfo(Path.GetPathRoot(path)!).DriveType == DriveType.Network)
                throw new OperationFailure("INPUT_NOT_LOCAL", "Для копии нужны локальные пути CDR.");
            WorkerArtifacts.EnsureDirectory(Path.GetDirectoryName(path)!);
        }
        if (File.Exists(destination) || Directory.Exists(destination))
            throw new OperationFailure("COPY_EXISTS", "Для копии нужен новый путь CDR.");
        if ((File.GetAttributes(source) & FileAttributes.ReparsePoint) != 0)
            throw new OperationFailure("UNSAFE_INPUT_PATH", "Файл CDR не должен быть ссылкой.");
        using var input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (input.Length is <= 0 or > 256L * 1024 * 1024)
            throw new OperationFailure("CDR_SIZE", "Нужен непустой CDR до 256 МиБ.");
        var part = Path.Combine(Path.GetDirectoryName(destination)!, $".corelmcp-{Guid.NewGuid():N}.part");
        bool owned = false;
        try
        {
            using (var output = new FileStream(part, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                owned = true;
                input.CopyTo(output);
                output.Flush(true);
                output.Position = 0;
                var hash = System.Security.Cryptography.SHA256.HashData(output);
                if (Convert.ToHexStringLower(hash) != expected)
                    throw new OperationFailure("CDR_CHANGED", "CDR изменился после анализа. Проверьте свежий снимок.");
            }
            beforePublish();
            File.Move(part, destination, overwrite: false);
            owned = false;
        }
        finally
        {
            if (owned) File.Delete(part);
        }
    }
    public static object Save(OperationContext context, SaveDocumentArguments args)
    {
        var doc = context.Target!.Document;
        var current = doc.FullFileName ?? "";
        var requested = args.Path ?? current;
        if (string.IsNullOrEmpty(requested) || !Path.IsPathFullyQualified(requested)) throw new OperationFailure("SAVE_PATH_REQUIRED", "Для несохранённого документа нужен абсолютный путь к .cdr.");
        var path = OutputPath(requested, "cdr");
        foreach (var entry in context.Registry.Sync(context.App, context.Scope))
            if (entry.Id != args.DocumentId && string.Equals(entry.Document.FullFileName, path, StringComparison.OrdinalIgnoreCase))
                throw new OperationFailure("DOCUMENT_ALREADY_OPEN", "Файл назначения открыт другим документом.");
        context.Stage("saving"); context.Mutating();
        if (string.Equals(current, path, StringComparison.OrdinalIgnoreCase)) doc.Save();
        else
        {
            var options = context.Track(context.App.CreateStructSaveAsOptions());
            options.Overwrite = true; options.Filter = VGCore.cdrFilter.cdrCDR;
            doc.SaveAs(path, options);
        }
        if (!File.Exists(path) || new FileInfo(path).Length == 0) throw new OperationFailure("SAVE_NOT_CREATED", "CorelDRAW не создал непустой CDR.", null);
        context.Artifacts.Add(path);
        return Dto.Of(("document", context.Registry.Info(context.Target, context.Scope)), ("path", path), ("bytes", new FileInfo(path).Length));
    }
    public static object Close(OperationContext context, CloseDocumentArguments args)
    {
        var doc = context.Target!.Document;
        if (doc.Dirty && !args.DiscardChanges) throw new OperationFailure("UNSAVED_CHANGES", "Сохраните документ или явно передайте discard_changes=true.");
        if (args.DiscardChanges)
        {
            context.Stage("clearing_document_dirty_for_close"); context.Mutating();
            doc.Dirty = false;
        }
        context.Stage("closing_document"); context.Mutating();
        doc.Close();
        context.Stage("syncing_document_registry_after_close");
        context.Registry.Sync(context.App, context.Scope);
        return Dto.Of(("closed", true), ("document_id", args.DocumentId));
    }
    public static string OutputPath(string requested, string format)
    {
        var path = Path.GetFullPath(requested);
        var extension = Path.GetExtension(path).ToLowerInvariant();
        if (extension != "." + format && !(format == "jpg" && extension == ".jpeg") && !(format == "tiff" && extension == ".tif"))
            throw new OperationFailure("INVALID_EXTENSION", "Расширение назначения не соответствует формату.");
        if (!Directory.Exists(Path.GetDirectoryName(path))) throw new OperationFailure("DIRECTORY_NOT_FOUND", "Родительская папка назначения должна существовать.");
        if (Directory.Exists(path)) throw new OperationFailure("PATH_IS_DIRECTORY", "Назначение является папкой.");
        return path;
    }
}
