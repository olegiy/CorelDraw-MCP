#requires -Version 7.0
[CmdletBinding()]
param(
    [switch]$Background,
    [switch]$Worker,
    [switch]$Stop,
    [ValidateRange(25, 1000)]
    [int]$PollMilliseconds = 60,
    [string]$LogPath = ''
)

$ErrorActionPreference = 'Stop'
$sessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
$mutexName = "Local\OpenBotDockShortcut_v1_$sessionId"
$stopEventName = "Local\OpenBotDockShortcut_Stop_v1_$sessionId"
$runningEventName = "Local\OpenBotDockShortcut_Running_v1_$sessionId"

function Write-DockLog {
    param([string]$Message, [string]$Level = 'INFO')
    $line = "{0:yyyy-MM-dd HH:mm:ss.fff} [{1}] {2}" -f [DateTime]::Now, $Level, $Message
    if (-not $Worker -and -not $Background) { Write-Host $line }
    if (-not [string]::IsNullOrWhiteSpace($LogPath)) {
        try { Add-Content -LiteralPath $LogPath -Value $line -Encoding utf8 } catch { }
    }
}

if ($Stop) {
    try {
        $stopHandle = [System.Threading.EventWaitHandle]::OpenExisting($stopEventName)
        try {
            [void]$stopHandle.Set()
            $stopped = $false
            $watch = [System.Diagnostics.Stopwatch]::StartNew()
            try {
                $runningHandle = [System.Threading.EventWaitHandle]::OpenExisting($runningEventName)
                try {
                    do {
                        if (-not $runningHandle.WaitOne(40)) { $stopped = $true; break }
                    } while ($watch.ElapsedMilliseconds -lt 3500)
                } finally { $runningHandle.Dispose() }
            } catch { $stopped = $true }
            if ($stopped) { Write-Host 'OpenBot dock shortcut helper stopped.'; exit 0 }
            Write-Host 'Stop requested, but the helper did not confirm exit in time.' -ForegroundColor Yellow
            exit 1
        } finally { $stopHandle.Dispose() }
    } catch {
        Write-Host 'OpenBot dock shortcut helper is not running.'
        exit 0
    }
}

if ($Background) {
    try {
        $runningProbe = [System.Threading.EventWaitHandle]::OpenExisting($runningEventName)
        try {
            if ($runningProbe.WaitOne(0)) {
                Write-Host 'OpenBot dock shortcut helper is already running for this Windows session.'
                exit 0
            }
        } finally { $runningProbe.Dispose() }
    } catch { }

    $shell = (Get-Process -Id $PID).Path
    $arguments = @('-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-File', $PSCommandPath, '-Worker', '-PollMilliseconds', $PollMilliseconds)
    if (-not [string]::IsNullOrWhiteSpace($LogPath)) { $arguments += @('-LogPath', $LogPath) }
    $child = Start-Process -FilePath $shell -ArgumentList $arguments -WindowStyle Hidden -PassThru
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 50
        try {
            $runningProbe = [System.Threading.EventWaitHandle]::OpenExisting($runningEventName)
            try {
                if ($runningProbe.WaitOne(0) -and -not $child.HasExited) {
                    Write-Host "OpenBot dock shortcut helper started in background (PID $($child.Id))."
                    exit 0
                }
            } finally { $runningProbe.Dispose() }
        } catch { }
    } while ($watch.ElapsedMilliseconds -lt 4000 -and -not $child.HasExited)
    if ($child.HasExited) {
        Write-Host "Helper did not start (exit code $($child.ExitCode)). Run Start-DockShortcut.ps1 without -Background for diagnostics." -ForegroundColor Red
        exit 1
    }
    Write-Host 'Helper process was created but did not report readiness.' -ForegroundColor Yellow
    exit 1
}

$modulePath = Join-Path $PSScriptRoot 'DockShortcut.psm1'
Import-Module -Name $modulePath -Force

$hotkeyId = 0x0D0C
$hotkeyModifiers = 0x0002 -bor 0x0001 -bor 0x0004 -bor 0x4000 # Ctrl+Alt+Shift + MOD_NOREPEAT
$hotkeyVirtualKey = 0x43 # C
$corelProcessName = 'CorelDRW'
$openBotProcessName = 'OpenBot'
$registered = $false
$stopEvent = $null
$runningEvent = $null

$mutex = [System.Threading.Mutex]::new($false, $mutexName)
$mutexOwned = $false
try {
    try { $mutexOwned = $mutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $mutexOwned = $true }
    if (-not $mutexOwned) {
        Write-Host 'OpenBot dock shortcut helper is already running for this Windows session.'
        exit 1
    }

    $stopEvent = [System.Threading.EventWaitHandle]::new($false, [System.Threading.EventResetMode]::ManualReset, $stopEventName)
    $runningEvent = [System.Threading.EventWaitHandle]::new($false, [System.Threading.EventResetMode]::ManualReset, $runningEventName)
    try {
        $stopEvent.Reset()
        $runningEvent.Set()
        $registered = $false
        $ownChatOpen = $false
        $dockHandle = [IntPtr]::Zero
        $returnWindow = [IntPtr]::Zero
        $lastRegisterFailure = -100000
        $lastEligibilityNote = ''

        Write-DockLog "helper ready: pid=$PID session=$sessionId hotkey=Ctrl+Alt+Shift+C poll=${PollMilliseconds}ms"
        if (-not $Worker -and -not $Background) {
            Write-Host 'Press Ctrl+C or run this script with -Stop to release the hotkey and exit.'
        }

        while (-not $stopEvent.WaitOne(0)) {
            try {
                $incomingId = 0
                while ([OpenBotDockShortcut.Native]::TryTakeHotKey([ref]$incomingId)) {
                    if ($incomingId -ne $hotkeyId) { continue }
                    $foreground = [OpenBotDockShortcut.Native]::GetForegroundWindow()
                    $foregroundName = ''
                    try {
                        $foregroundPid = [OpenBotDockShortcut.Native]::ProcessId($foreground)
                        if ($foregroundPid -ne 0) {
                            $foregroundProcess = Get-Process -Id $foregroundPid -ErrorAction SilentlyContinue
                            if ($foregroundProcess) { $foregroundName = $foregroundProcess.ProcessName }
                        }
                    } catch { }

                    $state = Get-DockUiState
                    if ($ownChatOpen -and ($state.Status -ne 'Unique' -or -not $state.IsOpen)) {
                        $ownChatOpen = $false
                        Write-DockLog 'chat was closed outside the helper; ownership cleared'
                    }
                    if ($state.Status -eq 'Unique') { $dockHandle = $state.WindowHandle }

                    $activeKind = 'Other'
                    $ownHere = $false
                    if ($foregroundName -eq $corelProcessName) {
                        $activeKind = 'CorelDRAW'
                    } elseif ($ownChatOpen -and $state.Status -eq 'Unique' -and $state.IsOpen -and $foregroundName -eq $openBotProcessName) {
                        # With several dock surfaces OpenBot may foreground another of its own
                        # windows (the main chat shell) while the verified dock toggle stays On.
                        $activeKind = 'OpenBotDock'
                        $ownHere = $true
                    }

                    $recording = $false
                    if ($activeKind -eq 'OpenBotDock') {
                        $voice = Get-DockVoiceState
                        if ($voice.Status -eq 'Recording') {
                            $recording = $true
                        } elseif ($voice.Status -ne 'Idle') {
                            # Busy/unknown dictation is treated like an active recording for the pure decision.
                            $recording = $true
                        }
                    }

                    $decision = Resolve-DockAction -ActiveWindow $activeKind -MatchCount $state.MatchCount -OwnChatOpen $ownHere -Recording $recording -Repeated $false
                    switch ($decision) {
                        'Open' {
                            if ($returnWindow -eq [IntPtr]::Zero -or -not [OpenBotDockShortcut.Native]::IsWindow($returnWindow)) {
                                $returnWindow = [OpenBotDockShortcut.Native]::RootWindow($foreground)
                            }
                            $opened = Open-DockChat
                            if ($opened.Success) {
                                $ownChatOpen = $true
                                $dockHandle = $opened.WindowHandle
                                Write-DockLog "Open OK: $($opened.Reason); elapsedMs=$($opened.ElapsedMs)"
                            } else {
                                $afterFailure = Get-DockUiState
                                $ownChatOpen = ($afterFailure.Status -eq 'Unique' -and $afterFailure.IsOpen)
                                Write-DockLog "Open FAILED: $($opened.Reason); elapsedMs=$($opened.ElapsedMs)" 'WARN'
                            }
                        }
                        'Close' {
                            $closed = Close-DockChat -ReturnWindow $returnWindow
                            if ($closed.Success) {
                                $ownChatOpen = $false
                                if ($closed.FocusReturned) { $returnWindow = [IntPtr]::Zero }
                                Write-DockLog "Close OK: focusReturned=$($closed.FocusReturned) finishedDictation=$($closed.FinishedDictation) reason=$($closed.Reason); elapsedMs=$($closed.ElapsedMs)"
                            } else {
                                # In particular, an active recording is left visible if finishing/confirmation failed.
                                Write-DockLog "Close REFUSED: $($closed.Reason); elapsedMs=$($closed.ElapsedMs)" 'WARN'
                            }
                        }
                        'Unavailable' {
                            $why = if ($recording) { 'dictation active or changing state; active microphone is not hidden' } else { "target=$($state.Status) matches=$($state.MatchCount)" }
                            Write-DockLog "UNAVAILABLE: $why" 'WARN'
                        }
                        default {
                            Write-DockLog "IGNORED: active=$activeKind ownChat=$ownHere repeated=false"
                        }
                    }
                }

                # Re-evaluate binding eligibility on every short poll. Registration exists only in CorelDRAW or our open chat.
                $foreground = [OpenBotDockShortcut.Native]::GetForegroundWindow()
                $foregroundName = ''
                try {
                    $foregroundPid = [OpenBotDockShortcut.Native]::ProcessId($foreground)
                    if ($foregroundPid -ne 0) {
                        $foregroundProcess = Get-Process -Id $foregroundPid -ErrorAction SilentlyContinue
                        if ($foregroundProcess) { $foregroundName = $foregroundProcess.ProcessName }
                    }
                } catch { }

                if ($ownChatOpen -and $foregroundName -eq $openBotProcessName) {
                    $currentState = Get-DockUiState
                    if ($currentState.Status -eq 'Unique') { $dockHandle = $currentState.WindowHandle }
                    if ($currentState.Status -ne 'Unique' -or -not $currentState.IsOpen) {
                        $ownChatOpen = $false
                        Write-DockLog 'chat is no longer open; ownership cleared'
                    }
                }

                $insideCorel = ($foregroundName -eq $corelProcessName)
                $insideOwnChat = ($ownChatOpen -and $foregroundName -eq $openBotProcessName -and $dockHandle -ne [IntPtr]::Zero)
                $eligible = $insideCorel -or $insideOwnChat

                if ($eligible -and -not $registered) {
                    $now = [Environment]::TickCount64
                    if (($now - $lastRegisterFailure) -ge 2000) {
                        $ok = [OpenBotDockShortcut.Native]::RegisterHotKey([IntPtr]::Zero, $hotkeyId, $hotkeyModifiers, $hotkeyVirtualKey)
                        if ($ok) {
                            $registered = $true
                            Write-DockLog "hotkey registered: context=$(if ($insideCorel) { 'CorelDRAW' } else { 'ownDockChat' })"
                        } else {
                            $lastRegisterFailure = $now
                            $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
                            Write-DockLog "RegisterHotKey failed (Win32=$code); combination may be busy. No hook fallback is used." 'WARN'
                        }
                    }
                } elseif (-not $eligible -and $registered) {
                    $ok = [OpenBotDockShortcut.Native]::UnregisterHotKey([IntPtr]::Zero, $hotkeyId)
                    $registered = $false
                    Write-DockLog "outside CorelDRAW/own chat; hotkey released=$ok"
                }

                $note = if ($eligible) { 'active' } else { 'released' }
                if ($note -ne $lastEligibilityNote) {
                    $lastEligibilityNote = $note
                    if (-not $eligible -and -not $registered -and $foregroundName -eq '') { Write-DockLog 'foreground could not be classified; hotkey stays released' }
                }
            } catch {
                Write-DockLog "loop error: $($_.Exception.Message)" 'ERROR'
            }
            Start-Sleep -Milliseconds $PollMilliseconds
        }
    } finally {
        if ($registered) {
            [OpenBotDockShortcut.Native]::UnregisterHotKey([IntPtr]::Zero, $hotkeyId) | Out-Null
            Write-DockLog 'hotkey released on shutdown'
        }
        if ($null -ne $runningEvent) { $runningEvent.Reset() }
        if ($null -ne $stopEvent) { $stopEvent.Dispose() }
        if ($null -ne $runningEvent) { $runningEvent.Dispose() }
    }
} catch {
    Write-DockLog "fatal: $($_.Exception.Message)" 'ERROR'
    if (-not $Worker -and -not $Background) { Write-Host "Helper failed: $($_.Exception.Message)" -ForegroundColor Red }
    exit 1
} finally {
    if ($mutexOwned) {
        try { $mutex.ReleaseMutex() } catch { }
    }
    $mutex.Dispose()
}
exit 0
