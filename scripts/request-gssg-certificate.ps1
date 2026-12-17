# Use lego v5 DNS-01 without passing the Cloudflare token to a shell or Caddy.
[CmdletBinding()]
param([switch] $Staging)

$ErrorActionPreference = 'Stop'
$root = 'C:\Users\Admin\GSSG-DNS'
$lego = Join-Path $root 'lego.exe'
$secret = Join-Path $root 'cloudflare.dpapi'
$server = 'letsencrypt'
if ($Staging) { $server = 'letsencrypt-staging' }
$store = Join-Path $root $server

# Require the private directory created by the token enrollment procedure.
$admin = [Security.Principal.NTAccount]::new($env:COMPUTERNAME, 'Admin')
$allowed = @($admin.Translate([Security.Principal.SecurityIdentifier]).Value, 'S-1-5-18')
if (!(Get-Acl -LiteralPath $root).AreAccessRulesProtected) { throw 'Inherited DNS directory ACL.' }
foreach ($path in $root, $lego, $secret, $store) {
    if ($path -eq $store -and !(Test-Path -LiteralPath $path)) { continue }
    if ((Get-Item -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Link at $path" }
    $rules = (Get-Acl -LiteralPath $path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if ($rules.Count -ne 2 -or @($rules | Where-Object { $_.IdentityReference.Value -notin $allowed }).Count) {
        throw "Unexpected permissions: $path"
    }
}
# go-acme/lego v5.10.3, Windows amd64 executable (not the release zip).
if ((Get-FileHash -LiteralPath $lego -Algorithm SHA256).Hash -ne '73029398d87a666f6a3f1632d033a6ba720ff6a540e40e5950294ed24a9c9eb9') {
    throw 'Unexpected lego.exe digest.'
}
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = $lego
$start.WorkingDirectory = $root
$start.UseShellExecute = $false
$start.RedirectStandardError = $true
$start.RedirectStandardOutput = $true
$start.Arguments = "--log.format text run --server $server --path $store --account-id gssg.app --accept-tos --domains gssg.app --dns cloudflare --key-type ec256 --ipv4only"
# Always discover the public zone, even once the office serves a local override.
$start.Arguments += ' --dns.resolvers 1.1.1.1:53 --dns.resolvers 8.8.8.8:53'
# Do not inherit provider overrides, debug flags, hooks, proxy or other credentials.
$start.EnvironmentVariables.Clear()
$start.EnvironmentVariables['CLOUDFLARE_HTTP_TIMEOUT'] = '60'
foreach ($name in 'SystemRoot','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA') {
    $start.EnvironmentVariables[$name] = [Environment]::GetEnvironmentVariable($name)
}
Add-Type -AssemblyName System.Security
$bytes = [Security.Cryptography.ProtectedData]::Unprotect(
    [IO.File]::ReadAllBytes($secret), $null, [Security.Cryptography.DataProtectionScope]::LocalMachine)
try {
    $start.EnvironmentVariables['CF_DNS_API_TOKEN'] = [Text.Encoding]::UTF8.GetString($bytes)
    $process = [Diagnostics.Process]::Start($start)
} finally {
    [Array]::Clear($bytes, 0, $bytes.Length)
    $start.EnvironmentVariables.Remove('CF_DNS_API_TOKEN')
}
try {
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    $process.WaitForExit()
    # Only emit known labels. Provider exceptions may contain sensitive material.
    $log = $stderr.Result + $stdout.Result
    if ($process.ExitCode -ne 0 -or $log -match 'error cleaning|cleaning up failed') {
        $labels = 'registration','authorization','DNS-01','propagation','timeout','cloudflare',
            'permission','rateLimited','cleanup','certificate','failed to find zone','NXDOMAIN',
            'SERVFAIL','deadline exceeded','x509','TLS','unauthorized','connection reset'
        $found = $labels | Where-Object { $log -match [regex]::Escape($_) }
        throw "lego $server failed ($($process.ExitCode)): $($found -join ', ')"
    }
} finally { $process.Dispose() }
Write-Output "lego: $server issuance/renewal check succeeded."
