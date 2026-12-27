param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$')]
  [string]$Version,

  [string]$Notes = "Release v$Version",
  [string]$Repo = "qwer01072021/harness",
  [string]$KeyPath = "$env:USERPROFILE\.tauri\strata-desktop-lite.key",
  [string]$VcVars = "E:\VSC++\VC\Auxiliary\Build\vcvars64.bat"
)

$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

if (-not (Test-Path $KeyPath)) {
  throw "Signing private key not found: $KeyPath"
}

# 1. Sync version in package.json, src-tauri/tauri.conf.json, src-tauri/Cargo.toml (UTF-8 without BOM)
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

$pkgPath = Join-Path $Root "package.json"
$pkg = Get-Content -Raw -Encoding UTF8 $pkgPath | ConvertFrom-Json
$pkg.version = $Version
[System.IO.File]::WriteAllText($pkgPath, ($pkg | ConvertTo-Json -Depth 10) + "`n", $utf8NoBom)

$confPath = Join-Path $Root "src-tauri\tauri.conf.json"
$conf = Get-Content -Raw -Encoding UTF8 $confPath | ConvertFrom-Json
$conf.version = $Version
[System.IO.File]::WriteAllText($confPath, ($conf | ConvertTo-Json -Depth 10) + "`n", $utf8NoBom)

$cargoPath = Join-Path $Root "src-tauri\Cargo.toml"
$cargoRaw = Get-Content -Raw -Encoding UTF8 $cargoPath
$cargoUpdated = [regex]::Replace($cargoRaw, '(?m)^version\s*=\s*"[^"]+"', "version = `"$Version`"", 1)
[System.IO.File]::WriteAllText($cargoPath, $cargoUpdated, $utf8NoBom)

Write-Host "[release] Synced version to $Version"

# 2. Frontend check
node tests/check-frontend.mjs
if ($LASTEXITCODE -ne 0) { throw "Frontend check failed" }

# 3. Signed Tauri build
$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content -Raw $KeyPath
if (-not $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
  $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""
}
if (Test-Path $VcVars) {
  cmd.exe /c "call `"$VcVars`" && npm run build"
} else {
  npm run build
}
if ($LASTEXITCODE -ne 0) { throw "Tauri build failed" }

# 4. Generate latest.json for GitHub Releases
$nsisDir = Join-Path $Root "src-tauri\target\release\bundle\nsis"
$sigFile = Get-ChildItem -Path $nsisDir -Filter "*_${Version}_x64-setup*.sig" | Select-Object -First 1
if (-not $sigFile) {
  $sigFile = Get-ChildItem -Path $nsisDir -Filter "*.sig" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
}
if (-not $sigFile) {
  throw "No .sig file found under $nsisDir"
}

$assetPath = $sigFile.FullName.Substring(0, $sigFile.FullName.Length - 4)
$assetName = [System.IO.Path]::GetFileName($assetPath)
$sigText = (Get-Content -Raw $sigFile.FullName).Trim()
# GitHub Releases normalizes spaces in uploaded asset filenames to dots.
$ghAssetName = $assetName -replace ' ', '.'
$encodedAsset = [System.Uri]::EscapeDataString($ghAssetName)

$manifest = [ordered]@{
  version  = $Version
  notes    = $Notes
  pub_date = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  platforms = [ordered]@{
    "windows-x86_64" = [ordered]@{
      signature = $sigText
      url       = "https://github.com/$Repo/releases/download/v$Version/$encodedAsset"
    }
  }
}

$latestPath = Join-Path $Root "latest.json"
[System.IO.File]::WriteAllText($latestPath, ($manifest | ConvertTo-Json -Depth 6) + "`n", $utf8NoBom)

Write-Host "[release] Built and signed: $assetPath"
Write-Host "[release] Generated: $latestPath"
Write-Host "[release] Upload '$assetName', '$($sigFile.Name)', and 'latest.json' to GitHub Release tag v$Version."
