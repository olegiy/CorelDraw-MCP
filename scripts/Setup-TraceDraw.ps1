#Requires -Version 5.1
[CmdletBinding()]
param([string] $Archive)

$ErrorActionPreference = 'Stop'
# npm launched from pwsh can pass a different edition's Utility module to Windows PowerShell.
Import-Module -Name (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1') -Scope Local
$root = Split-Path -Parent $PSScriptRoot
$folder = Join-Path $root 'tools\tracedraw\bin'
$exe = Join-Path $folder 'tracedraw-cli.exe'
$zipHash = '8c892ff6c88909299b0cf9451245c7fff20bfeee6dfe91f8b0ea3886cf4c98da'
$exeHash = 'b6f0fd8e6558cc34f8b31fe0846e7883b57253ce3a94ad634652f6ccfc86e59e'
$url = 'https://github.com/tracedraw/tracedraw/releases/download/v0.64.1/tracedraw-0.64.1-windows-x86_64-portable.zip'
if (Test-Path -LiteralPath $exe) {
    if ((Get-FileHash -LiteralPath $exe).Hash -ne $exeHash) {
        throw 'В папке проекта уже есть другая версия tracedraw-cli.exe. Проверьте её перед заменой.'
    }
    Write-Host 'TraceDraw CLI 0.64.1 уже проверен.'
    return
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
[void][IO.Directory]::CreateDirectory($folder)
$stage = Join-Path $folder ([guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($stage)
try {
    if (!$Archive) {
        $Archive = Join-Path $stage 'portable.zip'
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $Archive -TimeoutSec 300
    }
    $zip = (Get-Item -LiteralPath $Archive).FullName
    if ((Get-FileHash -LiteralPath $zip).Hash -ne $zipHash) {
        throw 'SHA-256 архива TraceDraw 0.64.1 не совпадает.'
    }
    $bundle = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        foreach ($name in 'LICENSE-MIT','LICENSE-APACHE','tracedraw-cli.exe') {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($bundle.GetEntry($name), (Join-Path $stage $name))
        }
    } finally { $bundle.Dispose() }
    $candidate = Join-Path $stage 'tracedraw-cli.exe'
    if ((Get-FileHash -LiteralPath $candidate).Hash -ne $exeHash) {
        throw 'SHA-256 файла tracedraw-cli.exe не совпадает.'
    }
    foreach ($name in 'LICENSE-MIT','LICENSE-APACHE') {
        Copy-Item -LiteralPath (Join-Path $stage $name) -Destination $folder
    }
    [IO.File]::Move($candidate, $exe)
    Write-Host 'TraceDraw CLI 0.64.1 подготовлен в tools\tracedraw\bin.'
} finally {
    foreach ($name in 'portable.zip','LICENSE-MIT','LICENSE-APACHE','tracedraw-cli.exe') {
        $item = Join-Path $stage $name
        if (Test-Path -LiteralPath $item) { Remove-Item -LiteralPath $item }
    }
    [IO.Directory]::Delete($stage)
}
