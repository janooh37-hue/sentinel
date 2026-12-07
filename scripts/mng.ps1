<#
.SYNOPSIS
    mng - GSSG Manager service control + health CLI.

.DESCRIPTION
    One friendly command to run, inspect, and update the GSSG Manager backend
    (the "GSSGManager" Windows service running backend\serve.py).

    Usage:
        mng                 # status (default)
        mng status          # service state, health, uptime, version, RAM, URL
        mng doctor          # read-only diagnosis with next steps (also: docter)
        mng health          # quick up/down + version + uptime
        mng start           # start the service          (elevates if needed)
        mng stop            # stop the service            (elevates if needed)
        mng restart         # restart the service         (elevates if needed)
        mng build           # rebuild and publish frontend in a non-service checkout
        mng deploy          # recover or rebuild the checked-out canonical main release
        mng update          # fetch and verify canonical main, then deploy that exact SHA
        mng update -Force   # CI gate exception only (also accepted by deploy)
        mng logs            # app logs (-Source, -Level, -Since, -Tail, -Follow)
        mng open            # open the app in the default browser
        mng help            # this help

.NOTES
    Service : GSSGManager  (NSSM)  ->  venv\Scripts\python.exe backend\serve.py
    Health  : GET /api/v1/system/health
    Build   : uses `pnpm run build` with the committed api.types.ts (no schema
              regeneration) - see the note in `mng help`.
#>

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('status', 'doctor', 'docter', 'health', 'start', 'stop', 'restart', 'build',
        'deploy', 'update', 'logs', 'warnings', 'errors', 'open', 'help')]
    [string] $Command = 'status',

    [ValidateRange(0, 5000)]
    [int] $Tail = 40,
    [switch] $Stderr,
    [switch] $Json,
    [ValidateSet('app', 'stdout', 'stderr', 'events')]
    [string] $Source = 'app',
    [ValidateSet('Debug', 'Info', 'Warning', 'Error', 'Critical')]
    [string] $Level,
    [string] $Since,
    [switch] $Follow,
    [switch] $Force,
    [switch] $FromElevation     # internal: set when relaunched elevated
)

$ErrorActionPreference = 'Stop'

# -- Paths / constants --------------------------------------------------------
$Service     = 'GSSGManager'
$Root        = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'mng-observability.ps1')
$FrontendDir = Join-Path $Root 'frontend'
$StaticDir   = Join-Path $Root 'backend\app\static'
$DistDir     = Join-Path $FrontendDir 'dist'
$ReleaseDir  = Join-Path $Root 'data'
$ReceiptPath = Join-Path $ReleaseDir 'mng-deploy.json'
$BundlePath  = Join-Path $ReleaseDir 'mng-frontend.json'
$Python      = Join-Path $Root 'venv\Scripts\python.exe'
$GitHubRepo  = 'janooh37-hue/sentinel'

# Free commit (MB) the frontend build needs. `tsc -b` peaks a few hundred MB and
# `vite build` ~1 GB on this project; 1800 leaves margin for the service and OS.
$MinBuildMB  = 1800

# -- Small helpers ------------------------------------------------------------
function Use-MngMutation([scriptblock] $Action) {
    [IO.Directory]::CreateDirectory($ReleaseDir) | Out-Null
    try {
        $lock = [IO.File]::Open((Join-Path $ReleaseDir 'mng.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [IO.IOException] {
        throw 'Another mng operation holds the release lock, or the lock is unavailable.'
    }
    try { & $Action } finally { $lock.Dispose() }
}

function Move-MngFile([string] $Temporary, [string] $Destination) {
    if ([IO.File]::Exists($Destination)) {
        [IO.File]::Replace($Temporary, $Destination, [NullString]::Value)
    } else {
        [IO.File]::Move($Temporary, $Destination)
    }
}

function Write-MngState([string] $Path, $Value) {
    $temporary = "$Path.$([Guid]::NewGuid().ToString('N')).tmp"
    try {
        [IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 9))
        Move-MngFile $temporary $Path
    } finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
}

function Read-MngState([string] $Path) {
    if ([IO.File]::Exists($Path)) {
        try { return [IO.File]::ReadAllText($Path) | ConvertFrom-Json }
        catch { throw 'Invalid mng release metadata; inspect the private data directory before retrying.' }
    }
}

function Read-MngBundleState {
    try { return Read-MngState $BundlePath }
    catch { return $null } # Rebuild rather than relying on unreadable prior bundle evidence.
}

function Set-MngStage($Receipt, [string] $Stage, [string] $Detail) {
    $Receipt.stage = $Stage
    $Receipt.detail = $Detail
    $Receipt.updated_utc = [datetime]::UtcNow.ToString('o')
    Write-MngState $ReceiptPath $Receipt
    Write-Host "  ${Stage}: $Detail" -ForegroundColor Cyan
}

function Invalidate-MngReceipt([string] $Reason) {
    $receipt = Read-MngState $ReceiptPath
    if ($receipt) {
        $receipt.listener_pid = $null
        $receipt.listener_started_utc = $null
        $receipt.updated_utc = [datetime]::UtcNow.ToString('o')
        $receipt.detail = $Reason
        Write-MngState $ReceiptPath $receipt
    }
}

function Get-Commit {
    # Windows refuses new page commits once the system-wide commit charge reaches
    # the commit limit (physical RAM + pagefile). On this 8 GB host that ceiling -
    # not node's own 2 GB heap cap - is what kills the frontend build: V8 aborts
    # inside its allocator and dumps a raw native stack trace with exit 134.
    # Win32_OperatingSystem is used instead of Get-Counter because performance
    # counter names are localized and would break on a non-English Windows.
    $os      = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
    $limitMB = [int] ($os.TotalVirtualMemorySize / 1KB)   # commit limit
    $availMB = [int] ($os.FreeVirtualMemory      / 1KB)   # commit available
    $usedPct = if ($limitMB -gt 0) { [math]::Round(100 * ($limitMB - $availMB) / $limitMB, 1) } else { 0 }
    return [pscustomobject]@{ AvailableMB = $availMB; LimitMB = $limitMB; UsedPct = $usedPct }
}

function Get-TopCommitters([int] $count = 4) {
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Sort-Object PrivatePageCount -Descending | Select-Object -First $count |
        ForEach-Object { '{0} (pid {1}) {2:N0} MB' -f $_.Name, $_.ProcessId, ($_.PrivatePageCount / 1MB) }
}

function Assert-BuildMemory {
    $m = Get-Commit
    if ($m.AvailableMB -ge $MinBuildMB) {
        Write-Host ('  Memory OK - {0:N0} MB commit available.' -f $m.AvailableMB) -ForegroundColor DarkGray
        return
    }
    Write-Host ('  Only {0:N0} MB commit available ({1}% of {2:N0} MB used); build needs ~{3:N0} MB.' -f
        $m.AvailableMB, $m.UsedPct, $m.LimitMB, $MinBuildMB) -ForegroundColor Yellow


    $msg = 'not enough memory to build: {0:N0} MB commit available, need ~{1:N0} MB. ' -f $m.AvailableMB, $MinBuildMB
    $msg += 'Close what you can, then rerun: mng deploy. Largest consumers: '
    $msg += (Get-TopCommitters) -join '; '
    throw $msg
}


function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal] $id).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-Admin([string] $verb) {
    if (Test-Admin) { return }
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    if ($FromElevation -or -not [Environment]::UserInteractive -or $session -eq 0 -or
        $env:SSH_CONNECTION -or $env:SSH_CLIENT -or [Console]::IsInputRedirected -or
        ([Environment]::GetCommandLineArgs() -like '-NonI*')) {
        throw "'$verb' needs administrator rights. Run mng from an elevated PowerShell session."
    }
    Write-Host "  '$verb' needs administrator rights - waiting for elevated command..." -ForegroundColor Yellow
    $psArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $PSCommandPath),
        $verb, '-FromElevation')
    if ($Force -and $verb -in @('deploy', 'update')) { $psArgs += '-Force' }
    try {
        $child = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $psArgs -Wait -PassThru
    } catch {
        throw 'Elevation did not start. Run mng from an elevated PowerShell session.'
    }
    exit $child.ExitCode
}

function Get-MngNssmRegistration([switch] $AllowMissing) {
    $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$Service"
    try {
        if ($AllowMissing -and -not (Test-Path -LiteralPath $key -ErrorAction Stop)) { return }
        Get-ItemProperty -LiteralPath (Join-Path $key 'Parameters') -ErrorAction Stop
    } catch {
        throw 'The installed NSSM service registration could not be read. Verify service configuration before retrying.'
    }
}

function Test-MngLaunchPath([string] $Actual, [string] $Expected) {
    if (-not $Actual -or -not [IO.Path]::IsPathRooted($Actual)) { return $false }
    try {
        $actualPath = [IO.Path]::GetFullPath($Actual)
        return ($actualPath.TrimEnd('\', '/') -ieq $Expected.TrimEnd('\', '/'))
    } catch { return $false }
}

function Get-MngRegisteredEntrypoint($Registration) {
    $arguments = [string]$Registration.AppParameters
    if ($arguments -match '^"([^"]+)"$') { return $Matches[1] }
    if ($arguments -match '^[^\s"]+$') { return $arguments }
}

function Get-MngReleaseConfig {
    $registration = Get-MngNssmRegistration
    $entrypoint = Get-MngRegisteredEntrypoint $registration
    $serve = Join-Path $Root 'backend/serve.py'
    if (-not (Test-MngLaunchPath $registration.AppDirectory $Root) -or
        -not (Test-MngLaunchPath $registration.Application $Python) -or
        -not (Test-MngLaunchPath $entrypoint $serve)) {
        throw 'NSSM does not launch this checkout with its venv and backend/serve.py. Verify Application, AppParameters and AppDirectory.'
    }
    if (-not (Test-Path -LiteralPath $Python -PathType Leaf) -or -not (Test-Path -LiteralPath $serve -PathType Leaf)) {
        throw 'The registered venv Python or backend/serve.py is missing.'
    }
    $config = Get-MngConfig -Root $Root -Service $Service
    if ($config.PortConfigured -ne $true -or $config.Port -lt 1 -or $config.Port -gt 65535 -or
        -not $config.DataDir -or -not [IO.Path]::IsPathRooted($config.DataDir) -or
        ($config.Problems | Where-Object { $_ -in @('dotenv_unreadable', 'nssm_settings_unreadable', 'unsupported_service_directory') })) {
        throw 'Cannot prove the service port and data directory. Check the effective GSSG_PORT/GSSG_DATA_DIR in NSSM or .env.'
    }
    return $config
}

# -- Commands -----------------------------------------------------------------
function Get-DotEnvValue([hashtable] $values, [string] $name) {
    # Process environment variables take precedence over .env, matching the
    # behavior of the backend's dotenv loader and allowing service managers to
    # inject secrets without writing them to disk.
    $processValue = [Environment]::GetEnvironmentVariable($name, 'Process')
    if (-not [string]::IsNullOrWhiteSpace($processValue)) { return $processValue }
    if ($values.ContainsKey($name) -and -not [string]::IsNullOrWhiteSpace($values[$name])) {
        return $values[$name]
    }
    return $null
}

function Read-DotEnv([string] $path) {
    $values = @{}
    if (-not (Test-Path -LiteralPath $path)) { return $values }
    foreach ($line in Get-Content -LiteralPath $path -ErrorAction Stop) {
        if ($line -notmatch '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') { continue }
        $name = $Matches[1]
        $value = $Matches[2]
        # Accept the common quoted dotenv forms, including comments after a
        # quoted value, and strip comments from unquoted values only.
        if ($value -match '^"(.*)"(?:\s+#.*)?$') {
            $value = $Matches[1]
        } elseif ($value -match "^'(.*)'(?:\s+#.*)?$") {
            $value = $Matches[1]
        } elseif ($value -match '^(.*?)\s+#') {
            $value = $Matches[1].TrimEnd()
        }
        $values[$name] = $value
    }
    return $values
}

function Resolve-GitRemoteUrl([string] $remoteUrl) {
    # Git applies url.<base>.insteadOf rewrites before contacting the remote.
    # Resolve the longest applicable rewrite so credentials are never sent to
    # an origin that only looks canonical in remote.origin.url.
    $bestPrefix = $null
    $bestReplacement = $null
    $rewriteLines = @()
    Push-Location $Root
    try {
        $rewriteLines = @(git config --get-regexp '^url\..*\.insteadof$' 2>$null)
    } finally {
        Pop-Location
    }
    foreach ($line in $rewriteLines) {
        $parts = ([string]$line) -split '\s+', 2
        if ($parts.Count -ne 2 -or $parts[0] -notmatch '^url\.(.+)\.insteadof$') { continue }
        $replacement = $Matches[1]
        $prefix = $parts[1]
        if ($remoteUrl.StartsWith($prefix, [StringComparison]::Ordinal) -and
            ($null -eq $bestPrefix -or $prefix.Length -gt $bestPrefix.Length)) {
            $bestPrefix = $prefix
            $bestReplacement = $replacement
        }
    }
    if ($null -eq $bestPrefix) { return $remoteUrl }
    return $bestReplacement + $remoteUrl.Substring($bestPrefix.Length)
}

function Assert-CanonicalOrigin([string] $Url) {
    if ($Url -notmatch '^(?:https://github\.com(?::443)?/|git@github\.com:|ssh://git@github\.com(?::22)?/|ssh://git@ssh\.github\.com:443/)janooh37-hue/sentinel(?:\.git)?/?$') {
        throw 'Unexpected Git origin. Use the canonical janooh37-hue/sentinel GitHub HTTPS or SSH remote.'
    }
}

function Get-UpdateGitAuthentication([string] $remoteUrl) {
    # SSH remotes and local remotes already have their own authentication.
    # HTTPS credentials are only safe to use for this repository's canonical
    # GitHub origin; fail closed before reading any secret for another origin.
    if ($remoteUrl -notmatch '^https://') { return $null }

    $expectedOrigin = 'https://github.com/janooh37-hue/sentinel.git'
    $expectedPath = '/janooh37-hue/sentinel'
    $remoteUri = $null
    $validUri = [Uri]::TryCreate($remoteUrl, [UriKind]::Absolute, [ref]$remoteUri)
    if (-not $validUri -or
        $remoteUri.Scheme -ine 'https' -or
        $remoteUri.Host -ine 'github.com' -or
        ($remoteUri.Port -ne -1 -and $remoteUri.Port -ne 443) -or
        -not [string]::IsNullOrEmpty($remoteUri.UserInfo) -or
        -not [string]::IsNullOrEmpty($remoteUri.Query) -or
        -not [string]::IsNullOrEmpty($remoteUri.Fragment) -or
        $remoteUri.AbsolutePath.TrimEnd('/') -notmatch ('^{0}(?:\.git)?$' -f [regex]::Escape($expectedPath))) {
        throw "Refusing to send Sentinel credentials to an unexpected HTTPS origin. Set origin to $expectedOrigin and rerun: mng update"
    }

    $effectiveUrl = Resolve-GitRemoteUrl $remoteUrl
    $effectiveUri = $null
    $effectiveValid = [Uri]::TryCreate($effectiveUrl, [UriKind]::Absolute, [ref]$effectiveUri)
    if (-not $effectiveValid -or
        $effectiveUri.Scheme -ine 'https' -or
        $effectiveUri.Host -ine 'github.com' -or
        ($effectiveUri.Port -ne -1 -and $effectiveUri.Port -ne 443) -or
        -not [string]::IsNullOrEmpty($effectiveUri.UserInfo) -or
        -not [string]::IsNullOrEmpty($effectiveUri.Query) -or
        -not [string]::IsNullOrEmpty($effectiveUri.Fragment) -or
        $effectiveUri.AbsolutePath.TrimEnd('/') -notmatch ('^{0}(?:\.git)?$' -f [regex]::Escape($expectedPath))) {
        throw "Refusing to send Sentinel credentials to an unexpected HTTPS origin. Set origin to $expectedOrigin and rerun: mng update"
    }

    $envFile = Join-Path $Root '.env'
    $values = Read-DotEnv $envFile
    $username = Get-DotEnvValue $values 'MNG_GIT_USERNAME'
    $token = Get-DotEnvValue $values 'MNG_GIT_TOKEN'
    if ([string]::IsNullOrWhiteSpace($username) -or [string]::IsNullOrWhiteSpace($token)) {
        $message = 'Private repository authentication is not configured. Set MNG_GIT_USERNAME and '
        $message += 'MNG_GIT_TOKEN in {0} (copy .env.example to .env), using a GitHub PAT with ' -f $envFile
        $message += 'Contents: Read access. The credential values are never printed.'
        throw $message
    }
    return [pscustomobject]@{ Username = $username; Token = $token }
}

function Invoke-AuthenticatedGitFetch($authentication) {
    $askPassPath = $null
    $askPassCommandPath = $null
    $oldAskPass = $env:GIT_ASKPASS
    $oldTerminalPrompt = $env:GIT_TERMINAL_PROMPT
    $oldUsername = $env:MNG_UPDATE_GIT_USERNAME
    $oldToken = $env:MNG_UPDATE_GIT_TOKEN
    $refspec = '+refs/heads/main:refs/remotes/origin/main'
    $fetchArguments = @('fetch', '--no-tags', '--no-recurse-submodules', '--', 'origin', $refspec)
    try {
        $env:GIT_TERMINAL_PROMPT = '0'
        if ($authentication) {
            $askPassDir = Join-Path ([IO.Path]::GetTempPath()) ('mng-git-' + [Guid]::NewGuid().ToString('N'))
            New-Item -ItemType Directory -Path $askPassDir -Force | Out-Null
            $askPassPath = Join-Path $askPassDir 'askpass.ps1'
            $askPassCommandPath = Join-Path $askPassDir 'askpass.cmd'
            # The helper contains no credential; Git passes the prompt and the
            # values travel only through this process's environment.
            Set-Content -LiteralPath $askPassPath -Encoding UTF8 -Value @'
param([string] $Prompt)
if ($Prompt -match '(?i)username') {
    [Console]::Write($env:MNG_UPDATE_GIT_USERNAME)
    exit 0
}
if ($Prompt -match '(?i)password|passphrase') {
    [Console]::Write($env:MNG_UPDATE_GIT_TOKEN)
    exit 0
}
exit 1
'@
            $powerShell = (Get-Command powershell.exe -ErrorAction Stop).Source
            Set-Content -LiteralPath $askPassCommandPath -Encoding ASCII -Value @"
@echo off
"$powerShell" -NoProfile -ExecutionPolicy Bypass -File "$askPassPath" %*
"@
            $env:MNG_UPDATE_GIT_USERNAME = $authentication.Username
            $env:MNG_UPDATE_GIT_TOKEN = $authentication.Token
            $env:GIT_ASKPASS = $askPassCommandPath
            $env:GIT_TERMINAL_PROMPT = '0'
        }
        $prevEAP = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            if ($authentication) {
                # Disable credential helpers while PAT credentials are active so
                # stale helpers cannot override the repository PAT.
                & git -c credential.helper= -c http.followRedirects=false @fetchArguments *> $null
            } else {
                & git @fetchArguments *> $null
            }
            $gitExitCode = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEAP
        }
    } finally {
        if ($null -eq $oldAskPass) { Remove-Item Env:GIT_ASKPASS -ErrorAction SilentlyContinue } else { $env:GIT_ASKPASS = $oldAskPass }
        if ($null -eq $oldTerminalPrompt) { Remove-Item Env:GIT_TERMINAL_PROMPT -ErrorAction SilentlyContinue } else { $env:GIT_TERMINAL_PROMPT = $oldTerminalPrompt }
        if ($null -eq $oldUsername) { Remove-Item Env:MNG_UPDATE_GIT_USERNAME -ErrorAction SilentlyContinue } else { $env:MNG_UPDATE_GIT_USERNAME = $oldUsername }
        if ($null -eq $oldToken) { Remove-Item Env:MNG_UPDATE_GIT_TOKEN -ErrorAction SilentlyContinue } else { $env:MNG_UPDATE_GIT_TOKEN = $oldToken }
        if ($askPassPath) {
            Remove-Item -LiteralPath (Split-Path -Parent $askPassPath) -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    return $gitExitCode
}

function Test-MngSameListener($First, $Second) {
    return ($First.ListenerPid -gt 0 -and $First.ListenerStartedUtc -and
        $First.ListenerPid -eq $Second.ListenerPid -and
        [datetimeoffset]$First.ListenerStartedUtc -eq [datetimeoffset]$Second.ListenerStartedUtc)
}


function Invoke-MngServiceCommand([string] $Verb) {
    Assert-Admin $Verb
    Use-MngMutation {
        if ($Verb -eq 'stop') {
            Set-MngServiceRunning $false
            try {
                Invalidate-MngReceipt 'stop does not verify a release; run mng update to verify it.'
            } catch {
                Write-Warning 'Could not invalidate mng release metadata; inspect the private data directory before retrying.'
            }
            Write-Host "  $Service stopped."
            return
        }

        $config = Get-MngReleaseConfig
        if ((Read-MngState $ReceiptPath).result -in @('running', 'failed')) {
            throw 'An unfinished deployment may have left an unsafe checkout. Recover it with mng deploy or mng update before starting the service.'
        }
        $before = Get-MngServiceIdentity -Service $Service -Port $config.Port
        Invalidate-MngReceipt "$Verb does not verify a release; run mng update to verify it."
        if ($Verb -eq 'restart') { Set-MngServiceRunning $false }
        $notBefore = if ($Verb -eq 'restart') { [datetime]::UtcNow } else { [datetime]::MinValue }
        Set-MngServiceRunning $true
        $null = Wait-Healthy $config.Port $notBefore $before
        Show-MngStatus -Root $Root -Service $Service
    }
}


function Set-MngServiceRunning([bool] $Running) {
    # Windows PowerShell 5.1 does not load this assembly in an ssh session.
    Add-Type -AssemblyName System.ServiceProcess
    $controller = [System.ServiceProcess.ServiceController]::new($Service)
    try {
        $desired = if ($Running) { 'Running' } else { 'Stopped' }
        if ($controller.Status -ne $desired) {
            Write-Host "  Waiting for $Service to reach $desired ..."
            if ($Running) {
                if ($controller.Status -ne 'StartPending') { $controller.Start() }
            } elseif ($controller.Status -ne 'StopPending') {
                $controller.Stop()
            }
            $controller.WaitForStatus($desired, [timespan]::FromSeconds(30))
        }
    } catch {
        throw "Windows service $Service did not reach $desired; check service events (mng logs -Source events)."
    } finally {
        $controller.Dispose()
    }
}

function Wait-Healthy([int] $Port, [datetime] $NotBefore, $Previous, [int] $TimeoutMilliseconds = 30000) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $reason = 'the expected service has not opened its listener'
    while ($clock.ElapsedMilliseconds -lt $TimeoutMilliseconds) {
        $current = Get-MngServiceIdentity -Service $Service -Port $Port
        if ($current.State -eq 'Running' -and $current.Owned -eq $true -and
            $current.ListenerPid -gt 0 -and $current.ListenerStartedUtc) {
            if ($NotBefore -ne [datetime]::MinValue -and
                (([datetimeoffset]$current.ListenerStartedUtc).UtcDateTime -lt $NotBefore -or
                 (Test-MngSameListener $Previous $current))) {
                $reason = 'the listener is not a fresh service process'
            } else {
                $remaining = $TimeoutMilliseconds - $clock.ElapsedMilliseconds
                if ($remaining -le 0) { break }
                $probe = Get-MngProbe -Port $Port -TimeoutMilliseconds ([math]::Min(2000, $remaining))
                $reason = $probe.Detail
                if ($probe.Ok) {
                    $after = Get-MngServiceIdentity -Service $Service -Port $Port
                    if ($clock.ElapsedMilliseconds -lt $TimeoutMilliseconds -and $after.Owned -eq $true -and
                        $after.State -eq 'Running' -and (Test-MngSameListener $current $after)) { return $after }
                    $reason = 'the listener changed during the health probe'
                }
            }
        } elseif ($current.ListenerPid -gt 0) {
            $reason = 'the listener is not confirmed to belong to the Windows service'
        }
        $remaining = $TimeoutMilliseconds - $clock.ElapsedMilliseconds
        if ($remaining -gt 0) { Start-Sleep -Milliseconds ([math]::Min(300, $remaining)) }
    }
    throw "Readiness failed on port ${Port}: $reason. Check mng logs -Source stderr or events."
}

function Invoke-ReleaseTool([string] $Program, [string[]] $Arguments, [string] $Operation, [switch] $Capture) {
    $command = Get-Command -Name $Program -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $command) { throw "$Operation could not start." }
    # PS 5.1 surfaces native stderr as ErrorRecords even on exit 0. Only
    # surface bounded diagnostic codes, never raw pip URLs, arguments, or logs.
    $ErrorActionPreference = 'Continue'
    $diagnostics = [Collections.Generic.List[string]]::new()
    $output = @(& $command.Source @Arguments 2>&1 | ForEach-Object {
        $line = [string]$_
        if ($diagnostics.Count -lt 6 -and
            $line -cmatch '(?:error (TS\d{4,5})\b|\b(ERR_PNPM_[A-Z0-9_]{1,48})\b|^(?:(?:sqlalchemy\.exc\.)?([A-Za-z]{1,24}Error)):|^(ERROR: No matching distribution found)\b)') {
            foreach ($i in 1..4) {
                if ($Matches[$i] -and -not $diagnostics.Contains($Matches[$i])) { $diagnostics.Add($Matches[$i]) }
            }
        }
        if ($Capture -and $_ -is [string]) { $_ }
    })
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) {
        $codes = if ($diagnostics.Count) { ' Diagnostics: ' + ($diagnostics -join ', ') + '.' } else { '' }
        throw "$Operation failed (exit $exitCode).$codes"
    }
    if ($Capture) { return $output -join "`n" }
}

function Sync-BackendDependencies {
    if (-not (Test-Path -LiteralPath $Python -PathType Leaf)) { throw 'The backend venv Python is missing.' }
    Invoke-ReleaseTool $Python @('-m', 'pip', 'install', '--no-input', '--disable-pip-version-check',
        '-r', (Join-Path $Root 'requirements.txt')) 'Backend dependency sync'
}

function Build-Frontend {
    Assert-BuildMemory
    $oldCi = $env:CI
    Push-Location $FrontendDir
    try {
        $env:CI = 'true'
        $package = Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json
        $version = Invoke-ReleaseTool 'pnpm' @('--version') 'pnpm version check' -Capture
        if ($package.packageManager -ne "pnpm@$($version.Trim())") {
            throw 'Use the pnpm version pinned in frontend/package.json.'
        }
        Invoke-ReleaseTool 'pnpm' @('install', '--frozen-lockfile') 'Frozen frontend dependency install'
        # dist is staging only. Never touch the active bundle before a complete build.
        if (Test-Path -LiteralPath $DistDir) { Remove-Item -LiteralPath $DistDir -Recurse -Force }
        Invoke-ReleaseTool 'pnpm' @('run', 'build') 'Frontend build'
        return Get-MngBundleEvidence $DistDir
    } finally {
        $env:CI = $oldCi
        Pop-Location
    }
}

function Get-MngBundleEvidence([string] $Directory) {
    $indexPath = Join-Path $Directory 'index.html'
    if (-not (Test-Path -LiteralPath $indexPath -PathType Leaf)) { throw 'The bundle has no index.html.' }
    $html = [IO.File]::ReadAllText($indexPath)
    $links = [regex]::Matches($html, '(?:src|href)=["'']/assets/([A-Za-z0-9_.-]+\.(?:js|css))["'']')
    if (-not ($links | Where-Object { $_.Groups[1].Value.EndsWith('.js') })) {
        throw 'The bundle index does not reference a JavaScript entry asset.'
    }
    $entryAssets = foreach ($link in $links) {
        $path = 'assets/' + $link.Groups[1].Value
        $asset = Join-Path $Directory $path
        if (-not (Test-Path -LiteralPath $asset -PathType Leaf)) { throw "The bundle is missing its entry asset $path." }
        [pscustomobject]@{ path = $path; sha256 = (Get-FileHash -LiteralPath $asset).Hash }
    }
    $files = foreach ($file in Get-ChildItem -LiteralPath $Directory -File -Recurse) {
        [pscustomobject]@{
            path = $file.FullName.Substring($Directory.Length + 1).Replace('\', '/')
            size = $file.Length
        }
    }
    return [pscustomobject]@{
        index_sha256 = (Get-FileHash -LiteralPath $indexPath).Hash
        entry_assets = @($entryAssets)
        files = @($files)
    }
}

function Test-MngBundleEvidence([string] $Directory, $Bundle) {
    if (-not $Bundle.index_sha256 -or -not $Bundle.entry_assets -or -not $Bundle.files) { return $false }
    foreach ($item in $Bundle.files) {
        $file = Get-Item -LiteralPath (Join-Path $Directory $item.path) -ErrorAction SilentlyContinue
        if (-not $file -or $file.PSIsContainer -or $file.Length -ne $item.size) { return $false }
    }
    if ((Get-FileHash -LiteralPath (Join-Path $Directory 'index.html')).Hash -ne $Bundle.index_sha256) { return $false }
    foreach ($item in $Bundle.entry_assets) {
        if ((Get-FileHash -LiteralPath (Join-Path $Directory $item.path)).Hash -ne $item.sha256) { return $false }
    }
    return $true
}

function Copy-MngBundleFile([string] $RelativePath) {
    $destination = Join-Path $StaticDir $RelativePath
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination)) | Out-Null
    $temporary = "$destination.$([Guid]::NewGuid().ToString('N')).tmp"
    try {
        [IO.File]::Copy((Join-Path $DistDir $RelativePath), $temporary)
        Move-MngFile $temporary $destination
    } finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
}

function Publish-Frontend($Bundle) {
    $previous = Read-MngBundleState
    $index = Join-Path $StaticDir 'index.html'
    $knownPrevious = $previous -and (Test-Path -LiteralPath $index -PathType Leaf) -and
        $previous.index_sha256 -eq (Get-FileHash -LiteralPath $index).Hash
    foreach ($file in $Bundle.files) {
        if ($file.path -ne 'index.html') { Copy-MngBundleFile $file.path }
    }
    # All new files are in place before the entry switches. Individual
    # replacements are atomic on NTFS; never delete the live static tree.
    Copy-MngBundleFile 'index.html'
    Write-MngState $BundlePath $Bundle

    # Unrecognized or interrupted publication: keep older hashed chunks once
    # rather than guessing which previous browser generation still needs them.
    if ($knownPrevious) {
        $keep = @{}
        foreach ($file in @($previous.files) + @($Bundle.files)) { $keep[$file.path] = $true }
        $assets = Join-Path $StaticDir 'assets'
        foreach ($file in Get-ChildItem -LiteralPath $assets -File -Recurse) {
            $relative = $file.FullName.Substring($StaticDir.Length + 1).Replace('\', '/')
            if ($file.Name -match '-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$' -and -not $keep.ContainsKey($relative)) {
                Remove-Item -LiteralPath $file.FullName -ErrorAction Continue
            }
        }
    }
}

function Assert-MngWebEvidence([int] $Port, $Bundle) {
    Add-Type -AssemblyName System.Net.Http
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [timespan]::FromSeconds(4)
    $client.MaxResponseContentBufferSize = 16MB
    $digest = [Security.Cryptography.SHA256]::Create()
    try {
        $expected = @([pscustomobject]@{ path = ''; sha256 = $Bundle.index_sha256 }) + @($Bundle.entry_assets)
        foreach ($file in $expected) {
            $path = '/' + $file.path
            try {
                $response = $client.GetAsync("http://127.0.0.1:$Port$path").GetAwaiter().GetResult()
                try {
                    $bytes = $response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
                    $type = $response.Content.Headers.ContentType.MediaType
                    $expectedType = if ($path -eq '/') { '^text/html$' } elseif ($path.EndsWith('.css')) {
                        '^text/css$'
                    } else { '^(?:text|application)/(?:javascript|ecmascript)$' }
                    $hash = [BitConverter]::ToString($digest.ComputeHash($bytes)).Replace('-', '')
                    if ([int]$response.StatusCode -ne 200 -or $type -notmatch $expectedType -or $hash -ne $file.sha256) {
                        throw 'unexpected response'
                    }
                } finally { $response.Dispose() }
            } catch {
                throw "The running app did not serve the expected bundle bytes and MIME at $path."
            }
        }
    } finally {
        $digest.Dispose()
        $client.Dispose()
    }
}

function Invoke-Build {
    Use-MngMutation {
        if (Test-MngWindows) {
            $registration = Get-MngNssmRegistration -AllowMissing
            if ($registration) {
                $entrypoint = Get-MngRegisteredEntrypoint $registration
                foreach ($path in @($registration.AppDirectory, $registration.Application, $entrypoint)) {
                    if (-not $path -or -not [IO.Path]::IsPathRooted($path)) {
                        throw 'Cannot establish that the installed NSSM service uses another checkout. Verify its registration before building.'
                    }
                }
                if ((Test-MngLaunchPath $registration.AppDirectory $Root) -or
                    (Test-MngLaunchPath $registration.Application $Python) -or
                    (Test-MngLaunchPath $entrypoint (Join-Path $Root 'backend/serve.py'))) {
                    throw 'Standalone build cannot publish into the installed service checkout. Run gated mng deploy or mng update.'
                }
            }
        }
        $bundle = Build-Frontend
        Invalidate-MngReceipt 'Standalone build changed the bundle without verifying a release.'
        Publish-Frontend $bundle
        Write-Host '  Frontend bundle published.'
    }
}

function Get-MngMigrationState([string] $DataDir, [switch] $Checkpoint) {
    $mode = if ($Checkpoint) { '--migration-checkpoint' } else { '--migration-state' }
    Push-Location (Join-Path $Root 'backend')
    try {
        $payload = Invoke-ReleaseTool $Python @('-X', 'utf8', '-m', 'app.services.backup_service',
            $mode, '--data-dir', $DataDir) 'Migration state or checkpoint (database state unknown)' -Capture
        return $payload | ConvertFrom-Json
    } finally { Pop-Location }
}

function Invoke-Migrate([string] $DataDir) {
    $old = $env:GSSG_DATA_DIR
    Push-Location $Root
    try {
        $env:GSSG_DATA_DIR = $DataDir
        Invoke-ReleaseTool $Python @('-m', 'alembic', 'upgrade', 'head') 'Alembic upgrade; database state is unknown'
    } finally {
        $env:GSSG_DATA_DIR = $old
        Pop-Location
    }
}
function Invoke-SmokeCheck {
    # Import in isolated data before running Alembic.
    # It exercises imports/router registration, not lifespan or real data.
    $scratch = Join-Path ([IO.Path]::GetTempPath()) ('mng-import-' + [Guid]::NewGuid().ToString('N'))
    $old = $env:GSSG_DATA_DIR
    Push-Location $Root
    try {
        $env:GSSG_DATA_DIR = $scratch
        Invoke-ReleaseTool $Python @('-c', "import sys; sys.path.insert(0, 'backend'); import app.main") 'Backend import smoke check'
    } finally {
        $env:GSSG_DATA_DIR = $old
        Pop-Location
        if (Test-Path -LiteralPath $scratch) { Remove-Item -LiteralPath $scratch -Recurse -Force }
    }
}


function Get-MngGitHub([string] $Path) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-RestMethod -Uri "https://api.github.com/repos/$GitHubRepo/$Path" -Headers @{
        Accept = 'application/vnd.github+json'
    } -UserAgent 'sentinel-mng' -TimeoutSec 10 -MaximumRedirection 0 -UseBasicParsing
}

function Get-MngRequiredChecks([string] $Before) {
    # Read deployed policy from the committed base, not the working file or
    # the as-yet-unapproved candidate's version of the rules.
    $policy = Invoke-ReleaseTool git @('show', "${Before}:.github/rulesets/main.json") 'Read committed main ruleset' -Capture
    $ruleset = $policy | ConvertFrom-Json
    $rule = @($ruleset.rules | Where-Object { $_.type -eq 'required_status_checks' })
    if ($ruleset.name -ne 'main' -or $ruleset.target -ne 'branch' -or $ruleset.enforcement -ne 'active' -or $rule.Count -ne 1) {
        throw 'The installed main ruleset does not define an active deploy check policy.'
    }
    $checks = @($rule[0].parameters.required_status_checks)
    $names = @{}
    if ($checks.Count -eq 0) { throw 'The installed main ruleset has no required checks.' }
    foreach ($check in $checks) {
        if ($check.context -cnotmatch '^[a-z0-9][a-z0-9-]*$' -or $check.integration_id -ne 15368 -or
            $names.ContainsKey($check.context)) {
            throw 'The installed main ruleset contains an invalid or non-Actions deploy context.'
        }
        $names[$check.context] = $true
        $check
    }
}

function Assert-CommitGreen([string] $Commit, [string] $Before, [switch] $Force) {
    $prefix = "Commit $Commit is not green"
    if ($Force) {
        Write-Warning "-Force skips CI approval for $Commit only. Checkout and release verification still apply."
        return
    }
    $required = @(Get-MngRequiredChecks $Before)
    $workflow = 379282472 # .github/workflows/checks.yml in the canonical repository
    try {
        $runs = Get-MngGitHub "actions/workflows/$workflow/runs?head_sha=$Commit&branch=main&event=push&per_page=100"
    } catch { throw "${prefix}: GitHub could not report a canonical push workflow." }
    $runsList = @($runs.workflow_runs | Where-Object { $_ })
    if ($runs.total_count -ne 1 -or $runsList.Count -ne 1) {
        throw "${prefix}: expected exactly one canonical checks push run."
    }
    $run = $runsList[0]
    if ($run.workflow_id -ne $workflow -or $run.path -cne '.github/workflows/checks.yml' -or
        $run.event -cne 'push' -or $run.head_branch -cne 'main' -or $run.head_sha -cne $Commit -or
        $run.repository.full_name -ine $GitHubRepo -or $run.head_repository.full_name -ine $GitHubRepo -or
        [string]$run.id -notmatch '^[1-9]\d*$' -or [string]$run.run_attempt -notmatch '^[1-9]\d*$') {
        throw "${prefix}: unexpected workflow, repository, SHA or run attempt."
    }
    if ($run.status -cne 'completed' -or $run.conclusion -cne 'success') {
        throw "${prefix}: the canonical checks push run has not completed successfully."
    }
    $runPath = "actions/runs/$($run.id)"
    try {
        $jobs = Get-MngGitHub "$runPath/jobs?filter=all&per_page=100"
    } catch { throw "${prefix}: GitHub could not report jobs for the canonical push run." }
    $list = @($jobs.jobs | Where-Object { $_ })
    if ($null -eq $jobs.total_count -or $list.Count -ne $jobs.total_count) {
        throw "${prefix}: GitHub returned an incomplete job list."
    }
    # A partial rerun reuses successful jobs from older attempts; only the
    # newest job for each required name contributes, never an older success.
    $checkRunUrl = '\A' + [regex]::Escape("https://api.github.com/repos/$GitHubRepo/check-runs/") + '([1-9][0-9]*)\z'
    foreach ($check in $required) {
        $name = $check.context
        $candidates = @($list | Where-Object { $_.name -ceq $name })
        foreach ($candidate in $candidates) {
            if ($candidate.run_id -ne $run.id -or $candidate.head_sha -cne $Commit -or
                [string]$candidate.run_attempt -notmatch '^[1-9]\d*$' -or
                [long]$candidate.run_attempt -gt [long]$run.run_attempt) {
                throw "${prefix}: required job $name has unexpected run metadata."
            }
        }
        $ordered = @($candidates | Sort-Object -Property @{ Expression = { [long]$_.run_attempt }; Descending = $true })
        if ($ordered.Count -gt 1 -and $ordered[0].run_attempt -eq $ordered[1].run_attempt) {
            throw "${prefix}: required job $name has no unambiguous latest result."
        }
        $job = $ordered | Select-Object -First 1
        if (-not $job -or $job.name -cne $name -or $job.run_id -ne $run.id -or
            $job.head_sha -cne $Commit -or
            [string]$job.id -notmatch '^[1-9]\d*$' -or
            [string]$job.check_run_url -cnotmatch $checkRunUrl) {
            throw "${prefix}: required job $name is missing or has the wrong source."
        }
        $checkRunId = $Matches[1]
        if ($job.status -cne 'completed' -or $job.conclusion -cne 'success') {
            throw "${prefix}: required job $name has not succeeded."
        }
        try { $result = Get-MngGitHub "check-runs/$checkRunId" }
        catch { throw "${prefix}: GitHub could not identify the source for required job $name." }
        if ([string]$result.id -cne $checkRunId -or $result.name -cne $name -or $result.head_sha -cne $Commit -or
            $result.app.id -ne $check.integration_id -or $result.check_suite.id -ne $run.check_suite_id -or
            $result.status -cne 'completed' -or $result.conclusion -cne 'success') {
            throw "${prefix}: required check $name lacks a successful GitHub Actions result for this attempt."
        }
    }
    try { $current = Get-MngGitHub $runPath }
    catch { throw "${prefix}: GitHub could not confirm the latest attempt." }
    if ($current.id -ne $run.id -or $current.run_attempt -ne $run.run_attempt -or $current.head_sha -cne $Commit -or
        $current.check_suite_id -ne $run.check_suite_id -or $current.event -cne 'push' -or
        $current.head_branch -cne 'main' -or $current.workflow_id -ne $workflow -or
        $current.status -cne 'completed' -or $current.conclusion -cne 'success') {
        throw "${prefix}: the push run changed during verification."
    }
    Write-Host "  Checks green for $Commit (run $($run.id), attempt $($run.run_attempt))." -ForegroundColor Green
    return [pscustomobject]@{ run_id = $run.id; attempt = $run.run_attempt }
}

function Assert-MngCheckout([string] $Expected) {
    $top = Invoke-ReleaseTool git @('rev-parse', '--show-toplevel') 'Locate the Git checkout' -Capture
    if (-not (Test-MngLaunchPath $top $Root)) { throw 'Git is not operating on the expected service checkout.' }
    $branch = Invoke-ReleaseTool git @('symbolic-ref', '--quiet', 'HEAD') 'Read local Git branch' -Capture
    if ($branch -cne 'refs/heads/main') { throw 'The release checkout must be on the local main branch.' }
    $dirty = Invoke-ReleaseTool git @('status', '--porcelain=v1', '-uno') 'Check tracked Git paths' -Capture
    if ($dirty) { throw 'Tracked checkout paths are dirty. Review git status before retrying.' }
    $head = Invoke-ReleaseTool git @('rev-parse', '--verify', 'HEAD^{commit}') 'Resolve checkout commit' -Capture
    if ($head -notmatch '^[0-9a-f]{40}$' -or ($Expected -and $head -cne $Expected)) {
        throw 'The checkout does not match the selected release SHA.'
    }
    return $head
}

function Test-MngBuildOverrides {
    foreach ($name in '.env', '.env.local', '.env.production', '.env.production.local') {
        if (Test-Path -LiteralPath (Join-Path $FrontendDir $name)) { return $true }
    }
    return [bool](Get-ChildItem Env:VITE_*)
}

function Test-MngReuseBundle($Receipt, [string] $Target, $Bundle) {
    if ($Receipt.result -ne 'verified' -or $Receipt.bundle_reusable -ne $true -or
        $Receipt.last_verified_sha -notmatch '^[0-9a-f]{40}$' -or
        -not $Bundle -or $Receipt.bundle_manifest_sha256 -ne (Get-FileHash -LiteralPath $BundlePath).Hash -or
        -not (Test-MngBundleEvidence $StaticDir $Bundle) -or (Test-MngBuildOverrides)) { return $false }
    $changed = Invoke-ReleaseTool git @('diff', '--name-only', $Receipt.last_verified_sha, $Target, '--',
        'frontend/', 'backend/templates/vehicle_classes.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
        'package.json', '.npmrc', '.pnpmfile.cjs', 'pnpmfile.cjs', 'patches/') 'Compare frontend build inputs' -Capture
    return -not $changed
}

function Test-MngAlreadyVerified($Receipt, [string] $Target, $Config, $Bundle) {
    if ($Receipt.last_verified_sha -cne $Target -or $Receipt.port -ne $Config.Port -or
        $Receipt.data_dir -ne $Config.DataDir) { return $false }
    $listener = Get-MngServiceIdentity -Service $Service -Port $Config.Port
    if ($listener.Owned -ne $true -or $listener.State -ne 'Running' -or
        -not (Test-MngSameListener ([pscustomobject]@{
            ListenerPid = $Receipt.listener_pid; ListenerStartedUtc = $Receipt.listener_started_utc
        }) $listener)) { return $false }
    try {
        if (-not (Get-MngProbe -Port $Config.Port -TimeoutMilliseconds 2000).Ok) { return $false }
        if ((Get-MngMigrationState $Config.DataDir).migration_needed -ne $false) { return $false }
        Assert-MngWebEvidence $Config.Port $Bundle
        $after = Get-MngServiceIdentity -Service $Service -Port $Config.Port
        return ($after.Owned -eq $true -and $after.State -eq 'Running' -and (Test-MngSameListener $listener $after))
    } catch { return $false }
}


function Invoke-Update([switch] $Force, [switch] $Deploy) {
    $verb = if ($Deploy) { 'deploy' } else { 'update' }
    Assert-Admin $verb
    Use-MngMutation {
        Push-Location $Root
        try {
            $before = Assert-MngCheckout
            $config = Get-MngReleaseConfig
            $remote = Invoke-ReleaseTool git @('config', '--get-all', 'remote.origin.url') 'Read Git origin' -Capture
            Assert-CanonicalOrigin $remote
            Assert-CanonicalOrigin (Resolve-GitRemoteUrl $remote)
            $authentication = Get-UpdateGitAuthentication $remote
            Write-Host '  Fetching canonical origin/main ...'
            $fetchCode = Invoke-AuthenticatedGitFetch $authentication
            if ($fetchCode -ne 0) {
                throw "Fetch of canonical origin/main failed (exit $fetchCode). Check Git network access, the SSH key/agent or the configured HTTPS credentials."
            }
            $main = Invoke-ReleaseTool git @('rev-parse', '--verify', 'refs/remotes/origin/main^{commit}') 'Resolve canonical main SHA' -Capture
            if ($main -notmatch '^[0-9a-f]{40}$') { throw 'The fetched main ref is not a Git commit.' }
            $ErrorActionPreference = 'Continue'
            try {
                & git merge-base --is-ancestor $before $main *> $null
                $ancestorResult = $LASTEXITCODE
            } finally { $ErrorActionPreference = 'Stop' }
            if ($ancestorResult -ne 0) { throw 'Local main is ahead of or diverged from canonical origin/main (or ancestry could not be verified).' }
            $target = if ($Deploy) { $before } else { $main }
            $approval = Assert-CommitGreen $target $before -Force:$Force
            $null = Assert-MngCheckout $before
            $previous = Read-MngState $ReceiptPath
            $bundle = Read-MngBundleState
            $reuse = -not $Deploy -and (Test-MngReuseBundle $previous $target $bundle)
            if ($reuse -and $before -ceq $target -and -not $Force -and
                (Test-MngAlreadyVerified $previous $target $config $bundle)) {
                Write-Host "  Already verified: $target." -ForegroundColor Green
                Show-MngStatus -Root $Root -Service $Service
                return
            }
            $receipt = [ordered]@{
                target_sha = $target; last_verified_sha = $previous.last_verified_sha
                stage = 'checkout'; result = 'running'; started_utc = [datetime]::UtcNow.ToString('o')
                updated_utc = $null; detail = $null
                listener_pid = $null; listener_started_utc = $null
                ci_forced = [bool]$Force; ci_run = $approval
                checkpoint = $null; schema_before = $null; schema_after = $null; bundle_manifest_sha256 = $null
                bundle_reusable = $false
                port = $config.Port; data_dir = $config.DataDir
            }
            $previousListener = Get-MngServiceIdentity -Service $Service -Port $config.Port
            Set-MngStage $receipt 'stop' "Intent recorded for $target. Stopping the service before modifying its checkout or venv."
            try {
                Set-MngServiceRunning $false
                $stopped = Get-MngServiceIdentity -Service $Service -Port $config.Port
                if ($stopped.State -ne 'stopped' -or $stopped.ListenerState -ne 'none') {
                    throw 'SCM or loopback could not confirm that the old service is stopped and its port is free.'
                }
                Set-MngStage $receipt 'checkout' 'Using the approved, pinned main SHA.'
                if ($before -cne $target) {
                    Invoke-ReleaseTool git @('merge', '--ff-only', '--no-edit', '--', $target) 'Fast-forward to the approved SHA'
                }
                $null = Assert-MngCheckout $target
                Invoke-MngActivation $receipt $config $bundle $previousListener -ReuseBundle:$reuse
            } catch {
                $failure = $_.Exception.Message
                if ($receipt.stage -eq 'migrate') {
                    try { $receipt.schema_after = (Get-MngMigrationState $config.DataDir).current_revisions }
                    catch { $receipt.schema_after = $null }
                    $failure += ' Database state is unknown; inspect the recorded revisions and checkpoint before retrying.'
                }
                $receipt.last_verified_sha = $previous.last_verified_sha
                $receipt.listener_pid = $null
                $receipt.listener_started_utc = $null
                $receipt.result = 'failed'
                Set-MngStage $receipt $receipt.stage $failure
                throw "Deploy failed at $($receipt.stage): $failure"
            }
            Show-MngStatus -Root $Root -Service $Service
        } finally { Pop-Location }
    }
}

function Invoke-MngActivation($Receipt, $Config, $Bundle, $PreviousListener, [switch] $ReuseBundle) {
    Set-MngStage $Receipt 'dependencies' 'Syncing candidate backend dependencies.'
    Sync-BackendDependencies
    if (-not $ReuseBundle) {
        Set-MngStage $Receipt 'frontend' 'Building the candidate frontend into staging.'
        $Bundle = Build-Frontend
    }
    Set-MngStage $Receipt 'import' 'Checking the candidate app import before migration.'
    Invoke-SmokeCheck
    Set-MngStage $Receipt 'schema-check' 'Inspecting active SQLite revisions read-only.'
    $schema = Get-MngMigrationState $Config.DataDir
    $Receipt.schema_before = $schema.current_revisions
    $null = Assert-MngCheckout $Receipt.target_sha

    if ($schema.migration_needed) {
        Set-MngStage $Receipt 'checkpoint' 'Preparing a DB-only recovery point for pending migrations.'
        $checkpoint = Get-MngMigrationState $Config.DataDir -Checkpoint
        if ($checkpoint.database_exists -ne $schema.database_exists -or
            ($checkpoint.current_revisions -join ',') -cne ($schema.current_revisions -join ',') -or
            ($checkpoint.candidate_revisions -join ',') -cne ($schema.candidate_revisions -join ',') -or
            ($checkpoint.database_exists -and -not $checkpoint.checkpoint)) {
            throw 'SQLite changed before the migration checkpoint could be verified.'
        }
        $Receipt.checkpoint = $checkpoint.checkpoint
        Set-MngStage $Receipt 'migrate' 'Applying pending Alembic migrations; never auto-rolling back.'
        Invoke-Migrate $Config.DataDir
    }
    Set-MngStage $Receipt 'schema-proof' 'Confirming SQLite is at the candidate Alembic head.'
    $schema = Get-MngMigrationState $Config.DataDir
    $Receipt.schema_after = $schema.current_revisions
    if (-not $schema.database_exists -or $schema.migration_needed -ne $false) {
        throw 'Candidate Alembic head could not be verified.'
    }
    if (-not $ReuseBundle) {
        Set-MngStage $Receipt 'publish' 'Activating the staged bundle.'
        Publish-Frontend $Bundle
        $Receipt.bundle_reusable = -not (Test-MngBuildOverrides)
    }
    $Receipt.bundle_manifest_sha256 = (Get-FileHash -LiteralPath $BundlePath).Hash
    if ($ReuseBundle) { $Receipt.bundle_reusable = $true }
    $currentConfig = Get-MngReleaseConfig
    if ($currentConfig.Port -ne $Config.Port -or $currentConfig.DataDir -ne $Config.DataDir) {
        throw 'The service configuration changed before startup.'
    }
    Set-MngStage $Receipt 'readiness' 'Starting the service and waiting for a fresh, owned HTTP listener.'
    $notBefore = [datetime]::UtcNow
    Set-MngServiceRunning $true
    $listener = Wait-Healthy $Config.Port $notBefore $PreviousListener
    Set-MngStage $Receipt 'static-proof' 'Comparing served HTML and entry assets to the expected bundle.'
    Assert-MngWebEvidence $Config.Port $Bundle
    $after = Get-MngServiceIdentity -Service $Service -Port $Config.Port
    $finalConfig = Get-MngReleaseConfig
    if ($after.Owned -ne $true -or $after.State -ne 'Running' -or -not (Test-MngSameListener $listener $after) -or
        $finalConfig.Port -ne $Config.Port -or $finalConfig.DataDir -ne $Config.DataDir) {
        throw 'The listener or service configuration changed during release verification.'
    }
    $null = Assert-MngCheckout $Receipt.target_sha
    $Receipt.listener_pid = $after.ListenerPid
    $Receipt.listener_started_utc = $after.ListenerStartedUtc
    $Receipt.last_verified_sha = $Receipt.target_sha
    $Receipt.result = 'verified'
    Set-MngStage $Receipt 'complete' "Verified checkout, schema, static assets and running service for $($Receipt.target_sha)."
}

function Open-App {
    $config = Get-MngConfig -Root $Root -Service $Service
    Start-Process ("http://localhost:{0}" -f $config.Port)
}

function Show-Help {
    Write-Host ''
    Write-Host '  mng - GSSG Manager control' -ForegroundColor Cyan
    Write-Host '    mng status [-Json]   uptime, RAM, Windows service, readiness and release evidence'
    Write-Host '    mng doctor [-Json]   read-only checks and next steps (alias: docter; exits 0/1/2)'
    Write-Host '    mng health [-Json]   quick UP/DOWN check (exit code 0/1)'
    Write-Host '    mng start / stop / restart   control the Windows service'
    Write-Host '    mng build       rebuild and publish the frontend in a non-service checkout'
    Write-Host '    mng deploy      recover or rebuild the checked-out main ancestor, with the same CI gate'
    Write-Host '    mng update      fetch and approve canonical origin/main; deploy and verify that exact SHA'
    Write-Host '    mng update -Force   bypass CI only (also accepted by deploy)'
    Write-Host '    mng logs        app logs; -Source app|stdout|stderr|events, -Level, -Since, -Tail, -Follow'
    Write-Host '    mng warnings / errors   shortcuts for app warnings and errors; -Stderr selects raw service stderr'
    Write-Host '  start/stop/restart/deploy/update require an administrator; interactive shells can use UAC.' -ForegroundColor Gray
    Write-Host '  HTTPS fetches use MNG_GIT_USERNAME and MNG_GIT_TOKEN from .env.' -ForegroundColor Gray
    Write-Host ''
}

# -- Dispatch -----------------------------------------------------------------
try {
    if ($Force -and $Command -notin @('deploy', 'update')) { throw '-Force only bypasses the CI gate for deploy or update.' }
    switch ($Command) {
        'status' { Show-MngStatus -Root $Root -Service $Service -Json:$Json -Metrics }
        { $_ -in @('doctor', 'docter') } { exit (Show-MngDoctor -Root $Root -Service $Service -Json:$Json) }
        'health' { exit (Show-MngHealth -Root $Root -Service $Service -Json:$Json) }
        { $_ -in @('start', 'stop', 'restart') } { Invoke-MngServiceCommand $Command }
        'build'  { Invoke-Build }
        'deploy' { Invoke-Update -Force:$Force -Deploy }
        'update' { Invoke-Update -Force:$Force }
        { $_ -in @('logs', 'warnings', 'errors') } {
            if ($Stderr) {
                if ($Command -ne 'logs' -or ($PSBoundParameters.ContainsKey('Source') -and $Source -ne 'stderr')) {
                    throw '-Stderr cannot be combined with another log source.'
                }
                $Source = 'stderr'
            }
            if ($Command -ne 'logs') {
                if ($Source -ne 'app' -or $Level) { throw "$Command selects an app log level; use logs to choose other filters." }
                $Level = if ($Command -eq 'warnings') { 'Warning' } else { 'Error' }
            }
            $logArguments = @{ Root = $Root; Service = $Service; Source = $Source; Tail = $Tail; Follow = $Follow }
            if ($Level) { $logArguments.Level = $Level }
            if ($Since) { $logArguments.Since = $Since }
            Show-MngLogs @logArguments
        }
        'open' { Open-App }
        'help' { Show-Help }
    }
} catch {
    [Console]::Error.WriteLine("  ERROR: $($_.Exception.Message)")
    exit 1
}

