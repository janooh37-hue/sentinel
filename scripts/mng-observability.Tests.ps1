$observationScript = Join-Path $PSScriptRoot 'mng-observability.ps1'
. $observationScript

# PowerShell 7 on Linux has no CIM cmdlets. The Windows tests mock the same SCM
# queries without installing or inspecting any service on the actual host.
if (-not (Get-Command Get-CimInstance -ErrorAction SilentlyContinue)) {
    function Get-CimInstance {
        [CmdletBinding()]
        param([string] $Namespace, [string] $ClassName, [string] $Filter, [int] $OperationTimeoutSec)
        throw 'Unexpected CIM query in the observation fixture.'
    }
}

if (-not ('MngHttpFixture' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public sealed class MngHttpFixture : IDisposable {
    private readonly TcpListener server = new TcpListener(IPAddress.Loopback, 0);
    private TcpClient accepted;
    public int Port { get { return ((IPEndPoint)server.LocalEndpoint).Port; } }
    public MngHttpFixture(int status, string body, int bodyDelayMs) {
        server.Start();
        Task.Run(() => {
            try {
                using (var client = server.AcceptTcpClient()) {
                    accepted = client;
                    var stream = client.GetStream();
                    stream.ReadTimeout = 2000;
                    using (var reader = new System.IO.StreamReader(stream, Encoding.ASCII, false, 1024, true)) {
                        string line;
                        while (!String.IsNullOrEmpty(line = reader.ReadLine())) { }
                    }
                    var bytes = Encoding.UTF8.GetBytes(body);
                    var location = status == 302 ? "Location: /other-path\r\n" : "";
                    var header = Encoding.ASCII.GetBytes("HTTP/1.1 " + status + " Fixture\r\nContent-Type: application/json\r\nContent-Length: " + bytes.Length + "\r\n" + location + "Connection: close\r\n\r\n");
                    stream.Write(header, 0, header.Length);
                    if (bodyDelayMs > 0) Thread.Sleep(bodyDelayMs);
                    stream.Write(bytes, 0, bytes.Length);
                }
            } catch (System.IO.IOException) { } catch (SocketException) { } catch (ObjectDisposedException) { }
        });
    }
    public void Dispose() { server.Stop(); if (accepted != null) accepted.Close(); }
}
'@
}

function Invoke-MngOutputFixture([scriptblock] $Command) {
    $previous = [Console]::Out
    $writer = [IO.StringWriter]::new()
    try {
        [Console]::SetOut($writer)
        $values = @(& $Command)
        [pscustomobject]@{ Stdout = $writer.ToString(); Values = $values }
    } finally {
        [Console]::SetOut($previous)
        $writer.Dispose()
    }
}

Describe 'mng loopback health' {
    It 'requires a valid health contract and records version, uptime, and milliseconds' {
        $server = [MngHttpFixture]::new(200, '{"status":"ok","version":"4.0.0a0","uptime_seconds":1.25}', 0)
        try { $result = Get-MngProbe -Port $server.Port -TimeoutMilliseconds 2000 }
        finally { $server.Dispose() }
        $result.Ok | Should Be $true
        $result.Kind | Should Be 'ok'
        $result.Version | Should Be '4.0.0a0'
        $result.UptimeSeconds | Should Be 1.25
        ($result.ElapsedMs -ge 0) | Should Be $true
    }

    It 'rejects malformed, wrong-shape, and non-numeric/negative uptime bodies without echoing them' {
        foreach ($body in @('invalid fixture secret', '{"status":"ok"}',
            '{"status":"ok","version":"4.0.0","uptime_seconds":"8"}',
            '{"status":["ok"],"version":"4.0.0","uptime_seconds":8}',
            '{"status":"ok","version":"4.0.0","uptime_seconds":1e999}',
            '{"status":"ok","version":"4.0.0","uptime_seconds":-1}',
            '{"status":"ok","version":" ","uptime_seconds":5}',
            '{"status":"error","version":"4.0.0","uptime_seconds":5}',
            '[{"status":"ok","version":"4.0.0","uptime_seconds":5}]')) {
            $server = [MngHttpFixture]::new(200, $body, 0)
            try { $result = Get-MngProbe -Port $server.Port -TimeoutMilliseconds 2000 }
            finally { $server.Dispose() }
            $result.Ok | Should Be $false
            $result.Kind | Should Be 'invalid'
            $result.Detail | Should Not Match 'fixture secret'
        }
    }

    It 'does not follow redirects and distinguishes HTTP errors from a stalled body' {
        foreach ($status in @(302, 503)) {
            $server = [MngHttpFixture]::new($status, 'fixture secret', 0)
            try { $result = Get-MngProbe -Port $server.Port -TimeoutMilliseconds 2000 }
            finally { $server.Dispose() }
            $result.Kind | Should Be 'http'
            $result.HttpStatus | Should Be $status
            $result.Detail | Should Not Match 'fixture secret'
        }

        $server = [MngHttpFixture]::new(200, '{"status":"ok","version":"4.0.0","uptime_seconds":5}', 2500)
        try { $result = Get-MngProbe -Port $server.Port -TimeoutMilliseconds 150 }
        finally { $server.Dispose() }
        $result.Ok | Should Be $false
        $result.Kind | Should Be 'transport'
        ($result.ElapsedMs -lt 1500) | Should Be $true
    }

    It 'rejects an oversized successful response without dumping its content' {
        $server = [MngHttpFixture]::new(200, ('q' * 16385), 0)
        try { $result = Get-MngProbe -Port $server.Port -TimeoutMilliseconds 2000 }
        finally { $server.Dispose() }
        $result.Kind | Should Be 'invalid'
        $result.Detail | Should Not Match 'qqqqqq'
    }

    It 'health prints one JSON object and returns only its integer exit status to the caller' {
        Mock Test-MngWindows { $false }
        $server = [MngHttpFixture]::new(200, '{"status":"ok","version":"4.0.0","uptime_seconds":0}', 0)
        $previousPort = $env:GSSG_PORT
        try {
            $env:GSSG_PORT = $server.Port
            $result = Invoke-MngOutputFixture { Show-MngHealth -Root $TestDrive -Service MngFixture -Json }
        } finally {
            $env:GSSG_PORT = $previousPort
            $server.Dispose()
        }
        $result.Values.Count | Should Be 1
        $result.Values[0] | Should Be 0
        $result.Stdout.Trim() | Should Match '^\{[^\r\n]+\}$'
        $json = $result.Stdout | ConvertFrom-Json
        $json.schema_version | Should Be 1
        $json.health.ok | Should Be $true
    }
}

Describe 'mng local configuration' {
    It 'distinguishes the conventional probe port from an explicitly configured service port' {
        Mock Test-MngWindows { $false }
        $previousPort = $env:GSSG_PORT
        $previousData = $env:GSSG_DATA_DIR
        try {
            $env:GSSG_PORT = $null
            $env:GSSG_DATA_DIR = $null
            $config = Get-MngConfig -Root $TestDrive -Service MngFixture
            $config.Port | Should Be 8765
            $config.PortConfigured | Should Be $false
            [IO.File]::WriteAllText((Join-Path $TestDrive '.env'), "GSSG_PORT=`"12345`" # fixture`nGSSG_DATA_DIR=`"`"`n")
            $config = Get-MngConfig -Root $TestDrive -Service MngFixture
            $config.Port | Should Be 12345
            $config.PortConfigured | Should Be $true
            $config.DataDir | Should BeNullOrEmpty
            ($config.Problems -join ',') | Should Be 'unsupported_data_directory'
        } finally {
            $env:GSSG_PORT = $previousPort
            $env:GSSG_DATA_DIR = $previousData
        }
    }
}

Describe 'mng listener ownership' {
    BeforeEach {
        Mock Test-MngWindows { $true }
        Mock Get-CimInstance {
            [pscustomobject]@{ State = 'Running'; ProcessId = 80; ExitCode = 0; ServiceSpecificExitCode = 0 }
        } -ParameterFilter { $ClassName -eq 'Win32_Service' }
        Mock Get-CimInstance {
            [pscustomobject]@{ LocalAddress = '0.0.0.0'; LocalPort = 8765; OwningProcess = 82 }
        } -ParameterFilter { $ClassName -eq 'MSFT_NetTCPConnection' }
        Mock Get-CimInstance {
            switch ($Filter) {
                'ProcessId = 82' { [pscustomobject]@{ ParentProcessId = 81; CreationDate = [datetime]'2026-01-03Z'; WorkingSetSize = 8388608 } }
                'ProcessId = 81' { [pscustomobject]@{ ParentProcessId = 80; CreationDate = [datetime]'2026-01-02Z' } }
                'ProcessId = 80' { [pscustomobject]@{ ParentProcessId = 4; CreationDate = [datetime]'2026-01-01Z' } }
            }
        } -ParameterFilter { $ClassName -eq 'Win32_Process' }
    }

    It 'proves a listener is a descendant of the SCM process without looking at command lines' {
        $identity = Get-MngServiceIdentity -Service MngFixture -Port 8765
        $identity.State | Should Be 'running'
        $identity.ListenerPid | Should Be 82
        $identity.ListenerStartedUtc | Should Be '2026-01-03T00:00:00.0000000Z'
        $identity.Owned | Should Be $true
        $identity.WorkingSetBytes | Should Be 8388608
    }

    It 'does not infer ownership when an ancestor PID has been reused' {
        Mock Get-CimInstance {
            [pscustomobject]@{ ParentProcessId = 80; CreationDate = [datetime]'2026-01-04Z' }
        } -ParameterFilter { $ClassName -eq 'Win32_Process' -and $Filter -eq 'ProcessId = 81' }
        $identity = Get-MngServiceIdentity -Service MngFixture -Port 8765
        $identity.ListenerPid | Should Be 82
        $identity.Owned | Should BeNullOrEmpty
    }

    It 'distinguishes an absent service from a failed SCM query' {
        Mock Get-CimInstance {} -ParameterFilter { $ClassName -eq 'Win32_Service' }
        (Get-MngServiceIdentity -Service MngFixture -Port 8765).State | Should Be 'missing'
        Mock Get-CimInstance { throw 'fixture secret' } -ParameterFilter { $ClassName -eq 'Win32_Service' }
        $result = Get-MngServiceIdentity -Service MngFixture -Port 8765
        $result.State | Should Be 'error'
        ($result | ConvertTo-Json) | Should Not Match 'fixture secret'
    }
}

function Wait-MngFollowOutput($Job, [string] $Expected) {
    $deadline = [datetime]::UtcNow.AddSeconds(8)
    do {
        $rows = @(Receive-Job -Job $Job -Keep -ErrorAction Stop)
        if ($Expected -in $rows) { return $rows }
        Start-Sleep -Milliseconds 50
    } while ([datetime]::UtcNow -lt $deadline -and $Job.State -eq 'Running')
    throw "Did not observe '$Expected' from the isolated log follower."
}

Describe 'mng operator status and logs' {
    BeforeEach {
        Mock Test-MngWindows { $false }
        $script:fixtureRoot = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
        $script:fixtureData = Join-Path $script:fixtureRoot 'data'
        $script:fixtureLogs = Join-Path $script:fixtureData 'logs'
        $null = New-Item -ItemType Directory -Path $script:fixtureLogs -Force
        $script:fixturePath = Join-Path $script:fixtureLogs 'gssg.log'
        $script:oldData = $env:GSSG_DATA_DIR
        $env:GSSG_DATA_DIR = $script:fixtureData
        $script:ts = [DateTimeOffset]::UtcNow.ToString('yyyy-MM-ddTHH:mm:sszzz') -replace '\+00:00$', '+0000'
        $script:warnLine = '{"ts":"' + $script:ts + '","level":"WARNING","logger":"fixture","msg":"warning"}'
        $script:errorLine = '{"ts":"' + $script:ts + '","level":"ERROR","logger":"fixture","msg":"' + [char]0x0633 + '"}'
        $script:infoLine = '{"ts":"' + $script:ts + '","level":"INFO","logger":"fixture","msg":"ignore"}'
    }

    AfterEach { $env:GSSG_DATA_DIR = $script:oldData }

    It 'tails filtered UTF-8 app records across rotation in chronological order' {
        [IO.File]::WriteAllLines("$script:fixturePath.1", [string[]]@($script:warnLine, '{"ts":"2000-01-01T00:00:00+0000","level":"ERROR","msg":"old"}'))
        [IO.File]::WriteAllLines($script:fixturePath, [string[]]@($script:infoLine, 'broken json', $script:errorLine))
        $result = @(Show-MngLogs -Root $script:fixtureRoot -Service MngFixture -Tail 2 -Level WARNING -Since 30m)
        $result.Count | Should Be 2
        ($result[0] | ConvertFrom-Json).msg | Should Be 'warning'
        ($result[1] | ConvertFrom-Json).msg | Should Be ([string][char]0x0633)
    }

    It 'keeps raw stderr available without treating it as application log history' {
        $path = Join-Path $script:fixtureLogs 'service-stderr.log'
        [IO.File]::WriteAllLines($path, [string[]]@('startup failed', $script:errorLine))
        $result = @(Show-MngLogs -Root $script:fixtureRoot -Service MngFixture -Source stderr -Tail 2)
        $result[0] | Should Be 'startup failed'
        $result[1] | Should Be $script:errorLine
    }

    It 'reads the employee page log beside the staff service logs' {
        [IO.File]::WriteAllLines((Join-Path $script:fixtureLogs 'portal-stderr.log'), [string[]]@('a code could not be sent'))
        $result = @(Show-MngLogs -Root $script:fixtureRoot -Service MngFixture -Source portal -Tail 2)
        $result[0] | Should Be 'a code could not be sent'
    }

    It 'follows appends and replacement after rotation without replaying existing entries' {
        $path = Join-Path $script:fixtureLogs 'service-stdout.log'
        [IO.File]::WriteAllText($path, "initial`n")
        $job = Start-Job -ArgumentList $observationScript, $script:fixtureRoot -ScriptBlock {
            param($observationFile, $fixture)
            . $observationFile
            Show-MngLogs -Root $fixture -Service MngFixture -Source stdout -Tail 1 -Follow
        }
        try {
            $null = Wait-MngFollowOutput $job 'initial'
            [IO.File]::AppendAllText($path, 'app')
            [IO.File]::AppendAllText($path, "ended`n")
            $null = Wait-MngFollowOutput $job 'appended'
            [IO.File]::Move($path, "$path.1")
            [IO.File]::WriteAllText($path, "replacement`n")
            $rows = Wait-MngFollowOutput $job 'replacement'
            ($rows -join ',') | Should Be 'initial,appended,replacement'
        } finally {
            Stop-Job -Job $job
            Remove-Job -Job $job -Force
        }
    }

    It 'reports safe, actionable errors for absent app logs and unavailable Windows events' {
        { Show-MngLogs -Root $script:fixtureRoot -Service MngFixture } | Should Throw 'mng logs -Stderr'
        { Show-MngLogs -Root $script:fixtureRoot -Service MngFixture -Source events } | Should Throw 'Windows'
    }

    It 'does not lose HTTP and log results when SCM is unsupported' {
        [IO.File]::WriteAllLines($script:fixturePath, [string[]]@($script:infoLine))
        Mock Get-MngProbe { [pscustomobject]@{ Ok = $true; Kind = 'ok'; Version = '4.0.0'; ElapsedMs = 7; UptimeSeconds = 99 } }
        $result = Invoke-MngOutputFixture { Show-MngStatus -Root $script:fixtureRoot -Service MngFixture -Json }
        $json = $result.Stdout | ConvertFrom-Json
        $json.status | Should Be 'UNKNOWN'
        $json.service.state | Should Be 'unsupported'
        $json.health.ok | Should Be $true
        $json.issues.warnings | Should Be 0
        $json.next_command | Should Match 'local Windows service and permissions'

        [IO.File]::WriteAllLines($script:fixturePath, [string[]]@($script:warnLine))
        $result = Invoke-MngOutputFixture { Show-MngStatus -Root $script:fixtureRoot -Service MngFixture -Json }
        ($result.Stdout | ConvertFrom-Json).next_command | Should Be 'mng warnings -Since 30m'

        [IO.File]::WriteAllLines($script:fixturePath, [string[]]@($script:warnLine, $script:errorLine))
        $result = Invoke-MngOutputFixture { Show-MngStatus -Root $script:fixtureRoot -Service MngFixture }
        $result.Stdout | Should Match 'warning: 1; error: 1'
        $result.Stdout | Should Match 'Next\s+: mng errors -Since 30m'
    }

    It 'reports a single snapshot, proves only the matching live identity, and counts app issues once' {
        $sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        $deploy = @{ last_verified_sha = $sha; target_sha = $sha; stage = 'verified'; result = 'verified';
            listener_pid = 42; listener_started_utc = '2026-01-03T00:00:00.0000000Z'; detail = 'fixture secret' }
        $path = Join-Path $script:fixtureData 'mng-deploy.json'
        [IO.File]::WriteAllText($path, ($deploy | ConvertTo-Json))
        [IO.File]::WriteAllLines($script:fixturePath, [string[]]@($script:warnLine, $script:errorLine))
        [IO.File]::WriteAllLines((Join-Path $script:fixtureLogs 'service-stderr.log'), [string[]]@($script:errorLine))
        Mock Get-MngProbe { [pscustomobject]@{ Ok = $true; Kind = 'ok'; Version = '4.0.0'; ElapsedMs = 7; UptimeSeconds = 99 } }
        Mock Get-MngServiceIdentity {
            [pscustomobject]@{ State = 'running'; ListenerPid = 42; ListenerStartedUtc = '2026-01-03T00:00:00.0000000Z'; Owned = $true }
        }
        $result = Invoke-MngOutputFixture { Show-MngStatus -Root $script:fixtureRoot -Service MngFixture -Json }
        $result.Values.Count | Should Be 0
        $result.Stdout.Trim() | Should Match '^\{[^\r\n]+\}$'
        $result.Stdout | Should Not Match 'fixture secret'
        $json = $result.Stdout | ConvertFrom-Json
        $json.schema_version | Should Be 1
        $json.status | Should Be 'DEGRADED'
        $json.release.live_sha | Should Be $sha
        $json.issues.warnings | Should Be 1
        $json.issues.errors | Should Be 1

        $deploy.listener_started_utc = '2026-01-02T00:00:00.0000000Z'
        [IO.File]::WriteAllText($path, ($deploy | ConvertTo-Json))
        $result = Invoke-MngOutputFixture { Show-MngStatus -Root $script:fixtureRoot -Service MngFixture -Json }
        $json = $result.Stdout | ConvertFrom-Json
        $json.release.live_sha | Should BeNullOrEmpty
        $json.release.last_verified_sha | Should Be $sha
    }

    It 'does not show a healthy service as ready without a matching verification record' {
        [IO.File]::WriteAllLines($script:fixturePath, [string[]]@($script:infoLine))
        Mock Get-MngProbe { [pscustomobject]@{ Ok = $true; Kind = 'ok'; Detail = 'Loopback health contract passed.'; Version = '4.0.0'; ElapsedMs = 7; UptimeSeconds = 0 } }
        Mock Get-MngServiceIdentity {
            [pscustomobject]@{ State = 'running'; ListenerPid = 42; Owned = $true; ExitCode = 0; ServiceSpecificExitCode = 0 }
        }
        Mock Get-MngBackup { [pscustomobject]@{ state = 'current'; name = 'fixture'; age_hours = 7.5 } }
        $result = Invoke-MngOutputFixture { Show-MngStatus -Root $script:fixtureRoot -Service MngFixture }
        $result.Stdout | Should Match 'GSSG Manager - DEGRADED \(live_release_unverified\)'
        $result.Stdout | Should Match 'Loopback health contract passed'
        $result.Stdout | Should Match 'uptime 0 s'
        $result.Stdout | Should Match 'SCM exit 0; service exit 0'
        $result.Stdout | Should Match 'Deploy\s+: record missing'
    }
}

Describe 'mng nightly backup evidence' {
    BeforeEach {
        $script:data = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
        $script:nightly = Join-Path $script:data 'backups/nightly'
    }
    function New-MngBackupFixture([double] $HoursAgo) {
        $stamp = [datetime]::UtcNow.AddHours(-$HoursAgo).ToString('yyyyMMdd-HHmmss', [Globalization.CultureInfo]::InvariantCulture)
        $null = New-Item -ItemType Directory -Force -Path (Join-Path $script:nightly "gssg-backup-$stamp-000000-fixture")
    }

    It 'judges the newest copy by its name, not by when its folder was last opened' {
        (Get-MngBackup $script:data).state | Should Be 'missing'
        New-MngBackupFixture 36.03
        (Get-MngBackup $script:data).state | Should Be 'late'
        New-MngBackupFixture 8
        $result = Get-MngBackup $script:data
        $result.state | Should Be 'current'
        [math]::Abs($result.age_hours - 8) -lt 0.2 | Should Be $true
    }

    It 'does not count a copy that never finished' {
        $null = New-Item -ItemType Directory -Force -Path (Join-Path $script:nightly '.pending-fixture')
        (Get-MngBackup $script:data).state | Should Be 'missing'
        (Get-MngBackup '').state | Should Be 'unknown'
    }
}

Describe 'mng status metrics and doctor' {
    BeforeEach {
        $script:config = [pscustomobject]@{ Port = 8765; Url = 'http://127.0.0.1:8765'; AppLogDir = $TestDrive; Problems = @() }
        $script:probe = [pscustomobject]@{ Ok = $true; Kind = 'ok'; Detail = 'Loopback health contract passed.'
            Version = '4.0.0'; ElapsedMs = 7; UptimeSeconds = 90061.9 }
        $script:identity = [pscustomobject]@{ State = 'running'; ServicePid = 40; ListenerState = 'listening'
            ListenerPid = 42; Owned = $true; WorkingSetBytes = 128MB; PrivateBytes = 256MB }
        $script:release = [pscustomobject]@{ record = 'available'; result = 'verified'; stage = 'complete'
            checkout_sha = ('a' * 40); live_sha = ('a' * 40) }
        $script:issues = [pscustomobject]@{ state = 'available'; warnings = 0; errors = 0; window_minutes = 30; truncated = $false }
        Mock Get-MngConfig { $script:config }
        Mock Get-MngProbe { $script:probe }
        Mock Get-MngServiceIdentity { $script:identity }
        Mock Get-MngRelease { $script:release }
        Mock Get-MngRecentIssues { $script:issues }
        $script:backup = [pscustomobject]@{ state = 'current'; name = 'fixture'; age_hours = 7.5 }
        Mock Get-MngBackup { $script:backup }
        Mock Get-MngHostSnapshot {
            [pscustomobject]@{ state = 'available'; uptime_seconds = 180122
                total_physical_bytes = 8GB; free_physical_bytes = 2GB; available_commit_bytes = 3GB }
        }
    }

    It 'shows distinct app/host uptime and listener/host memory while keeping JSON units numeric' {
        $result = Invoke-MngOutputFixture { Show-MngStatus -Root $TestDrive -Service MngFixture -Metrics }
        $result.Stdout | Should Match 'App uptime\s+: 1d 1h 1m 1s'
        $result.Stdout | Should Match 'Host uptime\s+: 2d 2h 2m 2s'
        $result.Stdout | Should Match ('Listener RAM\s+: ' + [regex]::Escape(('{0:N1} MiB' -f 128)))
        $result.Stdout | Should Match ([regex]::Escape(('{0:N1} MiB private bytes' -f 256)))
        $result.Stdout | Should Match ([regex]::Escape(('{0:N1} MiB free / {1:N1} MiB total' -f 2048, 8192)))
        $jsonResult = Invoke-MngOutputFixture { Show-MngStatus -Root $TestDrive -Service MngFixture -Metrics -Json }
        $json = $jsonResult.Stdout | ConvertFrom-Json
        $json.health.uptime_seconds | Should Be 90061.9
        $json.listener.working_set_bytes | Should Be 128MB
        $json.listener.private_bytes | Should Be 256MB
        $json.host.total_physical_bytes | Should Be 8GB
        $json.host.available_commit_bytes | Should Be 3GB
        $json.status | Should Be 'READY'
    }

    It 'distinguishes zero uptime/memory from unavailable measurements without losing readiness' {
        $script:probe.UptimeSeconds = 0
        $script:identity.WorkingSetBytes = 0
        $script:identity.PrivateBytes = $null
        Mock Get-MngHostSnapshot { [pscustomobject]@{ state = 'unavailable' } }
        $result = Invoke-MngOutputFixture { Show-MngStatus -Root $TestDrive -Service MngFixture -Metrics }
        $result.Stdout | Should Match 'App uptime\s+: 0s'
        $result.Stdout | Should Match ([regex]::Escape(('{0:N1} MiB working set; unknown private bytes' -f 0)))
        $result.Stdout | Should Match 'Host uptime\s+: unknown'
        $script:probe.UptimeSeconds = $null
        $result = Invoke-MngOutputFixture { Show-MngStatus -Root $TestDrive -Service MngFixture -Metrics -Json }
        $json = $result.Stdout | ConvertFrom-Json
        $json.health.uptime_seconds | Should BeNullOrEmpty
        $json.listener.working_set_bytes | Should Be 0
        $json.host.state | Should Be 'unavailable'
        $json.status | Should Be 'READY'
    }

    It 'is not ready while the nightly database copy is <State>' -TestCases @(
        @{ State = 'late'; Age = 40.0 }, @{ State = 'missing'; Age = $null }, @{ State = 'unknown'; Age = $null }
    ) {
        param($State, $Age)
        $script:backup = [pscustomobject]@{ state = $State; name = $null; age_hours = $Age }
        $json = (Invoke-MngOutputFixture { Show-MngStatus -Root $TestDrive -Service MngFixture -Json }).Stdout | ConvertFrom-Json
        $json.status | Should Be 'DEGRADED'
        $json.reasons -contains "backup_$State" | Should Be $true
        $json.backup.state | Should Be $State
        $json.next_command | Should Match 'GSSGManagerBackup'
        (Invoke-MngOutputFixture { Show-MngStatus -Root $TestDrive -Service MngFixture }).Stdout | Should Match "Backup\s+: $State"
    }

    It 'does not add host queries or alter the summary used by service mutation commands' {
        $result = Invoke-MngOutputFixture { Show-MngStatus -Root $TestDrive -Service MngFixture }
        $result.Stdout | Should Match 'uptime 90061.9 s'
        $result.Stdout | Should Not Match 'Host RAM'
        Assert-MockCalled Get-MngHostSnapshot -Times 0 -Exactly -Scope It
    }

    It 'prints one doctor JSON document with exit zero only when all local evidence passes' {
        $result = Invoke-MngOutputFixture { Show-MngDoctor -Root $TestDrive -Service MngFixture -Json }
        $result.Values.Count | Should Be 1
        $result.Values[0] | Should Be 0
        $result.Stdout.Trim() | Should Match '^\{[^\r\n]+\}$'
        $json = $result.Stdout | ConvertFrom-Json
        $json.status | Should Be 'PASS'
        $json.exit_code | Should Be 0
        @($json.checks | Where-Object state -ne PASS).Count | Should Be 0
        Assert-MockCalled Get-MngProbe -Times 1 -Exactly -Scope It
        Assert-MockCalled Get-MngRecentIssues -Times 1 -Exactly -Scope It
    }

    It 'reports failed health independently of inaccessible service evidence and retains next steps' {
        $script:probe.Ok = $false
        $script:probe.Kind = 'transport'
        $script:probe.Detail = 'Loopback connection failed.'
        $script:identity.State = 'error'
        $script:identity.Owned = $null
        $result = Invoke-MngOutputFixture { Show-MngDoctor -Root $TestDrive -Service MngFixture -Json }
        $json = $result.Stdout | ConvertFrom-Json
        $result.Values[0] | Should Be 1
        $json.status | Should Be 'FAIL'
        ($json.checks | Where-Object id -eq service).state | Should Be 'UNKNOWN'
        ($json.checks | Where-Object id -eq health).next_command | Should Be 'mng logs -Stderr -Tail 40'
    }

    It 'does not let healthy HTTP hide a stopped, missing, foreign, or unknown service' -TestCases @(
        @{ ServiceState = 'stopped'; Owned = $false; Expected = 1 }
        @{ ServiceState = 'missing'; Owned = $false; Expected = 1 }
        @{ ServiceState = 'running'; Owned = $false; Expected = 1 }
        @{ ServiceState = 'running'; Owned = $null; Expected = 2 }
        @{ ServiceState = 'unsupported'; Owned = $null; Expected = 2 }
    ) {
        param($ServiceState, $Owned, $Expected)
        $script:identity.State = $ServiceState
        $script:identity.Owned = $Owned
        $result = Invoke-MngOutputFixture { Show-MngDoctor -Root $TestDrive -Service MngFixture -Json }
        $result.Values[0] | Should Be $Expected
        (($result.Stdout | ConvertFrom-Json).checks | Where-Object id -eq listener).state | Should Not Be 'PASS'
    }

    It 'reports invalid port configuration without recommending a restart' {
        $script:config.Problems = @('invalid_port')
        $script:probe.Ok = $false
        $script:probe.Kind = 'config'
        $result = Invoke-MngOutputFixture { Show-MngDoctor -Root $TestDrive -Service MngFixture }
        $result.Values[0] | Should Be 1
        $result.Stdout | Should Match 'GSSG_PORT'
        $result.Stdout | Should Not Match 'mng (restart|deploy|update)'
    }

    It 'distinguishes failed deployments from missing or stale release evidence' -TestCases @(
        @{ Result = 'failed'; Live = $null; Expected = 1 }
        @{ Result = 'running'; Live = $null; Expected = 2 }
        @{ Result = $null; Live = $null; Expected = 2 }
        @{ Result = 'verified'; Live = ('b' * 40); Expected = 2 }
    ) {
        param($Result, $Live, $Expected)
        $script:release.result = $Result
        $script:release.live_sha = $Live
        $output = Invoke-MngOutputFixture { Show-MngDoctor -Root $TestDrive -Service MngFixture -Json }
        $output.Values[0] | Should Be $Expected
        (($output.Stdout | ConvertFrom-Json).checks | Where-Object id -eq release).next_command | Should Not BeNullOrEmpty
    }

    It 'keeps unreadable or invalid receipts unknown even when the running service is healthy' -TestCases @(
        @{ Record = 'invalid' }
        @{ Record = 'unavailable' }
    ) {
        param($Record)
        $script:release.record = $Record
        $script:release.result = $null
        $script:release.live_sha = $null
        $output = Invoke-MngOutputFixture { Show-MngDoctor -Root $TestDrive -Service MngFixture -Json }
        $json = $output.Stdout | ConvertFrom-Json
        $output.Values[0] | Should Be 2
        $json.status | Should Be 'UNKNOWN'
        ($json.checks | Where-Object id -eq release).state | Should Be 'UNKNOWN'
    }

    It 'never gives an all-clear for missing/capped logs or historical application issues' -TestCases @(
        @{ State = 'missing'; Capped = $false; Warnings = 0; Errors = 0; Expected = 'UNKNOWN' }
        @{ State = 'unavailable'; Capped = $false; Warnings = 0; Errors = 0; Expected = 'UNKNOWN' }
        @{ State = 'available'; Capped = $true; Warnings = 0; Errors = 0; Expected = 'WARN' }
        @{ State = 'available'; Capped = $false; Warnings = 1; Errors = 0; Expected = 'WARN' }
        @{ State = 'available'; Capped = $false; Warnings = 0; Errors = 1; Expected = 'WARN' }
    ) {
        param($State, $Capped, $Warnings, $Errors, $Expected)
        $script:issues.state = $State
        $script:issues.truncated = $Capped
        $script:issues.warnings = $Warnings
        $script:issues.errors = $Errors
        $result = Invoke-MngOutputFixture { Show-MngDoctor -Root $TestDrive -Service MngFixture -Json }
        $result.Values[0] | Should Be 2
        $json = $result.Stdout | ConvertFrom-Json
        ($json.checks | Where-Object id -eq logs).state | Should Be $Expected
        ($json.checks | Where-Object id -eq logs).next_command | Should Not BeNullOrEmpty
    }
}

Describe 'mng host telemetry' {
    It 'converts CIM KiB to bytes, preserves zero free memory, and derives boot uptime' {
        Mock Test-MngWindows { $true }
        Mock Get-CimInstance {
            [pscustomobject]@{ TotalVisibleMemorySize = 8388608; FreePhysicalMemory = 0
                FreeVirtualMemory = 2097152; LastBootUpTime = [datetime]::UtcNow.AddDays(-2) }
        } -ParameterFilter { $ClassName -eq 'Win32_OperatingSystem' }
        $hostInfo = Get-MngHostSnapshot
        $hostInfo.state | Should Be 'available'
        $hostInfo.total_physical_bytes | Should Be 8GB
        $hostInfo.free_physical_bytes | Should Be 0
        $hostInfo.available_commit_bytes | Should Be 2GB
        ($hostInfo.uptime_seconds -ge 172800) | Should Be $true
        ($hostInfo.uptime_seconds -lt 172805) | Should Be $true
    }

    It 'keeps inaccessible metrics null and does not echo private exception details' {
        Mock Test-MngWindows { $true }
        Mock Get-CimInstance { throw 'fixture secret' } -ParameterFilter { $ClassName -eq 'Win32_OperatingSystem' }
        $hostInfo = Get-MngHostSnapshot
        $hostInfo.state | Should Be 'unavailable'
        $hostInfo.free_physical_bytes | Should BeNullOrEmpty
        ($hostInfo | ConvertTo-Json) | Should Not Match 'fixture secret'
        Mock Test-MngWindows { $false }
        (Get-MngHostSnapshot).state | Should Be 'unsupported'
        Assert-MockCalled Get-CimInstance -Times 1 -Exactly -Scope It
    }
}
