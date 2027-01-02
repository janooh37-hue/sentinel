# Runs the real mng.ps1 release functions against a scratch checkout, for
# mng.Tests.ps1. Git, renames, copies, receipts and recovery are real. The
# Windows service, GitHub, pip, pnpm, Alembic and the health probe are fakes that
# keep their state in files, so a run can die (-CrashAt) and be run again.
param(
    [Parameter(Mandatory)] [string] $Fixture,
    [Parameter(Mandatory)] [ValidateSet('update', 'deploy', 'rollback', 'start')] [string] $Command,
    [string] $FailAt,      # build, pip, import, rehearsal, backup, checkout, checkpoint, migrate, restore-database, service-stop, manual, verified, verified-manual
    [string] $CrashAt,     # exit without running any finally or catch block
    [string] $Sick         # comma-separated versions that never become healthy
)
$ErrorActionPreference = 'Stop'

$tokens = $null; $parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'mng.ps1'), [ref]$tokens, [ref]$parseErrors)
$fakes = 'Assert-Admin', 'Get-MngPortalStart', 'Set-MngServiceRunning', 'Set-MngAutoStart', 'Wait-Healthy', 'Assert-BuildMemory', 'Assert-CanonicalOrigin',
    'Assert-CommitGreen', 'Get-MngNssmRegistration', 'Assert-MngWebEvidence'
$onWindows = $env:OS -eq 'Windows_NT'
if (-not $onWindows) { $fakes += 'Copy-MngTree' } # robocopy
$definitions = $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $true) |
    Where-Object { $_.Name -notin $fakes -and $_.Parent.Parent -isnot [Management.Automation.Language.FunctionDefinitionAst] } |
    ForEach-Object { $_.Extent.Text }
. ([scriptblock]::Create($definitions -join "`n"))
Rename-Item function:Invoke-ReleaseTool Invoke-RealReleaseTool
Rename-Item function:Move-MngDirectory Move-RealMngDirectory
Rename-Item function:Move-MngFile Move-RealMngFile
Rename-Item function:Write-MngState Write-RealMngState

$Service = 'GSSGManager-rehearsal'
$Root = Join-Path $Fixture 'checkout'
$FrontendDir = Join-Path $Root 'frontend'
$StaticDir = Join-Path $Root 'backend/app/static'
$DistDir = Join-Path $FrontendDir 'dist'
$ReleaseDir = Join-Path $Root 'data'
$ReceiptPath = Join-Path $ReleaseDir 'mng-deploy.json'
$BundlePath = Join-Path $ReleaseDir 'mng-frontend.json'
$VenvDir = Join-Path $Root 'venv'
$Python = Join-Path $VenvDir 'Scripts/python.exe'
$StageRoot = Join-Path $Root '.worktrees/mng'
$StageCheckout = Join-Path $StageRoot 'next'
$VenvNext = Join-Path $StageRoot 'venv-next'
$VenvPrevious = Join-Path $StageRoot 'venv-previous'
$StaticPrevious = Join-Path $StageRoot 'static-previous'
$BundlePrevious = Join-Path $StageRoot 'bundle-previous.json'
$servicePath = Join-Path $Fixture 'service.json'
$logPath = Join-Path $Fixture 'events.log'

function Read-Text([string] $Path) { if (Test-Path -LiteralPath $Path) { [IO.File]::ReadAllText($Path).Trim() } else { 'missing' } }
function Get-LiveFiles {
    # What a running process would read at this moment.
    '{0}/{1}/{2}' -f (Read-Text (Join-Path $Root 'version.txt')), (Read-Text (Join-Path $VenvDir 'packages.txt')),
        (Read-Text (Join-Path $StaticDir 'assets/app.js'))
}
function Get-FakeService { [IO.File]::ReadAllText($servicePath) | ConvertFrom-Json }
function Step([string] $Name) {
    $state = if ((Get-FakeService).running) { 'up' } else { 'down' }
    [IO.File]::AppendAllText($logPath, "$Name $state $(Get-LiveFiles)`n")
    if ($CrashAt -eq $Name) { [Diagnostics.Process]::GetCurrentProcess().Kill(); Start-Sleep -Seconds 30 }
    if ($FailAt -eq $Name) { throw "Synthetic $Name failure." }
}

function Assert-Admin([string] $verb) {}
function Assert-BuildMemory {}
function Assert-CanonicalOrigin([string] $Url) {}
function Assert-CommitGreen([string] $Commit, [string] $Before, [switch] $Force) {}
function Show-MngStatus([string] $Root, [string] $Service) {}
function Get-MngNssmRegistration {
    [pscustomobject]@{ Application = $Python; AppDirectory = $Root; AppParameters = '"' + (Join-Path $Root 'backend/serve.py') + '"' }
}
function Get-MngConfig([string] $Root, [string] $Service) {
    [pscustomobject]@{ Port = 8765; PortConfigured = $true; DataDir = (Join-Path $Root 'data'); Problems = @() }
}
function Get-MngServiceIdentity([string] $Service, [int] $Port) {
    $fake = Get-FakeService
    if (-not $fake.running) { return [pscustomobject]@{ State = 'stopped'; ListenerState = 'none' } }
    [pscustomobject]@{ State = 'running'; Owned = $true; ListenerState = 'listening'; ListenerPid = $fake.pid
        ListenerStartedUtc = ([datetimeoffset]'2026-01-01T00:00:00Z').AddSeconds($fake.pid).UtcDateTime.ToString('o') }
}
function Get-MngPortalStart {}
function Set-MngServiceRunning([bool] $Running, [switch] $Always) {
    $fake = Get-FakeService
    if ($fake.running -eq $Running) { return }
    if (-not $Running -and $FailAt -eq 'service-stop') { throw 'Synthetic service-stop failure.' }
    $fake.running = $Running
    if ($Running) { $fake.pid++ }
    [IO.File]::WriteAllText($servicePath, ($fake | ConvertTo-Json))
    Step $(if ($Running) { 'start' } else { 'stop' })
}
function Set-MngAutoStart([bool] $Enabled) {
    if (-not $Enabled -and $script:receiptFailed -and $FailAt -eq 'verified-manual') { throw 'Synthetic start type failure.' }
    $fake = Get-FakeService
    $fake.auto = $Enabled
    [IO.File]::WriteAllText($servicePath, ($fake | ConvertTo-Json))
    if (-not $Enabled) { Step 'manual' }
}
function Wait-Healthy([int] $Port, [datetime] $NotBefore, $Previous) {
    $listener = Get-MngServiceIdentity
    if (($Sick -split ',') -contains (Read-Text (Join-Path $Root 'version.txt'))) { throw 'Readiness failed: synthetic health failure.' }
    if (Test-MngSameListener $Previous $listener) { throw 'Readiness failed: stale listener.' }
    return $listener
}
function Assert-MngWebEvidence([int] $Port, $Bundle) {
    if (-not (Test-MngBundleEvidence $StaticDir $Bundle)) { throw 'The running app did not serve the expected bundle.' }
}
if (-not $onWindows) {
    function Copy-MngTree([string] $Source, [string] $Destination) {
        if (Test-Path -LiteralPath $Destination) { Remove-Item -LiteralPath $Destination -Recurse -Force }
        Copy-Item -LiteralPath $Source -Destination $Destination -Recurse -Force
    }
}
function Move-MngDirectory([string] $Source, [string] $Destination) {
    Move-RealMngDirectory $Source $Destination
    Step ('moved-' + (Split-Path -Leaf $Source))
}
function Move-MngFile([string] $Temporary, [string] $Destination) {
    if ((Split-Path -Leaf $Destination) -eq 'gssg.db') { Step 'restore-database' }
    Move-RealMngFile $Temporary $Destination
}
function Write-MngState([string] $Path, $Value) {
    if ($FailAt -like 'verified*' -and $Value.result -ceq 'verified') {
        $script:receiptFailed = $true
        throw 'Synthetic receipt write failure.'
    }
    Write-RealMngState $Path $Value
}
function Invoke-ReleaseTool([string] $Program, [string[]] $Arguments, [string] $Operation, [switch] $Capture) {
    $line = $Arguments -join ' '
    if ($Program -eq 'git') {
        if ($line -match '^merge ' -and 'checkout' -in @($FailAt, $CrashAt)) {
            # A fast-forward that dies halfway: some files are new, HEAD is not, the index is locked.
            foreach ($file in 'version.txt', 'added.txt') {
                [IO.File]::Copy((Join-Path $StageCheckout $file), (Join-Path $Root $file), $true)
            }
            if ($CrashAt) { [IO.File]::WriteAllText((Join-Path $Root '.git/index.lock'), '') }
            Step 'checkout'
        }
        return Invoke-RealReleaseTool $Program $Arguments $Operation -Capture:$Capture
    }
    if ($Program -eq 'pnpm') {
        switch ($line) {
            '--version' { return '1.0.0' }
            'install --frozen-lockfile' { return }
            'run build' {
                [IO.Directory]::CreateDirectory((Join-Path $PWD.Path 'dist/assets')) | Out-Null
                $version = Read-Text (Join-Path $PWD.Path '../version.txt')
                [IO.File]::WriteAllText((Join-Path $PWD.Path 'dist/index.html'), "<script src=`"/assets/app.js`"></script><!-- $version -->")
                [IO.File]::WriteAllText((Join-Path $PWD.Path 'dist/assets/app.js'), $version)
                [IO.File]::Copy((Join-Path $PWD.Path 'public-sw.js'), (Join-Path $PWD.Path 'dist/sw.js'), $true)
                Step 'build'
                return
            }
        }
    }
    $venv = Split-Path -Parent (Split-Path -Parent $Program)
    if (-not [IO.File]::Exists($Program)) { throw "No Python at $Program." }
    if ($line -match '^-m pip install ') {
        [IO.File]::Copy($Arguments[-1], (Join-Path $venv 'packages.txt'), $true)
        Step 'pip'
    } elseif ($line -match '^-c .*from app\.main import create_app') { Step 'import' }
    elseif ($line -match '^-m alembic upgrade head$') {
        if ((Split-Path -Leaf $env:GSSG_DATA_DIR) -eq 'rehearsal') { Step 'rehearsal' }
        else {
            [IO.File]::AppendAllText((Join-Path $env:GSSG_DATA_DIR 'gssg.db'), ' half-migrated')
            Step 'migrate'
        }
        [IO.File]::WriteAllText((Join-Path $env:GSSG_DATA_DIR 'gssg.db'), (Read-Text (Join-Path $PWD.Path 'backend/schema.txt')))
    } elseif ($line -match '--(migration-state|migration-checkpoint|deploy-snapshot) --data-dir (.+)$') {
        $mode = $Matches[1]; $data = $Matches[2]
        $current = ((Read-Text (Join-Path $data 'gssg.db')) -split ' ')[0]
        $candidate = Read-Text (Join-Path $PWD.Path 'schema.txt')
        $copy = $null
        if ($mode -eq 'deploy-snapshot') { Step 'backup'; $folder = 'pre-switch' }
        if ($mode -eq 'migration-checkpoint') { Step 'checkpoint'; $folder = 'deploy-checkpoints' }
        if ($mode -ne 'migration-state') {
            $copy = 'gssg-backup-' + [Guid]::NewGuid().ToString('N')
            [IO.Directory]::CreateDirectory((Join-Path $data "backups/$folder/$copy")) | Out-Null
            [IO.File]::Copy((Join-Path $data 'gssg.db'), (Join-Path $data "backups/$folder/$copy/gssg.db"))
        }
        return [ordered]@{ database_exists = $true; current_revisions = @($current); candidate_revisions = @($candidate)
            migration_needed = ($current -ne $candidate); checkpoint = $copy } | ConvertTo-Json
    } else { throw "Unexpected fixture command: $line" }
}

try {
    switch ($Command) {
        'update' { Invoke-Update }
        'deploy' { Invoke-Update -Deploy }
        'rollback' { Invoke-MngRollback }
        'start' { Invoke-MngServiceCommand start }
    }
} catch {
    [Console]::Out.WriteLine("ERROR: $($_.Exception.Message)")
    exit 1
}
exit 0
