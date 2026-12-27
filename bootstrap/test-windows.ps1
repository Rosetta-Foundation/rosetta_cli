# Run in a clean Windows CI job. Never sign in or start a real assistant.
param([Parameter(Mandatory)][string]$Revision)
$ErrorActionPreference = 'Stop'
$stage = Join-Path $env:TEMP ('rosetta test ' + [guid]::NewGuid().ToString('N'))
$root = Join-Path $stage 'Local install'
$script = Join-Path $PSScriptRoot 'windows.ps1'
$oldPath = $env:PATH
$oldLocal = $env:LOCALAPPDATA
$oldKey = $env:ANTHROPIC_API_KEY
try {
    $env:LOCALAPPDATA = $stage
    $bin = Join-Path $stage 'Microsoft\WinGet\Links'
    [void][IO.Directory]::CreateDirectory($bin)
    $sentinel = Join-Path $bin 'claude.exe'
    Copy-Item -LiteralPath "$env:SystemRoot\System32\whoami.exe" -Destination $sentinel
    $env:PATH = "$bin;$oldPath"
    & $script -Revision $Revision -Destination $root
    $cli = Join-Path $root 'runtime\rosetta.cjs'
    $node = Join-Path $root 'runtime\node.exe'
    $help = & $node $cli help
    if ($LASTEXITCODE -ne 0 -or !($help -match 'rosetta archive')) { throw 'Missing archive command.' }
    $note = Join-Path $root 'Workspace\CHRONICLE.md'
    Add-Content -LiteralPath $note -Value 'Synthetic test note.'
    $digest = (Get-FileHash -LiteralPath $note).Hash
    & $script -Revision $Revision -Destination $root
    if ((Get-FileHash -LiteralPath $note).Hash -ne $digest) { throw 'Repeat changed notes.' }
    try {
        & $script -Revision $Revision -Destination $bin
        throw 'Failed to reject occupied directory.'
    } catch {
        if ($_.Exception.Message -notlike 'Destination already exists*') { throw }
    }
    $launcher = Join-Path $root 'Rosetta.cmd'
    $env:ANTHROPIC_API_KEY = 'synthetic'
    $blocked = 'x' | & $launcher
    if ($LASTEXITCODE -eq 0 -or !($blocked -match 'External authentication')) { throw 'Key guard failed.' }
    $env:ANTHROPIC_API_KEY = $null
    $id = & "$env:SystemRoot\System32\whoami.exe"
    $result = & $launcher
    if ($LASTEXITCODE -ne 0 -or $result -notcontains $id) { throw 'Stub launcher failed.' }
    if (Get-ChildItem -LiteralPath $stage -Filter '.rosetta-*') { throw 'Staging folder retained.' }
} finally {
    $env:PATH = $oldPath
    $env:LOCALAPPDATA = $oldLocal
    $env:ANTHROPIC_API_KEY = $oldKey
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
