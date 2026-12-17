#requires -Version 7.0
[CmdletBinding()]
param(
    [switch]$VerboseCases
)

$ErrorActionPreference = 'Stop'
$script:Failed = 0
$script:Passed = 0
$script:SentMessages = 0

$modulePath = Join-Path $PSScriptRoot 'DockShortcut.psm1'
if (-not (Test-Path -LiteralPath $modulePath -PathType Leaf)) {
    Write-Host "FAIL: отсутствует модуль $modulePath" -ForegroundColor Red
    exit 1
}
try {
    Import-Module -Name $modulePath -Force -ErrorAction Stop
} catch {
    Write-Host "FAIL: модуль не загрузился: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

$resolve = Get-Command -Name Resolve-DockAction -CommandType Function -ErrorAction SilentlyContinue
if (-not $resolve) {
    Write-Host 'FAIL: не найдена чистая функция Resolve-DockAction' -ForegroundColor Red
    exit 1
}

function Assert-Action {
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Expected,
        [Parameter(Mandatory)][hashtable]$State
    )
    try {
        $actual = Resolve-DockAction @State
    } catch {
        $script:Failed++
        Write-Host "FAIL [$Name]: исключение: $($_.Exception.Message)" -ForegroundColor Red
        return
    }
    if ($actual -ne $Expected) {
        $script:Failed++
        Write-Host "FAIL [$Name]: ожидалось $Expected, получено '$actual'" -ForegroundColor Red
        return
    }
    $script:Passed++
    if ($VerboseCases) { Write-Host "PASS [$Name] -> $actual" }
}

# Только чистые решения. Ни один случай не вызывает UIA, ввод или отправку.
Assert-Action -Name 'редактор, одна точная цель' -Expected 'Open' -State @{
    ActiveWindow = 'CorelDRAW'; MatchCount = 1; OwnChatOpen = $false; Recording = $false; Repeated = $false
}
Assert-Action -Name 'редактор, чат уже открыт, фокус снова в редакторе' -Expected 'Open' -State @{
    ActiveWindow = 'CorelDRAW'; MatchCount = 1; OwnChatOpen = $true; Recording = $false; Repeated = $false
}
Assert-Action -Name 'свой чат без записи' -Expected 'Close' -State @{
    ActiveWindow = 'OpenBotDock'; MatchCount = 1; OwnChatOpen = $true; Recording = $false; Repeated = $false
}
Assert-Action -Name 'чужое приложение' -Expected 'Ignore' -State @{
    ActiveWindow = 'Other'; MatchCount = 1; OwnChatOpen = $true; Recording = $false; Repeated = $false
}
Assert-Action -Name 'чужое приложение без цели' -Expected 'Ignore' -State @{
    ActiveWindow = 'Other'; MatchCount = 0; OwnChatOpen = $false; Recording = $false; Repeated = $false
}
Assert-Action -Name 'удержание клавиши в редакторе' -Expected 'Ignore' -State @{
    ActiveWindow = 'CorelDRAW'; MatchCount = 1; OwnChatOpen = $false; Recording = $false; Repeated = $true
}
Assert-Action -Name 'удержание клавиши в своём чате' -Expected 'Ignore' -State @{
    ActiveWindow = 'OpenBotDock'; MatchCount = 1; OwnChatOpen = $true; Recording = $false; Repeated = $true
}
Assert-Action -Name 'редактор, цели нет' -Expected 'Unavailable' -State @{
    ActiveWindow = 'CorelDRAW'; MatchCount = 0; OwnChatOpen = $false; Recording = $false; Repeated = $false
}
Assert-Action -Name 'редактор, две одинаковые цели' -Expected 'Unavailable' -State @{
    ActiveWindow = 'CorelDRAW'; MatchCount = 2; OwnChatOpen = $false; Recording = $false; Repeated = $false
}
Assert-Action -Name 'свой чат, цель исчезла' -Expected 'Unavailable' -State @{
    ActiveWindow = 'OpenBotDock'; MatchCount = 0; OwnChatOpen = $true; Recording = $false; Repeated = $false
}
Assert-Action -Name 'свой чат, две одинаковые цели' -Expected 'Unavailable' -State @{
    ActiveWindow = 'OpenBotDock'; MatchCount = 2; OwnChatOpen = $true; Recording = $false; Repeated = $false
}
Assert-Action -Name 'идёт запись: молча не скрывать' -Expected 'Unavailable' -State @{
    ActiveWindow = 'OpenBotDock'; MatchCount = 1; OwnChatOpen = $true; Recording = $true; Repeated = $false
}
Assert-Action -Name 'окно дока, но это не наш открытый чат' -Expected 'Ignore' -State @{
    ActiveWindow = 'OpenBotDock'; MatchCount = 1; OwnChatOpen = $false; Recording = $false; Repeated = $false
}
Assert-Action -Name 'неизвестное активное окно' -Expected 'Ignore' -State @{
    ActiveWindow = 'SomeOtherSurface'; MatchCount = 1; OwnChatOpen = $true; Recording = $false; Repeated = $false
}

$commands = Get-Command -Module DockShortcut -CommandType Function -ErrorAction SilentlyContinue
if (-not $commands) {
    $script:Failed++
    Write-Host 'FAIL: модуль не экспортирует функции' -ForegroundColor Red
}
$sendLike = @($commands | Where-Object { $_.Name -match '^(Send|Type|Invoke-Input|Press)-' })
if ($sendLike.Count -gt 0) {
    $script:Failed++
    Write-Host "FAIL: модуль экспортирует ввод: $($sendLike.Name -join ', ')" -ForegroundColor Red
} else {
    $script:Passed++
}

# В этом наборе нет ни одного вызова OpenBot, ввода с клавиатуры или отправки сообщения.
if ($script:SentMessages -ne 0) {
    $script:Failed++
    Write-Host "FAIL: счётчик отправок=$($script:SentMessages)" -ForegroundColor Red
} else {
    $script:Passed++
}

Write-Host "Проверок пройдено: $($script:Passed); провалено: $($script:Failed); отправлено сообщений: $($script:SentMessages)"
if ($script:Failed -gt 0) { exit 1 }
exit 0
