# scripts/build.ps1
# Build the web assets served by GSSG Manager.
#   1. Dump the OpenAPI schema unless -SkipOpenApi is set.
#   2. Generate API types from the available schema and build the frontend.
#   3. Replace backend/app/static with frontend/dist.
# Use -SkipFrontend to skip both steps 2 and 3.

[CmdletBinding()]
param(
    [switch] $SkipFrontend,
    [switch] $SkipOpenApi,
    [int]    $MaxBundleKB = 5120    # warn if JS assets exceed this (5 MB)
)

$ErrorActionPreference = 'Stop'

$root        = Split-Path -Parent $PSScriptRoot
$frontendDir = Join-Path $root 'frontend'
$staticDir   = Join-Path $root 'backend\app\static'
$venvPy      = Join-Path $root 'venv\Scripts\python.exe'

if (-not $SkipOpenApi) {
    if (-not (Test-Path $venvPy)) {
        throw "venv Python not found at $venvPy. Recreate with: uv venv --python 3.12 venv"
    }
    Write-Host "[1/3] Dumping OpenAPI schema ..." -ForegroundColor Cyan
    & $venvPy -X utf8 (Join-Path $root 'scripts\dump_openapi.py')
    if ($LASTEXITCODE -ne 0) { throw "OpenAPI dump failed" }
} else {
    Write-Host "[1/3] OpenAPI dump skipped (-SkipOpenApi)." -ForegroundColor DarkGray
}

if (-not $SkipFrontend) {
    Write-Host "[2/3] Building frontend ..." -ForegroundColor Cyan
    Push-Location $frontendDir
    try {
        if (Test-Path (Join-Path $root 'backend\openapi.json')) {
            pnpm run gen:api
            if ($LASTEXITCODE -ne 0) { throw "openapi-typescript generation failed" }
        }
        pnpm run build
        if ($LASTEXITCODE -ne 0) { throw "pnpm run build failed" }
    } finally {
        Pop-Location
    }

    $distDir = Join-Path $frontendDir 'dist'
    if (-not (Test-Path $distDir)) { throw "Expected frontend build output not found at $distDir" }

    Write-Host "[3/3] Copying dist -> backend/app/static ..." -ForegroundColor Cyan
    if (Test-Path $staticDir) {
        Get-ChildItem -Path $staticDir -Force | Remove-Item -Recurse -Force
    } else {
        New-Item -ItemType Directory -Path $staticDir | Out-Null
    }
    Copy-Item -Path (Join-Path $distDir '*') -Destination $staticDir -Recurse -Force

    $assetsDir = Join-Path $staticDir 'assets'
    if (Test-Path $assetsDir) {
        $totalKB = (Get-ChildItem $assetsDir -File | Measure-Object -Property Length -Sum).Sum / 1KB
        $totalKB = [math]::Round($totalKB, 1)
        Write-Host ("    Bundle size: {0} KB" -f $totalKB) -ForegroundColor Cyan
        if ($totalKB -gt $MaxBundleKB) {
            Write-Warning "Bundle size $totalKB KB exceeds budget $MaxBundleKB KB."
        }
    }
} else {
    Write-Host "[2/3] Frontend build skipped (-SkipFrontend)." -ForegroundColor DarkGray
    Write-Host "[3/3] Static copy skipped (-SkipFrontend)." -ForegroundColor DarkGray
}

Write-Host "Build complete." -ForegroundColor Green
