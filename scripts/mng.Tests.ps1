$scriptPath = Join-Path $PSScriptRoot 'mng.ps1'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(
    $scriptPath,
    [ref]$tokens,
    [ref]$errors
)
if ($errors.Count -gt 0) {
    throw "Unable to parse mng.ps1: $($errors -join '; ')"
}

# Load implementation functions without executing the CLI or touching NSSM.
$definitions = $ast.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ne 'Assert-Admin'
}, $true) | ForEach-Object { $_.Extent.Text }
$GitHubRepo = 'janooh37-hue/sentinel'
$onWindows = $env:OS -eq 'Windows_NT'
$mainRules = Join-Path (Split-Path -Parent $PSScriptRoot) '.github/rulesets/main.json'

function Invoke-TestGit {
    param(
        [string] $WorkingDirectory,
        [object] $Arguments
    )
    [string[]] $gitArguments = $Arguments
    Push-Location $WorkingDirectory
    try {
        $null = & git @gitArguments 2>&1
        $exitCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($exitCode -ne 0) {
        throw "git test fixture command failed (exit $exitCode): git $($gitArguments -join ' ')"
    }
}

function Assert-Admin([string] $verb) {}
function Test-MngWindows { return $true } # Exercise Windows control gates without touching SCM.
function Get-MngConfig([string] $Root, [string] $Service) {
    if ($script:invalidConfig) { return [pscustomobject]@{ Port = 8765; PortConfigured = $false; DataDir = $null } }
    return [pscustomobject]@{ Port = 8765; PortConfigured = $true; DataDir = (Join-Path $Root 'data'); Problems = @() }
}
function Get-MngServiceIdentity([string] $Service, [int] $Port) { throw 'Unmocked service identity' }
function Get-MngProbe([int] $Port, [int] $TimeoutMilliseconds) { throw 'Unmocked readiness probe' }
function Show-MngStatus([string] $Root, [string] $Service) {}
if (-not $onWindows) { function Set-Service([string] $Name, [string] $StartupType) { throw 'Unmocked start type' } }
function Set-TestReleasePaths([string] $Checkout) {
    $script:Root = $Checkout
    $script:Service = 'GSSGManager-fixture'
    $script:ReleaseDir = Join-Path $Checkout 'data'
    $script:ReceiptPath = Join-Path $script:ReleaseDir 'mng-deploy.json'
    $script:BundlePath = Join-Path $script:ReleaseDir 'mng-frontend.json'
    $script:FrontendDir = Join-Path $Checkout 'frontend'
    $script:DistDir = Join-Path $script:FrontendDir 'dist'
    $script:StaticDir = Join-Path $Checkout 'backend/app/static'
    $script:VenvDir = Join-Path $Checkout 'venv'
    $script:Python = Join-Path $script:VenvDir 'Scripts/python.exe'
    $script:StageRoot = Join-Path $Checkout '.worktrees/mng'
    $script:StageCheckout = Join-Path $script:StageRoot 'next'
}
function New-TestRegistration {
    $serve = Join-Path $script:Root 'backend/serve.py'
    foreach ($file in $serve, $script:Python) {
        New-Item -ItemType Directory -Path (Split-Path -Parent $file) -Force | Out-Null
        Set-Content -LiteralPath $file -Value 'fixture only'
    }
    return [pscustomobject]@{
        Application = $script:Python; AppDirectory = $script:Root; AppParameters = "`"$serve`""
    }
}
. ([scriptblock]::Create(($definitions -join "`n")))

$savedUsername = [Environment]::GetEnvironmentVariable('MNG_GIT_USERNAME', 'Process')
$savedAskPass = [Environment]::GetEnvironmentVariable('GIT_ASKPASS', 'Process')
$savedTerminalPrompt = [Environment]::GetEnvironmentVariable('GIT_TERMINAL_PROMPT', 'Process')
$savedToken = [Environment]::GetEnvironmentVariable('MNG_GIT_TOKEN', 'Process')

Describe 'mng update repository authentication' {
    BeforeEach {
        $script:Root = $TestDrive
        $Root = $TestDrive
        Remove-Item Env:MNG_GIT_USERNAME -ErrorAction SilentlyContinue
        Remove-Item Env:MNG_GIT_TOKEN -ErrorAction SilentlyContinue
    }

    AfterEach {
        if ($null -eq $savedUsername) {
            Remove-Item Env:MNG_GIT_USERNAME -ErrorAction SilentlyContinue
        } else {
            $env:MNG_GIT_USERNAME = $savedUsername
        }
        if ($null -eq $savedToken) {
            Remove-Item Env:MNG_GIT_TOKEN -ErrorAction SilentlyContinue
        } else {
            $env:MNG_GIT_TOKEN = $savedToken
        }
    }

    It 'does not require PAT credentials for SSH remotes' {
        $authentication = Get-UpdateGitAuthentication 'git@github.com:janooh37-hue/sentinel.git'

        $authentication | Should BeNullOrEmpty
    }

    It 'fails closed before supplying credentials to an unrelated HTTPS origin' {
        $token = 'sentinel-test-token-' + [Guid]::NewGuid().ToString('N')
        $env:MNG_GIT_USERNAME = 'sentinel-test-user'
        $env:MNG_GIT_TOKEN = $token
        $thrown = $false
        try {
            Get-UpdateGitAuthentication 'https://attacker.example.invalid/other/repository.git'
        } catch {
            $thrown = $true
            $message = $_.Exception.Message
        }

        $thrown | Should Be $true
        $message | Should Match 'unexpected HTTPS origin'
        $message | Should Not Match ([regex]::Escape($token))
    }

    It 'does not print credentials from a rejected HTTPS remote URL' {
        $remote = 'https://sentinel-user:sentinel-secret@github.com/janooh37-hue/sentinel.git'
        $thrown = $false
        try {
            Get-UpdateGitAuthentication $remote
        } catch {
            $thrown = $true
            $message = $_.Exception.Message
        }

        $thrown | Should Be $true
        $message | Should Match 'unexpected HTTPS origin'
        $message | Should Not Match ([regex]::Escape($remote))
        $message | Should Not Match 'sentinel-secret'
    }

    It 'fails closed when Git rewrites the canonical origin to an unrelated destination' {
        $repoRoot = Join-Path $TestDrive 'rewritten-origin'
        New-Item -ItemType Directory -Path $repoRoot | Out-Null
        Invoke-TestGit $repoRoot @('init', '-q')
        Invoke-TestGit $repoRoot @(
            'config',
            'url.https://attacker.example.invalid/.insteadOf',
            'https://github.com/janooh37-hue/'
        )
        $token = 'sentinel-rewrite-token-' + [Guid]::NewGuid().ToString('N')
        $script:Root = $repoRoot
        $env:MNG_GIT_USERNAME = 'sentinel-test-user'
        $Root = $repoRoot
        try {
            Get-UpdateGitAuthentication 'https://github.com/janooh37-hue/sentinel.git'
        } catch {
            $thrown = $true
            $message = $_.Exception.Message
        }

        $thrown | Should Be $true
        $message | Should Match 'unexpected HTTPS origin'
        $message | Should Not Match ([regex]::Escape($token))
        $message | Should Not Match 'attacker\.example'
    }

    It 'reports both missing HTTPS credential settings without exposing a value' {
        $envFile = Join-Path $TestDrive '.env'
        Set-Content -LiteralPath $envFile -Value 'GSSG_PORT=8765' -Encoding UTF8
        $thrown = $false
        try {
            Get-UpdateGitAuthentication 'https://github.com/janooh37-hue/sentinel.git'
        } catch {
            $thrown = $true
            $message = $_.Exception.Message
        }

        $thrown | Should Be $true
        $message | Should Match 'MNG_GIT_USERNAME.*MNG_GIT_TOKEN'
    }

    It 'loads configured credentials from the ignored env file' {
        $envFile = Join-Path $TestDrive '.env'
        $username = 'sentinel-test-user'
        $token = [Guid]::NewGuid().ToString('N')
        Set-Content -LiteralPath $envFile -Value @(
            'MNG_GIT_USERNAME="sentinel-test-user" # account',
            "MNG_GIT_TOKEN='$token'"
        ) -Encoding UTF8

        $authentication = Get-UpdateGitAuthentication 'https://github.com/janooh37-hue/sentinel'

        $authentication.Username | Should Be $username
        $authentication.Token | Should Be $token
    }

    It 'uses a temporary askpass helper and restores the process environment' -Skip:(-not $onWindows) {
        $token = [Guid]::NewGuid().ToString('N')
        $authentication = [pscustomobject]@{
            Username = 'sentinel-test-user'
            Token = $token
        }
        $fakeGitDir = Join-Path $TestDrive 'bin'
        New-Item -ItemType Directory -Path $fakeGitDir | Out-Null
        Set-Content -LiteralPath (Join-Path $fakeGitDir 'git.cmd') -Encoding ASCII -Value @(
            '@echo off',
            'powershell.exe -NoProfile -Command "$p=$env:GIT_ASKPASS; $u=& $p ''Username for https://github.com:''; $t=& $p ''Password for https://github.com:''; if (($u -ne $env:MNG_UPDATE_GIT_USERNAME) -or ($t -ne $env:MNG_UPDATE_GIT_TOKEN)) { exit 1 }; exit 0"',
            'exit /b %ERRORLEVEL%'
        )
        $oldPath = $env:PATH
        try {
            $env:PATH = "$fakeGitDir;$oldPath"
            $result = @(Invoke-AuthenticatedGitFetch $authentication)
        } finally {
            $env:PATH = $oldPath
        }

        $result | Should Be 0
        [Environment]::GetEnvironmentVariable('GIT_ASKPASS', 'Process') | Should Be $savedAskPass
        [Environment]::GetEnvironmentVariable('GIT_TERMINAL_PROMPT', 'Process') | Should Be $savedTerminalPrompt
    }

    It 'pulls a private Sentinel update with a real git client without leaking the token' -Skip:(-not $onWindows) {
        $repoRoot = Join-Path $TestDrive 'checkout'
        $seedRoot = Join-Path $TestDrive 'seed'
        $bareRoot = Join-Path $TestDrive 'sentinel.git'
        $serverScript = Join-Path $TestDrive 'auth-git-server.py'
        $serverOutput = Join-Path $TestDrive 'auth-git-server.out'
        $serverError = Join-Path $TestDrive 'auth-git-server.err'
        $username = 'sentinel-test-user'
        $token = 'sentinel-test-token-' + [Guid]::NewGuid().ToString('N')
        $expectedRemote = 'https://github.com/janooh37-hue/sentinel.git'
        $server = $null

        $pythonSource = @'
import base64
import os
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit


class GitHandler(BaseHTTPRequestHandler):
    def _handle(self):
        expected = "Basic " + base64.b64encode(
            (os.environ["MNG_TEST_SERVER_USERNAME"] + ":" +
             os.environ["MNG_TEST_SERVER_TOKEN"]).encode("utf-8")
        ).decode("ascii")
        if self.headers.get("Authorization") != expected:
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="sentinel-test"')
            self.end_headers()
            return

        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length)
        split = urlsplit(self.path)
        cgi_env = os.environ.copy()
        cgi_env.update({
            "GATEWAY_INTERFACE": "CGI/1.1",
            "REQUEST_METHOD": self.command,
            "PATH_INFO": split.path,
            "QUERY_STRING": split.query,
            "REMOTE_ADDR": self.client_address[0],
            "REMOTE_USER": os.environ["MNG_TEST_SERVER_USERNAME"],
            "SERVER_PROTOCOL": self.request_version,
            "SERVER_NAME": self.server.server_address[0],
            "SERVER_PORT": str(self.server.server_address[1]),
            "GIT_PROJECT_ROOT": os.environ["MNG_TEST_SERVER_ROOT"],
            "GIT_HTTP_EXPORT_ALL": "1",
            "CONTENT_LENGTH": str(len(body)),
            "CONTENT_TYPE": self.headers.get("Content-Type", ""),
        })
        for key, value in self.headers.items():
            cgi_env["HTTP_" + key.upper().replace("-", "_")] = value

        result = subprocess.run(
            ["git", "http-backend"],
            input=body,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=cgi_env,
            check=False,
        )
        separator = b"\r\n\r\n"
        split_at = result.stdout.find(separator)
        separator_length = len(separator)
        if split_at < 0:
            separator = b"\n\n"
            split_at = result.stdout.find(separator)
            separator_length = len(separator)
        if split_at < 0:
            self.send_error(500, "git http-backend returned no headers")
            return

        header_bytes = result.stdout[:split_at]
        payload = result.stdout[split_at + separator_length:]
        status = 200
        headers = []
        for line in header_bytes.splitlines():
            key, value = line.decode("latin-1").split(":", 1)
            if key.lower() == "status":
                status = int(value.strip().split(" ", 1)[0])
            elif key.lower() not in ("connection", "transfer-encoding"):
                headers.append((key, value.strip()))
        self.send_response(status)
        for key, value in headers:
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(payload)

    do_GET = _handle
    do_POST = _handle

    def log_message(self, format, *args):
        pass


server = HTTPServer(("127.0.0.1", int(sys.argv[1])), GitHandler)
print("READY", flush=True)
server.serve_forever()
'@

        try {
            New-Item -ItemType Directory -Path $seedRoot | Out-Null
            Invoke-TestGit $TestDrive @('init', '--bare', '-q', $bareRoot)
            Invoke-TestGit $seedRoot @('init', '-q')
            Invoke-TestGit $seedRoot @('config', 'user.email', 'sentinel-test@example.invalid')
            Invoke-TestGit $seedRoot @('config', 'user.name', 'Sentinel Test')
            Set-Content -LiteralPath (Join-Path $seedRoot 'README.txt') -Value 'initial' -Encoding UTF8
            Invoke-TestGit $seedRoot @('add', 'README.txt')
            Invoke-TestGit $seedRoot @('commit', '-qm', 'initial fixture commit')
            Invoke-TestGit $seedRoot @('branch', '-M', 'main')
            Invoke-TestGit $seedRoot @('remote', 'add', 'origin', $bareRoot)
            Invoke-TestGit $seedRoot @('push', '-q', 'origin', 'main')
            Invoke-TestGit $TestDrive @('clone', '-q', '--branch', 'main', $bareRoot, $repoRoot)

            $portProbe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
            $portProbe.Start()
            $port = $portProbe.LocalEndpoint.Port
            $portProbe.Stop()
            Set-Content -LiteralPath $serverScript -Value $pythonSource -Encoding UTF8
            $env:MNG_TEST_SERVER_ROOT = $TestDrive
            $env:MNG_TEST_SERVER_USERNAME = $username
            $env:MNG_TEST_SERVER_TOKEN = $token
            $fixturePythonExe = (Get-Command python.exe -ErrorAction Stop).Source
            $server = Start-Process -FilePath $fixturePythonExe -ArgumentList @($serverScript, $port) `
                -WorkingDirectory $TestDrive -RedirectStandardOutput $serverOutput `
                -RedirectStandardError $serverError -PassThru
            $ready = $false
            for ($attempt = 0; $attempt -lt 100; $attempt++) {
                if ($server.HasExited) { throw "authenticated Git fixture server exited: $serverError" }
                if ((Test-Path $serverOutput) -and ((Get-Content -LiteralPath $serverOutput -Raw) -match 'READY')) {
                    $ready = $true
                    break
                }
                Start-Sleep -Milliseconds 50
            }
            $ready | Should Be $true

            $Root = $repoRoot
            Set-TestReleasePaths $repoRoot
            $envFile = Join-Path $repoRoot '.env'
            Set-Content -LiteralPath $envFile -Encoding UTF8 -Value @(
                "MNG_GIT_USERNAME=$username"
                "MNG_GIT_TOKEN=$token"
            )
            $script:expectedRemoteForTest = $expectedRemote
            Mock Resolve-GitRemoteUrl {
                # Keep authentication pointed at the canonical origin while
                # Git's local url.*.insteadOf rule routes the pull to the fixture.
                param([string] $remoteUrl)
                return $script:expectedRemoteForTest
            }

            $staleHelper = Join-Path $TestDrive 'stale-credential-helper.cmd'
            $staleHelperMarker = Join-Path $TestDrive 'stale-credential-helper.used'
            Set-Content -LiteralPath $staleHelper -Encoding ASCII -Value @(
                '@echo off',
                "echo used > `"$staleHelperMarker`"",
                'echo username=stale-user',
                'echo password=stale-token'
            )
            Invoke-TestGit $repoRoot @('config', 'credential.helper', $staleHelper)
            Invoke-TestGit $repoRoot @('config', ('url.http://127.0.0.1:{0}/.insteadOf' -f $port), 'https://github.com/janooh37-hue/')
            Invoke-TestGit $repoRoot @('remote', 'set-url', 'origin', $expectedRemote)
            Set-Content -LiteralPath (Join-Path $seedRoot 'README.txt') -Value 'pulled update' -Encoding UTF8
            Invoke-TestGit $seedRoot @('add', 'README.txt')
            Invoke-TestGit $seedRoot @('commit', '-qm', 'authenticated fixture update')
            Invoke-TestGit $seedRoot @('push', '-q', 'origin', 'main')
            Mock Assert-CommitGreen {}
            $script:registration = New-TestRegistration
            Mock Get-MngNssmRegistration { $script:registration }
            Mock Get-MngServiceIdentity { [pscustomobject]@{ State = 'stopped'; ListenerState = 'none' } }
            Mock Set-MngServiceRunning {}
            Mock Set-MngAutoStart {}
            Mock Invoke-MngPreparation {}
            Mock Invoke-MngSwitch { Invoke-TestGit $script:Root @('merge', '--ff-only', $Receipt.target_sha) }
            Mock Invoke-MngActivation {}

            $pullOutput = & {
                Push-Location $repoRoot
                try {
                    Invoke-Update
                } finally {
                    Pop-Location
                }
            } 6>&1 2>&1 | Out-String
            Remove-Item -LiteralPath $envFile -Force
            (Test-Path -LiteralPath $envFile) | Should Be $false
            $pullOutput | Should Not Match ([regex]::Escape($token))
            (Get-Content -LiteralPath (Join-Path $repoRoot 'README.txt') -Raw) | Should Match 'pulled update'
            (Test-Path -LiteralPath $staleHelperMarker) | Should Be $false

            $fakeGitDir = Join-Path $TestDrive 'plain-pull-git'
            $helperMarker = Join-Path $TestDrive 'plain-pull-git.args'
            New-Item -ItemType Directory -Path $fakeGitDir | Out-Null
            Set-Content -LiteralPath (Join-Path $fakeGitDir 'git.cmd') -Encoding ASCII -Value @(
                '@echo off',
                "echo %* > `"$helperMarker`"",
                'exit /b 0'
            )
            $oldPath = $env:PATH
            try {
                $env:PATH = "$fakeGitDir;$oldPath"
                $helperResult = & {
                    Push-Location $repoRoot
                    try {
                        Invoke-AuthenticatedGitFetch $null
                    } finally {
                        Pop-Location
                    }
                } 6>&1 2>&1 | Out-String
            } finally {
                $env:PATH = $oldPath
            }
            $helperResult | Should Match '0'
            (Get-Content -LiteralPath $helperMarker -Raw) | Should Match 'fetch'
            (Get-Content -LiteralPath $helperMarker -Raw) | Should Not Match 'credential\.helper='
            (Get-Content -LiteralPath (Join-Path $repoRoot 'README.txt') -Raw) | Should Match 'pulled update'

            $repositoryText = @(
                Get-ChildItem -LiteralPath $repoRoot -File -Recurse -Force |
                    ForEach-Object {
                        try { Get-Content -LiteralPath $_.FullName -Raw -ErrorAction Stop } catch {}
                    }
            ) -join "`n"
            $repositoryText | Should Not Match ([regex]::Escape($token))
            if (-not $server.HasExited) {
                Stop-Process -Id $server.Id -Force
                $server.WaitForExit()
            }
            $server = $null
            $serverLogs = (Get-Content -LiteralPath $serverOutput -Raw -ErrorAction SilentlyContinue) +
                (Get-Content -LiteralPath $serverError -Raw -ErrorAction SilentlyContinue)
            $serverLogs | Should Not Match ([regex]::Escape($token))
        } finally {
            if ($server -and -not $server.HasExited) {
                Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
                $server.WaitForExit()
            }
            Remove-Item Env:MNG_TEST_SERVER_ROOT -ErrorAction SilentlyContinue
            Remove-Item Env:MNG_TEST_SERVER_USERNAME -ErrorAction SilentlyContinue
            Remove-Item Env:MNG_TEST_SERVER_TOKEN -ErrorAction SilentlyContinue
        }
    }
}

Describe 'mng canonical release and recovery' {
    BeforeEach {
        $fixtureRoot = Join-Path $TestDrive ('gate-' + [Guid]::NewGuid().ToString('N'))
        $bareRoot = Join-Path $fixtureRoot 'origin.git'
        $seedRoot = Join-Path $fixtureRoot 'seed'
        $repoRoot = Join-Path $fixtureRoot 'checkout'
        New-Item -ItemType Directory -Path $seedRoot -Force | Out-Null
        Invoke-TestGit $fixtureRoot @('init', '--bare', '-q', $bareRoot)
        Invoke-TestGit $seedRoot @('init', '-q')
        Invoke-TestGit $seedRoot @('config', 'user.email', 'sentinel-test@example.invalid')
        Invoke-TestGit $seedRoot @('config', 'user.name', 'Sentinel Test')
        New-Item -ItemType Directory -Path (Join-Path $seedRoot '.github/rulesets') -Force | Out-Null
        Copy-Item -LiteralPath $mainRules -Destination (Join-Path $seedRoot '.github/rulesets/main.json')
        Set-Content -LiteralPath (Join-Path $seedRoot 'README.txt') -Value 'deployed' -Encoding UTF8
        Invoke-TestGit $seedRoot @('add', 'README.txt', '.github/rulesets/main.json')
        Invoke-TestGit $seedRoot @('commit', '-qm', 'deployed commit')
        Invoke-TestGit $seedRoot @('branch', '-M', 'main')
        Invoke-TestGit $seedRoot @('remote', 'add', 'origin', $bareRoot)
        Invoke-TestGit $seedRoot @('push', '-q', 'origin', 'main')
        Invoke-TestGit $TestDrive @('clone', '-q', '--branch', 'main', $bareRoot, $repoRoot)
        # Set upstream deliberately to a different ref. The production release
        # must fetch/select main without relying on tracking configuration.
        Invoke-TestGit $repoRoot @('config', 'branch.main.merge', 'refs/heads/not-main')
        Set-Content -LiteralPath (Join-Path $seedRoot 'README.txt') -Value 'next release' -Encoding UTF8
        Invoke-TestGit $seedRoot @('add', 'README.txt')
        Invoke-TestGit $seedRoot @('commit', '-qm', 'next release')
        Invoke-TestGit $seedRoot @('push', '-q', 'origin', 'main')

        Set-TestReleasePaths $repoRoot
        $script:registration = New-TestRegistration
        $script:stoppedForUpdate = $false
        $script:invalidConfig = $false
        $script:stopHead = $null
        $script:stopIntent = $null
        Mock Get-MngNssmRegistration { $script:registration }
        Mock Get-MngServiceIdentity {
            if ($script:stoppedForUpdate) { return [pscustomobject]@{ State = 'stopped'; ListenerState = 'none' } }
            [pscustomobject]@{ State = 'running'; Owned = $true; ListenerPid = 44; ListenerStartedUtc = [datetime]::UtcNow }
        }
        Mock Set-MngServiceRunning {
            if (-not $Running) {
                $script:stopHead = Get-GateHead
                $script:stopIntent = Get-ReleaseReceipt
                $script:stoppedForUpdate = $true
            }
        }
        $script:gateBefore = (& git -C $repoRoot rev-parse HEAD).Trim()
        $script:gateTarget = (& git -C $seedRoot rev-parse HEAD).Trim()
        $script:gateRepo = $repoRoot
        $script:gateSeed = $seedRoot
        $script:run = [pscustomobject]@{
            id = 42; name = 'checks'; path = '.github/workflows/checks.yml'; workflow_id = 379282472
            event = 'push'; head_branch = 'main'; head_sha = $script:gateTarget
            repository = @{ full_name = 'janooh37-hue/sentinel' }
            head_repository = @{ full_name = 'janooh37-hue/sentinel' }
            run_attempt = 2; check_suite_id = 77
            status = 'completed'; conclusion = 'success'
        }
        $script:checkJobs = @{}
        $script:jobs = @(
            $jobId = 100
            $checkRunId = 600
            foreach ($name in 'backend-static', 'frontend-static', 'backend-tests', 'frontend-tests', 'api-contract') {
                $jobId++
                $checkRunId++
                $job = [pscustomobject]@{
                    id = $jobId; name = $name; run_id = 42; run_attempt = 2; head_sha = $script:gateTarget
                    status = 'completed'; conclusion = 'success'
                    check_run_url = "https://api.github.com/repos/janooh37-hue/sentinel/check-runs/$checkRunId"
                }
                $script:checkJobs[$checkRunId] = $job
                $job
            }
        )
        $script:apiDown = $false
        $script:appId = 15368
        $script:wrongCheckRunId = $false
        $script:partialJobs = $false
        $script:newAttempt = $false
        $script:activationFails = $false
        $script:intent = $null

        Mock Assert-CanonicalOrigin {} # Only transport changes; real Git still fetches a bare repo.
        Mock Invoke-RestMethod {
            if ($script:apiDown -or $Headers.Authorization -or $Credential) { throw 'GitHub unavailable' }
            switch -Regex ([string]$Uri) {
                "/actions/workflows/379282472/runs\?head_sha=$($script:gateTarget)&branch=main&event=push&" {
                    return [pscustomobject]@{ total_count = 1; workflow_runs = @($script:run) }
                }
                '/actions/runs/42/jobs\?filter=all&' {
                    $count = $script:jobs.Count + [int]$script:partialJobs
                    return [pscustomobject]@{ total_count = $count; jobs = $script:jobs }
                }
                '/check-runs/([0-9]+)$' {
                    $checkRunId = [int]$Matches[1]
                    $job = $script:checkJobs[$checkRunId]
                    if (-not $job) { throw "unexpected fixture check run: $Uri" }
                    return [pscustomobject]@{
                        id = $(if ($script:wrongCheckRunId) { $job.id } else { $checkRunId })
                        name = $job.name; head_sha = $job.head_sha; app = @{ id = $script:appId }
                        check_suite = @{ id = 77 }; status = $job.status; conclusion = $job.conclusion
                    }
                }
                '/actions/runs/42$' {
                    return [pscustomobject]@{
                        id = 42; run_attempt = (2 + [int]$script:newAttempt); head_sha = $script:gateTarget
                        check_suite_id = 77; event = 'push'; head_branch = 'main'; workflow_id = 379282472
                        status = $script:run.status; conclusion = $script:run.conclusion
                    }
                }
                default { throw "unexpected fixture route: $Uri" }
            }
        }
        Mock Set-MngAutoStart {}
        Mock Invoke-MngPreparation { return @{ index_sha256 = 'candidate proof' } }
        Mock Invoke-MngSwitch {
            Invoke-TestGit $script:gateRepo @('merge', '--ff-only', $Receipt.target_sha)
            $Receipt.files = 'candidate'
        }
        Mock Invoke-MngActivation {
            $script:intent = Get-ReleaseReceipt
            $Receipt.migration_started = $false
            if ($script:activationFails) {
                $Receipt.migration_started = $true # Keeps the candidate checkout in place.
                Set-MngStage $Receipt 'readiness' 'Waiting for listener.'
                throw 'Synthetic readiness failed'
            }
            $Receipt.last_verified_sha = $Receipt.target_sha
            $Receipt.result = 'verified'
            Set-MngStage $Receipt 'complete' 'Synthetic release verified.'
        }
    }

    function Get-GateHead { return (& git -C $script:gateRepo rev-parse HEAD).Trim() }
    function Get-ReleaseReceipt {
        return Get-Content -LiteralPath $script:ReceiptPath -Raw | ConvertFrom-Json
    }
    function Invoke-GateUpdate([switch] $Force, [switch] $Deploy) {
        $script:gateError = $null
        return (& {
            try { Invoke-Update -Force:$Force -Deploy:$Deploy }
            catch { $script:gateError = $_.Exception.Message }
        } 3>&1 6>&1 | Out-String)
    }

    It 'records intent and stops the old service before fast-forwarding to a pre-feature main SHA' {
        New-Item -ItemType Directory -Path $script:ReleaseDir | Out-Null
        Write-MngState $script:ReceiptPath @{
            result = 'verified'; last_verified_sha = $script:gateBefore
            listener_pid = 44; listener_started_utc = [datetime]::UtcNow.ToString('o')
        }
        $output = Invoke-GateUpdate
        $script:gateError | Should BeNullOrEmpty
        Get-GateHead | Should Be $script:gateTarget
        $output | Should Match 'run 42, attempt 2'
        $script:stopHead | Should Be $script:gateBefore
        $script:stopIntent.result | Should Be 'running'
        $script:stopIntent.listener_pid | Should BeNullOrEmpty
        $script:stopIntent.last_verified_sha | Should Be $script:gateBefore
        $script:intent.result | Should Be 'running'
        $script:intent.target_sha | Should Be $script:gateTarget
        $script:intent.listener_pid | Should BeNullOrEmpty
        (Get-ReleaseReceipt).last_verified_sha | Should Be $script:gateTarget
    }

    Context 'verified already' { # Its mocks must not reach the tests below.
        It 'opens the employee page when the run that verified the release died before it did' {
            Invoke-GateUpdate | Out-Null
            $script:gateError | Should BeNullOrEmpty
            $script:stopHead = $null
            Mock Test-MngReuseBundle { $true }
            Mock Test-MngAlreadyVerified { $true }
            Mock Start-MngPortal {}
            Invoke-GateUpdate | Should Match 'Already verified'
            Assert-MockCalled Start-MngPortal -Scope It -Times 1 -Exactly
            $script:stopHead | Should BeNullOrEmpty
        }
    }

    It 'accepts the latest successful job per required context after a partial rerun' {
        $oldJob = $script:jobs[0].PSObject.Copy()
        $oldJob.id = 999
        $oldJob.run_attempt = 1
        $oldJob.conclusion = 'failure'
        $oldJob.check_run_url = 'https://api.github.com/repos/janooh37-hue/sentinel/check-runs/1999'
        $script:checkJobs[1999] = $oldJob
        foreach ($job in $script:jobs | Select-Object -Skip 1) { $job.run_attempt = 1 }
        $script:jobs = @($oldJob) + $script:jobs
        Invoke-GateUpdate | Out-Null
        $script:gateError | Should BeNullOrEmpty
        Get-GateHead | Should Be $script:gateTarget
    }

    It 'fails before mutation on mismatched NSSM <Field> even with Force' -TestCases @(
        @{ Field = 'Application' }, @{ Field = 'AppDirectory' }, @{ Field = 'AppParameters' }
    ) {
        param($Field)
        $script:registration.$Field = Join-Path $script:Root 'other-checkout'
        Invoke-GateUpdate -Force | Out-Null
        $script:gateError | Should Match 'NSSM does not launch this checkout'
        Get-GateHead | Should Be $script:gateBefore
        $script:stopHead | Should BeNullOrEmpty
        (Test-Path -LiteralPath $script:ReceiptPath) | Should Be $false
    }

    It 'fails before mutation when effective port or data directory is unresolved' {
        $script:invalidConfig = $true
        Invoke-GateUpdate -Force | Out-Null
        $script:gateError | Should Match 'Cannot prove the service port and data directory'
        Get-GateHead | Should Be $script:gateBefore
        $script:stopHead | Should BeNullOrEmpty
        (Test-Path -LiteralPath $script:ReceiptPath) | Should Be $false
    }

    It 'fails without moving HEAD when <Case>' -TestCases @(
        @{ Case = 'the rollup is missing'; Reason = 'backend-tests is missing' },
        @{ Case = 'a required job is still running'; Reason = 'backend-static has not succeeded' },
        @{ Case = 'a required job was skipped'; Reason = 'backend-static has not succeeded' },
        @{ Case = 'the check-run URL points to another repository'; Reason = 'backend-static is missing or has the wrong source' },
        @{ Case = 'the check-run URL has a trailing newline'; Reason = 'backend-static is missing or has the wrong source' },
        @{ Case = 'the check-run URL has a non-ASCII digit'; Reason = 'backend-static is missing or has the wrong source' },
        @{ Case = 'the check-run URL has a zero ID'; Reason = 'backend-static is missing or has the wrong source' },
        @{ Case = 'the check response returns the job ID'; Reason = 'successful GitHub Actions result' },
        @{ Case = 'the check is from another app'; Reason = 'successful GitHub Actions result' },
        @{ Case = 'this is a pull request run'; Reason = 'unexpected workflow' },
        @{ Case = 'the job list is truncated'; Reason = 'incomplete job list' },
        @{ Case = 'an attempt restarted'; Reason = 'changed during verification' },
        @{ Case = 'the Windows job leaves the push workflow red'; Reason = 'push run has not completed successfully' },
        @{ Case = 'the push workflow is still running'; Reason = 'push run has not completed successfully' },
        @{ Case = 'latest required results tie'; Reason = 'no unambiguous latest result' },
        @{ Case = 'the public API is unavailable'; Reason = 'could not report a canonical push' }
    ) {
        param($Case, $Reason)
        switch ($Case) {
            'the rollup is missing' { $script:jobs = @($script:jobs | Where-Object { $_.name -ne 'backend-tests' }) }
            'a required job is still running' { $script:jobs[0].status = 'in_progress' }
            'a required job was skipped' { $script:jobs[0].conclusion = 'skipped' }
            'the check-run URL points to another repository' { $script:jobs[0].check_run_url = $script:jobs[0].check_run_url.Replace('/sentinel/', '/other/') }
            'the check-run URL has a trailing newline' { $script:jobs[0].check_run_url += "`n" }
            'the check-run URL has a non-ASCII digit' { $script:jobs[0].check_run_url += [char]0x0661 }
            'the check-run URL has a zero ID' { $script:jobs[0].check_run_url = 'https://api.github.com/repos/janooh37-hue/sentinel/check-runs/0' }
            'the check response returns the job ID' { $script:wrongCheckRunId = $true }
            'the check is from another app' { $script:appId = 12345 }
            'this is a pull request run' { $script:run.event = 'pull_request' }
            'the job list is truncated' { $script:partialJobs = $true }
            'an attempt restarted' { $script:newAttempt = $true }
            'the Windows job leaves the push workflow red' { $script:run.conclusion = 'failure' }
            'the push workflow is still running' { $script:run.status = 'in_progress' }
            'latest required results tie' { $script:jobs += $script:jobs[0].PSObject.Copy() }
            'the public API is unavailable' { $script:apiDown = $true }
        }
        Invoke-GateUpdate | Out-Null
        $script:gateError | Should Match $Reason
        Get-GateHead | Should Be $script:gateBefore
        (Test-Path -LiteralPath $script:ReceiptPath) | Should Be $false
    }

    It 'records a CI-only Force decision but still refuses dirty tracked paths' {
        $script:apiDown = $true
        $file = Join-Path $script:gateRepo 'README.txt'
        Set-Content -LiteralPath $file -Value 'dirty'
        Invoke-GateUpdate -Force | Out-Null
        $script:gateError | Should Match 'dirty'
        Get-GateHead | Should Be $script:gateBefore
        Invoke-TestGit $script:gateRepo @('checkout', '--', 'README.txt')
        $output = Invoke-GateUpdate -Force
        $script:gateError | Should BeNullOrEmpty
        $output | Should Match '-Force skips CI approval'
        (Get-ReleaseReceipt).ci_forced | Should Be $true
        Get-GateHead | Should Be $script:gateTarget
    }

    It 'rejects a diverged checkout even with Force' {
        Invoke-TestGit $script:gateRepo @('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
            'commit', '--allow-empty', '-qm', 'local commit')
        $diverged = Get-GateHead
        Invoke-GateUpdate -Force | Out-Null
        $script:gateError | Should Match 'ahead of or diverged'
        Get-GateHead | Should Be $diverged
    }

    It 'rechecks CI for failed same-SHA recovery and never certifies a readiness failure' {
        $script:activationFails = $true
        Invoke-GateUpdate | Out-Null
        $script:gateError | Should Match 'Deploy failed at readiness'
        Get-GateHead | Should Be $script:gateTarget
        (Get-ReleaseReceipt).result | Should Be 'failed'
        (Get-ReleaseReceipt).last_verified_sha | Should BeNullOrEmpty
        $script:appId = 12345
        Invoke-GateUpdate -Deploy | Out-Null
        $script:gateError | Should Match 'successful GitHub Actions result'
        (Get-ReleaseReceipt).result | Should Be 'failed'
        $script:appId = 15368
        $script:activationFails = $false
        Invoke-GateUpdate | Out-Null
        $script:gateError | Should BeNullOrEmpty
        (Get-ReleaseReceipt).result | Should Be 'verified'
    }

    It 'recovers the failed checkout after canonical main advances without deploying the new tip' {
        $script:activationFails = $true
        Invoke-GateUpdate | Out-Null
        Get-GateHead | Should Be $script:gateTarget
        Invoke-TestGit $script:gateSeed @('commit', '--allow-empty', '-qm', 'newer canonical main')
        Invoke-TestGit $script:gateSeed @('push', '-q', 'origin', 'main')
        $main = (& git -C $script:gateSeed rev-parse HEAD).Trim()
        $script:activationFails = $false
        Invoke-GateUpdate -Deploy | Out-Null
        $script:gateError | Should BeNullOrEmpty
        Get-GateHead | Should Be $script:gateTarget
        (& git -C $script:gateRepo rev-parse origin/main).Trim() | Should Be $main
        (Get-ReleaseReceipt).target_sha | Should Be $script:gateTarget
    }
}

Describe 'mng readiness and assets' {
    It 'rejects a valid-looking listener outside the service' {
        Mock Get-MngServiceIdentity {
            [pscustomobject]@{ State = 'running'; Owned = $false; ListenerPid = 42; ListenerStartedUtc = [datetime]::UtcNow }
        }
        { Wait-Healthy 8765 ([datetime]::MinValue) $null 100 } | Should Throw 'not confirmed to belong'
    }

    It 'rejects a stale process after restart, even if service-owned' {
        Mock Get-MngServiceIdentity {
            [pscustomobject]@{ State = 'running'; Owned = $true; ListenerPid = 42; ListenerStartedUtc = [datetime]::UtcNow.AddSeconds(-1) }
        }
        { Wait-Healthy 8765 ([datetime]::UtcNow) $null 100 } | Should Throw 'not a fresh service process'
    }

    It 'uses the readiness probe result rather than SCM alone' {
        $script:listenerStart = [datetime]::UtcNow
        Mock Get-MngServiceIdentity {
            [pscustomobject]@{ State = 'running'; Owned = $true; ListenerPid = 42; ListenerStartedUtc = $script:listenerStart }
        }
        Mock Get-MngProbe { [pscustomobject]@{ Ok = $false; Detail = 'Health payload is invalid.' } }
        { Wait-Healthy 8765 ([datetime]::MinValue) $null 100 } | Should Throw 'payload is invalid'
        Mock Get-MngProbe { [pscustomobject]@{ Ok = $true; Detail = 'ok' } }
        (Wait-Healthy 8765 ([datetime]::MinValue) $null 500).ListenerPid | Should Be 42
    }

    It 'keeps the last hashed generation, checks every built file and prunes older hashes' {
        Set-TestReleasePaths (Join-Path $TestDrive 'bundle')
        New-Item -ItemType Directory -Path $script:ReleaseDir -Force | Out-Null
        foreach ($generation in 'aaaaaaaa', 'bbbbbbbb', 'cccccccc') {
            if (Test-Path -LiteralPath $script:DistDir) { Remove-Item -LiteralPath $script:DistDir -Recurse }
            $assets = Join-Path $script:DistDir 'assets'
            New-Item -ItemType Directory -Path $assets -Force | Out-Null
            Set-Content -LiteralPath (Join-Path $script:DistDir 'index.html') -Value "<script src=`"/assets/index-$generation.js`"></script>"
            Set-Content -LiteralPath (Join-Path $assets "index-$generation.js") -Value $generation
            Set-Content -LiteralPath (Join-Path $assets "lazy-$generation.js") -Value $generation
            Set-Content -LiteralPath (Join-Path $assets "lazy-$generation.js.map") -Value $generation
            $bundle = Get-MngBundleEvidence $script:DistDir
            Publish-Frontend $bundle
            (Test-MngBundleEvidence $script:StaticDir $bundle) | Should Be $true
        }
        (Test-Path -LiteralPath (Join-Path $script:StaticDir 'assets/lazy-aaaaaaaa.js')) | Should Be $false
        (Test-Path -LiteralPath (Join-Path $script:StaticDir 'assets/lazy-bbbbbbbb.js')) | Should Be $true
        (Test-Path -LiteralPath (Join-Path $script:StaticDir 'assets/lazy-aaaaaaaa.js.map')) | Should Be $false
        (Test-Path -LiteralPath (Join-Path $script:StaticDir 'assets/lazy-bbbbbbbb.js.map')) | Should Be $true
        Remove-Item -LiteralPath (Join-Path $script:StaticDir 'assets/lazy-cccccccc.js')
        (Test-MngBundleEvidence $script:StaticDir $bundle) | Should Be $false
    }
}

Describe 'mng activation proof' {
    BeforeEach {
        Set-TestReleasePaths (Join-Path $TestDrive ('activation-' + [Guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $script:ReleaseDir -Force | Out-Null
        $script:steps = [Collections.Generic.List[string]]::new()
        $script:revised = $false
        $script:servedWrongAsset = $false
        $script:activationConfig = Get-MngConfig -Root $script:Root -Service $script:Service
        $script:activationReceipt = [ordered]@{
            target_sha = 'c' * 40; result = 'running'; last_verified_sha = 'a' * 40
            listener_pid = $null; listener_started_utc = $null
        }
        $script:freshListener = [pscustomobject]@{
            State = 'running'; Owned = $true; ListenerPid = 95; ListenerStartedUtc = [datetime]::UtcNow.ToString('o')
        }
        Write-MngState $script:BundlePath @{ index_sha256 = 'candidate proof' }
        Mock Assert-MngCheckout {}
        Mock Get-MngMigrationState {
            $mode = if ($Checkpoint) { 'checkpoint' } else { 'inspect' }
            $script:steps.Add($mode)
            $version = if ($script:revised) { 'new revision' } else { 'old revision' }
            [pscustomobject]@{
                database_exists = $true; migration_needed = (-not $script:revised)
                current_revisions = @($version); candidate_revisions = @('new revision')
                checkpoint = $(if ($Checkpoint) { 'verified-checkpoint' })
            }
        }
        Mock Invoke-Migrate {
            $script:steps.Add('migrate')
            $script:revised = $true
        }
        Mock Get-MngReleaseConfig { $script:activationConfig }
        Mock Set-MngServiceRunning { if ($Running) { $script:steps.Add('start') } }
        Mock Set-MngAutoStart { $script:steps.Add("auto-$Enabled") }
        Mock Wait-Healthy {
            $script:steps.Add('readiness')
            return $script:freshListener
        }
        Mock Assert-MngWebEvidence {
            $script:steps.Add('static-proof')
            if ($script:servedWrongAsset) { throw 'unexpected bundle bytes' }
        }
        Mock Get-MngServiceIdentity { $script:freshListener }
        Mock Start-MngPortal { $script:steps.Add('employee-page') }
    }

    It 'certifies only after a checkpoint, candidate revisions, health and asset proofs' {
        $bundle = @{ index_sha256 = 'candidate proof' }
        Invoke-MngActivation $script:activationReceipt $script:activationConfig $bundle $null
        ($script:steps -join ',') | Should Be 'inspect,checkpoint,migrate,inspect,start,readiness,static-proof,auto-True,employee-page'
        $receipt = Get-Content -LiteralPath $script:ReceiptPath -Raw | ConvertFrom-Json
        $receipt.checkpoint | Should Be 'verified-checkpoint'
        $receipt.schema_before[0] | Should Be 'old revision'
        $receipt.schema_after[0] | Should Be 'new revision'
        $receipt.last_verified_sha | Should Be $receipt.target_sha
        $receipt.listener_pid | Should Be 95
        $receipt.result | Should Be 'verified'
    }

    It 'never substitutes a healthy probe for correct static bytes' {
        $script:servedWrongAsset = $true
        $bundle = @{ index_sha256 = 'candidate proof' }
        { Invoke-MngActivation $script:activationReceipt $script:activationConfig $bundle $null } |
            Should Throw 'unexpected bundle bytes'
        Assert-MockCalled Start-MngPortal -Scope It -Times 0 -Exactly
        $receipt = Get-Content -LiteralPath $script:ReceiptPath -Raw | ConvertFrom-Json
        $receipt.stage | Should Be 'readiness'
        $receipt.result | Should Be 'running'
        $receipt.listener_pid | Should BeNullOrEmpty
        $receipt.last_verified_sha | Should Be ('a' * 40)
    }
}

# The release rehearsal on a scratch checkout, in groups that CI runs on separate machines.
# Each run is a separate process, so an interrupted one really dies.
function Set-RehearsalFile([string] $Path, [string] $Value) {
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
    [IO.File]::WriteAllText($Path, $Value)
}
function New-RehearsalVersion([string] $Version, [string] $Schema) {
    Set-RehearsalFile (Join-Path $seed 'version.txt') $Version
    Set-RehearsalFile (Join-Path $seed 'requirements.txt') $Version
    Set-RehearsalFile (Join-Path $seed 'backend/schema.txt') $Schema
    Invoke-TestGit $seed @('add', '-A')
    Invoke-TestGit $seed @('commit', '-qm', $Version)
    Invoke-TestGit $seed @('push', '-q', 'origin', 'main')
    return (& git -C $seed rev-parse HEAD).Trim()
}
function Invoke-Rehearsal([string] $Command, [string] $FailAt, [string] $CrashAt, [string] $Sick) {
    Remove-Item -LiteralPath (Join-Path $fixture 'events.log') -ErrorAction SilentlyContinue
    $shell = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
    $arguments = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'mng-rehearsal.ps1'), '-Fixture', $fixture, '-Command', $Command)
    if ($env:OS -eq 'Windows_NT') { $arguments = @('-ExecutionPolicy', 'Bypass') + $arguments }
    if ($FailAt) { $arguments += '-FailAt', $FailAt }
    if ($CrashAt) { $arguments += '-CrashAt', $CrashAt }
    if ($Sick) { $arguments += '-Sick', $Sick }
    $output = (& $shell @arguments) -join ' '
    $service = Get-Content -LiteralPath (Join-Path $fixture 'service.json') -Raw | ConvertFrom-Json
    $receiptFile = Join-Path $live 'data/mng-deploy.json'
    [pscustomobject]@{
        Code = $LASTEXITCODE; Output = $output; Up = $service.running; Auto = $service.auto; Pid = $service.pid
        Events = @(Get-Content -LiteralPath (Join-Path $fixture 'events.log') -ErrorAction SilentlyContinue)
        Receipt = $(if (Test-Path $receiptFile) { Get-Content -LiteralPath $receiptFile -Raw | ConvertFrom-Json })
    }
}
function Get-RehearsalLive {
    $files = 'version.txt', 'venv/packages.txt', 'backend/app/static/assets/app.js', 'data/gssg.db' |
        ForEach-Object { [IO.File]::ReadAllText((Join-Path $live $_)).Trim() }
    $dirty = & git -C $live status --porcelain
    return ($files -join ' ') + $(if ($dirty) { ' DIRTY ' + ($dirty -join ',') })
}
$newRehearsalFixture = {
    # Built once, then copied to the same path: Git setup is slow on Windows.
    $fixture = Join-Path $TestDrive 'rehearsal'
    $template = Join-Path $TestDrive 'rehearsal-template'
    $seed = Join-Path $fixture 'seed'
    $live = Join-Path $fixture 'checkout'
    if (Test-Path -LiteralPath $template) {
        Remove-Item -LiteralPath $fixture -Recurse -Force
        Copy-Item -LiteralPath $template -Destination $fixture -Recurse -Force
        $v1 = (& git -C $live rev-parse HEAD).Trim()
        return
    }
    New-Item -ItemType Directory -Path $seed -Force | Out-Null
    Invoke-TestGit $fixture @('init', '--bare', '-q', 'origin.git')
    Invoke-TestGit $seed @('init', '-q')
    Invoke-TestGit $seed @('checkout', '-q', '-b', 'main')
    Invoke-TestGit $seed @('config', 'user.email', 'sentinel-test@example.invalid')
    Invoke-TestGit $seed @('config', 'user.name', 'Sentinel Test')
    Invoke-TestGit $seed @('config', 'core.safecrlf', 'false') # No CRLF warnings on Windows.
    Invoke-TestGit $seed @('remote', 'add', 'origin', (Join-Path $fixture 'origin.git'))
    Set-RehearsalFile (Join-Path $seed '.gitignore') "data/`nvenv/`n.worktrees/`nfrontend/dist/`nbackend/app/static/assets/`nbackend/app/static/index.html`n"
    Set-RehearsalFile (Join-Path $seed 'backend/serve.py') 'serve'
    Set-RehearsalFile (Join-Path $seed 'backend/app/static/sw.js') 'worker'
    Set-RehearsalFile (Join-Path $seed 'frontend/public-sw.js') 'worker'
    Set-RehearsalFile (Join-Path $seed 'frontend/package.json') '{"packageManager":"pnpm@1.0.0"}'
    $v1 = New-RehearsalVersion 'v1' 's1'
    Invoke-TestGit $fixture @('clone', '-q', '--branch', 'main', 'origin.git', 'checkout')
    # The layout and receipt that the previous mng leaves behind.
    Set-RehearsalFile (Join-Path $live 'venv/Scripts/python.exe') 'fixture only'
    Set-RehearsalFile (Join-Path $live 'venv/packages.txt') 'v1'
    Set-RehearsalFile (Join-Path $live 'backend/app/static/assets/app.js') 'v1'
    Set-RehearsalFile (Join-Path $live 'backend/app/static/index.html') '<script src="/assets/app.js"></script><!-- v1 -->'
    Set-RehearsalFile (Join-Path $live 'data/gssg.db') 's1'
    Set-RehearsalFile (Join-Path $live 'data/mng-frontend.json') (
        Get-MngBundleEvidence (Join-Path $live 'backend/app/static') | ConvertTo-Json -Depth 9)
    Set-RehearsalFile (Join-Path $live 'data/mng-deploy.json') (@{
        target_sha = $v1; last_verified_sha = $v1; stage = 'complete'; result = 'verified'
        started_utc = '2026-01-01T00:00:00Z'; updated_utc = '2026-01-01T00:00:00Z'; detail = ''
        listener_pid = 40; listener_started_utc = '2026-01-01T00:00:40.0000000Z'
        checkpoint = 'gssg-backup-old'; port = 8765; data_dir = (Join-Path $live 'data')
    } | ConvertTo-Json)
    Set-RehearsalFile (Join-Path $fixture 'service.json') '{"running":true,"auto":true,"pid":40}'
    Set-RehearsalFile (Join-Path $seed 'added.txt') 'new in v2'
    Copy-Item -LiteralPath $fixture -Destination $template -Recurse -Force
}

Describe 'mng release rehearsal: prepare and refuse' {
    BeforeEach { . $newRehearsalFixture }

    It 'prepares beside the running version and stops only for the switch, starting from the old layout' {
        $v2 = New-RehearsalVersion 'v2' 's2'
        $run = Invoke-Rehearsal update
        $run.Output | Should Not Match 'ERROR'
        $run.Code | Should Be 0
        ($run.Events -join '|') | Should Be (@(
            'pip up v1/v1/v1', 'build up v1/v1/v1', 'import up v1/v1/v1', 'backup up v1/v1/v1', 'rehearsal up v1/v1/v1',
            'stop down v1/v1/v1', 'manual down v1/v1/v1', 'moved-venv down v1/missing/v1', 'moved-venv-next down v1/v2/v1',
            'checkpoint down v2/v2/v2', 'migrate down v2/v2/v2', 'start up v2/v2/v2') -join '|')
        Get-RehearsalLive | Should Be 'v2 v2 v2 s2'
        $run.Receipt.result | Should Be 'verified'
        $run.Receipt.last_verified_sha | Should Be $v2
        $run.Receipt.listener_pid | Should Be 41
        $run.Auto | Should Be $true
        (Test-Path (Join-Path $live 'data/backups/rehearsal')) | Should Be $false

        $null = New-RehearsalVersion 'v3' 's2'
        $again = Invoke-Rehearsal update
        $again.Code | Should Be 0
        # No frontend input changed, so the verified v2 bundle stays.
        Get-RehearsalLive | Should Be 'v3 v3 v2 s2'
    }

    It 'never stops the old version when <FailAt> fails' -TestCases @(
        @{ FailAt = 'pip' }, @{ FailAt = 'build' }, @{ FailAt = 'import' }, @{ FailAt = 'backup' }, @{ FailAt = 'rehearsal' }
    ) {
        param($FailAt)
        $v2 = New-RehearsalVersion 'v2' 's2'
        $run = Invoke-Rehearsal update -FailAt $FailAt
        $run.Code | Should Be 1
        $run.Output | Should Match 'The running version was not stopped or changed'
        $run.Pid | Should Be 40
        ($run.Events -join '|') | Should Not Match '(^|\|)stop '
        Get-RehearsalLive | Should Be 'v1 v1 v1 s1'
        # mng status can still attribute the running listener to v1.
        $run.Receipt.result | Should Be 'failed'
        $run.Receipt.target_sha | Should Be $v2
        $run.Receipt.last_verified_sha | Should Be $v1
        $run.Receipt.listener_pid | Should Be 40
    }

    It 'keeps the old version and its automatic start when Windows cannot stop the service' {
        $null = New-RehearsalVersion 'v2' 's1'
        $run = Invoke-Rehearsal update -FailAt service-stop
        $run.Output | Should Match 'Deploy failed at stop'
        $run.Pid | Should Be 40
        $run.Auto | Should Be $true
        Get-RehearsalLive | Should Be 'v1 v1 v1 s1'
    }

    It 'never trusts the version that a failed deployment of the old flow left behind' {
        $old = Get-Content -LiteralPath (Join-Path $live 'data/mng-deploy.json') -Raw | ConvertFrom-Json
        $old.result = 'failed'; $old.stage = 'dependencies'; $old.checkpoint = $null
        Set-RehearsalFile (Join-Path $live 'data/mng-deploy.json') ($old | ConvertTo-Json)
        Set-RehearsalFile (Join-Path $fixture 'service.json') '{"running":false,"auto":true,"pid":40}'
        (Invoke-Rehearsal rollback).Output | Should Match 'no verified version before this one'
        (Invoke-Rehearsal deploy -FailAt pip).Output | Should Match "'mng start' stays blocked"
        (Invoke-Rehearsal start).Output | Should Match 'unfinished deployment'
        $null = New-RehearsalVersion 'v2' 's1'
        $locked = Invoke-Rehearsal update -FailAt moved-venv
        $locked.Up | Should Be $false
        $locked.Output | Should Match "never verified, so mng did not go back.*'mng deploy' would retry the earlier version"
        (Invoke-Rehearsal update).Code | Should Be 0
        Get-RehearsalLive | Should Be 'v2 v2 v2 s1'
    }

    It 'refuses before the stop when an untracked file blocks the new version' {
        $null = New-RehearsalVersion 'v2' 's1'
        Set-RehearsalFile (Join-Path $live 'added.txt') 'local'
        $run = Invoke-Rehearsal update
        $run.Output | Should Match 'already exist untracked in the live checkout: added\.txt'
        $run.Pid | Should Be 40
        [IO.File]::ReadAllText((Join-Path $live 'added.txt')) | Should Be 'local'
    }

    It 'refuses before the stop when the build differs from a tracked static copy' {
        Set-RehearsalFile (Join-Path $seed 'frontend/public-sw.js') 'newer worker'
        $null = New-RehearsalVersion 'v2' 's1'
        $run = Invoke-Rehearsal update
        $run.Output | Should Match 'changed tracked files.*sw\.js'
        $run.Pid | Should Be 40
    }
}

Describe 'mng release rehearsal: go back' {
    BeforeEach { . $newRehearsalFixture }

    It 'returns to the old version by itself when <Case> and no migration ran' -TestCases @(
        @{ Case = 'health fails'; Schema = 's1'; FailAt = ''; Sick = 'v2'; Reason = 'synthetic health failure' }
        @{ Case = 'the fast-forward stops halfway'; Schema = 's1'; FailAt = 'checkout'; Sick = ''; Reason = 'Synthetic checkout failure' }
        @{ Case = 'the final checkpoint fails'; Schema = 's2'; FailAt = 'checkpoint'; Sick = ''; Reason = 'Synthetic checkpoint failure' }
    ) {
        param($Case, $Schema, $FailAt, $Sick, $Reason)
        $v2 = New-RehearsalVersion 'v2' $Schema
        $run = Invoke-Rehearsal update -FailAt $FailAt -Sick $Sick
        $run.Code | Should Be 1
        $run.Output | Should Match "$Reason.*The previous version $v1 is running again"
        $run.Up | Should Be $true
        $run.Auto | Should Be $true
        Get-RehearsalLive | Should Be 'v1 v1 v1 s1'
        $run.Receipt.result | Should Be 'failed'
        $run.Receipt.stage | Should Be 'rolled-back'
        $run.Receipt.target_sha | Should Be $v2
        $run.Receipt.last_verified_sha | Should Be $v1
        $run.Receipt.listener_pid | Should Be $run.Pid
        (Invoke-Rehearsal update).Code | Should Be 0
        Get-RehearsalLive | Should Be "v2 v2 v2 $Schema"
    }

    It 'reports when the old version does not come back either' {
        $null = New-RehearsalVersion 'v2' 's1'
        $run = Invoke-Rehearsal update -Sick 'v2,v1'
        $run.Output | Should Match 'Going back also failed'
        $run.Receipt.result | Should Be 'failed'
        $run.Receipt.stage | Should Be 'rollback'
        Get-RehearsalLive | Should Be 'v1 v1 v1 s1'
        (Invoke-Rehearsal rollback).Receipt.stage | Should Be 'rolled-back'
    }

    It 'stops with instructions when health fails after a migration, then rolls back only on request' {
        $v2 = New-RehearsalVersion 'v2' 's2'
        $run = Invoke-Rehearsal update -Sick v2
        $run.Code | Should Be 1
        $run.Output | Should Match 'did not go back by itself and the service stays stopped'
        $run.Output | Should Match "mng deploy.*mng update.*mng rollback.*backups/deploy-checkpoints/$($run.Receipt.checkpoint).*docs/mng\.md"
        $run.Up | Should Be $false
        $run.Auto | Should Be $false # A reboot must not start the unverified version.
        Get-RehearsalLive | Should Be 'v2 v2 v2 s2'
        $run.Receipt.last_verified_sha | Should Be $v1
        (Invoke-Rehearsal start).Output | Should Match 'unfinished deployment'

        $back = Invoke-Rehearsal rollback
        $back.Code | Should Be 0
        $back.Up | Should Be $true
        $back.Auto | Should Be $true
        Get-RehearsalLive | Should Be 'v1 v1 v1 s1'
        @(Get-ChildItem (Join-Path $live 'data/backups') -Filter 'failed-migration-*').Count | Should Be 1
        (Invoke-Rehearsal rollback).Output | Should Match 'Nothing to roll back'
    }

    It 'only continues a rollback that was killed while replacing the database' {
        $null = New-RehearsalVersion 'v2' 's2'
        $null = Invoke-Rehearsal update -Sick v2
        $null = Invoke-Rehearsal rollback -CrashAt restore-database
        [IO.File]::ReadAllText((Join-Path $live 'data/gssg.db')) | Should Be 's2'
        (Invoke-Rehearsal deploy).Output | Should Match "Run 'mng rollback' first"
        # Killed again, after the files are back but before the old version starts.
        $null = Invoke-Rehearsal rollback -CrashAt start
        $again = Invoke-Rehearsal rollback
        $again.Code | Should Be 0
        $again.Receipt.stage | Should Be 'rolled-back'
        $again.Up | Should Be $true
        Get-RehearsalLive | Should Be 'v1 v1 v1 s1'
    }

    It 'restores the automatic start when a person starts the service after a killed stop' {
        $null = New-RehearsalVersion 'v2' 's1'
        (Invoke-Rehearsal update -CrashAt manual).Auto | Should Be $false
        $run = Invoke-Rehearsal start
        $run.Up | Should Be $true
        $run.Auto | Should Be $true
    }
}

Describe 'mng release rehearsal: failures after a migration' {
    BeforeEach { . $newRehearsalFixture }

    It 'goes back one step when a second migration stops halfway, and keeps the unverified version stopped' {
        $null = New-RehearsalVersion 'v2' 's2'
        $first = Invoke-Rehearsal update -Sick v2
        $null = New-RehearsalVersion 'v3' 's3'
        $second = Invoke-Rehearsal update -FailAt migrate
        $second.Receipt.checkpoint | Should Not Be $first.Receipt.checkpoint
        $second.Output | Should Match "Next: 'mng rollback'.*$($second.Receipt.checkpoint)"
        (Invoke-Rehearsal update).Output | Should Match "Run 'mng rollback' first"
        $null = Invoke-Rehearsal rollback -CrashAt moved-venv
        $back = Invoke-Rehearsal rollback
        $back.Code | Should Be 0
        $back.Up | Should Be $false
        $back.Auto | Should Be $false
        Get-RehearsalLive | Should Be 'v2 v2 v2 s2'
        (Invoke-Rehearsal start).Output | Should Match 'unfinished deployment'
        (Invoke-Rehearsal update).Code | Should Be 0
        Get-RehearsalLive | Should Be 'v3 v3 v3 s3'
    }

    It 'does not return to old code when only the final receipt cannot be written after a migration' {
        $null = New-RehearsalVersion 'v2' 's2'
        $run = Invoke-Rehearsal update -FailAt verified
        $run.Output | Should Match 'did not go back by itself'
        $run.Up | Should Be $false
        $run.Auto | Should Be $false
        $run.Receipt.result | Should Be 'failed'
        Get-RehearsalLive | Should Be 'v2 v2 v2 s2'
        $retry = Invoke-Rehearsal deploy -FailAt verified-manual
        $retry.Output | Should Match 'Synthetic start type failure'
        $retry.Up | Should Be $false
        (Invoke-Rehearsal deploy).Code | Should Be 0
    }

    It 'says that the service stays blocked when a retry after a migration fails early' {
        $null = New-RehearsalVersion 'v2' 's2'
        $null = Invoke-Rehearsal update -Sick v2
        $retry = Invoke-Rehearsal deploy -FailAt pip
        $retry.Up | Should Be $false
        $retry.Output | Should Match "'mng start' stays blocked until 'mng update' succeeds"
        $retry.Output | Should Not Match 'running version was not stopped'
        (Invoke-Rehearsal rollback).Output | Should Match 'no verified version before this one'
        $done = Invoke-Rehearsal deploy
        $done.Code | Should Be 0
        $done.Auto | Should Be $true
    }

    It 'ships a fix after a failed migration and never returns to the version before it' {
        $null = New-RehearsalVersion 'v2' 's2'
        $null = Invoke-Rehearsal update -Sick v2
        $null = New-RehearsalVersion 'v3' 's2'
        (Invoke-Rehearsal update -FailAt moved-venv).Output | Should Match "Next: 'mng update'\. 'mng deploy' would retry the earlier version"
        $second = Invoke-Rehearsal update -Sick v3
        $second.Output | Should Match 'did not go back by itself'
        $second.Output | Should Not Match 'mng rollback'
        $second.Up | Should Be $false
        (Invoke-Rehearsal rollback).Output | Should Match 'no verified version before this one'
        $null = New-RehearsalVersion 'v4' 's2'
        $third = Invoke-Rehearsal update
        $third.Code | Should Be 0
        Get-RehearsalLive | Should Be 'v4 v4 v4 s2'
        # A verified release closes the migration: the next failure goes back by itself.
        $null = New-RehearsalVersion 'v5' 's2'
        (Invoke-Rehearsal update -Sick v5).Receipt.stage | Should Be 'rolled-back'
        Get-RehearsalLive | Should Be 'v4 v4 v4 s2'
    }
}

Describe 'mng release rehearsal: interrupted runs' {
    BeforeEach { . $newRehearsalFixture }

    It 'completes on the next run after it was killed at <CrashAt>' -TestCases @(
        @{ CrashAt = 'build' }, @{ CrashAt = 'stop' }, @{ CrashAt = 'moved-venv' }, @{ CrashAt = 'checkout' }, @{ CrashAt = 'start' }
    ) {
        param($CrashAt)
        $v2 = New-RehearsalVersion 'v2' 's2'
        $dead = Invoke-Rehearsal update -CrashAt $CrashAt
        $dead.Receipt.result | Should Be 'running'
        $dead.Auto | Should Be ($CrashAt -in 'build', 'stop')
        $run = Invoke-Rehearsal update
        $run.Output | Should Not Match 'ERROR'
        $run.Code | Should Be 0
        $run.Up | Should Be $true
        $run.Auto | Should Be $true
        Get-RehearsalLive | Should Be 'v2 v2 v2 s2'
        $run.Receipt.last_verified_sha | Should Be $v2
        # Before the migration the old version serves again while the new one is prepared.
        $build = @($run.Events | Where-Object { $_ -like 'build *' })[0]
        $build | Should Be $(if ($CrashAt -eq 'start') { 'build up v2/v2/v2' } else { 'build up v1/v1/v1' })
    }

    It 'asks for a rollback before the next run when the migration itself <Case>' -TestCases @(
        @{ Case = 'fails'; FailAt = 'migrate'; CrashAt = '' }, @{ Case = 'is killed'; FailAt = ''; CrashAt = 'migrate' }
    ) {
        param($Case, $FailAt, $CrashAt)
        $null = New-RehearsalVersion 'v2' 's2'
        $first = Invoke-Rehearsal update -FailAt $FailAt -CrashAt $CrashAt
        $first.Up | Should Be $false
        if ($FailAt) { $first.Output | Should Match "Next: 'mng rollback'" }
        $again = Invoke-Rehearsal update
        $again.Output | Should Match "stopped inside a database migration.*Run 'mng rollback' first"
        $again.Events.Count | Should Be 0
        (Invoke-Rehearsal rollback).Code | Should Be 0
        Get-RehearsalLive | Should Be 'v1 v1 v1 s1'
        (Invoke-Rehearsal update).Code | Should Be 0
        Get-RehearsalLive | Should Be 'v2 v2 v2 s2'
    }

    It 'does not reset local edits that an interrupted switch cannot explain' {
        $null = New-RehearsalVersion 'v2' 's1'
        $null = Invoke-Rehearsal update -CrashAt moved-venv
        Set-RehearsalFile (Join-Path $live 'backend/serve.py') 'local edit'
        (Invoke-Rehearsal update).Output | Should Match 'dirty beyond the interrupted deployment'
        [IO.File]::ReadAllText((Join-Path $live 'backend/serve.py')) | Should Be 'local edit'
    }
}

Describe 'mng and the employee page service' {
    BeforeEach {
        $script:Service = 'GSSGManager-fixture'
        $script:PortalService = 'GSSGPortal-fixture'
        $script:PortalPort = 8767
        $script:portalStart = 2
        $script:portalFails = $false
        $script:steps = [Collections.Generic.List[string]]::new()
        Mock Get-MngPortalStart { $script:portalStart }
        Mock Set-MngServiceState {
            $script:steps.Add("$Name-$Running")
            if ($script:portalFails -and $Name -eq $script:PortalService) { throw 'The page is broken.' }
        }
        Mock Test-MngPortalListening { $true }
        Mock Set-Service {
            $script:steps.Add("$Name-$StartupType")
            if ($script:portalFails -and $Name -eq $script:PortalService) { throw 'The start type is refused.' }
        }
    }

    It 'stops the page before the staff app and does not open it with an unverified staff app' {
        Set-MngServiceRunning $false
        Set-MngServiceRunning $true
        ($script:steps -join ',') | Should BeExactly 'GSSGPortal-fixture-False,GSSGManager-fixture-False,GSSGManager-fixture-True'
    }

    It 'does not switch files while the page may still hold them' {
        $script:portalFails = $true
        { Set-MngServiceRunning $false } | Should Throw 'The page is broken.'
        ($script:steps -join ',') | Should BeExactly 'GSSGPortal-fixture-False'
    }

    It 'still stops a staff app that must stop when the page does not' {
        $script:portalFails = $true
        { Set-MngServiceRunning $false -Always } | Should Throw 'The page is broken.'
        ($script:steps -join ',') | Should BeExactly 'GSSGPortal-fixture-False,GSSGManager-fixture-False'
    }

    It 'opens the page and makes it automatic' {
        Start-MngPortal
        ($script:steps -join ',') | Should BeExactly 'GSSGPortal-fixture-Automatic,GSSGPortal-fixture-True'
    }

    It 'only warns when the page or its start type fails' {
        $script:portalFails = $true
        $warnings = Start-MngPortal 3>&1
        ($warnings | Out-String) | Should Match 'The employee page is not running'
        Set-MngAutoStart $true
        $script:steps[-1] | Should BeExactly 'GSSGManager-fixture-Automatic'
    }

    It 'leaves a page closed by an operator closed' {
        $script:portalStart = 4
        Start-MngPortal
        Set-MngAutoStart $false
        ($script:steps -join ',') | Should BeExactly 'GSSGManager-fixture-Manual'
    }

    It 'does not let a reboot start the page on half-switched files' {
        Set-MngAutoStart $false
        ($script:steps -join ',') | Should BeExactly 'GSSGManager-fixture-Manual,GSSGPortal-fixture-Manual'
    }

    It 'works on a server without the page' {
        $script:portalStart = $null
        Set-MngServiceRunning $false
        Set-MngServiceRunning $true
        Start-MngPortal
        Set-MngAutoStart $false
        ($script:steps -join ',') | Should BeExactly 'GSSGManager-fixture-False,GSSGManager-fixture-True,GSSGManager-fixture-Manual'
    }
}

Describe 'mng active checkout safeguards' {
    BeforeEach {
        Set-TestReleasePaths (Join-Path $TestDrive ('control-' + [Guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $script:ReleaseDir -Force | Out-Null
        $script:registration = New-TestRegistration
        $script:registrationUnreadable = $false
        $script:invalidConfig = $false
        Mock Get-MngNssmRegistration {
            if ($script:registrationUnreadable) { throw 'installed NSSM service registration could not be read' }
            return $script:registration
        }
        Mock Get-MngServiceIdentity { [pscustomobject]@{ State = 'stopped'; ListenerState = 'none' } }
        Mock Set-MngAutoStart {}
        Mock Build-Frontend { return @{ index_sha256 = 'development fixture' } }
        Mock Publish-Frontend {}
        Mock Set-MngServiceRunning {}
    }

    It 'rejects a standalone active-checkout publish before building' {
        { Invoke-Build } | Should Throw 'Standalone build cannot publish into the installed service checkout'
        Assert-MockCalled Build-Frontend -Scope It -Times 0 -Exactly
        Assert-MockCalled Publish-Frontend -Scope It -Times 0 -Exactly
    }

    It 'fails closed before building when registration is unreadable' {
        $script:registrationUnreadable = $true
        { Invoke-Build } | Should Throw 'registration could not be read'
        Assert-MockCalled Build-Frontend -Scope It -Times 0 -Exactly
    }

    It 'publishes for a development checkout not used by the service' {
        $serviceCheckout = Join-Path $TestDrive 'different-service-checkout'
        $script:registration.AppDirectory = $serviceCheckout
        $script:registration.Application = Join-Path $serviceCheckout 'venv/Scripts/python.exe'
        $script:registration.AppParameters = '"' + (Join-Path $serviceCheckout 'backend/serve.py') + '"'
        Invoke-Build
        Assert-MockCalled Build-Frontend -Scope It -Times 1 -Exactly
        Assert-MockCalled Publish-Frontend -Scope It -Times 1 -Exactly
    }

    It 'refuses start and restart but still allows stop for a <Result> deployment' -TestCases @(
        @{ Result = 'failed' }, @{ Result = 'running' }
    ) {
        param($Result)
        Write-MngState $script:ReceiptPath @{
            result = $Result; last_verified_sha = 'a' * 40; listener_pid = $null; listener_started_utc = $null
            updated_utc = $null; detail = $null
        }
        { Invoke-MngServiceCommand start } | Should Throw 'Recover it with mng deploy or mng update'
        { Invoke-MngServiceCommand restart } | Should Throw 'Recover it with mng deploy or mng update'
        Assert-MockCalled Set-MngServiceRunning -Scope It -Times 0 -Exactly
        Invoke-MngServiceCommand stop
        Assert-MockCalled Set-MngServiceRunning -Scope It -Times 1 -Exactly -ParameterFilter { -not $Running }
    }

    It 'stops with invalid release configuration without inspecting the listener or discarding release history' {
        $script:invalidConfig = $true
        $lastVerified = 'a' * 40
        Write-MngState $script:ReceiptPath @{
            result = 'verified'; last_verified_sha = $lastVerified
            listener_pid = 44; listener_started_utc = [datetime]::UtcNow.ToString('o')
            updated_utc = $null; detail = $null
        }
        Mock Wait-Healthy { throw 'Stop should not wait for readiness.' }

        Invoke-MngServiceCommand stop

        Assert-MockCalled Set-MngServiceRunning -Scope It -Times 1 -Exactly -ParameterFilter { -not $Running }
        Assert-MockCalled Get-MngNssmRegistration -Scope It -Times 0 -Exactly
        Assert-MockCalled Get-MngServiceIdentity -Scope It -Times 0 -Exactly
        Assert-MockCalled Wait-Healthy -Scope It -Times 0 -Exactly
        $receipt = Read-MngState $script:ReceiptPath
        $receipt.result | Should Be 'verified'
        $receipt.last_verified_sha | Should Be $lastVerified
        $receipt.listener_pid | Should BeNullOrEmpty
        $receipt.listener_started_utc | Should BeNullOrEmpty
    }

    It 'stops and warns without changing a malformed release receipt' {
        [IO.File]::WriteAllText($script:ReceiptPath, '{"result":')
        $before = [Convert]::ToBase64String([IO.File]::ReadAllBytes($script:ReceiptPath))

        $warnings = Invoke-MngServiceCommand stop 3>&1

        Assert-MockCalled Set-MngServiceRunning -Scope It -Times 1 -Exactly -ParameterFilter { -not $Running }
        ($warnings | Out-String) | Should Match 'Could not invalidate mng release metadata'
        [Convert]::ToBase64String([IO.File]::ReadAllBytes($script:ReceiptPath)) | Should BeExactly $before
    }

    It 'reports a service stop failure without changing the release receipt' {
        Write-MngState $script:ReceiptPath @{
            result = 'verified'; last_verified_sha = 'a' * 40
            listener_pid = 44; listener_started_utc = [datetime]::UtcNow.ToString('o')
            updated_utc = $null; detail = $null
        }
        $before = [Convert]::ToBase64String([IO.File]::ReadAllBytes($script:ReceiptPath))
        Mock Set-MngServiceRunning { throw 'Service controller could not stop.' }

        { Invoke-MngServiceCommand stop } | Should Throw 'Service controller could not stop.'
        [Convert]::ToBase64String([IO.File]::ReadAllBytes($script:ReceiptPath)) | Should BeExactly $before
    }
}
