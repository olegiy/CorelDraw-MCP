param([Parameter(Mandatory=$true)][string]$Manifest)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$directory = Split-Path -Parent $Manifest
$rows = (Get-Content -LiteralPath $Manifest -Raw -Encoding UTF8 | ConvertFrom-Json).rows
$font = [Drawing.Font]::new('Segoe UI', 13, [Drawing.FontStyle]::Regular, [Drawing.GraphicsUnit]::Pixel)
$ink = [Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(26, 42, 52))
try {
    foreach ($row in $rows) {
        if ($row.source -notmatch '^preview-\d+\.png$' -or $row.output -notmatch '^report-\d+\.png$' -or
            @($row.lines).Count -ne 3) { throw 'Invalid caption manifest.' }
        $image = [Drawing.Image]::FromFile((Join-Path $directory $row.source))
        try {
            $scale = [math]::Min(400.0 / $image.Width, 245.0 / $image.Height)
            $width = [math]::Max(1, [int][math]::Round($image.Width * $scale))
            $height = [math]::Max(1, [int][math]::Round($image.Height * $scale))
            $bitmap = [Drawing.Bitmap]::new([math]::Max(360, $width + 32), $height + 91)
            try {
                $canvas = [Drawing.Graphics]::FromImage($bitmap)
                try {
                    $canvas.Clear([Drawing.Color]::White)
                    $canvas.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                    $canvas.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
                    $canvas.DrawImage($image, [int](($bitmap.Width - $width) / 2), 12, $width, $height)
                    for ($line = 0; $line -lt $row.lines.Count; $line++) {
                        $canvas.DrawString([string]$row.lines[$line], $font, $ink, 16, ($height + 19 + 21 * $line))
                    }
                    $bitmap.Save((Join-Path $directory $row.output), [Drawing.Imaging.ImageFormat]::Png)
                } finally { $canvas.Dispose() }
            } finally { $bitmap.Dispose() }
        } finally { $image.Dispose() }
    }
} finally {
    $font.Dispose()
    $ink.Dispose()
}
