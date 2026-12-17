#requires -Version 7.0
Set-StrictMode -Version Latest

# OpenBot Dock quick-chat for CorelDRAW. No message sending and no simulated typing lives here.
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

if (-not ('OpenBotDockShortcut.Native' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace OpenBotDockShortcut {
    public static class Native {
        [StructLayout(LayoutKind.Sequential)]
        private struct MSG {
            public IntPtr hwnd;
            public uint message;
            public UIntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public int ptX;
            public int ptY;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool BringWindowToTop(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")]
        public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
        [DllImport("user32.dll")]
        public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);
        [DllImport("user32.dll")]
        private static extern bool SwitchToThisWindow(IntPtr hWnd, bool fAltTab);

        public static bool TryTakeHotKey(out int id) {
            MSG msg;
            while (PeekMessage(out msg, IntPtr.Zero, 0, 0, 1)) {
                if (msg.message == 0x0312) {
                    id = (int)msg.wParam;
                    return true;
                }
            }
            id = 0;
            return false;
        }

        public static uint ProcessId(IntPtr hWnd) {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            return pid;
        }

        public static IntPtr RootWindow(IntPtr hWnd) {
            IntPtr root = GetAncestor(hWnd, 2); // GA_ROOT
            return root == IntPtr.Zero ? hWnd : root;
        }

        public static bool ActivateWindow(IntPtr hWnd) {
            if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
            IntPtr root = RootWindow(hWnd);
            if (IsIconic(root)) ShowWindowAsync(root, 9); // SW_RESTORE
            if (GetForegroundWindow() == root) return true;

            uint ignored;
            uint foregroundThread = GetWindowThreadProcessId(GetForegroundWindow(), out ignored);
            uint targetThread = GetWindowThreadProcessId(root, out ignored);
            uint currentThread = GetCurrentThreadId();

            bool attachedForeground = foregroundThread != 0 && foregroundThread != currentThread &&
                AttachThreadInput(currentThread, foregroundThread, true);
            bool attachedTarget = targetThread != 0 && targetThread != currentThread && targetThread != foregroundThread &&
                AttachThreadInput(currentThread, targetThread, true);
            try {
                BringWindowToTop(root);
                SetForegroundWindow(root);
            } finally {
                if (attachedTarget) AttachThreadInput(currentThread, targetThread, false);
                if (attachedForeground) AttachThreadInput(currentThread, foregroundThread, false);
            }
            if (GetForegroundWindow() == root) return true;

            // Last documented user32 fallback; it is not used to send text or click anything.
            SwitchToThisWindow(root, true);
            return GetForegroundWindow() == root;
        }
    }
}
'@
}

$script:TargetAgentName = 'MCP сервер для работы с CorelDRAW'
$script:TargetButtonName = "Чат с $($script:TargetAgentName)"
$script:TargetInputName = "Сообщение для $($script:TargetAgentName)"
$script:MainChatButtonName = 'Основной чат'
$script:OpenBotProcessName = 'OpenBot'
$script:CorelProcessName = 'CorelDRW'
$script:VoiceStartName = 'Надиктовать запрос'
$script:VoiceStopName = 'Остановить запись речи'
$script:VoiceCancelName = 'Отменить запись голоса'
$script:VoiceRecordingName = 'Идёт запись голоса'
$script:VoiceBusyNames = @(
    'Запуск голосовой записи',
    'Запрашиваем доступ к микрофону',
    'Расшифровываем голосовой запрос',
    'Скачиваем голосовую модель',
    'Загрузка голосовой модели'
)

function Resolve-DockAction {
    <#
    .SYNOPSIS
        Pure decision function. It never touches UI Automation, the clipboard, or input devices.
    .OUTPUTS
        'Open', 'Close', 'Ignore' or 'Unavailable'.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string]$ActiveWindow,

        [Parameter(Mandatory)]
        [int]$MatchCount,

        [bool]$OwnChatOpen = $false,
        [bool]$Recording = $false,
        [bool]$Repeated = $false
    )

    if ($Repeated) { return 'Ignore' }
    if ([string]::IsNullOrWhiteSpace($ActiveWindow)) { return 'Ignore' }

    switch -CaseSensitive ($ActiveWindow) {
        'CorelDRAW' {
            if ($MatchCount -eq 1) { return 'Open' }
            return 'Unavailable'
        }
        'OpenBotDock' {
            if (-not $OwnChatOpen) { return 'Ignore' }
            if ($MatchCount -ne 1) { return 'Unavailable' }
            # An active microphone is never hidden silently. The caller may ask OpenBot to
            # finish dictation into the draft, confirm idle, then resolve again.
            if ($Recording) { return 'Unavailable' }
            return 'Close'
        }
        default {
            return 'Ignore'
        }
    }
}

function Get-DockUiState {
    <#
    .SYNOPSIS
        Finds the exact dock button and reports whether it is open. Does not modify the UI.
    #>
    [CmdletBinding()]
    param()

    $A = [System.Windows.Automation.AutomationElement]
    $T = [System.Windows.Automation.TreeScope]
    $matches = @()
    $scanErrors = @()

    try {
        $openBotPids = @(Get-Process -Name $script:OpenBotProcessName -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
        if ($openBotPids.Count -eq 0) {
            return [pscustomobject]@{ Status = 'Missing'; MatchCount = 0; IsOpen = $false; Error = 'OpenBot process not found' }
        }
        $topLevel = $A::RootElement.FindAll($T::Children, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($root in $topLevel) {
            try {
                if ($openBotPids -notcontains $root.Current.ProcessId) { continue }
                $condition = [System.Windows.Automation.PropertyCondition]::new($A::NameProperty, $script:TargetButtonName)
                $named = $root.FindAll($T::Descendants, $condition)
                foreach ($candidate in $named) {
                    # An expanded chat panel repeats the seat's accessible name on a Group.
                    # Only real Toggle buttons are dock targets; groups are not counted as duplicates.
                    if ($candidate.Current.ControlType -ne [System.Windows.Automation.ControlType]::Button) { continue }
                    $togglePattern = $null
                    if (-not $candidate.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$togglePattern)) {
                        $scanErrors += 'Exact-name Button does not expose TogglePattern'
                        continue
                    }
                    $state = $togglePattern.Current.ToggleState
                    $rect = $candidate.Current.BoundingRectangle
                    $matches += [pscustomobject]@{
                        Root = $root
                        WindowHandle = [IntPtr]$root.Current.NativeWindowHandle
                        ProcessId = $root.Current.ProcessId
                        Button = $candidate
                        Toggle = $togglePattern
                        ToggleState = $state.ToString()
                        IsOpen = ($state -eq [System.Windows.Automation.ToggleState]::On)
                        IsEnabled = $candidate.Current.IsEnabled
                        IsOffscreen = $candidate.Current.IsOffscreen
                        Rect = $rect
                    }
                }
            } catch {
                $scanErrors += $_.Exception.Message
            }
        }
    } catch {
        return [pscustomobject]@{ Status = 'Unavailable'; MatchCount = 0; IsOpen = $false; Error = $_.Exception.Message }
    }

    if ($scanErrors.Count -gt 0) {
        return [pscustomobject]@{ Status = 'Unavailable'; MatchCount = $matches.Count; IsOpen = $false; Error = ($scanErrors -join '; ') }
    }
    if ($matches.Count -eq 0) {
        return [pscustomobject]@{ Status = 'Missing'; MatchCount = 0; IsOpen = $false; Error = 'Exact dock button not found' }
    }
    if ($matches.Count -gt 1) {
        # OpenBot creates one dock surface per display. Select only the surface on the
        # monitor of the CorelDRAW main window; two matching buttons on that same monitor
        # remain an ambiguous duplicate and are refused. The CorelDRAW anchor is stable
        # while OpenBot itself briefly takes foreground after the dock is opened.
        try {
            $anchor = [IntPtr]::Zero
            $corel = Get-Process -Name 'CorelDRW' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
            if ($null -ne $corel) { $anchor = [IntPtr]$corel.MainWindowHandle }
            if ($anchor -eq [IntPtr]::Zero) { $anchor = [OpenBotDockShortcut.Native]::GetForegroundWindow() }
            if ($anchor -ne [IntPtr]::Zero) {
                $anchorMonitor = [OpenBotDockShortcut.Native]::MonitorFromWindow($anchor, 2)
                $sameMonitor = @($matches | Where-Object { [OpenBotDockShortcut.Native]::MonitorFromWindow($_.WindowHandle, 2) -eq $anchorMonitor })
                if ($sameMonitor.Count -eq 1) { $matches = @($sameMonitor[0]) }
            }
        } catch { }
    }
    if ($matches.Count -gt 1) {
        return [pscustomobject]@{ Status = 'Duplicate'; MatchCount = $matches.Count; IsOpen = $false; Error = 'More than one exact dock button found' }
    }

    $one = $matches[0]
    $one | Add-Member -NotePropertyName Status -NotePropertyValue 'Unique'
    $one | Add-Member -NotePropertyName MatchCount -NotePropertyValue 1
    $one | Add-Member -NotePropertyName Error -NotePropertyValue ''
    return $one
}

function Get-DockChatReady {
    [CmdletBinding()]
    param()

    $state = Get-DockUiState
    if ($state.Status -ne 'Unique' -or -not $state.IsOpen) {
        return [pscustomobject]@{ Ready = $false; State = $state; Reason = 'Chat is not open or target is not unique' }
    }

    $A = [System.Windows.Automation.AutomationElement]
    $T = [System.Windows.Automation.TreeScope]
    try {
        $inputCondition = [System.Windows.Automation.PropertyCondition]::new($A::NameProperty, $script:TargetInputName)
        $edits = $state.Root.FindAll($T::Descendants, $inputCondition)
        if ($edits.Count -ne 1) {
            return [pscustomobject]@{ Ready = $false; State = $state; Reason = "Expected one chat input, found $($edits.Count)" }
        }
        $edit = $edits[0]
        if (-not $edit.Current.IsEnabled -or $edit.Current.IsOffscreen) {
            return [pscustomobject]@{ Ready = $false; State = $state; Reason = 'Chat input is not enabled and visible' }
        }

        $mainCondition = [System.Windows.Automation.PropertyCondition]::new($A::NameProperty, $script:MainChatButtonName)
        $mainChatButtons = @($state.Root.FindAll($T::Descendants, $mainCondition) | Where-Object {
            try { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button } catch { $false }
        })
        if ($mainChatButtons.Count -ne 1) {
            return [pscustomobject]@{ Ready = $false; State = $state; Reason = "Expected one primary chat control, found $($mainChatButtons.Count)" }
        }

        return [pscustomobject]@{
            Ready = $true
            State = $state
            Root = $state.Root
            WindowHandle = $state.WindowHandle
            Edit = $edit
            PrimaryChatButton = $mainChatButtons[0]
            Reason = ''
        }
    } catch {
        return [pscustomobject]@{ Ready = $false; State = $state; Reason = $_.Exception.Message }
    }
}

function Open-DockChat {
    <#
    .SYNOPSIS
        Opens (or refocuses) the exact primary chat. Never types, pastes, sends, or clicks a message.
    #>
    [CmdletBinding()]
    param(
        [ValidateRange(200, 10000)]
        [int]$TimeoutMilliseconds = 1800
    )

    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $state = Get-DockUiState
        if ($state.Status -ne 'Unique' -or -not $state.IsEnabled) {
            return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; Reason = "$($state.Status): $($state.Error)"; ElapsedMs = $watch.ElapsedMilliseconds }
        }

        if (-not $state.IsOpen) {
            $state.Toggle.Toggle()
        }

        $ready = $null
        do {
            $ready = Get-DockChatReady
            if ($ready.Ready) { break }
            Start-Sleep -Milliseconds 45
        } while ($watch.ElapsedMilliseconds -lt $TimeoutMilliseconds)

        if (-not $ready.Ready) {
            return [pscustomobject]@{ Success = $false; Action = 'Open'; Reason = "Chat did not become ready: $($ready.Reason)"; ElapsedMs = $watch.ElapsedMilliseconds }
        }

        $hwnd = $ready.WindowHandle
        if ([OpenBotDockShortcut.Native]::GetForegroundWindow() -ne $hwnd) {
            [OpenBotDockShortcut.Native]::ActivateWindow($hwnd) | Out-Null
        }
        $edit = $ready.Edit
        $focusOk = $false
        for ($attempt = 0; $attempt -lt 5 -and -not $focusOk; $attempt++) {
            try {
                $edit.SetFocus()
            } catch { }
            Start-Sleep -Milliseconds 60
            try {
                $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
                $focusOk = ($focused.Current.Name -eq $script:TargetInputName -and $focused.Current.ProcessId -eq $ready.Root.Current.ProcessId)
            } catch { $focusOk = $false }
        }
        $foregroundOk = ([OpenBotDockShortcut.Native]::GetForegroundWindow() -eq $hwnd)
        return [pscustomobject]@{
            Success = ($focusOk -and $foregroundOk)
            Action = 'Open'
            Reason = if ($focusOk -and $foregroundOk) { 'Opened and input focused' } else { "Post-check failed: focus=$focusOk foreground=$foregroundOk" }
            ElapsedMs = $watch.ElapsedMilliseconds
            WindowHandle = $hwnd
        }
    } catch {
        return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; Reason = $_.Exception.Message; ElapsedMs = $watch.ElapsedMilliseconds }
    }
}

function Get-DockVoiceState {
    <#
    .SYNOPSIS
        Reads the dictation controls only. Does not read conversation messages or draft text.
    #>
    [CmdletBinding()]
    param()

    $state = Get-DockUiState
    if ($state.Status -ne 'Unique' -or -not $state.IsOpen) {
        return [pscustomobject]@{ Status = 'Unavailable'; StopButton = $null; StartButton = $null; PhaseName = '' }
    }

    $A = [System.Windows.Automation.AutomationElement]
    $T = [System.Windows.Automation.TreeScope]
    try {
        $condition = [System.Windows.Automation.PropertyCondition]::new($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
        $allButtons = $state.Root.FindAll($T::Descendants, $condition)
        $stopEnabled = $null
        $startEnabled = $null
        $hasRecordingMarker = $false
        $busyName = ''
        foreach ($button in $allButtons) {
            try {
                $name = $button.Current.Name
                if ([string]::IsNullOrEmpty($name)) { continue }
                $enabled = $button.Current.IsEnabled
                if ($name -eq $script:VoiceStopName) {
                    $hasRecordingMarker = $true
                    if ($enabled -and $null -eq $stopEnabled) { $stopEnabled = $button }
                } elseif ($name -eq $script:VoiceCancelName -or $name -eq $script:VoiceRecordingName) {
                    $hasRecordingMarker = $true
                } elseif ($name -eq $script:VoiceStartName) {
                    if ($enabled -and $null -eq $startEnabled) { $startEnabled = $button }
                } else {
                    foreach ($busy in $script:VoiceBusyNames) {
                        if ($name -eq $busy -or $name.StartsWith($busy + ':') -or $name.StartsWith($busy + ' ')) {
                            $busyName = $name
                        }
                    }
                }
            } catch { }
        }

        if ($hasRecordingMarker) {
            return [pscustomobject]@{ Status = 'Recording'; StopButton = $stopEnabled; StartButton = $null; PhaseName = $script:VoiceStopName }
        }
        if ($null -ne $startEnabled) {
            return [pscustomobject]@{ Status = 'Idle'; StopButton = $null; StartButton = $startEnabled; PhaseName = $script:VoiceStartName }
        }
        return [pscustomobject]@{ Status = 'Busy'; StopButton = $null; StartButton = $null; PhaseName = $busyName }
    } catch {
        return [pscustomobject]@{ Status = 'Unavailable'; StopButton = $null; StartButton = $null; PhaseName = $_.Exception.Message }
    }
}

function Close-DockChat {
    <#
    .SYNOPSIS
        Safely hides only the chat previously opened by this helper and returns focus to the saved editor window.
        If dictation is active, asks OpenBot to finish it into the draft and waits for confirmed idle first.
        Never cancels dictation, never sends a message, and never hides while recording is unconfirmed.
    #>
    [CmdletBinding()]
    param(
        [IntPtr]$ReturnWindow = [IntPtr]::Zero,
        [ValidateRange(500, 60000)]
        [int]$VoiceTimeoutMilliseconds = 20000,
        [ValidateRange(300, 5000)]
        [int]$TimeoutMilliseconds = 1400
    )

    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $A = [System.Windows.Automation.AutomationElement]
    $T = [System.Windows.Automation.TreeScope]
    try {
        $state = Get-DockUiState
        if ($state.Status -ne 'Unique' -or -not $state.IsOpen) {
            return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = "Own chat is not open or target is not unique: $($state.Status)"; ElapsedMs = $watch.ElapsedMilliseconds }
        }

        $voice = Get-DockVoiceState
        $finishedDictation = $false
        if ($voice.Status -eq 'Recording') {
            if ($null -eq $voice.StopButton) {
                return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = 'Recording is active but the finish control is unavailable; chat stays open'; ElapsedMs = $watch.ElapsedMilliseconds }
            }
            $before = Get-DockChatReady
            if (-not $before.Ready) {
                return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = "Cannot verify draft before finishing dictation: $($before.Reason)"; ElapsedMs = $watch.ElapsedMilliseconds }
            }
            try {
                $beforeValue = $before.Edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
                if ($null -eq $beforeValue) { $beforeValue = '' }
                $voice.StopButton.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
            } catch {
                return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = "Could not finish dictation: $($_.Exception.Message)"; ElapsedMs = $watch.ElapsedMilliseconds }
            }

            $voiceWatch = [System.Diagnostics.Stopwatch]::StartNew()
            do {
                Start-Sleep -Milliseconds 90
                $voice = Get-DockVoiceState
                if ($voice.Status -eq 'Idle') { break }
            } while ($voiceWatch.ElapsedMilliseconds -lt $VoiceTimeoutMilliseconds)

            if ($voice.Status -ne 'Idle') {
                return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = "Microphone stop/transcription was not confirmed (state=$($voice.Status)); chat stays open"; ElapsedMs = $watch.ElapsedMilliseconds }
            }
            $after = Get-DockChatReady
            if (-not $after.Ready) {
                return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = 'Chat disappeared during dictation; not closing'; ElapsedMs = $watch.ElapsedMilliseconds }
            }
            try {
                $afterValue = $after.Edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
                if ($null -eq $afterValue) { $afterValue = '' }
            } catch {
                return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = 'Could not verify the draft after dictation; chat stays open'; ElapsedMs = $watch.ElapsedMilliseconds }
            }
            if ($beforeValue.Length -gt 0 -and ($afterValue.Length -lt $beforeValue.Length -or -not $afterValue.Contains($beforeValue.Trim()))) {
                return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = 'Existing draft text was not confirmed after dictation; chat stays open'; ElapsedMs = $watch.ElapsedMilliseconds }
            }
            $finishedDictation = $true
            $decision = Resolve-DockAction -ActiveWindow 'OpenBotDock' -MatchCount 1 -OwnChatOpen $true -Recording $false -Repeated $false
            if ($decision -ne 'Close') {
                return [pscustomobject]@{ Success = $false; Action = $decision; FocusReturned = $false; Reason = 'Recalculated decision is not Close'; ElapsedMs = $watch.ElapsedMilliseconds }
            }
        } elseif ($voice.Status -eq 'Busy') {
            return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = "Dictation is changing state ($($voice.PhaseName)); chat stays open"; ElapsedMs = $watch.ElapsedMilliseconds }
        } elseif ($voice.Status -ne 'Idle') {
            return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = "Cannot confirm microphone is idle ($($voice.Status)); chat stays open"; ElapsedMs = $watch.ElapsedMilliseconds }
        }

        # Toggle the verified dock control off, then verify that the input and open state disappeared.
        $state = Get-DockUiState
        if ($state.Status -ne 'Unique' -or -not $state.IsOpen) {
            return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = "Dock state changed before closing: $($state.Status)"; ElapsedMs = $watch.ElapsedMilliseconds }
        }
        $state.Toggle.Toggle()
        $closed = $false
        $closeWatch = [System.Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 45
            $check = Get-DockUiState
            if ($check.Status -eq 'Unique' -and -not $check.IsOpen) {
                $edit = $check.Root.FindFirst($T::Descendants, [System.Windows.Automation.PropertyCondition]::new($A::NameProperty, $script:TargetInputName))
                if ($null -eq $edit) { $closed = $true }
            }
        } while (-not $closed -and $closeWatch.ElapsedMilliseconds -lt $TimeoutMilliseconds)

        if (-not $closed) {
            return [pscustomobject]@{ Success = $false; Action = 'Close'; FocusReturned = $false; Reason = 'Dock did not confirm hidden state'; ElapsedMs = $watch.ElapsedMilliseconds }
        }

        $focusReturned = $false
        $focusReason = 'No saved editor window'
        if ($ReturnWindow -ne [IntPtr]::Zero -and [OpenBotDockShortcut.Native]::IsWindow($ReturnWindow)) {
            $focusReason = 'Foreground transfer did not reach the saved editor window'
            for ($attempt = 0; $attempt -lt 4 -and -not $focusReturned; $attempt++) {
                [OpenBotDockShortcut.Native]::ActivateWindow($ReturnWindow) | Out-Null
                $focusWatch = [System.Diagnostics.Stopwatch]::StartNew()
                do {
                    if ([OpenBotDockShortcut.Native]::GetForegroundWindow() -eq [OpenBotDockShortcut.Native]::RootWindow($ReturnWindow)) {
                        $focusReturned = $true
                        $focusReason = 'Focus returned to editor'
                        break
                    }
                    Start-Sleep -Milliseconds 50
                } while ($focusWatch.ElapsedMilliseconds -lt 300)
            }
        } elseif ($ReturnWindow -eq [IntPtr]::Zero) {
            $focusReturned = $true
        } else {
            $focusReason = 'Saved editor window no longer exists'
        }

        return [pscustomobject]@{
            Success = $true
            Action = 'Close'
            FocusReturned = $focusReturned
            FinishedDictation = $finishedDictation
            Reason = $focusReason
            ElapsedMs = $watch.ElapsedMilliseconds
        }
    } catch {
        return [pscustomobject]@{ Success = $false; Action = 'Unavailable'; FocusReturned = $false; Reason = $_.Exception.Message; ElapsedMs = $watch.ElapsedMilliseconds }
    }
}

Export-ModuleMember -Function Resolve-DockAction, Get-DockUiState, Open-DockChat, Get-DockVoiceState, Close-DockChat
