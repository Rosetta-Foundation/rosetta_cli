# Windows PowerShell 5.1 or PowerShell 7. Use the same full commit for this script and its source.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision,
    [string]$Destination = (Join-Path $HOME 'Rosetta')
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:OS -ne 'Windows_NT') { throw 'Use this bootstrap in Windows PowerShell.' }
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
switch ($arch) {
    AMD64 {
        $nodeArch = 'x64'
        $nodeHash = '3602f2bb1a10f2cbab4c36886218a33c1ab3db87290e73b033c46c77147d0237'
        $bunArch = 'x64-baseline'
        $bunHash = '538f9c846355d9e847b2671bc00c47da4229a0befb24df3282b739770f3b475f'
    }
    ARM64 {
        $nodeArch = 'arm64'
        $nodeHash = '3958e4bb3f2d4ef37c938215dfc65a9d3c9d839b5060fec103bd2345fa78e951'
        $bunArch = 'aarch64'
        $bunHash = '89841f5a57f2348b67ec0839b718f4bf4ea7d07c371c9ba4b77b6c790f918953'
    }
    default { throw 'An x64 or ARM64 Windows computer is required.' }
}

function Get-RosettaFile([string]$Url, [string]$Path, [string]$Expected) {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Path -TimeoutSec 240
    if ($Expected -and (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Expected) {
        throw 'A runtime checksum did not match. Installation stopped.'
    }
}

function Find-RosettaClaude {
    foreach ($dir in @("$env:LOCALAPPDATA\Microsoft\WinGet\Links", "$HOME\.local\bin") + ($env:PATH -split ';')) {
        if ($dir -match '^[A-Za-z]:[\\/]') {
            $exe = Join-Path $dir 'claude.exe'
            if (Test-Path -LiteralPath $exe -PathType Leaf) { return $exe }
        }
    }
}

function Assert-RosettaLayout([string]$Root) {
    foreach ($file in @('runtime\node.exe','runtime\rosetta.cjs','Rosetta.cmd','History.cmd','Workspace\CLAUDE.md','Workspace\CHRONICLE.md','START.md')) {
        if (!(Test-Path -LiteralPath (Join-Path $Root $file) -PathType Leaf)) { throw "Incomplete installation. Missing $file." }
    }
}

function Test-RosettaInstall([string]$Root) {
    Assert-RosettaLayout $Root
    $node = Join-Path $Root 'runtime\node.exe'
    if ((Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash -ne $nodeHash) { throw 'Unexpected Node runtime.' }
    $cli = Join-Path $Root 'runtime\rosetta.cjs'
    $previous = $env:ROSETTA_WORKSPACE
    try {
        $env:ROSETTA_WORKSPACE = Join-Path $Root 'Workspace'
        $preview = & $node $cli chat --host claude --dry-run
        if ($LASTEXITCODE -ne 0) { throw 'Rosetta could not preview Claude Code.' }
        $plan = $preview | ConvertFrom-Json
        if ($plan.host -ne 'claude' -or $plan.argv[0] -ne (Find-RosettaClaude) -or $plan.cwd -ne $env:ROSETTA_WORKSPACE) {
            throw 'Unexpected command in the Claude preview.'
        }
    } finally { $env:ROSETTA_WORKSPACE = $previous }
}

$root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
if ($root -notmatch '^[A-Za-z]:[\\/]') { throw 'Choose a local Windows folder.' }
if (Test-Path -LiteralPath $root) {
    $marker = Join-Path $root 'runtime\revision.txt'
    if (!(Test-Path -LiteralPath $marker -PathType Leaf) -or (Get-Content -LiteralPath $marker -Raw).Trim() -ne $Revision) {
        throw 'Destination already exists. Choose a new empty location. No files changed.'
    }
    Assert-RosettaLayout $root
    Write-Host "Already installed. Your files were preserved. Open $root\Rosetta.cmd"
    return
}

$stage = Join-Path ([IO.Path]::GetDirectoryName($root)) ('.rosetta-' + [guid]::NewGuid().ToString('N'))
$oldPath = $env:PATH
$oldTls = [Net.ServicePointManager]::SecurityProtocol
try {
    [Net.ServicePointManager]::SecurityProtocol = $oldTls -bor [Net.SecurityProtocolType]::Tls12
    $out = Join-Path $stage 'app'
    $runtime = Join-Path $out 'runtime'
    $workspace = Join-Path $out 'Workspace'
    [void][IO.Directory]::CreateDirectory($runtime)
    [void][IO.Directory]::CreateDirectory($workspace)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Write-Host 'Fetching Rosetta, Node and Bun. No assistant is started.'
    $archive = Join-Path $stage 'source.zip'
    Get-RosettaFile "https://codeload.github.com/Rosetta-Foundation/rosetta_cli/zip/$Revision" $archive ''
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
    $src = Join-Path $stage "rosetta_cli-$Revision"
    $template = Join-Path $src 'bootstrap\windows'
    Get-RosettaFile "https://nodejs.org/dist/v24.19.0/win-$nodeArch/node.exe" (Join-Path $runtime 'node.exe') $nodeHash
    $zip = Join-Path $stage 'bun.zip'
    Get-RosettaFile "https://github.com/oven-sh/bun/releases/download/bun-v1.3.14/bun-windows-$bunArch.zip" $zip $bunHash
    $compiler = Join-Path $stage 'compiler'
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $compiler)
    $bun = @(Get-ChildItem -LiteralPath $compiler -Filter bun.exe -File -Recurse)
    if ($bun.Count -ne 1) { throw 'Unexpected compiler layout.' }
    $bunExe = $bun[0].FullName
    Push-Location -LiteralPath $src
    try {
        & $bunExe install --production --frozen-lockfile --ignore-scripts
        if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
        & $bunExe build src/index.ts --target=node --format=cjs --outfile (Join-Path $runtime 'rosetta.cjs')
        if ($LASTEXITCODE -ne 0) { throw 'Rosetta build failed.' }
    } finally { Pop-Location }
    Copy-Item -LiteralPath (Join-Path $template 'START.md') -Destination $out
    foreach ($name in @('Rosetta.cmd','History.cmd')) {
        $lines = [IO.File]::ReadAllLines((Join-Path $template $name))
        [IO.File]::WriteAllLines((Join-Path $out $name), $lines, [Text.Encoding]::ASCII)
    }
    foreach ($name in @('CLAUDE.md','CHRONICLE.md','.gitignore')) {
        Copy-Item -LiteralPath (Join-Path $template $name) -Destination $workspace
    }
    Set-Content -LiteralPath (Join-Path $runtime 'revision.txt') -Value $Revision -Encoding ASCII
    $env:PATH = "$env:LOCALAPPDATA\Microsoft\WinGet\Links;$HOME\.local\bin;$oldPath"
    if (!(Find-RosettaClaude)) {
        $winget = Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue
        if (!$winget) { throw 'Install Claude Code or Microsoft App Installer (WinGet), then rerun.' }
        Write-Host 'Installing Claude Code for this user via WinGet. Review any publisher prompts.'
        & ($winget.Source) install --exact --id Anthropic.ClaudeCode --source winget --scope user
        if ($LASTEXITCODE -ne 0 -or !(Find-RosettaClaude)) {
            throw 'Claude Code was not detected. Open a fresh PowerShell after installation and try again.'
        }
    }
    Test-RosettaInstall $out
    [IO.Directory]::Move($out, $root)
    Write-Host "Rosetta is ready. Read $root\START.md and open $root\Rosetta.cmd"
    Write-Host 'Use your own Claude subscription. Check /status and /usage before starting work.'
} finally {
    $env:PATH = $oldPath
    [Net.ServicePointManager]::SecurityProtocol = $oldTls
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
