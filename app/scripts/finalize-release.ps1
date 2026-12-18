param(
  [switch]$IncludeDeps
)

$ErrorActionPreference = "Stop"
$appRoot = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $appRoot ".nsh\out\PixWit"
$exePath = Join-Path $outDir "PixWit.exe"
$issPath = Join-Path $appRoot ".nsh\out\PixWit.iss"
$manifestPath = Join-Path $appRoot "assets\PixWit.manifest"

if (-not (Test-Path $exePath)) {
  throw "Packaged executable not found at $exePath. Run 'nsh package --target windows' first."
}

# 1. Embed PerMonitorV2 + longPathAware manifest when Windows SDK mt.exe is available
$mt = Get-Command mt.exe -ErrorAction SilentlyContinue
if (-not $mt) {
  $kitMt = Get-ChildItem -Path "C:\Program Files (x86)\Windows Kits\10\bin\*\x64\mt.exe" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
  if ($kitMt) { $mt = $kitMt.FullName }
} else {
  $mt = $mt.Source
}

if ($mt -and (Test-Path $manifestPath)) {
  Write-Host "Embedding longPathAware manifest via $mt..."
  & $mt -nologo -manifest $manifestPath -outputresource:"$exePath;#1"
} else {
  Write-Host "Skipping mt.exe manifest embed (mt.exe not found in PATH or Windows Kits)."
}

# 2. Bundle portable external dependencies (FFmpeg + ONNX Runtime + PP-OCR models) if requested
if ($IncludeDeps) {
  $localData = Join-Path $env:LOCALAPPDATA "PixWit"
  $depFiles = @("ffmpeg.exe", "ffprobe.exe", "onnxruntime.dll", "det.onnx", "rec.onnx", "ocr_dict.txt", "PP-OCRv6_det_tiny.onnx", "PP-OCRv6_rec_tiny.onnx", "ppocrv5_dict.txt")
  foreach ($name in $depFiles) {
    $src = Join-Path $localData $name
    $srcModels = Join-Path (Join-Path $localData "models") $name
    if (Test-Path $src) {
      Copy-Item -Force $src (Join-Path $outDir $name)
      Write-Host "Bundled $name"
    } elseif (Test-Path $srcModels) {
      Copy-Item -Force $srcModels (Join-Path $outDir $name)
      Write-Host "Bundled models/$name"
    }
  }
}

# 3. Patch Inno Setup script (.iss) to clean HKCU file associations on uninstall
if (Test-Path $issPath) {
  $iss = Get-Content -Raw -Encoding UTF8 $issPath
  if ($iss -notmatch "Software\\Classes\\PixWit\.Image") {
    $uninstallBlock = @"

[UninstallRun]
Filename: "{sys}\reg.exe"; Parameters: "delete HKCU\Software\PixWit /f"; Flags: runhidden
Filename: "{sys}\reg.exe"; Parameters: "delete HKCU\Software\Classes\PixWit.Image /f"; Flags: runhidden
Filename: "{sys}\reg.exe"; Parameters: "delete HKCU\Software\Classes\Applications\PixWit.exe /f"; Flags: runhidden
Filename: "{sys}\reg.exe"; Parameters: "delete HKCU\Software\RegisteredApplications /v PixWit /f"; Flags: runhidden
"@
    Set-Content -Path $issPath -Value ($iss.TrimEnd() + "`r`n" + $uninstallBlock) -Encoding UTF8
    Write-Host "Patched uninstall HKCU registry cleanup into $issPath"
  } else {
    Write-Host "Uninstall HKCU cleanup already present in $issPath"
  }
}
