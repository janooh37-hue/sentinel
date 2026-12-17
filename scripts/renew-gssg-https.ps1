# After deploying the Caddyfile, copy this and request-gssg-certificate.ps1
# into the private DNS directory. Run this copy once elevated with -Install.
# To disable: unregister the task, move office.caddy outside active, reload Caddy.
[CmdletBinding()]
param([switch] $Install)

$ErrorActionPreference = 'Stop'
$root = 'C:\Users\Admin\GSSG-DNS'
if ($PSScriptRoot -ne $root) { throw 'Use the private installed copy.' }
$caddy = 'C:\Tools\caddy\caddy.exe'
$config = 'C:\Users\Admin\sentinel\deploy\Caddyfile'
$taskName = 'GSSG HTTPS renewal'
$active = Join-Path $root 'active'
$pointer = Join-Path $active 'office.caddy'
$source = Join-Path $root 'letsencrypt\certificates\gssg.app'

function Get-ServedThumbprint {
    $client = [Net.Sockets.TcpClient]::new('127.0.0.1', 443)
    try {
        $client.ReceiveTimeout = 10000
        $tls = [Net.Security.SslStream]::new($client.GetStream())
        try {
            $tls.AuthenticateAsClient('gssg.app')
            return $tls.RemoteCertificate.GetCertHashString()
        } finally { $tls.Dispose() }
    } finally { $client.Dispose() }
}

function Reload-Caddy {
    & $caddy reload --config $config --adapter caddyfile --address 127.0.0.1:2019 --force
    if ($LASTEXITCODE) { throw 'Caddy reload failed.' }
}

function Publish-Certificate {
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new("$source.crt")
    if ($cert.GetNameInfo('DnsName', $false) -ne 'gssg.app' -or $cert.NotAfter -le (Get-Date)) {
        throw 'Unexpected certificate name or expiry.'
    }
    $id = $cert.Thumbprint
    $version = Join-Path $root "issued\$id"
    $line = "import office_https $($version.Replace('\','/'))/gssg.app"
    $previous = Test-Path -LiteralPath $pointer
    if ($previous -and [IO.File]::ReadAllText($pointer) -eq $line) {
        # An interrupted first install can leave the import on disk while
        # Caddy still has no certificate for this SNI. Only the preflight may fail.
        try {
            if ((Get-ServedThumbprint) -eq $id) { return }
        } catch [Security.Authentication.AuthenticationException], [IO.IOException], [Net.Sockets.SocketException] {
            Write-Warning 'Live HTTPS probe failed; reloading the installed certificate.'
        }
        Reload-Caddy
        if ((Get-ServedThumbprint) -ne $id) { throw 'Unexpected live certificate.' }
        return
    }

    # lego owns its mutable store. Switch the served key and chain together;
    # Caddy must always be restartable, even mid-renewal or after a failed reload.
    [void][IO.Directory]::CreateDirectory($version)
    [void][IO.Directory]::CreateDirectory($active)
    foreach ($ext in 'crt','key') {
        [IO.File]::Copy("$source.$ext", "$version\gssg.app.$ext", $true)
    }
    # Validate the new key pair before exposing the import to a service restart.
    $candidate = Join-Path $root 'candidate.Caddyfile'
    $text = [IO.File]::ReadAllText($config)
    $import = "import $($active.Replace('\','/'))/*.caddy"
    if (!$text.Contains($import)) { throw 'Deploy the office HTTPS Caddyfile before activation.' }
    [IO.File]::WriteAllText($candidate, $text.Replace($import, $line))
    & $caddy validate --config $candidate --adapter caddyfile
    if ($LASTEXITCODE) { throw 'Invalid Caddy configuration.' }
    $pending = "$pointer.new"
    $backup = "$pointer.bak"
    [IO.File]::WriteAllText($pending, $line, [Text.Encoding]::ASCII)
    if ($previous) { [IO.File]::Replace($pending, $pointer, $backup) }
    else { [IO.File]::Move($pending, $pointer) }
    try {
        Reload-Caddy
        if ((Get-ServedThumbprint) -ne $id) { throw 'New certificate not served.' }
    } catch {
        if ($previous) { [IO.File]::Replace($backup, $pointer, $pending) }
        else { [IO.File]::Delete($pointer) }
        Reload-Caddy
        throw
    }
}

$lock = [IO.File]::Open("$root\renew.lock", 'OpenOrCreate', 'ReadWrite', 'None')
try {
    & "$root\request-gssg-certificate.ps1"
    Publish-Certificate
    if ($Install) {
        $action = New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -Argument (
            '-NoProfile -NonInteractive -File "{0}"' -f $PSCommandPath)
        $trigger = New-ScheduledTaskTrigger -Daily -At '03:17' -RandomDelay (New-TimeSpan -Minutes 30)
        $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
            -ExecutionTimeLimit (New-TimeSpan -Minutes 45) -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 30)
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
            -User 'SYSTEM' -RunLevel Highest | Out-Null
    }
} finally { $lock.Dispose() }
