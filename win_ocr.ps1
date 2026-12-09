param(
    [Parameter(Mandatory=$true)][string]$ImagePath
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRT($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}

[Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null

$fs = [System.IO.File]::OpenRead((Resolve-Path $ImagePath).Path)
try {
    $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fs)
    $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) ([Windows.Graphics.Imaging.SoftwareBitmap])
} finally {
    $fs.Dispose()
}

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
    $lang = [Windows.Globalization.Language]::new("en-US")
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
}
if ($null -eq $engine) {
    throw "Windows OCR engine unavailable"
}

$ocrResult = Await-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

# Reconstruct rows using word BoundingRect Y-centers so left item names and right prices stay aligned
$allWords = @()
foreach ($line in $ocrResult.Lines) {
    foreach ($w in $line.Words) {
        $rect = $w.BoundingRect
        $allWords += [PSCustomObject]@{
            Text = $w.Text
            X = [double]$rect.X
            Y = [double]($rect.Y + ($rect.Height / 2.0))
            H = [double]$rect.Height
        }
    }
}

if ($allWords.Count -eq 0) {
    exit 0
}

$sorted = $allWords | Sort-Object Y, X
$rows = @()
$currentRow = @()
$currentY = $sorted[0].Y
$currentH = [Math]::Max(10.0, $sorted[0].H)

foreach ($w in $sorted) {
    $tol = [Math]::Max(8.0, $currentH * 0.58)
    if ([Math]::Abs($w.Y - $currentY) -le $tol) {
        $currentRow += $w
        $currentY = (($currentY * ($currentRow.Count - 1)) + $w.Y) / $currentRow.Count
        $currentH = ($currentH + $w.H) / 2.0
    } else {
        $rows += ,($currentRow | Sort-Object X)
        $currentRow = @($w)
        $currentY = $w.Y
        $currentH = [Math]::Max(10.0, $w.H)
    }
}
if ($currentRow.Count -gt 0) {
    $rows += ,($currentRow | Sort-Object X)
}

foreach ($r in $rows) {
    $lineText = ($r | ForEach-Object { $_.Text }) -join " "
    Write-Output $lineText
}
