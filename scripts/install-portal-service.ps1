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

$serviceKey = "HKLM:\SYSTEM\CurrentControlSet\Services\$ServiceName"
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

function Assert-PageOwner {
    # Another checkout's page must survive an install or uninstall run from this one.
    $service = Get-ItemProperty -LiteralPath $serviceKey
    $found = Get-NssmParameters $ServiceName
    if ($service.ImagePath.Trim('"') -ine $Nssm -or $found.Application -ine $venvPy -or
        ([string]$found.AppParameters).Trim('"') -ine $serve) {
        throw "$ServiceName does not run this checkout's page. Use the checkout that installed it, or remove an unfinished one with: sc.exe delete $ServiceName"
    }
}

function Revoke-PageAccess {
    # Also in folders that GSSGManager used at an earlier install. Access goes before blocks.
    $folders = @((Get-NssmParameters $ServiceName).PageFolders) + @($data, $logDir) | Where-Object { $_ } | Select-Object -Unique
    $paths = @($root) + @($folders) + @($folders | ForEach-Object { Join-Path $_ 'portal_files' })
    foreach ($folder in $folders) {
        if (Test-Path -LiteralPath $folder) {
            $paths += Get-ChildItem -LiteralPath $folder -File -Force | ForEach-Object { $_.FullName }
        }
    }
    foreach ($path in $paths) {
        if (Test-Path -LiteralPath $path) { Invoke-Icacls $path /remove $account }
    }
}

function Uninstall-Page {
    if (-not (Test-Path -LiteralPath $serviceKey)) { throw "$ServiceName is not installed." }
    Assert-PageOwner
    Set-Service -Name $ServiceName -StartupType Disabled
    Stop-Service -Name $ServiceName
    Revoke-PageAccess
    Invoke-Nssm remove $ServiceName confirm
    Write-Host "Removed $ServiceName." -ForegroundColor Green
}

function Install-Page {
    $receipt = Join-Path $root 'data\mng-deploy.json'
    foreach ($file in $venvPy, $serve, (Join-Path $root 'backend\app\static\portal.html'), $receipt) {
        if (-not (Test-Path -LiteralPath $file)) { throw "$file is missing. Run mng update first." }
    }
    # As in mng: entries made on an unverified release could be lost in a rollback.
    if ((Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json).result -cne 'verified') {
        throw 'The staff release is not verified. Run mng update first.'
    }
    $staff = Get-NssmParameters 'GSSGManager'
    if ($null -eq $staff) { throw 'GSSGManager is not installed. Run scripts\install-service.ps1 first.' }
    if ((Get-Service -Name 'GSSGManager').Status -ne 'Running') { throw 'GSSGManager is stopped. Run mng start first.' }
    # Without it the page refuses to start, and NSSM would restart it forever.
    $dotenv = Join-Path $root '.env'
    $settings = @(if (Test-Path -LiteralPath $dotenv) { Get-Content -LiteralPath $dotenv }) + @($staff.AppEnvironment) + @($staff.AppEnvironmentExtra)
    if (-not ($settings -match '^\s*GSSG_PORTAL_HOST\s*=\s*[^\s#]')) {
        throw 'Set GSSG_PORTAL_HOST (e.g. helpdesk.gssg.app) in .env and run mng restart first.'
    }
    # Disabled until its account and file rights are complete: neither a reboot nor mng starts
    # a page whose installation was interrupted. Running this again completes it.
    if (Test-Path -LiteralPath $serviceKey) {
        Assert-PageOwner
        Set-Service -Name $ServiceName -StartupType Disabled
        Stop-Service -Name $ServiceName
    }
    if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { throw "Port $port is in use." }
    New-Item -ItemType Directory -Force -Path $logDir, $uploads | Out-Null

    $key = "$serviceKey\Parameters"
    if (-not (Test-Path -LiteralPath $serviceKey)) {
        # Not "nssm install": it registers an automatic service under LocalSystem.
        New-Service -Name $ServiceName -BinaryPathName "`"$Nssm`"" -StartupType Disabled | Out-Null
        New-Item -Path $key | Out-Null
        Set-ItemProperty -LiteralPath $key -Name Application -Value $venvPy -Type ExpandString
        # Not through nssm.exe: the command line loses the quotes that a path with spaces needs.
        Set-ItemProperty -LiteralPath $key -Name AppParameters -Value "`"$serve`"" -Type ExpandString
    }
    Invoke-Nssm set $ServiceName AppDirectory $root
    Invoke-Nssm set $ServiceName AppStdout (Join-Path $logDir 'portal-stdout.log')
    Invoke-Nssm set $ServiceName AppStderr (Join-Path $logDir 'portal-stderr.log')
    Invoke-Nssm set $ServiceName AppRotateFiles 1
    Invoke-Nssm set $ServiceName AppRotateBytes 5242880
    Invoke-Nssm set $ServiceName AppExit Default Restart
    Invoke-Nssm set $ServiceName AppRestartDelay 3000
    Invoke-Nssm set $ServiceName Description 'GSSG employee page (helpdesk.gssg.app, 127.0.0.1:8767).'
    foreach ($name in 'AppEnvironment', 'AppEnvironmentExtra') {
        if ($staff.$name) { Set-ItemProperty -LiteralPath $key -Name $name -Value ([string[]]$staff.$name) -Type MultiString }
        else { Remove-ItemProperty -LiteralPath $key -Name $name -ErrorAction SilentlyContinue }
    }
    $pageData = (Get-MngConfig -Root $root -Service $ServiceName).DataDir
    if ($pageData -ine $data) { throw "The page would use $pageData, not the staff app's $data." }
    & sc.exe config $ServiceName obj= $account | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not run $ServiceName as $account (exit $LASTEXITCODE)." }
    Write-Host "Giving $account its file rights ..."
    Revoke-PageAccess
    Set-ItemProperty -LiteralPath $key -Name PageFolders -Value ([string[]]@($data, $logDir)) -Type MultiString
    # The blocks come first, so no moment exists without them. They stay on a file when mng
    # replaces it. The staff app makes the mailbox key on first use, so make it now.
    if (-not (Test-Path -LiteralPath $mailKey)) {
        $env:GSSG_DATA_DIR = $data
        & $venvPy -c "import sys; sys.path.insert(0, sys.argv[1]); from app.core.crypto import encrypt; encrypt('x')" (Join-Path $root 'backend')
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $mailKey)) { throw "Could not create $mailKey." }
    }
    Invoke-Icacls $mailKey /deny "${account}:F"
    # SQLite makes its -wal and -shm files again after each stop, so the page needs to write new
    # files in this folder. Everything else already in it stays read-only.
    Get-ChildItem -LiteralPath $data -File -Force |
        Where-Object { $_.Name -notin 'gssg.db', 'gssg.db-wal', 'gssg.db-shm', '.email_key' } |
        ForEach-Object { Invoke-Icacls $_.FullName /deny "${account}:(WD,AD,WEA,WA,DE)" }
    # Inherited from the checkout's root, so each update's new files and venv stay readable.
    Invoke-Icacls $root /grant "${account}:(OI)(CI)RX"
    Invoke-Icacls $data /grant "${account}:(OI)(CI)RX"
    Invoke-Icacls $data /grant "${account}:(OI)(NP)M"
    Invoke-Icacls $logDir /grant "${account}:(OI)(CI)M"
    Invoke-Icacls $uploads /grant "${account}:(OI)(CI)M"
    Set-Service -Name $ServiceName -StartupType Automatic
    Start-Service -Name $ServiceName

    for ($i = 0; $i -lt 60; $i++) {
        if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
            Write-Host "$ServiceName is running on 127.0.0.1:$port." -ForegroundColor Green
            return
        }
        Start-Sleep -Milliseconds 500
    }
    throw "$ServiceName did not open port $port. Run: mng logs -Source portal"
}

# The lock of every mng command that changes the service or its files.
try { $lock = [IO.File]::Open((Join-Path $root 'data\mng.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
catch [IO.IOException] { throw 'An mng operation is running. Try again when it has finished.' }
try { if ($Uninstall) { Uninstall-Page } else { Install-Page } } finally { $lock.Dispose() }
