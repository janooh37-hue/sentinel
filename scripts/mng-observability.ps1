# Dot-sourced by mng.ps1. Observation is local and never starts a service.
function Test-MngWindows { [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT }

function Resolve-MngLocalPath([string] $Base, [string] $Value) {
    if ($Value -match '^[\\/]{2}|\$\{|%[^%]+%|^[a-zA-Z]:[^\\/]') { return $null }
    try {
        if ([IO.Path]::IsPathRooted($Value)) { $path = $Value }
        else { $path = [IO.Path]::Combine($Base, $Value) }
        if ((Test-MngWindows) -and $Value -match '^[\\/]') {
            $path = [IO.Path]::Combine([IO.Path]::GetPathRoot($Base), $Value.Substring(1))
        }
        $full = [IO.Path]::GetFullPath($path)
        if ((Test-MngWindows) -and $full -match '^[a-zA-Z]:') {
            $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($full))
            if ($drive.DriveType -eq [IO.DriveType]::Network) { return $null }
        }
        return $full
    } catch { return $null }
}

function Get-MngConfig {
    param([string] $Root, [string] $Service)
    $values = @{}
    $problems = [System.Collections.Generic.List[string]]::new()
    $envPath = Join-Path $Root '.env'
    $defaultData = Join-Path $Root 'data'
    $defaultServiceLogs = Join-Path $defaultData 'logs'
    try {
        if (Test-Path -LiteralPath $envPath -PathType Leaf -ErrorAction Stop) {
            foreach ($line in [IO.File]::ReadLines($envPath, [Text.Encoding]::UTF8)) {
                if ($line -notmatch '^\s*(?:export\s+)?(GSSG_PORT|GSSG_DATA_DIR)\s*=\s*(.*?)\s*$') { continue }
                $name = $Matches[1]
                $value = $Matches[2]
                if ($value -match '^"(.*)"(?:\s+#.*)?$' -or $value -match "^'(.*)'(?:\s+#.*)?$") {
                    $value = $Matches[1]
                } else { $value = ($value -replace '\s+#.*$', '').TrimEnd() }
                $values[$name] = $value
            }
        }
    } catch { $problems.Add('dotenv_unreadable') }

    $registration = $null
    if ((Test-MngWindows) -and $Service -match '^[\w.-]+$') {
        $key = 'HKLM:\SYSTEM\CurrentControlSet\Services\{0}\Parameters' -f $Service
        try {
            if (Test-Path -LiteralPath $key -ErrorAction Stop) {
                $registration = Get-ItemProperty -LiteralPath $key -ErrorAction Stop
            }
        } catch { $problems.Add('nssm_settings_unreadable') }
    }
    # NSSM's explicit environment wins. An installed service does not inherit
    # this operator shell's environment. Read/retain only the settings we use.
    $base = $Root
    if ($null -ne $registration -and $registration.AppDirectory) {
        $base = Resolve-MngLocalPath $Root $registration.AppDirectory
        if (-not $base) { $problems.Add('unsupported_service_directory'); $base = $Root }
    }
    foreach ($name in @('GSSG_PORT', 'GSSG_DATA_DIR')) {
        if ($null -eq $registration) {
            $value = [Environment]::GetEnvironmentVariable($name, 'Process')
        } elseif (-not $registration.AppEnvironment) {
            $value = [Environment]::GetEnvironmentVariable($name, 'Machine')
        } else { $value = $null }
        if ($null -ne $value) { $values[$name] = $value }
    }
    if ($null -ne $registration) {
        foreach ($item in @($registration.AppEnvironment) + @($registration.AppEnvironmentExtra)) {
            if ($item -match '^(GSSG_PORT|GSSG_DATA_DIR)=(.*)$') { $values[$Matches[1]] = $Matches[2] }
        }
    }

    $portConfigured = $values.ContainsKey('GSSG_PORT')
    $port = 8765
    if ($portConfigured -and
        (-not [int]::TryParse([string]$values.GSSG_PORT, [ref]$port) -or $port -lt 1 -or $port -gt 65535)) {
        $port = $null
        $problems.Add('invalid_port')
    }
    $data = $defaultData
    if ($values.ContainsKey('GSSG_DATA_DIR')) {
        $data = if (-not [string]::IsNullOrWhiteSpace($values.GSSG_DATA_DIR)) {
            Resolve-MngLocalPath $base $values.GSSG_DATA_DIR
        }
        if (-not $data) { $problems.Add('unsupported_data_directory') }
    }
    $appLogs = $null
    if ($data) { $appLogs = Join-Path $data 'logs' }
    $stdout = Join-Path $defaultServiceLogs 'service-stdout.log'
    $stderr = Join-Path $defaultServiceLogs 'service-stderr.log'
    if ($null -ne $registration) {
        if ($registration.AppStdout) {
            $stdout = Resolve-MngLocalPath $base $registration.AppStdout
            if (-not $stdout) { $problems.Add('unsupported_stdout_path') }
        }
        if ($registration.AppStderr) {
            $stderr = Resolve-MngLocalPath $base $registration.AppStderr
            if (-not $stderr) { $problems.Add('unsupported_stderr_path') }
        }
    }
    $serviceLogDir = $null
    if ($stdout) { $serviceLogDir = [IO.Path]::GetDirectoryName($stdout) }
    elseif ($stderr) { $serviceLogDir = [IO.Path]::GetDirectoryName($stderr) }
    [pscustomobject]@{
        Port = $port; PortConfigured = $portConfigured; DataDir = $data; AppLogDir = $appLogs; ServiceLogDir = $serviceLogDir
        StdoutLog = $stdout; StderrLog = $stderr; Problems = $problems.ToArray()
        Url = if ($port) { 'http://127.0.0.1:{0}' -f $port }
    }
}

function Wait-MngHttp($Task, $Timer, [int] $TimeoutMilliseconds) {
    $remaining = $TimeoutMilliseconds - $Timer.ElapsedMilliseconds
    if ($remaining -le 0 -or -not $Task.Wait([int]$remaining)) { throw [TimeoutException]::new() }
    return $Task.GetAwaiter().GetResult()
}

function Get-MngProbe {
    param([int] $Port, [int] $TimeoutMilliseconds = 1500)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $answer = [pscustomobject]@{
        Ok = $false; Kind = 'transport'; Detail = 'Loopback connection failed.'
        ElapsedMs = 0; Version = $null; UptimeSeconds = $null; HttpStatus = $null
    }
    if ($Port -lt 1 -or $Port -gt 65535) {
        $answer.Kind = 'config'
        $answer.Detail = 'Invalid GSSG_PORT; no request was sent.'
        return $answer
    }
    $handler = $null; $client = $null; $response = $null
    try {
        if (-not ('System.Net.Http.HttpClient' -as [type])) { Add-Type -AssemblyName System.Net.Http -ErrorAction Stop }
        $handler = [Net.Http.HttpClientHandler]::new()
        $handler.UseProxy = $false
        $handler.AllowAutoRedirect = $false
        $client = [Net.Http.HttpClient]::new($handler)
        $url = 'http://127.0.0.1:{0}/api/v1/system/health' -f $Port
        # One deadline for headers and body, including on .NET Framework.
        $response = Wait-MngHttp ($client.GetAsync($url, [Net.Http.HttpCompletionOption]::ResponseHeadersRead)) $timer $TimeoutMilliseconds
        $answer.HttpStatus = [int]$response.StatusCode
        if (-not $response.IsSuccessStatusCode) {
            $answer.Kind = 'http'
            $answer.Detail = 'Loopback health returned HTTP {0}.' -f $answer.HttpStatus
            return $answer
        }
        $bodyBytes = [byte[]]::new(16385)
        $read = 0
        $length = $response.Content.Headers.ContentLength
        if ($null -eq $length -or $length -le 16384) {
            $stream = Wait-MngHttp ($response.Content.ReadAsStreamAsync()) $timer $TimeoutMilliseconds
            while ($read -lt $bodyBytes.Length) {
                $n = Wait-MngHttp ($stream.ReadAsync($bodyBytes, $read, $bodyBytes.Length - $read)) $timer $TimeoutMilliseconds
                if ($n -eq 0) { break }
                $read += $n
            }
        } else { $read = $bodyBytes.Length }
        $answer.Kind = 'invalid'
        $answer.Detail = 'Loopback response does not match the health contract.'
        if ($read -ge $bodyBytes.Length) { return $answer }
        $body = [Text.UTF8Encoding]::new($false, $true).GetString($bodyBytes, 0, $read)
        if (-not $body.TrimStart().StartsWith('{')) { return $answer }
        $health = ConvertFrom-Json -InputObject $body -ErrorAction Stop
        if ($health.status -isnot [string] -or $health.status -cne 'ok' -or $health.version -isnot [string] -or
            $health.version -cnotmatch '^v?[0-9][A-Za-z0-9.+_-]{0,79}$') { return $answer }
        $uptime = $health.uptime_seconds
        if ($uptime -isnot [double] -and $uptime -isnot [long] -and $uptime -isnot [int] -and $uptime -isnot [decimal]) { return $answer }
        if ($uptime -lt 0 -or [double]::IsNaN($uptime) -or [double]::IsInfinity($uptime)) { return $answer }
        $answer.Ok = $true
        $answer.Kind = 'ok'
        $answer.Detail = 'Loopback health contract passed.'
        $answer.Version = $health.version
        $answer.UptimeSeconds = $uptime
    } catch {
        if ($_.Exception.GetBaseException() -is [TimeoutException] -or
            $_.Exception.GetBaseException() -is [OperationCanceledException]) {
            $answer.Detail = 'Loopback health request timed out.'
        }
    } finally {
        $answer.ElapsedMs = $timer.ElapsedMilliseconds
        if ($response) { $response.Dispose() }
        if ($client) { $client.Dispose() }
        elseif ($handler) { $handler.Dispose() }
    }
    return $answer
}

function Get-MngServiceIdentity {
    param([string] $Service, [int] $Port)
    $identity = [pscustomobject]@{
        State = 'unsupported'; ServicePid = $null; ExitCode = $null; ServiceSpecificExitCode = $null
        ListenerState = 'unsupported'; ListenerAddress = $null; ListenerPid = $null; ListenerStartedUtc = $null
        Owned = $null; WorkingSetBytes = $null; PrivateBytes = $null
    }
    if (-not (Test-MngWindows)) { return $identity }
    $identity.State = 'error'
    $identity.ListenerState = 'unavailable'
    $timer = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ($Service -match '^[\w.-]+$') {
            $svc = Get-CimInstance -ClassName Win32_Service -Filter "Name = '$Service'" -OperationTimeoutSec 1 -ErrorAction Stop
            if ($null -eq $svc) { $identity.State = 'missing' }
            else {
                $identity.State = $svc.State.ToLowerInvariant() -replace '\s+', '_'
                if ($svc.ProcessId -gt 0) { $identity.ServicePid = [int]$svc.ProcessId }
                $identity.ExitCode = $svc.ExitCode
                $identity.ServiceSpecificExitCode = $svc.ServiceSpecificExitCode
            }
        }
    } catch { }
    if ($Port -le 0 -or $timer.ElapsedMilliseconds -ge 2000) { return $identity }
    try {
        # Query only sockets that could accept this CLI's IPv4 loopback probe.
        $listeners = @(Get-CimInstance -Namespace 'root/StandardCimv2' -ClassName MSFT_NetTCPConnection `
            -Filter "State = 2 AND LocalPort = $Port" -OperationTimeoutSec 1 -ErrorAction Stop |
            Where-Object { $_.LocalAddress -in @('127.0.0.1', '0.0.0.0') })
        if ($listeners.Count -eq 0) { $identity.ListenerState = 'none'; return $identity }
        $exact = @($listeners | Where-Object { $_.LocalAddress -eq '127.0.0.1' })
        if ($exact.Count -gt 0) { $listeners = $exact }
        if (@($listeners.OwningProcess | Select-Object -Unique).Count -ne 1) {
            $identity.ListenerState = 'ambiguous'; return $identity
        }
        $identity.ListenerState = 'listening'
        $identity.ListenerAddress = $listeners[0].LocalAddress
        $identity.ListenerPid = [int]$listeners[0].OwningProcess
        $pidToCheck = $identity.ListenerPid
        $childStarted = $null
        # PID alone is not proof: an exited ancestor's PID can be recycled.
        for ($i = 0; $i -lt 12 -and $pidToCheck -gt 0 -and $timer.ElapsedMilliseconds -lt 2000; $i++) {
            $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $pidToCheck" -OperationTimeoutSec 1 -ErrorAction Stop
            if ($null -eq $process -or $null -eq $process.CreationDate) { return $identity }
            $started = ([datetime]$process.CreationDate).ToUniversalTime()
            if ($i -eq 0) {
                $identity.ListenerStartedUtc = $started.ToString('o')
                $identity.WorkingSetBytes = $process.WorkingSetSize
                $identity.PrivateBytes = $process.PrivatePageCount
                if ($identity.State -in @('missing', 'stopped')) { $identity.Owned = $false; return $identity }
                if (-not $identity.ServicePid) { return $identity }
            }
            if ($null -ne $childStarted -and $started -ge $childStarted) { return $identity }
            if ($pidToCheck -eq $identity.ServicePid) { $identity.Owned = $true; return $identity }
            $parent = $process.ParentProcessId
            if ($null -eq $parent -or $parent -eq $pidToCheck) { return $identity }
            if ($parent -eq 0) { $identity.Owned = $false; return $identity }
            $pidToCheck = $parent
            $childStarted = $started
        }
    } catch { }
    return $identity
}

function ConvertFrom-MngInstant($Value) {
    if ($Value -is [datetimeoffset] -or $Value -is [datetime]) { return [datetimeoffset]$Value }
    if ($Value -isnot [string] -or $Value -notmatch '(?:Z|[+-]\d{2}:?\d{2})$') { return $null }
    $instant = [datetimeoffset]::MinValue
    if ([datetimeoffset]::TryParse($Value, [Globalization.CultureInfo]::InvariantCulture,
            [Globalization.DateTimeStyles]::None, [ref]$instant)) { return $instant }
    return $null
}

function Get-MngCheckout([string] $Root) {
    try {
        $git = Get-Command git -CommandType Application -ErrorAction Stop | Select-Object -First 1
        $head = & $git.Source -C $Root rev-parse --verify HEAD 2>$null
        if ($LASTEXITCODE -eq 0 -and $head -cmatch '^[a-f0-9]{40,64}$') { return $head }
    } catch { }
    return $null
}

function Get-MngRelease([string] $Root, $Identity, $Probe) {
    $release = [pscustomobject][ordered]@{
        checkout_sha = Get-MngCheckout $Root; live_sha = $null; last_verified_sha = $null
        record = 'missing'; target_sha = $null; stage = $null; result = $null
        started_utc = $null; updated_utc = $null
    }
    $path = Join-Path (Join-Path $Root 'data') 'mng-deploy.json'
    try {
        $stream = Open-MngLogFile $path
        if (-not $stream) { return $release }
        try {
            if ($stream.Length -gt 16KB) { $release.record = 'invalid'; return $release }
            $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8)
            $body = $reader.ReadToEnd()
        } finally { $stream.Dispose() }
        $release.record = 'invalid'
        if (-not $body.TrimStart().StartsWith('{')) { return $release }
        $record = ConvertFrom-Json -InputObject $body -ErrorAction Stop
        if ($record.result -cnotin @('running', 'failed', 'verified') -or
            $record.stage -isnot [string] -or $record.stage -cnotmatch '^[a-z][a-z0-9_-]{0,39}$' -or
            $record.target_sha -isnot [string] -or $record.target_sha -cnotmatch '^[a-f0-9]{40,64}$') { return $release }
        $recordedStart = ConvertFrom-MngInstant $record.listener_started_utc
        $liveStart = ConvertFrom-MngInstant $Identity.ListenerStartedUtc
        $started = ConvertFrom-MngInstant $record.started_utc
        $updated = ConvertFrom-MngInstant $record.updated_utc
        $release.record = 'available'
        $release.stage = $record.stage
        $release.result = $record.result
        $release.target_sha = $record.target_sha
        if ($started) { $release.started_utc = $started.UtcDateTime.ToString('o') }
        if ($updated) { $release.updated_utc = $updated.UtcDateTime.ToString('o') }
        if ($record.last_verified_sha -is [string] -and $record.last_verified_sha -cmatch '^[a-f0-9]{40,64}$') {
            $release.last_verified_sha = $record.last_verified_sha
            if ($Probe.Ok -and $Identity.Owned -eq $true -and $null -ne $Identity.ListenerPid -and
                $record.listener_pid -eq $Identity.ListenerPid -and $recordedStart -and $liveStart -and $recordedStart -eq $liveStart) {
                $release.live_sha = $release.last_verified_sha
            }
        }
    } catch { if ($release.record -eq 'missing') { $release.record = 'unavailable' } }
    return $release
}

function Open-MngLogFile([string] $Path) {
    try { return [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete) }
    catch {
        $cause = $_.Exception.GetBaseException()
        if ($cause -is [IO.FileNotFoundException] -or $cause -is [IO.DirectoryNotFoundException]) { return $null }
        throw 'Log or local record is not readable.'
    }
}

function Read-MngLogSlice($Stream, [long] $Offset, [int] $Count, [bool] $DropFirst, [bool] $IncludePartial) {
    $buffer = [byte[]]::new($Count)
    $Stream.Position = $Offset
    $read = 0
    while ($read -lt $Count) {
        $n = $Stream.Read($buffer, $read, $Count - $read)
        if ($n -eq 0) { break }
        $read += $n
    }
    $first = 0
    if ($DropFirst) {
        $first = [Array]::IndexOf($buffer, [byte]10, 0, $read) + 1
        if ($first -eq 0) { return @{ Lines = @(); Offset = $Offset + $read; DropFirst = $true } }
    }
    $end = $read
    if (-not $IncludePartial -and $read -gt $first) {
        $end = [Array]::LastIndexOf($buffer, [byte]10, $read - 1, $read - $first) + 1
        if ($end -eq 0) {
            if ($first -eq 0 -and $read -eq $Count -and $Count -ge 64KB) {
                return @{ Lines = @(); Offset = $Offset + $read; DropFirst = $true }
            }
            $end = $first
        }
    }
    $lines = @()
    if ($end -gt $first) {
        $text = [Text.Encoding]::UTF8.GetString($buffer, $first, $end - $first)
        if ($text.EndsWith("`n")) { $text = $text.Substring(0, $text.Length - 1) }
        $lines = $text.Split([char]10)
    }
    return @{ Lines = $lines; Offset = $Offset + $end; DropFirst = $false }
}

function Get-MngLogWindow([string] $Path, [int] $Rotations, [int] $Budget, $Active, [bool] $IncludePartial) {
    $blocks = [System.Collections.Generic.List[object]]::new()
    $state = 'missing'; $truncated = $false; $offset = 0L; $dropFirst = $false
    if ($Path) {
        for ($i = 0; $i -le $Rotations -and $Budget -gt 0; $i++) {
            $file = if ($i -eq 0) { $Path } else { "$Path.$i" }
            $stream = $null
            try {
                $stream = if ($i -eq 0 -and $Active) { $Active } else { Open-MngLogFile $file }
                if (-not $stream) { continue }
                if ($state -eq 'missing') { $state = 'available' }
                $length = $stream.Length
                $start = [Math]::Max(0L, $length - $Budget)
                $count = [int]($length - $start)
                $skip = $false
                if ($start -gt 0) { $stream.Position = $start - 1; $skip = $stream.ReadByte() -ne 10 }
                $slice = Read-MngLogSlice $stream $start $count $skip $IncludePartial
                $blocks.Add($slice.Lines)
                $Budget -= $count
                if ($start -gt 0 -or ($Budget -le 0 -and $i -lt $Rotations)) { $truncated = $true }
                if ($i -eq 0) { $offset = $slice.Offset; $dropFirst = $slice.DropFirst }
            } catch { $state = 'unavailable' }
            finally { if ($stream -and ($i -ne 0 -or -not $Active)) { $stream.Dispose() } }
        }
    } else { $state = 'unavailable' }
    $blocks.Reverse()
    return @{ Blocks = $blocks; State = $state; Truncated = $truncated; Offset = $offset; DropFirst = $dropFirst }
}

function Get-MngLogSeverity([string] $Level) {
    switch ($Level) {
        'DEBUG' { return 10 }; 'INFO' { return 20 }; 'WARN' { return 30 }; 'WARNING' { return 30 }
        'ERROR' { return 40 }; 'CRITICAL' { return 50 }; default { return 0 }
    }
}

function ConvertFrom-MngLogLine([string] $Line) {
    if (-not $Line.StartsWith('{')) { return $null }
    try {
        $row = ConvertFrom-Json -InputObject $Line -ErrorAction Stop
        if ($row.level -isnot [string] -or $row.msg -isnot [string]) { return $null }
        $level = Get-MngLogSeverity $row.level
        $timestamp = ConvertFrom-MngInstant $row.ts
        if ($level -gt 0 -and $timestamp) { return @{ Severity = $level; Timestamp = $timestamp } }
    } catch { }
    return $null
}

function Get-MngRecentIssues([string] $AppLogDir) {
    $windowMinutes = 30
    $now = [datetimeoffset]::UtcNow
    $cutoff = $now.AddMinutes(-$windowMinutes)
    $path = if ($AppLogDir) { Join-Path $AppLogDir 'gssg.log' }
    $sample = Get-MngLogWindow $path 5 256KB $null $false
    $warnings = 0; $errors = 0; $latest = $null
    foreach ($block in $sample.Blocks) {
        foreach ($line in $block) {
            if ($line -notmatch '"level"\s*:\s*"(?:WARN(?:ING)?|ERROR|CRITICAL)"') { continue }
            $entry = ConvertFrom-MngLogLine $line.TrimEnd("`r").TrimStart([char]0xfeff)
            if (-not $entry -or $entry.Timestamp -lt $cutoff -or $entry.Timestamp -gt $now) { continue }
            if ($entry.Severity -ge 40) { $errors++ }
            elseif ($entry.Severity -eq 30) { $warnings++ }
            else { continue }
            if (-not $latest -or $entry.Timestamp -gt $latest) { $latest = $entry.Timestamp }
        }
    }
    [pscustomobject][ordered]@{
        state = $sample.State; window_minutes = $windowMinutes; truncated = $sample.Truncated
        warnings = $warnings; errors = $errors; latest_utc = if ($latest) { $latest.UtcDateTime.ToString('o') }
    }
}

# The nightly task fails silently, so its last copy is the evidence that it runs.
# The folder name carries the UTC time; opening a copy changes the folder's own time.
function Get-MngBackup([string] $DataDir) {
    $result = [pscustomobject][ordered]@{ state = 'missing'; name = $null; age_hours = $null }
    if (-not $DataDir) { $result.state = 'unknown'; return $result }
    $folder = Join-Path $DataDir 'backups/nightly'
    try {
        if (-not (Test-Path -LiteralPath $folder -PathType Container -ErrorAction Stop)) { return $result }
        $newest = Get-ChildItem -LiteralPath $folder -Directory -ErrorAction Stop |
            Where-Object { $_.Name -match '^gssg-backup-\d{8}-\d{6}-' } | Sort-Object Name | Select-Object -Last 1
        if (-not $newest) { return $result }
        $written = [datetime]::ParseExact($newest.Name.Substring(12, 15), 'yyyyMMdd-HHmmss',
            [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]'AssumeUniversal, AdjustToUniversal')
        $result.name = $newest.Name
        $age = ([datetime]::UtcNow - $written).TotalHours
        $result.age_hours = [math]::Round($age, 1)
        $result.state = if ($age -le 36) { 'current' } else { 'late' }
    } catch { $result.state = 'unknown' }
    return $result
}

function Get-MngHealthSnapshot($Config, $Probe) {
    [pscustomobject][ordered]@{
        ok = $Probe.Ok; kind = $Probe.Kind; detail = $Probe.Detail; http_status = $Probe.HttpStatus
        elapsed_ms = $Probe.ElapsedMs; version = $Probe.Version; uptime_seconds = $Probe.UptimeSeconds
        url = if ($Config.Url) { $Config.Url + '/api/v1/system/health' }
    }
}

function Write-MngJson($Value) { [Console]::Out.WriteLine((ConvertTo-Json -InputObject $Value -Depth 6 -Compress)) }

function Show-MngHealth {
    param([string] $Root, [string] $Service, [switch] $Json)
    $config = Get-MngConfig -Root $Root -Service $Service
    $probe = Get-MngProbe -Port $config.Port -TimeoutMilliseconds 1500
    if ($Json) { Write-MngJson ([ordered]@{ schema_version = 1; health = Get-MngHealthSnapshot $config $probe }) }
    elseif ($probe.Ok) { [Console]::Out.WriteLine(('UP   v{0}   uptime {1} s   HTTP {2} ms' -f $probe.Version, $probe.UptimeSeconds, $probe.ElapsedMs)) }
    else { [Console]::Out.WriteLine(('DOWN   {0} ({1} ms). Run: mng status' -f $probe.Detail, $probe.ElapsedMs)) }
    if ($probe.Ok) { return 0 }
    return 1
}

function Format-MngValue($Value) {
    if ($null -eq $Value -or ($Value -is [string] -and $Value.Length -eq 0)) { return 'unknown' }
    return $Value
}

function Format-MngDuration($Seconds) {
    if ($null -eq $Seconds) { return 'unknown' }
    $secondsLeft = [math]::Floor($Seconds)
    $days = [math]::Floor($secondsLeft / 86400)
    $hours = [math]::Floor(($secondsLeft % 86400) / 3600)
    $minutes = [math]::Floor(($secondsLeft % 3600) / 60)
    $secondsLeft = $secondsLeft % 60
    if ($days -gt 0) { return '{0:0}d {1:0}h {2:0}m {3:0}s' -f $days, $hours, $minutes, $secondsLeft }
    if ($hours -gt 0) { return '{0:0}h {1:0}m {2:0}s' -f $hours, $minutes, $secondsLeft }
    if ($minutes -gt 0) { return '{0:0}m {1:0}s' -f $minutes, $secondsLeft }
    return '{0:0}s' -f $secondsLeft
}

function Format-MngMemory($Bytes) {
    if ($null -eq $Bytes) { return 'unknown' }
    return '{0:N1} MiB' -f ($Bytes / 1MB)
}

function Get-MngHostSnapshot {
    $result = [pscustomobject][ordered]@{
        state = 'unsupported'; uptime_seconds = $null
        total_physical_bytes = $null; free_physical_bytes = $null; available_commit_bytes = $null
    }
    if (-not (Test-MngWindows)) { return $result }
    $result.state = 'unavailable'
    try {
        $os = Get-CimInstance -ClassName Win32_OperatingSystem -OperationTimeoutSec 1 -ErrorAction Stop
        if ($null -eq $os) { return $result }
        if ($null -ne $os.TotalVisibleMemorySize) { $result.total_physical_bytes = [long]$os.TotalVisibleMemorySize * 1KB }
        if ($null -ne $os.FreePhysicalMemory) { $result.free_physical_bytes = [long]$os.FreePhysicalMemory * 1KB }
        if ($null -ne $os.FreeVirtualMemory) { $result.available_commit_bytes = [long]$os.FreeVirtualMemory * 1KB }
        if ($null -ne $os.LastBootUpTime) {
            $uptime = ([datetime]::UtcNow - ([datetime]$os.LastBootUpTime).ToUniversalTime()).TotalSeconds
            if ($uptime -ge 0) { $result.uptime_seconds = [math]::Floor($uptime) }
        }
        $result.state = 'available'
    } catch { } # Optional telemetry must not hide service/HTTP evidence or expose raw errors.
    return $result
}

function Show-MngDoctor {
    param([string] $Root, [string] $Service, [switch] $Json)
    $config = Get-MngConfig -Root $Root -Service $Service
    $probe = Get-MngProbe -Port $config.Port -TimeoutMilliseconds 1500
    $identity = Get-MngServiceIdentity -Service $Service -Port $config.Port
    $release = Get-MngRelease $Root $identity $probe
    $issues = Get-MngRecentIssues $config.AppLogDir
    $checks = [System.Collections.Generic.List[object]]::new()

    $state = 'PASS'; $detail = 'Local port and log settings resolved.'; $next = $null
    if ($config.Problems.Count -gt 0) {
        $state = if ('invalid_port' -in $config.Problems) { 'FAIL' } else { 'WARN' }
        $detail = 'Configuration needs attention: ' + ($config.Problems -join ', ') + '.'
        $next = 'Check NSSM settings and .env using docs/mng.md; do not share secret values.'
    }
    $checks.Add([pscustomobject]@{ id = 'config'; state = $state; detail = $detail; next_command = $next })

    $state = 'PASS'; $detail = 'Windows service is running.'; $next = $null
    if ($identity.State -in @('unsupported', 'error', 'unknown')) {
        $state = 'UNKNOWN'; $detail = 'Windows service state could not be established.'
        $next = 'Inspect the Windows service and query permissions on the service host.'
    } elseif ($identity.State -ne 'running') {
        $state = 'FAIL'; $detail = 'Windows service state: ' + $identity.State + '.'
        $next = 'mng logs -Source events -Tail 20'
    }
    $checks.Add([pscustomobject]@{ id = 'service'; state = $state; detail = $detail; next_command = $next })

    $state = 'PASS'; $detail = 'The Windows service owns the loopback listener.'; $next = $null
    if ($identity.Owned -eq $false -or $identity.ListenerState -eq 'none') {
        $state = 'FAIL'; $detail = 'No service-owned listener on the configured port.'
        $next = 'mng status -Json'
    } elseif ($identity.Owned -ne $true) {
        $state = 'UNKNOWN'; $detail = 'Listener ownership could not be established.'
        $next = 'Inspect listener ownership and Windows query permissions; run: mng status -Json'
    }
    $checks.Add([pscustomobject]@{ id = 'listener'; state = $state; detail = $detail; next_command = $next })

    $state = 'PASS'; $next = $null
    if (-not $probe.Ok) {
        $state = 'FAIL'
        $next = if ($probe.Kind -eq 'config') { 'Correct GSSG_PORT in the service settings or .env.' } else { 'mng logs -Stderr -Tail 40' }
    }
    $checks.Add([pscustomobject]@{ id = 'health'; state = $state; detail = $probe.Detail; next_command = $next })

    $state = 'PASS'; $detail = 'Live release matches the checkout and verification record.'; $next = $null
    if ($release.result -eq 'failed') {
        $state = 'FAIL'; $detail = 'Last deployment failed at stage: ' + $release.stage + '.'
    } elseif ($release.result -eq 'running') {
        $state = 'WARN'; $detail = 'Deployment is in progress or was interrupted at stage: ' + $release.stage + '.'
    } elseif ($release.record -in @('invalid', 'unavailable')) {
        $state = 'UNKNOWN'; $detail = 'Release evidence could not be verified; receipt state: ' + $release.record + '.'
    } elseif (-not $release.live_sha) {
        $state = 'WARN'; $detail = 'Live release is unverified; receipt state: ' + $release.record + '.'
    } elseif (-not $release.checkout_sha) {
        $state = 'UNKNOWN'; $detail = 'Checkout revision could not be read.'
    } elseif ($release.checkout_sha -ne $release.live_sha) {
        $state = 'WARN'; $detail = 'Checkout differs from the verified live release.'
    }
    if ($state -ne 'PASS') { $next = 'mng status -Json' }
    $checks.Add([pscustomobject]@{ id = 'release'; state = $state; detail = $detail; next_command = $next })

    $state = 'PASS'; $next = $null
    $detail = 'Last {0}m app log sample: {1} warnings, {2} errors.' -f $issues.window_minutes, $issues.warnings, $issues.errors
    if ($issues.state -ne 'available') {
        $state = 'UNKNOWN'; $detail = 'Application log sample is ' + $issues.state + '.'
        $next = 'mng logs -Stderr -Tail 40'
    } elseif ($issues.errors -gt 0 -or $issues.warnings -gt 0) {
        $state = 'WARN'
        $next = if ($issues.errors -gt 0) { 'mng errors -Since 30m' } else { 'mng warnings -Since 30m' }
    }
    if ($issues.truncated) {
        if ($state -eq 'PASS') { $state = 'WARN'; $next = 'mng logs -Since 30m -Tail 100' }
        $detail += ' Capped sample; older entries may be omitted.'
    }
    $checks.Add([pscustomobject]@{ id = 'logs'; state = $state; detail = $detail; next_command = $next })

    $verdict = 'PASS'; $exitCode = 0
    if ('FAIL' -in $checks.state) { $verdict = 'FAIL'; $exitCode = 1 }
    elseif ('UNKNOWN' -in $checks.state) { $verdict = 'UNKNOWN'; $exitCode = 2 }
    elseif ('WARN' -in $checks.state) { $verdict = 'WARN'; $exitCode = 2 }
    if ($Json) {
        Write-MngJson ([ordered]@{ schema_version = 1; status = $verdict; exit_code = $exitCode
            service = $Service; health_url = $(if ($config.Url) { $config.Url + '/api/v1/system/health' })
            checks = $checks.ToArray() })
    } else {
        [Console]::Out.WriteLine(('GSSG Manager doctor - {0} (read-only)' -f $verdict))
        [Console]::Out.WriteLine(('  Target: {0}; {1}' -f $Service, (Format-MngValue $config.Url)))
        foreach ($check in $checks) {
            [Console]::Out.WriteLine(('  [{0}] {1}: {2}' -f $check.state, $check.id, $check.detail))
            if ($check.next_command) { [Console]::Out.WriteLine(('    Next: {0}' -f $check.next_command)) }
        }
    }
    return $exitCode
}

function Show-MngStatus {
    param([string] $Root, [string] $Service, [switch] $Json, [switch] $Metrics)
    $config = Get-MngConfig -Root $Root -Service $Service
    $probe = Get-MngProbe -Port $config.Port -TimeoutMilliseconds 1500
    $identity = Get-MngServiceIdentity -Service $Service -Port $config.Port
    $release = Get-MngRelease $Root $identity $probe
    $issues = Get-MngRecentIssues $config.AppLogDir
    $backup = Get-MngBackup $config.DataDir
    $next = 'mng health -Json'
    $status = 'READY'
    $serviceAction = $false
    $reasons = [System.Collections.Generic.List[string]]::new()
    if ($probe.Kind -eq 'config') {
        $status = 'UNKNOWN'; $next = 'Check GSSG_PORT in the service settings or .env; then run: mng health'
        $reasons.Add('invalid_port')
    } elseif (-not $probe.Ok) {
        $status = 'DOWN'; $next = 'mng logs -Stderr -Tail 40'; $reasons.Add('health_failed')
    } elseif ($identity.State -in @('missing', 'stopped') -or $identity.Owned -eq $false) {
        $status = 'DEGRADED'; $next = 'mng logs -Source events -Tail 20'; $reasons.Add('listener_not_service_owned')
        $serviceAction = $true
    } elseif ($identity.State -in @('unsupported', 'error', 'unknown') -or $null -eq $identity.Owned) {
        $status = 'UNKNOWN'; $next = 'Check the local Windows service and permissions from the service host'
        $reasons.Add('listener_ownership_unknown')
    } elseif ($identity.State -ne 'running') {
        $status = 'DEGRADED'; $next = 'mng logs -Source events -Tail 20'; $reasons.Add('service_not_running')
        $serviceAction = $true
    }
    if ($release.result -in @('failed', 'running')) {
        if ($status -eq 'READY') { $status = 'DEGRADED' }
        if ($probe.Ok -and -not $serviceAction) { $next = 'Check the deploy stage and run: mng errors -Since 30m' }
        $reasons.Add('deploy_' + $release.result)
    }
    if (-not $release.live_sha) {
        if ($status -eq 'READY') {
            $status = 'DEGRADED'
            $next = 'Review deploy verification in docs/mng.md; compare release fields with: mng status -Json'
        }
        $reasons.Add('live_release_unverified')
    } elseif ($release.live_sha -and $release.checkout_sha -and $release.live_sha -ne $release.checkout_sha) {
        if ($status -eq 'READY') { $status = 'DEGRADED'; $next = 'Compare checkout, deploy target, and last verified release: mng status -Json' }
        $reasons.Add('checkout_differs_from_live')
    }
    if ($issues.errors -gt 0 -or $issues.warnings -gt 0) {
        if ($status -eq 'READY') { $status = 'DEGRADED' }
        if ($probe.Ok -and -not $serviceAction -and $release.result -notin @('failed', 'running')) {
            $next = if ($issues.errors -gt 0) { 'mng errors -Since 30m' } else { 'mng warnings -Since 30m' }
        }
        $reasons.Add('recent_app_issues')
    }
    if ($issues.state -ne 'available') {
        if ($status -eq 'READY') { $status = 'DEGRADED'; $next = 'mng logs -Stderr -Tail 40' }
        $reasons.Add('app_log_' + $issues.state)
    }
    if ($backup.state -ne 'current') {
        if ($status -eq 'READY') { $status = 'DEGRADED'; $next = 'Check the GSSGManagerBackup task: see Backups in docs/mng.md' }
        $reasons.Add('backup_' + $backup.state)
    }
    if ($config.Problems.Count -gt 0) {
        if ($status -eq 'READY') { $status = 'DEGRADED' }
        if ($probe.Ok -and -not $serviceAction -and $release.result -notin @('failed', 'running')) {
            $next = 'Check local settings; then run: mng status -Json'
        }
        $reasons.Add('config_incomplete')
    }
    $health = Get-MngHealthSnapshot $config $probe
    # Explicit status adds telemetry; deployment/start/restart summaries stay unchanged.
    $hostSnapshot = if ($Metrics) { Get-MngHostSnapshot }
    if ($Json) {
        $snapshot = [ordered]@{
            schema_version = 1; status = $status; reasons = $reasons.ToArray(); next_command = $next
            service = [ordered]@{ name = $Service; state = $identity.State; pid = $identity.ServicePid
                exit_code = $identity.ExitCode; service_specific_exit_code = $identity.ServiceSpecificExitCode }
            health = $health
            listener = [ordered]@{ state = $identity.ListenerState; address = $identity.ListenerAddress; port = $config.Port
                pid = $identity.ListenerPid; started_utc = $identity.ListenerStartedUtc; owned = $identity.Owned
                working_set_bytes = $identity.WorkingSetBytes; private_bytes = $identity.PrivateBytes }
            release = $release; issues = $issues; backup = $backup; config_problems = @($config.Problems)
        }
        if ($Metrics) { $snapshot.host = $hostSnapshot }
        Write-MngJson $snapshot
        return
    }
    $notes = if ($reasons.Count) { ' (' + ($reasons -join ', ') + ')' } else { '' }
    $workingSet = if ($null -ne $identity.WorkingSetBytes) { '{0:N1} MiB' -f ($identity.WorkingSetBytes / 1MB) } else { 'unknown' }
    $issueNote = if ($issues.state -ne 'available') { $issues.state } else {
        'warning: {0}; error: {1} (last {2}m{3}; latest: {4})' -f $issues.warnings, $issues.errors, $issues.window_minutes,
            $(if ($issues.truncated) { ', capped sample' } else { '' }), (Format-MngValue $issues.latest_utc)
    }
    [Console]::Out.WriteLine("GSSG Manager - $status$notes")
    [Console]::Out.WriteLine(('  Service       : {0} ({1}; PID {2}; SCM exit {3}; service exit {4})' -f $Service, $identity.State,
        (Format-MngValue $identity.ServicePid), (Format-MngValue $identity.ExitCode), (Format-MngValue $identity.ServiceSpecificExitCode)))
    [Console]::Out.WriteLine(('  HTTP          : {0} ({1} ms) {2}' -f $health.detail, $health.elapsed_ms, (Format-MngValue $health.url)))
    if ($Metrics) {
        [Console]::Out.WriteLine(('  App version   : {0}' -f (Format-MngValue $health.version)))
        [Console]::Out.WriteLine(('  App uptime    : {0}' -f (Format-MngDuration $health.uptime_seconds)))
        [Console]::Out.WriteLine(('  Listener RAM  : {0} working set; {1} private bytes' -f $workingSet, (Format-MngMemory $identity.PrivateBytes)))
        [Console]::Out.WriteLine(('  Host uptime   : {0}' -f (Format-MngDuration $hostSnapshot.uptime_seconds)))
        [Console]::Out.WriteLine(('  Host RAM      : {0} free / {1} total; commit available {2}' -f
            (Format-MngMemory $hostSnapshot.free_physical_bytes), (Format-MngMemory $hostSnapshot.total_physical_bytes),
            (Format-MngMemory $hostSnapshot.available_commit_bytes)))
        [Console]::Out.WriteLine(('  Listener      : {0}; {1}:{2}; PID {3}; service-owned {4}' -f $identity.ListenerState,
            (Format-MngValue $identity.ListenerAddress), (Format-MngValue $config.Port), (Format-MngValue $identity.ListenerPid),
            (Format-MngValue $identity.Owned)))
    } else {
        [Console]::Out.WriteLine(('  App           : version {0}; uptime {1} s' -f (Format-MngValue $health.version), (Format-MngValue $health.uptime_seconds)))
        [Console]::Out.WriteLine(('  Listener      : {0}; {1}:{2}; PID {3}; service-owned {4}; RAM {5}' -f $identity.ListenerState,
            (Format-MngValue $identity.ListenerAddress), (Format-MngValue $config.Port), (Format-MngValue $identity.ListenerPid),
            (Format-MngValue $identity.Owned), $workingSet))
    }
    [Console]::Out.WriteLine(('  Checkout      : {0}' -f (Format-MngValue $release.checkout_sha)))
    [Console]::Out.WriteLine(('  Live release  : {0}' -f (Format-MngValue $release.live_sha)))
    [Console]::Out.WriteLine(('  Last verified : {0}' -f (Format-MngValue $release.last_verified_sha)))
    if ($release.record -eq 'available') {
        [Console]::Out.WriteLine(('  Deploy        : {0} / {1}; target {2}; updated {3}' -f $release.result, $release.stage,
            $release.target_sha, (Format-MngValue $release.updated_utc)))
    } else { [Console]::Out.WriteLine(('  Deploy        : record {0}' -f $release.record)) }
    [Console]::Out.WriteLine("  App issues    : $issueNote")
    $backupNote = if ($null -ne $backup.age_hours) { '{0}; database copied {1:N1} h ago' -f $backup.state, $backup.age_hours } else { $backup.state }
    [Console]::Out.WriteLine("  Backup        : $backupNote")
    [Console]::Out.WriteLine("  Next          : $next")
}

function Get-MngSince([string] $Since) {
    if (-not $Since) { return $null }
    if ($Since -match '^([0-9]{1,7})([smhd])$') {
        $amount = [double]$Matches[1]
        switch ($Matches[2]) { 's' { $factor = 1 }; 'm' { $factor = 60 }; 'h' { $factor = 3600 }; 'd' { $factor = 86400 } }
        try { return [datetimeoffset]::UtcNow.AddSeconds(-$amount * $factor) } catch { }
    }
    $cutoff = ConvertFrom-MngInstant $Since
    if ($cutoff) { return $cutoff }
    throw 'Use -Since with a duration like 30m, 2h or an ISO timestamp with a UTC offset.'
}

function Select-MngLogLine([string] $Line, [bool] $Structured, [int] $Severity, $Cutoff) {
    $line = $Line.TrimEnd("`r").TrimStart([char]0xfeff)
    if (-not $Structured) { return $line }
    $entry = ConvertFrom-MngLogLine $line
    if ($entry -and $entry.Severity -ge $Severity -and (-not $Cutoff -or $entry.Timestamp -ge $Cutoff)) { return $line }
}

function Show-MngEvents([string] $Service, [int] $Severity, $Cutoff, [int] $Tail) {
    if (-not (Test-MngWindows)) { throw 'Windows service events are unavailable here. Use: mng logs -Stderr' }
    if ($Tail -eq 0) { return }
    $unavailable = 0
    if (-not $Cutoff) { $Cutoff = [datetimeoffset]::Now.AddDays(-1) }
    $pattern = '(?<![\w.-])' + [regex]::Escape($Service) + '(?![\w.-])'
    $results = foreach ($source in @(@{ LogName = 'System'; ProviderName = 'Service Control Manager' },
            @{ LogName = 'Application'; ProviderName = 'nssm' })) {
        $source.StartTime = $Cutoff.LocalDateTime
        if ($Severity -ge 40) { $source.Level = if ($Severity -ge 50) { 1 } else { @(1, 2) } }
        elseif ($Severity -ge 30) { $source.Level = @(1, 2, 3) }
        elseif ($Severity -ge 20) { $source.Level = @(1, 2, 3, 4) }
        try {
            Get-WinEvent -FilterHashtable $source -MaxEvents 250 -ErrorAction Stop | Where-Object {
                $_.Message -match $pattern -or @($_.Properties | Where-Object { $_.Value -eq $Service }).Count -gt 0
            }
        } catch {
            if ($_.FullyQualifiedErrorId -notmatch '^NoMatching(?:Events|Providers)Found') { $unavailable++ }
        }
    }
    if ($unavailable -eq 2) { throw 'Cannot read Windows service events. Check Event Log access, or run: mng logs -Stderr' }
    if ($unavailable) { Write-Warning 'Some Windows service events were unavailable.' }
    $results | Sort-Object TimeCreated | Select-Object -Last $Tail | ForEach-Object {
        '{0:o} {1} {2}/{3}: {4}' -f $_.TimeCreated, $_.LevelDisplayName, $_.ProviderName, $_.Id, ($_.Message -replace '\s+', ' ')
    }
}

function Send-MngNewLogLines($Stream, [hashtable] $Cursor, [bool] $Structured, [int] $Severity, $Cutoff) {
    if (-not $Stream) { return }
    $length = $Stream.Length
    if ($length -lt $Cursor.Offset) { $Cursor.Offset = 0L; $Cursor.DropFirst = $false }
    # Each poll handles at most 256 KiB and never buffers an unbounded line.
    $end = [Math]::Min($length, $Cursor.Offset + 256KB)
    while ($Cursor.Offset -lt $end) {
        $count = [int][Math]::Min(64KB, $end - $Cursor.Offset)
        $slice = Read-MngLogSlice $Stream $Cursor.Offset $count $Cursor.DropFirst $false
        foreach ($line in $slice.Lines) { Select-MngLogLine $line $Structured $Severity $Cutoff }
        if ($Cursor.Offset -eq $slice.Offset) { break }
        $Cursor.Offset = $slice.Offset; $Cursor.DropFirst = $slice.DropFirst
    }
}

function Show-MngLogs {
    param([string] $Root, [string] $Service,
        [ValidateSet('app', 'stdout', 'stderr', 'events', 'portal')] [string] $Source = 'app',
        [ValidateSet('', 'DEBUG', 'INFO', 'WARN', 'WARNING', 'ERROR', 'CRITICAL')] [string] $Level,
        [string] $Since, [ValidateRange(0, 5000)] [int] $Tail = 40, [switch] $Follow)
    $severity = if ($Level) { Get-MngLogSeverity $Level } else { 10 }
    $cutoff = Get-MngSince $Since
    if ($Source -eq 'events') {
        if ($Follow) { throw '-Follow is available for app, stdout, and stderr. For recent events, run: mng logs -Source events' }
        Show-MngEvents $Service $severity $cutoff $Tail
        return
    }
    $structured = $Source -eq 'app'
    if (-not $structured -and ($Level -or $Since)) { throw 'Raw stdout, stderr and portal logs do not support -Level or -Since. Use: mng logs -Source app' }
    $config = Get-MngConfig -Root $Root -Service $Service
    $path = switch ($Source) {
        'app' { if ($config.AppLogDir) { Join-Path $config.AppLogDir 'gssg.log' } }
        'stdout' { $config.StdoutLog }
        'stderr' { $config.StderrLog }
        'portal' { if ($config.ServiceLogDir) { Join-Path $config.ServiceLogDir 'portal-stderr.log' } }
    }
    $hint = if ($structured) { 'Check GSSG_DATA_DIR and app startup; run: mng logs -Stderr' }
        else { 'Check NSSM log redirection and permissions; run: mng logs -Source events' }
    if (-not $path) { throw "The $Source log path is unavailable. $hint" }
    if ($Tail -eq 0 -and -not $Follow) { return }
    $rotations = if ($structured) { 5 } else { 0 }
    $active = $null; $watcher = $null; $watchId = [guid]::NewGuid().ToString()
    $subscriptions = @()
    try {
        if ($Follow) {
            $directory = [IO.Path]::GetDirectoryName($path)
            try {
                $watcher = [IO.FileSystemWatcher]::new($directory, [IO.Path]::GetFileName($path))
                $watcher.NotifyFilter = [IO.NotifyFilters]::FileName
                foreach ($event in @('Renamed', 'Deleted')) {
                    $id = "$watchId-$event"
                    $null = Register-ObjectEvent -InputObject $watcher -EventName $event -SourceIdentifier $id -ErrorAction Stop
                    $subscriptions += $id
                }
                $watcher.EnableRaisingEvents = $true
                $active = Open-MngLogFile $path
            } catch { throw "Cannot follow the $Source log. $hint" }
        }
        $window = Get-MngLogWindow $path $rotations 512KB $active (-not $structured -and -not $Follow)
        if ($window.State -ne 'available') { throw "The $Source log is $($window.State). $hint" }
        if ($Tail -gt 0) {
            $lines = [System.Collections.Generic.List[string]]::new()
            for ($i = $window.Blocks.Count - 1; $i -ge 0 -and $lines.Count -lt $Tail; $i--) {
                $block = $window.Blocks[$i]
                for ($j = $block.Count - 1; $j -ge 0 -and $lines.Count -lt $Tail; $j--) {
                    $match = Select-MngLogLine $block[$j] $structured $severity $cutoff
                    if ($null -ne $match) { $lines.Add($match) }
                }
            }
            $lines.Reverse()
            $lines.ToArray()
            if ($window.Truncated -and $lines.Count -lt $Tail) {
                Write-Warning 'Log history was capped at 512 KiB; older matching entries may exist.'
            }
        }
        if (-not $Follow) { return }
        $cursor = @{ Offset = $window.Offset; DropFirst = $window.DropFirst }
        while ($true) {
            Start-Sleep -Milliseconds 500
            $replaced = $false
            foreach ($id in $subscriptions) {
                foreach ($event in @(Get-Event -SourceIdentifier $id -ErrorAction SilentlyContinue)) {
                    Remove-Event -EventIdentifier $event.EventIdentifier -ErrorAction SilentlyContinue
                    $replaced = $true
                }
            }
            if ($replaced) {
                # Read the trailing batch before moving to the new active file.
                # Share-delete lets NSSM/Python rotate while this handle is open.
                if ($active) {
                    $backlog = $active.Length - $cursor.Offset
                    Send-MngNewLogLines $active $cursor $structured $severity $cutoff
                    if ($backlog -gt 256KB) {
                        Write-Warning 'Rotation exceeded the follow read budget; some lines were skipped. Run a separate log tail if needed.'
                    }
                    $active.Dispose(); $active = $null
                }
                $cursor.Offset = 0L; $cursor.DropFirst = $false
            }
            if (-not $active) { $active = Open-MngLogFile $path }
            Send-MngNewLogLines $active $cursor $structured $severity $cutoff
        }
    } finally {
        if ($active) { $active.Dispose() }
        if ($watcher) { $watcher.Dispose() }
        foreach ($id in $subscriptions) {
            Unregister-Event -SourceIdentifier $id -ErrorAction SilentlyContinue
            Remove-Event -SourceIdentifier $id -ErrorAction SilentlyContinue
        }
    }
}
