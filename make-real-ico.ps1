Add-Type -AssemblyName System.Drawing

$srcPath = "C:\Users\copar\Desktop\velox-logo.png"
$outIco  = "C:\Users\copar\Desktop\1e5e8945\desktop\velox-real.ico"
$squarePng = "C:\Users\copar\Desktop\1e5e8945\desktop\logo-square-real.png"

$img = [System.Drawing.Image]::FromFile($srcPath)

function Trim-Transparent([System.Drawing.Image]$image) {
    $bmp = New-Object System.Drawing.Bitmap($image)
    $minX = $bmp.Width; $minY = $bmp.Height; $maxX = 0; $maxY = 0
    for ($y = 0; $y -lt $bmp.Height; $y++) {
        for ($x = 0; $x -lt $bmp.Width; $x++) {
            $px = $bmp.GetPixel($x, $y)
            if ($px.A -gt 10) {
                if ($x -lt $minX) { $minX = $x }
                if ($y -lt $minY) { $minY = $y }
                if ($x -gt $maxX) { $maxX = $x }
                if ($y -gt $maxY) { $maxY = $y }
            }
        }
    }
    if ($maxX -le $minX -or $maxY -le $minY) { return $bmp }
    $rect = [System.Drawing.Rectangle]::FromLTRB($minX, $minY, $maxX + 1, $maxY + 1)
    $crop = $bmp.Clone($rect, $bmp.PixelFormat)
    return $crop
}

$trimmed = Trim-Transparent $img

$canvas = New-Object System.Drawing.Bitmap(512, 512, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($canvas)
$g.Clear([System.Drawing.Color]::Transparent)
$g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality

$scale1 = [Math]::Min(512 / $trimmed.Width, 512 / $trimmed.Height)
$scale = [Math]::Min($scale1, 360 / [Math]::Max($trimmed.Width, $trimmed.Height))
$tw = [int]($trimmed.Width * $scale)
$th = [int]($trimmed.Height * $scale)
$tx = [int]((512 - $tw) / 2)
$ty = [int]((512 - $th) / 2)
$g.DrawImage($trimmed, $tx, $ty, $tw, $th)
$g.Dispose()
$canvas.Save($squarePng, [System.Drawing.Imaging.ImageFormat]::Png)
$canvas.Dispose()
$trimmed.Dispose()
$img.Dispose()

$sizes = @(16, 32, 48, 64, 128, 256)
$iconEntries = New-Object System.Collections.Generic.List[byte]
$iconImageData = New-Object System.Collections.Generic.List[byte]
$offset = 6 + $sizes.Count * 16

foreach ($size in $sizes) {
    $src = [System.Drawing.Image]::FromFile($squarePng)
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($src, 0, 0, $size, $size)
    $g.Dispose()

    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngBytes = $ms.ToArray()
    $ms.Dispose()
    $bmp.Dispose()
    $src.Dispose()

    $widthByte = if ($size -eq 256) { 0 } else { $size }
    $heightByte = if ($size -eq 256) { 0 } else { $size }
    $iconEntries.Add($widthByte)
    $iconEntries.Add($heightByte)
    $iconEntries.Add(0)
    $iconEntries.Add(0)
    $iconEntries.Add(0); $iconEntries.Add(1)
    $iconEntries.Add(32); $iconEntries.Add(0)

    $lenBytes = [BitConverter]::GetBytes([int32]$pngBytes.Length)
    $offBytes = [BitConverter]::GetBytes([int32]$offset)
    foreach ($b in $lenBytes) { $iconEntries.Add($b) }
    foreach ($b in $offBytes) { $iconEntries.Add($b) }

    $offset += $pngBytes.Length

    foreach ($b in $pngBytes) { $iconImageData.Add($b) }
}

$msOut = New-Object System.IO.MemoryStream
$writer = New-Object System.IO.BinaryWriter($msOut)
$writer.Write([int16]0)
$writer.Write([int16]1)
$writer.Write([int16]$sizes.Count)
foreach ($b in $iconEntries) { $writer.Write($b) }
foreach ($b in $iconImageData) { $writer.Write($b) }
$writer.Flush()

$fileStream = New-Object System.IO.FileStream($outIco, [System.IO.FileMode]::Create)
$msOut.WriteTo($fileStream)
$fileStream.Close()
$writer.Close()
$msOut.Dispose()

Write-Output "Wrote $outIco"
Write-Output "Wrote $squarePng"
