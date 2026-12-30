using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace CorelMcp.Worker;

internal sealed record AnalysisProcess(int Id, long StartTicks)
{
    internal static AnalysisProcess From(Process process) => new(process.Id, process.StartTime.ToUniversalTime().Ticks);

    internal Process Open(string expectedName)
    {
        var process = Process.GetProcessById(Id);
        using var self = Process.GetCurrentProcess();
        try
        {
            if (process.HasExited || process.SessionId != self.SessionId ||
                !process.ProcessName.Equals(expectedName, StringComparison.OrdinalIgnoreCase) || From(process) != this)
                throw new InvalidOperationException("Процесс задания не прошёл проверку.");
            return process;
        }
        catch { process.Dispose(); throw; }
    }
}

internal static class PrintHubInputGuard
{
    internal const string Release = "vgcore-release";
    internal const string Status = "vgcore-input.json";
    internal const string Lease = "vgcore-lease.json";
    internal const string Detached = "vgcore-panel-detached";
    internal sealed record Request(AnalysisProcess Panel, AnalysisProcess Worker, AnalysisProcess Editor, long Frame);
    internal sealed record State(string Phase, bool InputEnabled, bool Responsive, string Reason = "");
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    [DllImport("user32.dll")] private static extern bool EnableWindow(nint hwnd, bool enabled);
    [DllImport("user32.dll")] internal static extern bool IsWindowEnabled(nint hwnd);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint hwnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern nint GetWindow(nint hwnd, uint command);
    [DllImport("user32.dll")] internal static extern nint GetAncestor(nint hwnd, uint flags);
    private delegate bool WindowVisitor(nint hwnd, nint context);
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowVisitor visitor, nint context);
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")]
    private static extern nint SendMessageTimeout(nint hwnd, uint message, nuint wparam, nint lparam,
        uint flags, uint timeout, out nuint result);

    internal static int Owner(nint hwnd)
    {
        GetWindowThreadProcessId(hwnd, out var owner);
        return (int)owner;
    }

    private static bool Responsive(nint hwnd) => SendMessageTimeout(hwnd, 0, 0, 0, 0x22, 400, out _) != 0;

    private static bool HasOwnedDialog(nint frame, int pid)
    {
        bool found = false;
        EnumWindows((window, _) =>
        {
            if (window == frame || Owner(window) != pid || !IsWindowVisible(window)) return true;
            for (var parent = GetWindow(window, 4); parent != 0; parent = GetWindow(parent, 4))
                if (parent == frame) { found = true; return false; }
            return true;
        }, 0);
        return found;
    }

    internal static void Save<T>(string directory, string name, T value)
    {
        var path = Path.Combine(directory, name);
        var temporary = path + ".tmp";
        File.WriteAllText(temporary, JsonSerializer.Serialize(value, Json));
        File.Move(temporary, path, overwrite: true);
    }

    internal static State? Read(string directory)
    {
        try
        {
            using var stream = new FileStream(Path.Combine(directory, Status), FileMode.Open, FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete);
            return JsonSerializer.Deserialize<State>(stream, Json);
        }
        catch (IOException) { return null; }
    }

    internal static int Run(string directory)
    {
        void Set(State state) => Save(directory, Status, state);
        try
        {
            if (!Path.IsPathFullyQualified(directory)) return 2;
            var request = JsonSerializer.Deserialize<Request>(File.ReadAllText(Path.Combine(directory, Lease)), Json)
                ?? throw new InvalidOperationException("Отсутствуют параметры блокировки.");
            using var panel = request.Panel.Open("PrintHub");
            using var worker = request.Worker.Open("CorelMcp.Worker");
            using var editor = request.Editor.Open("CorelDRW");
            nint frame = (nint)request.Frame;
            var detached = Path.Combine(Path.GetDirectoryName(directory)!, Detached);
            bool Exists() => !editor.HasExited && Owner(frame) == editor.Id;
            if (frame == 0 || !Exists() || GetAncestor(frame, 2) != frame || !Responsive(frame) ||
                !IsWindowEnabled(frame) || HasOwnedDialog(frame, editor.Id) ||
                File.Exists(Path.Combine(directory, Release)) || File.Exists(detached))
            {
                Set(new("refused", false, false));
                return 3;
            }

            var clock = Stopwatch.StartNew();
            string reason = "interrupted";
            bool attempted = false;
            try
            {
                Set(new("arming", true, true));
                attempted = true;
                EnableWindow(frame, false);
                if (!Exists() || IsWindowEnabled(frame)) return 4;
                Set(new("locked", false, true));
                bool showingDialog = false;
                while (Exists())
                {
                    if (File.Exists(Path.Combine(directory, Release))) { reason = "finished"; break; }
                    if (worker.HasExited) { reason = "workerExited"; break; }
                    if (panel.HasExited) { reason = "panelExited"; break; }
                    if (File.Exists(detached)) { reason = "panelDetached"; break; }
                    if (clock.Elapsed >= TimeSpan.FromMinutes(2)) { reason = "timeout"; break; }
                    bool dialog = HasOwnedDialog(frame, editor.Id);
                    if (dialog != showingDialog)
                    {
                        Set(new(dialog ? "dialog" : "locked", false, true));
                        showingDialog = dialog;
                    }
                    Thread.Sleep(125);
                }
            }
            finally
            {
                if (attempted)
                {
                    // A genuine modal dialog owns the editor until it is dismissed.
                    while (Exists() && HasOwnedDialog(frame, editor.Id))
                    {
                        TrySet(new("dialog", IsWindowEnabled(frame), true, reason));
                        Thread.Sleep(400);
                    }
                    TrySet(new("releasing", Exists() && IsWindowEnabled(frame), Exists() && Responsive(frame), reason));
                    if (Exists() && !IsWindowEnabled(frame)) EnableWindow(frame, true);
                    TrySet(new("released", !Exists() || IsWindowEnabled(frame), Exists() && Responsive(frame), reason));
                }
            }
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("Наблюдатель VGCore: " + error.GetType().Name);
            return 1;
        }

        void TrySet(State state)
        {
            try { Set(state); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }

    internal static void RecoverAfterExit(string directory, nint frame, AnalysisProcess editor)
    {
        var state = Read(directory);
        if (state?.Phase is not ("arming" or "locked" or "dialog" or "releasing")) return;
        using var process = editor.Open("CorelDRW");
        bool Exists() => !process.HasExited && Owner(frame) == process.Id;
        while (Exists() && HasOwnedDialog(frame, process.Id)) Thread.Sleep(400);
        if (Exists() && !IsWindowEnabled(frame)) EnableWindow(frame, true);
        Save(directory, Status, new State("released", !Exists() || IsWindowEnabled(frame),
            Exists() && Responsive(frame), "guardExited"));
    }
}
