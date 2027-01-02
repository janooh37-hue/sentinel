# scripts/install-portal-service.ps1
# Register (or remove) the employee page as its own Windows service via NSSM.
# The page is closed to employees until this service runs AND the tunnel sends
# its address here (deploy/cloudflared/config.yml). See "The employee page" in docs/mng.md.
#
# Run as Administrator, from the service checkout.
# Install:   powershell -ExecutionPolicy Bypass -File .\scripts\install-portal-service.ps1
# Uninstall: powershell -ExecutionPolicy Bypass -File .\scripts\install-portal-service.ps1 -Uninstall

[CmdletBinding()]
param(
    [string] $ServiceName = 'GSSGPortal',   # scripts/mng.ps1 stops and starts it by this name
    [string] $Nssm        = 'C:\Tools\nssm\nssm-2.24\win64\nssm.exe',
    [switch] $Uninstall
)

$ErrorActionPreference = 'Stop'

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$pr = New-Object Security.Principal.WindowsPrincipal($id)
if (-not $pr.IsInRole([Security.Principal.WindowsBuiltinRole]::Administrator)) {
    throw 'Run this script from an elevated (Administrator) PowerShell.'
}
if (-not (Test-Path $Nssm)) { throw "NSSM not found at $Nssm." }

$root   = Split-Path -Parent $PSScriptRoot
$venvPy = Join-Path $root 'venv\Scripts\python.exe'
$serve  = Join-Path $root 'backend\serve_portal.py'
$logDir = Join-Path $root 'data\logs'
$port   = 8767

# nssm writes its status to stderr, which Windows PowerShell 5.1 turns into a
# terminating error under 'Stop' when the output is captured.
function Invoke-Nssm {
    $ErrorActionPreference = 'Continue'
    & $Nssm @args 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "nssm $($args[0]) $($args[1]) $($args[2]) failed (exit $LASTEXITCODE)." }
}

if ($Uninstall) {
    Stop-Service -Name $ServiceName
    Invoke-Nssm remove $ServiceName confirm
    Write-Host "Removed $ServiceName." -ForegroundColor Green
    return
}

foreach ($file in $venvPy, $serve, (Join-Path $root 'backend\app\static\portal.html')) {
    if (-not (Test-Path -LiteralPath $file)) { throw "$file is missing. Run mng update first." }
}
# Without it the page refuses to start, and NSSM would restart it forever.
if (-not (Select-String -LiteralPath (Join-Path $root '.env') -Pattern '^\s*GSSG_PORTAL_HOST\s*=\s*[^\s#]' -Quiet)) {
    throw 'Set GSSG_PORTAL_HOST (e.g. helpdesk.gssg.app) in .env and run mng restart first.'
}
if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) { throw "$ServiceName is already installed." }
if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { throw "Port $port is in use." }
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

Invoke-Nssm install $ServiceName $venvPy $serve
Invoke-Nssm set $ServiceName AppDirectory $root
Invoke-Nssm set $ServiceName Start SERVICE_AUTO_START
Invoke-Nssm set $ServiceName AppStdout (Join-Path $logDir 'portal-stdout.log')
Invoke-Nssm set $ServiceName AppStderr (Join-Path $logDir 'portal-stderr.log')
Invoke-Nssm set $ServiceName AppExit Default Restart
Invoke-Nssm set $ServiceName AppRestartDelay 3000
Invoke-Nssm set $ServiceName Description 'GSSG employee page (helpdesk.gssg.app, 127.0.0.1:8767).'
Start-Service -Name $ServiceName

for ($i = 0; $i -lt 60; $i++) {
    if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
        Write-Host "$ServiceName is running on 127.0.0.1:$port." -ForegroundColor Green
        return
    }
    Start-Sleep -Milliseconds 500
}
throw "$ServiceName did not open port $port. Read $logDir\portal-stderr.log."
