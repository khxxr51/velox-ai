Add-Type -AssemblyName System.Drawing

$srcPath  = "C:\Users\copar\Desktop\velox-logo.png"
$outDir   = "C:\Users\copar\Desktop\1e5e8945\desktop"
$squarePn = "$outDir\logo-square-max.png"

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

$img  = [System.Drawing.Image]::FromFile($srcPath)
$trim = Trim-Transparent $img

$canvasSize = 256
$fillSize   = 246   # 96% of 256

$canvas = New-Object System.Drawing.Bitmap($canvasSize, $canvasSize, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($canvas)
$g.Clear([System.Drawing.Color]::Transparent)
$g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality

$scale = [Math]::Min($fillSize / $trim.Width, $fillSize / $trim.Height)
$tw = [int]($trim.Width * $scale)
$th = [int]($trim.Height * $scale)
$tx = [int](($canvasSize - $tw) / 2)
$ty = [int](($canvasSize - $th) / 2)
$g.DrawImage($trim, $tx, $ty, $tw, $th)
$g.Dispose()
$canvas.Save($squarePn, [System.Drawing.Imaging.ImageFormat]::Png)
$canvas.Dispose()
$trim.Dispose()
$img.Dispose()

function Build-PngMax($sourcePng, $outPng, $canvasSize) {
    $fillSize = [int][Math]::Round($canvasSize * 0.96)
    $src = [System.Drawing.Image]::FromFile($sourcePng)
    $canvas = New-Object System.Drawing.Bitmap($canvasSize, $canvasSize, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($canvas)
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality

    $scale = [Math]::Min($fillSize / $src.Width, $fillSize / $src.Height)
    $tw = [int]($src.Width * $scale)
    $th = [int]($src.Height * $scale)
    $tx = [int](($canvasSize - $tw) / 2)
    $ty = [int](($canvasSize - $th) / 2)
    $g.DrawImage($src, $tx, $ty, $tw, $th)
    $g.Dispose()
    $canvas.Save($outPng, [System.Drawing.Imaging.ImageFormat]::Png)
    $canvas.Dispose()
    $src.Dispose()
    Write-Output "Wrote $outPng ($canvasSize x $canvasSize, fill $fillSize)"
}

function Build-Ico($sourcePng, $outIco) {
    $src = [System.Drawing.Image]::FromFile($sourcePng)
    $sizes = @(16, 32, 48, 64, 128, 256)
    $iconEntries = New-Object System.Collections.Generic.List[byte]
    $iconImageData = New-Object System.Collections.Generic.List[byte]
    $offset = 6 + $sizes.Count * 16

    foreach ($size in $sizes) {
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

        $widthByte  = if ($size -eq 256) { 0 } else { $size }
        $heightByte = if ($size -eq 256) { 0 } else { $size }
        $iconEntries.Add($widthByte);  $iconEntries.Add($heightByte)
        $iconEntries.Add(0);           $iconEntries.Add(0)
        $iconEntries.Add(0);           $iconEntries.Add(1)
        $iconEntries.Add(32);          $iconEntries.Add(0)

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
    $src.Dispose()

    Write-Output "Wrote $outIco"
}

$webRoot = "C:\Users\copar\Desktop\1e5e8945\public\icons"
Build-PngMax $squarePn "$webRoot\icon-192.png" 192
Build-PngMax $squarePn "$webRoot\icon-512.png" 512

$icoFiles = @(
    "$outDir\velox-crystal-v4.ico",
    "$outDir\velox-real.ico",
    "$outDir\icon.ico"
)
foreach ($ico in $icoFiles) {
    Build-Ico $squarePn $ico
}

# ---- Copy to dist app + favicon (icon already maximized at 96%) ----
$distIco = "C:\Users\copar\Desktop\1e5e8945\desktop-dist\Velox-AI-win32-x64\resources\app\velox-real.ico"
$favicon = "C:\Users\copar\Desktop\1e5e8945\public\favicon.ico"
Copy-Item "$outDir\velox-real.ico" -Destination $distIco -Force
Copy-Item "$outDir\velox-real.ico" -Destination $favicon -Force
Write-Output "Copied velox-real.ico -> $distIco"
Write-Output "Copied velox-real.ico -> $favicon"

# ---- Update desktop shortcut icon ----
$lnk = "C:\Users\copar\Desktop\Velox AI.lnk"
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($lnk)
$shortcut.IconLocation = "$outDir\velox-crystal-v4.ico,0"
$shortcut.Save()
Write-Output "Updated shortcut icon -> $lnk"

# ---- Restart Velox-AI.exe and explorer.exe ----
Stop-Process -Name Velox-AI -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
Start-Process "C:\Users\copar\Desktop\1e5e8945\desktop-dist\Velox-AI-win32-x64\Velox-AI.exe"
Stop-Process -Name explorer -Force -ErrorAction SilentlyContinue
Start-Process explorer
Write-Output "Restarted Velox-AI.exe and explorer.exe"

Write-Output "Done. Square PNG: $squarePn"
