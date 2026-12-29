#Requires -Version 5.1
[CmdletBinding()]
param([switch] $Live, [string] $Archive, [switch] $Visual, [switch] $Clients,
    [string] $Source, [string] $Candidate, [int] $FrameStaticId, [int] $CandidateFrameStaticId,
    [ValidateRange(1,10000)] [int] $Page = 1)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$oldWorker = $env:CORELDRAW_MCP_CSHARP_WORKER
$oldMode = $env:CORELDRAW_MCP_EXECUTION_MODE
$oldLive = $env:CORELDRAW_WORKER_LIVE
$oldModules = $env:PSModulePath
if ($Visual) {
    if (!$Source) { throw 'Укажите -Source и путь к исходному CDR.' }
    if ($FrameStaticId -lt 0 -or $CandidateFrameStaticId -lt 0 -or ($CandidateFrameStaticId -and !$Candidate)) {
        throw 'Для рамки нужен положительный StaticID и соответствующий файл.'
    }
    $Source = [IO.Path]::GetFullPath($Source)
    if ($Candidate) { $Candidate = [IO.Path]::GetFullPath($Candidate) }
}
if ($Archive) {
    $Archive = (Get-Item -LiteralPath $Archive).FullName
} else {
    $name = 'tracedraw-0.64.1-windows-x86_64-portable.zip'
    $portable = Join-Path $root $name
    if (-not (Test-Path -LiteralPath $portable -PathType Leaf)) {
        $portable = Join-Path (Split-Path -Parent $root) $name
    }
    if (Test-Path -LiteralPath $portable -PathType Leaf) { $Archive = $portable }
}
Push-Location -LiteralPath $root
try {
    $version = & node --version
    if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v24\.') { throw 'Для проверки нужен Node.js 24.' }
    if (-not (Test-Path -LiteralPath 'node_modules')) {
        & npm.cmd ci --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Не удалось получить зависимости по package-lock.json.' }
    }
    if (!$Visual) { & (Join-Path $PSScriptRoot 'Setup-TraceDraw.ps1') -Archive $Archive }
    & npm.cmd run check:contracts
    if ($LASTEXITCODE -ne 0) { throw 'Проверьте сборку и согласованность контрактов MCP.' }

    $env:CORELDRAW_MCP_EXECUTION_MODE = 'csharp'
    $env:CORELDRAW_MCP_CSHARP_WORKER = $null
    if ($Live -or $Visual -or $Clients) {
        # Use the modules of Windows PowerShell for the nested interop generator.
        $env:PSModulePath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\Modules'
        $sdk = & dotnet --version
        if ($LASTEXITCODE -ne 0 -or $sdk -ne '10.0.404') { throw 'Для сборки нужен .NET SDK 10.0.404 x64.' }
        & (Join-Path $PSScriptRoot 'build-worker.ps1')
        $env:CORELDRAW_MCP_CSHARP_WORKER = (Resolve-Path -LiteralPath 'worker\CorelMcp.Worker\bin\Release\net10.0-windows\CorelMcp.Worker.exe').Path
        $env:CORELDRAW_WORKER_LIVE = '1'
        if ($Clients) {
            & node 'scripts/client-configs.mjs'
        } elseif ($Visual) {
            $visualArgs = @('scripts/verify-visual.mjs', $Source, $Page, $FrameStaticId, $CandidateFrameStaticId)
            if ($Candidate) { $visualArgs += $Candidate }
            & node @visualArgs
        } else {
            & node 'test/integration-tracedraw.mjs' --live
        }
    } else {
        & node 'test/integration-tracedraw.mjs'
    }
    if ($LASTEXITCODE -ne 0) { throw 'Проверка CDR не пройдена. Изучите отчёт перед следующими действиями.' }
} finally {
    $env:CORELDRAW_MCP_CSHARP_WORKER = $oldWorker
    $env:CORELDRAW_MCP_EXECUTION_MODE = $oldMode
    $env:CORELDRAW_WORKER_LIVE = $oldLive
    $env:PSModulePath = $oldModules
    Pop-Location
}
