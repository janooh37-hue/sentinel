# scripts/install-portal-service.ps1
# Register (or remove) the employee page as its own Windows service via NSSM.
# The page is closed to employees until this service runs AND the tunnel sends
# its address here (deploy/cloudflared/config.yml). See "The employee page" in docs/mng.md.
#
# It faces the internet and reads uploaded files, so it runs as its own restricted account,
# NT SERVICE\GSSGPortal: it may read the checkout and write only the database, its uploads
# and its log. It cannot read the saved mailbox passwords' key.
#
# Run as Administrator, from the service checkout. Running it again repairs the registration
# and copies the staff service's environment settings again.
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
$port   = 8767
$account = "NT SERVICE\$ServiceName"
# Both programs must use one database, so the staff service's own settings decide where.
. (Join-Path $PSScriptRoot 'mng-observability.ps1')
$staffConfig = Get-MngConfig -Root $root -Service 'GSSGManager'
$data    = $staffConfig.DataDir
$logDir  = $staffConfig.ServiceLogDir
if (-not $data -or -not $logDir) { throw "Cannot read where GSSGManager keeps its data: $($staffConfig.Problems -join ', ')." }
$uploads = Join-Path $data 'portal_files'
$mailKey = Join-Path $data '.email_key'

function Get-NssmParameters([string] $Name) {
    $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$Name\Parameters"
    if (Test-Path -LiteralPath $key) { Get-ItemProperty -LiteralPath $key }
}

# nssm writes its status to stderr, which Windows PowerShell 5.1 turns into a
# terminating error under 'Stop' when the output is captured.
function Invoke-Nssm {
    $ErrorActionPreference = 'Continue'
    & $Nssm @args 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "nssm $($args[0]) $($args[1]) $($args[2]) failed (exit $LASTEXITCODE)." }
}

function Invoke-Icacls {
    $ErrorActionPreference = 'Continue'
    $output = & icacls.exe @args 2>&1
    if ($LASTEXITCODE -ne 0) { throw "icacls $($args -join ' ') failed: $output" }
}

if ($Uninstall) {
    Stop-Service -Name $ServiceName
    foreach ($path in $root, $data, $logDir, $uploads, $mailKey) {
        if (Test-Path -LiteralPath $path) { Invoke-Icacls $path /remove $account }
    }
    Invoke-Nssm remove $ServiceName confirm
    Write-Host "Removed $ServiceName." -ForegroundColor Green
    return
}

foreach ($file in $venvPy, $serve, (Join-Path $root 'backend\app\static\portal.html')) {
    if (-not (Test-Path -LiteralPath $file)) { throw "$file is missing. Run mng update first." }
}
$staff = Get-NssmParameters 'GSSGManager'
if ($null -eq $staff) { throw 'GSSGManager is not installed. Run scripts\install-service.ps1 first.' }
# Without it the page refuses to start, and NSSM would restart it forever.
$settings = @(Get-Content -LiteralPath (Join-Path $root '.env')) + @($staff.AppEnvironment) + @($staff.AppEnvironmentExtra)
if (-not ($settings -match '^\s*GSSG_PORTAL_HOST\s*=\s*[^\s#]')) {
    throw 'Set GSSG_PORTAL_HOST (e.g. helpdesk.gssg.app) in .env and run mng restart first.'
}
$installed = [bool](Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)
if ($installed) {
    $found = Get-NssmParameters $ServiceName
    if (($found.Application -and $found.Application -ine $venvPy) -or
        ($found.AppParameters -and $found.AppParameters.Trim('"') -ine $serve)) {
        throw "$ServiceName belongs to another checkout or program. Remove it there first."
    }
    Stop-Service -Name $ServiceName
}
if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { throw "Port $port is in use." }
New-Item -ItemType Directory -Force -Path $logDir, $uploads | Out-Null

if (-not $installed) { Invoke-Nssm install $ServiceName $venvPy $serve }
Invoke-Nssm set $ServiceName Application $venvPy
Invoke-Nssm set $ServiceName AppParameters $serve
Invoke-Nssm set $ServiceName AppDirectory $root
Invoke-Nssm set $ServiceName Start SERVICE_AUTO_START
Invoke-Nssm set $ServiceName AppStdout (Join-Path $logDir 'portal-stdout.log')
Invoke-Nssm set $ServiceName AppStderr (Join-Path $logDir 'portal-stderr.log')
Invoke-Nssm set $ServiceName AppRotateFiles 1
Invoke-Nssm set $ServiceName AppRotateBytes 5242880
Invoke-Nssm set $ServiceName AppExit Default Restart
Invoke-Nssm set $ServiceName AppRestartDelay 3000
Invoke-Nssm set $ServiceName Description 'GSSG employee page (helpdesk.gssg.app, 127.0.0.1:8767).'
$key = "HKLM:\SYSTEM\CurrentControlSet\Services\$ServiceName\Parameters"
foreach ($name in 'AppEnvironment', 'AppEnvironmentExtra') {
    if ($staff.$name) { Set-ItemProperty -LiteralPath $key -Name $name -Value ([string[]]$staff.$name) -Type MultiString }
    else { Remove-ItemProperty -LiteralPath $key -Name $name -ErrorAction SilentlyContinue }
}
$pageData = (Get-MngConfig -Root $root -Service $ServiceName).DataDir
if ($pageData -ine $data) { throw "The page would use $pageData, not the staff app's $data." }
& sc.exe config $ServiceName obj= $account | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Could not run $ServiceName as $account (exit $LASTEXITCODE)." }
# Inherited from the checkout's root, so each update's new files and venv stay readable.
Write-Host "Giving $account its file rights ..."
Invoke-Icacls $root /grant "${account}:(OI)(CI)RX"
Invoke-Icacls $data /grant "${account}:(OI)(CI)RX"
Invoke-Icacls $data /grant "${account}:(OI)(NP)M"   # gssg.db and the files SQLite keeps beside it
Invoke-Icacls $logDir /grant "${account}:(OI)(CI)M"
Invoke-Icacls $uploads /grant "${account}:(OI)(CI)M"
if (Test-Path -LiteralPath $mailKey) { Invoke-Icacls $mailKey /deny "${account}:(R,W,D)" }
Start-Service -Name $ServiceName

for ($i = 0; $i -lt 60; $i++) {
    if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
        Write-Host "$ServiceName is running on 127.0.0.1:$port." -ForegroundColor Green
        return
    }
    Start-Sleep -Milliseconds 500
}
throw "$ServiceName did not open port $port. Run: mng logs -Source portal"
