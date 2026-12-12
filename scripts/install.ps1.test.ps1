#!/usr/bin/env pwsh
# Tests for the Windows installer: retained self-host port wiring, followed by
# the internal CLI release contract shared with scripts/install.test.sh.
#
# The installer used to derive the backend/frontend host port from .env with its
# own copy of the alias chain. Docker Compose gives the calling process
# environment precedence over .env, so any ambient PORT / BACKEND_PORT /
# API_PORT / SERVER_PORT / FRONTEND_PORT moved the published port while the
# installer kept probing and printing the file value (#6145).
#
# Here the docker stub plays Compose: it answers `port` from the same resolution
# Compose performs — environment first, then .env. The installer must take that
# answer as given for both the health check and the summary, which a .env-only
# derivation cannot do because the two disagree in every ambient case below.
# That real Compose resolves this way is proven against real `docker compose
# config` in scripts/selfhost-config.test.sh.

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path (Split-Path $PSCommandPath -Parent) -Parent
$InstallerPath = Join-Path $RepoRoot "scripts/install.ps1"
$PowerShellPath = (Get-Process -Id $PID).Path

# install.ps1 resolves its default install directory from USERPROFILE at load
# time. Provide one so these tests also run on a non-Windows agent.
if (-not $env:USERPROFILE) { $env:USERPROFILE = [System.IO.Path]::GetTempPath() }

function Fail-Test {
    param([string]$Message)
    Write-Host "FAIL: $Message" -ForegroundColor Red
    exit 1
}

# install.ps1 dispatches at the bottom on import, so load only the definitions.
function Get-InstallerDefinitions {
    $source = Get-Content -Raw -Path $InstallerPath
    $marker = "# Entry point"
    $index = $source.IndexOf($marker)
    if ($index -lt 0) {
        Fail-Test "could not find the entry-point marker in install.ps1"
    }
    # Trim back to the comment banner that precedes the marker.
    $banner = $source.LastIndexOf("# ---", $index)
    if ($banner -ge 0) { $index = $banner }
    return $source.Substring(0, $index)
}

# ---------------------------------------------------------------------------
# 1. install.ps1 must parse, and must no longer derive ports from .env
# ---------------------------------------------------------------------------
$parseErrors = $null
# Parse the file directly: Windows PowerShell 5.1 reads BOM-less files as ANSI,
# unlike PowerShell 7. Decoding as UTF-8 first would hide regressions like #8660.
[System.Management.Automation.Language.Parser]::ParseFile($InstallerPath, [ref]$null, [ref]$parseErrors) | Out-Null
if ($parseErrors) {
    $parseErrors | ForEach-Object { Write-Host "  $($_.Message) (line $($_.Extent.StartLineNumber))" }
    Fail-Test "install.ps1 has parse errors"
}

$installerSource = Get-Content -Raw -Path $InstallerPath
foreach ($banned in @("Get-SelfHostBackendPort", "Get-SelfHostFrontendPort", "Get-EnvFileValue")) {
    if ($installerSource -match [regex]::Escape($banned)) {
        Fail-Test "install.ps1 must not re-derive host ports from .env (found $banned)"
    }
}
foreach ($required in @(
        'Get-ComposePublishedPort -Service "backend" -ContainerPort 8080',
        'Get-ComposePublishedPort -Service "frontend" -ContainerPort 3000',
        'http://localhost:$($script:SelfHostBackendPort)/health')) {
    if ($installerSource -notmatch [regex]::Escape($required)) {
        Fail-Test "install.ps1 is missing the Compose-published-port wiring: $required"
    }
}

# ---------------------------------------------------------------------------
# 2. Get-ComposePublishedPort parses what `docker compose port` returns
# ---------------------------------------------------------------------------
$definitions = Get-InstallerDefinitions

$portReaderCases = @(
    @{ Label = "loopback binding"; Output = @("127.0.0.1:9500"); Expected = "9500" }
    @{ Label = "wildcard binding"; Output = @("0.0.0.0:9600"); Expected = "9600" }
    @{ Label = "trailing blank line"; Output = @("127.0.0.1:9700", ""); Expected = "9700" }
    @{ Label = "no output"; Output = @(); Expected = $null }
    @{ Label = "non-numeric"; Output = @("127.0.0.1:notaport"); Expected = $null }
)

foreach ($case in $portReaderCases) {
    $script:stubOutput = $case.Output
    $result = & {
        Invoke-Expression $definitions
        function docker {
            $global:LASTEXITCODE = 0
            return $script:stubOutput
        }
        Get-ComposePublishedPort -Service "backend" -ContainerPort 8080
    }
    if ($result -ne $case.Expected) {
        Fail-Test "Get-ComposePublishedPort [$($case.Label)]: expected '$($case.Expected)' got '$result'"
    }
}

# A failing `docker compose port` must produce no port, not a guess.
$failureResult = & {
    Invoke-Expression $definitions
    function docker {
        $global:LASTEXITCODE = 1
        return @()
    }
    Get-ComposePublishedPort -Service "backend" -ContainerPort 8080
}
if ($null -ne $failureResult) {
    Fail-Test "Get-ComposePublishedPort must return null when docker compose port fails, got '$failureResult'"
}

# ---------------------------------------------------------------------------
# 3. End to end: the probed URL and the printed URLs are the published ports
# ---------------------------------------------------------------------------
$cases = @(
    @{ Label = "defaults"; Env = @{}; Mutation = $null; Backend = "8080"; Frontend = "3000" }
    @{ Label = "env-file PORT"; Env = @{}; Mutation = @{ PORT = "9100" }; Backend = "9100"; Frontend = "3000" }
    @{ Label = "env-file BACKEND_PORT"; Env = @{}; Mutation = @{ BACKEND_PORT = "9200" }; Backend = "9200"; Frontend = "3000" }
    @{ Label = "env-file API_PORT"; Env = @{}; Mutation = @{ API_PORT = "9300" }; Backend = "9300"; Frontend = "3000" }
    @{ Label = "env-file SERVER_PORT"; Env = @{}; Mutation = @{ SERVER_PORT = "9400" }; Backend = "9400"; Frontend = "3000" }
    @{ Label = "env-file FRONTEND_PORT"; Env = @{}; Mutation = @{ FRONTEND_PORT = "3100" }; Backend = "8080"; Frontend = "3100" }
    @{ Label = "ambient PORT beats .env"; Env = @{ PORT = "9500" }; Mutation = @{ PORT = "9100" }; Backend = "9500"; Frontend = "3000" }
    @{ Label = "ambient BACKEND_PORT beats .env"; Env = @{ BACKEND_PORT = "9600" }; Mutation = @{ PORT = "9100" }; Backend = "9600"; Frontend = "3000" }
    @{ Label = "ambient API_PORT beats .env"; Env = @{ API_PORT = "9700" }; Mutation = @{ PORT = "9100" }; Backend = "9700"; Frontend = "3000" }
    @{ Label = "ambient SERVER_PORT beats .env"; Env = @{ SERVER_PORT = "9800" }; Mutation = @{ PORT = "9100" }; Backend = "9800"; Frontend = "3000" }
    @{ Label = "ambient FRONTEND_PORT beats .env"; Env = @{ FRONTEND_PORT = "3200" }; Mutation = @{ FRONTEND_PORT = "3100" }; Backend = "8080"; Frontend = "3200" }
    # An explicitly empty higher-priority alias contributes no port, so the chain
    # continues. Expressed through .env because whether an *ambient* empty value
    # survives into a child process is platform-dependent; the Bash suite covers
    # the ambient-empty case on POSIX.
    @{ Label = "env-file empty BACKEND_PORT falls back"; Env = @{}; Mutation = @{ BACKEND_PORT = ""; PORT = "9100" }; Backend = "9100"; Frontend = "3000" }
)

$runnerScript = Join-Path ([System.IO.Path]::GetTempPath()) "multica-install-ps1-case.ps1"

# Each case runs in its own process using the current PowerShell host, so the
# Windows PowerShell 5.1 suite cannot silently delegate its cases to PowerShell 7.
# install.ps1 uses `exit` on failure, and
# a child process is also the only way to control the ambient environment
# cleanly rather than inheriting a CI runner's PORT.
@'
param(
    [string]$InstallerPath,
    [string]$WorkDir,
    [string]$ProbeLog
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not $env:USERPROFILE) { $env:USERPROFILE = [System.IO.Path]::GetTempPath() }
$env:MULTICA_INSTALL_DIR = $WorkDir
$env:MULTICA_SELFHOST_REF = "main"

$source = Get-Content -Raw -Path $InstallerPath
$index = $source.IndexOf("# Entry point")
$banner = $source.LastIndexOf("# ---", $index)
if ($banner -ge 0) { $index = $banner }
Invoke-Expression $source.Substring(0, $index)

function Get-EnvFilePortValue {
    param([string]$Key)
    $line = Get-Content (Join-Path $WorkDir ".env") |
        Where-Object { $_ -match "^$Key=" } |
        Select-Object -Last 1
    if (-not $line) { return $null }
    return $line.Substring($Key.Length + 1)
}

# Compose resolution: the process environment wins over .env.
function Resolve-ComposeValue {
    param([string]$Key)
    $fromEnv = [System.Environment]::GetEnvironmentVariable($Key)
    if ($null -ne $fromEnv) { return $fromEnv }
    return Get-EnvFilePortValue -Key $Key
}

function Get-StubBackendPort {
    foreach ($key in @("BACKEND_PORT", "API_PORT", "SERVER_PORT", "PORT")) {
        $value = Resolve-ComposeValue -Key $key
        if (-not [string]::IsNullOrEmpty($value)) { return $value }
    }
    return "8080"
}

function Get-StubFrontendPort {
    $value = Resolve-ComposeValue -Key "FRONTEND_PORT"
    if (-not [string]::IsNullOrEmpty($value)) { return $value }
    return "3000"
}

# Stand in for the external commands the installer shells out to.
function docker {
    $global:LASTEXITCODE = 0
    $args_ = @($args)
    if ($args_.Count -ge 1 -and $args_[0] -eq "info") { return }
    if ($args_.Count -ge 1 -and $args_[0] -eq "compose") {
        if ($args_ -contains "port") {
            if ($args_ -contains "backend") { return "127.0.0.1:$(Get-StubBackendPort)" }
            if ($args_ -contains "frontend") { return "127.0.0.1:$(Get-StubFrontendPort)" }
            $global:LASTEXITCODE = 1
            return
        }
        if ($args_ -contains "version") { return "2.30.0" }
    }
    return
}

function git { $global:LASTEXITCODE = 0 }

# Record every probed URL instead of making a request.
function Invoke-WebRequest {
    param(
        [Parameter(Position = 0)][string]$Uri,
        [switch]$UseBasicParsing,
        [int]$TimeoutSec
    )
    Add-Content -Path $ProbeLog -Value $Uri
    if ($env:MULTICA_TEST_HEALTH_UNAVAILABLE -and $Uri -like "*/health") {
        throw "connection refused"
    }
    return [pscustomobject]@{ StatusCode = 200 }
}

# The health-check retry loop must not actually wait in tests.
function Start-Sleep { }

# The CLI install itself is out of scope for the port contract.
function Install-Cli { }
function Test-Docker { }

Start-LocalInstall
'@ | Set-Content -Path $runnerScript -Encoding UTF8

$cases += @{ Label = "health timeout"; Mutation = $null; Env = @{ MULTICA_TEST_HEALTH_UNAVAILABLE = "1" }; Backend = "8080"; Frontend = "3000" }

foreach ($case in $cases) {
    $workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("multica-ps1-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path (Join-Path $workDir ".git") -Force | Out-Null

    $envLines = @(
        "PORT=8080"
        "# BACKEND_PORT=8080"
        "# API_PORT=8080"
        "# SERVER_PORT=8080"
        "FRONTEND_PORT=3000"
        "JWT_SECRET=change-me-in-production"
        "POSTGRES_PASSWORD=multica"
    )
    if ($case.Mutation) {
        foreach ($key in $case.Mutation.Keys) {
            $value = $case.Mutation[$key]
            $envLines = $envLines | ForEach-Object {
                if ($_ -match "^#?\s*$key=") { "$key=$value" } else { $_ }
            }
        }
    }
    $envLines | Set-Content -Path (Join-Path $workDir ".env") -Encoding UTF8
    Copy-Item (Join-Path $workDir ".env") (Join-Path $workDir ".env.example")
    New-Item -ItemType File -Path (Join-Path $workDir "docker-compose.selfhost.yml") -Force | Out-Null

    $probeLog = Join-Path $workDir "probes.log"
    New-Item -ItemType File -Path $probeLog -Force | Out-Null

    # Control the ambient environment explicitly so a CI runner's own PORT
    # cannot leak into the matrix. Absent must mean absent: an empty string is a
    # different input, and the chain treats it as "set but no value".
    $portVars = @("PORT", "BACKEND_PORT", "API_PORT", "SERVER_PORT", "FRONTEND_PORT", "MULTICA_TEST_HEALTH_UNAVAILABLE")
    $previous = @{}
    foreach ($key in $portVars) {
        $previous[$key] = [System.Environment]::GetEnvironmentVariable($key)
        if ($case.Env.ContainsKey($key)) {
            Set-Item -Path "Env:$key" -Value $case.Env[$key]
        } else {
            Remove-Item -Path "Env:$key" -ErrorAction SilentlyContinue
        }
    }

    try {
        $output = & $PowerShellPath -NoProfile -File $runnerScript -InstallerPath $InstallerPath -WorkDir $workDir -ProbeLog $probeLog 2>&1
        $exitCode = $LASTEXITCODE
    } finally {
        foreach ($key in $portVars) {
            if ($null -eq $previous[$key]) {
                Remove-Item -Path "Env:$key" -ErrorAction SilentlyContinue
            } else {
                Set-Item -Path "Env:$key" -Value $previous[$key]
            }
        }
    }

    $rendered = ($output | Out-String)
    if ($exitCode -ne 0) {
        Write-Host $rendered
        Fail-Test "[$($case.Label)] install.ps1 exited $exitCode"
    }

    $probed = (Get-Content $probeLog | Select-Object -First 1)
    $probedPort = if ($probed -match "localhost:(\d+)/health") { $Matches[1] } else { $null }
    $printedBackend = if ($rendered -match "Backend:\s+http://localhost:(\d+)") { $Matches[1] } else { $null }
    $printedFrontend = if ($rendered -match "Frontend:\s+http://localhost:(\d+)") { $Matches[1] } else { $null }

    if ($probedPort -ne $case.Backend -or $printedBackend -ne $case.Backend -or $printedFrontend -ne $case.Frontend) {
        Write-Host $rendered
        Write-Host "  compose published:   backend=$($case.Backend) frontend=$($case.Frontend)"
        Write-Host "  health check probed: $probedPort"
        Write-Host "  printed:             backend=$printedBackend frontend=$printedFrontend"
        Fail-Test "[$($case.Label)] installer ports disagree with the port Compose published"
    }

    if ($case.Env.ContainsKey("MULTICA_TEST_HEALTH_UNAVAILABLE")) {
        if ($rendered -match "Labrastro server is running" -or
            $rendered -notmatch "Backend readiness was not confirmed" -or
            $rendered -notmatch "did not pass its health check" -or
            $rendered -notmatch "docker compose -f docker-compose.selfhost.yml logs" -or
            @(Get-Content $probeLog).Count -ne 45) {
            Write-Host $rendered
            Fail-Test "[$($case.Label)] expected a health timeout and recovery instructions"
        }
    } elseif ($rendered -notmatch "Labrastro server is running and CLI is ready!") {
        Write-Host $rendered
        Fail-Test "[$($case.Label)] expected a ready backend"
    }

    Remove-Item $workDir -Recurse -Force -ErrorAction SilentlyContinue
}

Remove-Item $runnerScript -Force -ErrorAction SilentlyContinue
Write-Host "install.ps1 port tests passed" -ForegroundColor Green

# CLI fixtures intercept every network, architecture and executable boundary.
# The archive and file replacement are real; no installed user CLI is executed.
function Assert-Equal($Actual, $Expected, [string]$Label) {
    if ($Actual -cne $Expected) { Fail-Test "$Label`: expected '$Expected', got '$Actual'" }
}

& {
    Invoke-Expression $definitions
    Assert-Equal $RepoUrl 'https://github.com/AstralSolipsism/multica.git' 'fork source'
    Assert-Equal $DownloadBase 'https://multica.outlune.com/downloads' 'default download source'
    foreach ($signal in @('AMD64', 'X64', '9', 'X86_64')) { Assert-Equal (Convert-ToCliArch $signal) 'amd64' $signal }
    foreach ($signal in @('ARM64', 'AARCH64', '12')) { Assert-Equal (Convert-ToCliArch $signal) 'arm64' $signal }
    Assert-Equal (Convert-ToCliArch 'x86') $null 'unsupported processor'
    function Get-CimInstance { [pscustomobject]@{ Architecture = 12 } }
    Assert-Equal (Get-WindowsCliArch) 'arm64' 'native ARM64 beats emulation'
    function Get-CimInstance { [pscustomobject]@{ Architecture = 9 } }
    Assert-Equal (Get-WindowsCliArch) 'amd64' 'native x64'
    function git {
        $global:LASTEXITCODE = 0
        if ($args[0] -eq 'fetch' -and ($args -notcontains $RepoUrl)) { Fail-Test 'fetch must explicitly use the fork' }
    }
    Checkout-ServerRef 'v0.4.43-labrastro.10'
    function multica {
        $global:LASTEXITCODE = 0
        Assert-Equal $args[0] '--version' 'version command'
        "multica v0.4.43-labrastro.10 (commit: fixture, built: fixture)"
    }
    Assert-Equal (Get-InstalledCliVersion) 'v0.4.43-labrastro.10' 'version retains revision'
    function multica { $global:LASTEXITCODE = 0; 'multica v0.4.43-labrastro.10-dirty (commit: fixture)' }
    Assert-Equal (Get-InstalledCliVersion) 'v0.4.43-labrastro.10-dirty' 'version retains dirty suffix'
    foreach ($invalid in @('dev', '0.0.0', 'v0.0.0-labrastro.1', 'v0.4.43-labrastro.0', 'v0.4.43-labrastro.01', 'v0.04.43-labrastro.1', 'v0.4.43-labrastro.1-dirty', 'v0.4.43-labrastro.1-2-gabcdef', 'v0.4.43-beta.1', 'v0.4.43-labrastro.1+build')) {
        Assert-Equal @(Get-ReleaseParts $invalid).Count 0 "invalid version $invalid"
    }
    Assert-Equal (Test-NewerVersion '0.4.43-labrastro.18446744073709551616' '0.4.43-labrastro.18446744073709551615') $true 'large numeric revision'
}

$cliCases = @(
    @{ Name = 'new x64'; Mode = 'success'; Arch = 'amd64'; Current = '' }
    @{ Name = 'new arm64'; Mode = 'success'; Arch = 'arm64'; Current = '' }
    @{ Name = 'numeric revision'; Mode = 'success'; Current = 'v0.4.43-labrastro.9' }
    @{ Name = 'base bump'; Mode = 'success'; Current = 'v0.4.42-labrastro.99' }
    @{ Name = 'legacy migration'; Mode = 'success'; Current = 'v0.4.43' }
    @{ Name = 'legacy archive'; Mode = 'legacy' }
    @{ Name = 'byte checksum response'; Mode = 'bytes' }
    @{ Name = 'binary checksum'; Mode = 'binary-checksum' }
    @{ Name = 'same version'; Mode = 'unchanged'; Current = '0.4.43-labrastro.10' }
    @{ Name = 'newer installed'; Mode = 'unchanged'; Current = 'v0.4.43-labrastro.11' }
    @{ Name = 'newer base'; Mode = 'unchanged'; Current = 'v0.4.44-labrastro.1' }
    @{ Name = 'dirty protected'; Mode = 'dev'; Current = 'v0.4.43-labrastro.9-dirty' }
    @{ Name = 'describe protected'; Mode = 'dev'; Current = 'v0.4.43-labrastro.9-2-gabcdef' }
    @{ Name = 'PATH older target dirty'; Mode = 'dev'; Current = 'v0.4.43-labrastro.10-dirty'; PathVersion = 'v0.4.43-labrastro.9' }
    @{ Name = 'PATH older target newer'; Mode = 'unchanged'; Current = 'v0.4.43-labrastro.11'; PathVersion = 'v0.4.43-labrastro.9' }
    @{ Name = 'PATH older target same'; Mode = 'unchanged'; Current = 'v0.4.43-labrastro.10'; PathVersion = 'v0.4.43-labrastro.9' }
    @{ Name = 'PATH older target newer base'; Mode = 'unchanged'; Current = 'v0.4.44-labrastro.1'; PathVersion = 'v0.4.43-labrastro.9' }
    @{ Name = 'PATH newer target older'; Mode = 'success'; Current = 'v0.4.43-labrastro.9'; PathVersion = 'v0.4.43-labrastro.11' }
    @{ Name = 'PATH dev target older'; Mode = 'success'; Current = 'v0.4.43-labrastro.9'; PathVersion = 'dev' }
    @{ Name = 'PATH newer target missing'; Mode = 'success'; Current = ''; PathVersion = 'v0.4.43-labrastro.11' }
)
foreach ($mode in @('missing-checksum', 'missing-entry', 'malformed-checksum', 'duplicate', 'missing-archive', 'bad-checksum', 'wrong-version', 'missing-binary', 'invalid-archive', 'copy-failure', 'swap-failure', 'metadata-failure')) {
    $cliCases += @{ Name = $mode; Mode = $mode }
}
foreach ($tag in @('v0.4.43', 'v0.0.0-labrastro.1', 'v0.4.43-labrastro.0', 'v0.4.43-labrastro.01', 'v0.4.43-labrastro.10-dirty', 'v0.4.43-labrastro.10-2-gabc', '../bad')) {
    $cliCases += @{ Name = "invalid $tag"; Mode = 'invalid-version'; Tag = $tag }
}

foreach ($case in $cliCases) {
    if (-not $case.ContainsKey('Arch')) { $case.Arch = 'amd64' }
    if (-not $case.ContainsKey('Current')) { $case.Current = '0.4.43-labrastro.9' }
    if (-not $case.ContainsKey('PathVersion')) { $case.PathVersion = $case.Current }
    if (-not $case.ContainsKey('Tag')) { $case.Tag = 'v0.4.43-labrastro.10' }
    $caseDir = Join-Path ([IO.Path]::GetTempPath()) ('labrastro-cli-' + [guid]::NewGuid().ToString('N'))
    $binDir = Join-Path $caseDir 'bin'
    $payloadDir = Join-Path $caseDir 'payload'
    $pathBinDir = Join-Path $caseDir 'path-bin'
    New-Item -ItemType Directory -Path $binDir, $payloadDir, $pathBinDir | Out-Null
    $target = Join-Path $binDir 'multica.exe'
    $pathTarget = Join-Path $pathBinDir 'multica.exe'
    $archive = Join-Path $caseDir 'fixture.zip'
    $reported = if ($case.Mode -eq 'wrong-version') { '0.4.43-labrastro.9' } else { '0.4.43-labrastro.10' }
    $entry = if ($case.Mode -eq 'missing-binary') { 'README' } else { 'multica.exe' }
    [IO.File]::WriteAllText((Join-Path $payloadDir $entry), $reported)
    Compress-Archive -Path (Join-Path $payloadDir $entry) -DestinationPath $archive
    if ($case.Mode -eq 'invalid-archive') { [IO.File]::WriteAllText($archive, 'not an archive') }
    if ($case.Current) { [IO.File]::WriteAllText($target, $case.Current) }
    if ($case.PathVersion) { [IO.File]::WriteAllText($pathTarget, $case.PathVersion) }
    $originalBinDir = $env:MULTICA_BIN_DIR
    $env:MULTICA_BIN_DIR = $binDir
    try {
        & {
            Invoke-Expression $definitions
            $DownloadBase = 'https://mirror.example.test/downloads'
            $requests = [Collections.Generic.List[string]]::new()
            function Test-CommandExists { param($Name) return $Name -eq 'multica' -and ((Test-Path $pathTarget) -or (Test-Path $target)) }
            function Get-WindowsCliArch { return $case.Arch }
            function Add-ToUserPath { param($Dir) Assert-Equal $Dir $binDir 'PATH install directory' }
            function Get-InstalledCliVersion {
                param([string]$Path = 'multica')
                if ($Path -eq 'multica') { return [IO.File]::ReadAllText($pathTarget) }
                # Execute the selected existing or staged binary, independently of PATH.
                if (-not $Path.EndsWith('multica.exe')) { Fail-Test "wrong version probe path $Path" }
                return [IO.File]::ReadAllText($Path)
            }
            function Invoke-RestMethod {
                param($Uri, $ErrorAction)
                $requests.Add($Uri)
                Assert-Equal $Uri "$DownloadBase/latest.json" 'metadata URL'
                if ($case.Mode -eq 'metadata-failure') { throw 'fixture metadata unavailable' }
                return [pscustomobject]@{ version = $case.Tag }
            }
            $asset = if ($case.Mode -eq 'legacy') { "multica_windows_$($case.Arch).zip" } else { "multica-cli-$($case.Tag.Substring(1))-windows-$($case.Arch).zip" }
            function Invoke-WebRequest {
                param($Uri, $OutFile, [switch]$UseBasicParsing, $ErrorAction)
                $requests.Add($Uri)
                $baseUrl = "$DownloadBase/cli/$($case.Tag)"
                if ($Uri -eq "$baseUrl/checksums.txt") {
                    if ($case.Mode -eq 'missing-checksum') { throw 'fixture missing checksums' }
                    $hash = (Get-FileHash $archive -Algorithm SHA256).Hash
                    $name = $asset
                    switch ($case.Mode) {
                        'bad-checksum' { $hash = '0' * 64 }
                        'malformed-checksum' { $hash = 'bad' }
                        'missing-entry' { $name += '.extra' }
                        'binary-checksum' { $name = "*$name" }
                    }
                    $manifest = "$hash  $name`n"
                    if ($case.Mode -eq 'duplicate') { $manifest += $manifest }
                    if ($case.Mode -eq 'bytes') { return [pscustomobject]@{ Content = [Text.Encoding]::UTF8.GetBytes($manifest) } }
                    return [pscustomobject]@{ Content = $manifest }
                }
                Assert-Equal $Uri "$baseUrl/$asset" 'archive URL'
                if ($case.Mode -eq 'missing-archive') { throw 'fixture missing archive' }
                Copy-Item -LiteralPath $archive -Destination $OutFile
            }
            function Copy-Item {
                param($LiteralPath, $Destination)
                if ($case.Mode -eq 'copy-failure' -and (Split-Path $Destination -Leaf) -like 'multica-install-*') {
                    [IO.File]::WriteAllText($Destination, 'partial')
                    throw 'fixture copy failed'
                }
                Microsoft.PowerShell.Management\Copy-Item -LiteralPath $LiteralPath -Destination $Destination
            }
            function Move-Item {
                param($LiteralPath, $Destination)
                if ($case.Mode -eq 'swap-failure' -and (Split-Path $LiteralPath -Leaf) -like 'multica-install-*') { throw 'fixture swap failed' }
                Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination
            }
            $caught = $null
            try { Install-Cli } catch { $caught = $_ }
            $succeeds = $case.Mode -in @('success', 'legacy', 'bytes', 'binary-checksum', 'unchanged')
            if (($null -eq $caught) -ne $succeeds) { Fail-Test "$($case.Name): unexpected result $caught" }
            $expectedBytes = if ($succeeds -and $case.Mode -ne 'unchanged') { $reported } else { $case.Current }
            Assert-Equal ([IO.File]::ReadAllText($target)) $expectedBytes "$($case.Name) installation"
            if ($case.PathVersion) { Assert-Equal ([IO.File]::ReadAllText($pathTarget)) $case.PathVersion "$($case.Name) PATH installation preserved" }
            $expectedRequests = switch ($case.Mode) {
                'dev' { 0 }
                { $_ -in @('unchanged', 'invalid-version', 'metadata-failure') } { 1 }
                { $_ -in @('missing-checksum', 'missing-entry', 'malformed-checksum', 'duplicate') } { 2 }
                default { 3 }
            }
            Assert-Equal $requests.Count $expectedRequests "$($case.Name) request count"
            Assert-Equal @(Get-ChildItem $binDir -Filter 'multica-install-*').Count 0 'staging cleanup'
            Assert-Equal (Test-Path "$target.old") $false 'backup cleanup or rollback'
            Write-Host "PASS $($case.Name)"
        }
    } finally {
        $env:MULTICA_BIN_DIR = $originalBinDir
        Remove-Item -LiteralPath $caseDir -Recurse -Force
    }
}
Write-Host 'Labrastro internal install.ps1 tests passed' -ForegroundColor Green
