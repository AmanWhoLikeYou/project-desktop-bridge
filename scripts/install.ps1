$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules;$env:PSModulePath"
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
if ($args.Count -ne 0 -and ($args.Count -ne 2 -or $args[0] -ne '--wsl' -or $args[1] -notmatch '^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$')) {
    throw 'Usage: install.cmd [--wsl Ubuntu]'
}

function Test-BridgeNode([string]$exe) {
    if (!$exe -or !(Test-Path -LiteralPath $exe -PathType Leaf)) { return $false }
    $npm = Join-Path (Split-Path -Parent $exe) 'node_modules\npm\bin\npm-cli.js'
    if (!(Test-Path -LiteralPath $npm -PathType Leaf)) { return $false }
    $version = & $exe -p "process.versions.node"
    return $LASTEXITCODE -eq 0 -and [version]$version -ge [version]'24.2.0'
}

function Get-BridgeNode {
    $found = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (Test-BridgeNode $found.Source) { return $found.Source }
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
    switch ($arch) {
        'AMD64' { $cpu = 'x64'; $sha = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc' }
        'ARM64' { $cpu = 'arm64'; $sha = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f' }
        default { throw 'Windows x64 or ARM64 is required.' }
    }
    $base = Join-Path $env:USERPROFILE '.local\share\project-desktop-bridge'
    $name = "node-v24.24.0-win-$cpu"
    $exe = Join-Path $base "$name\node.exe"
    if (Test-BridgeNode $exe) { return $exe }
    Write-Host 'Downloading a private copy of Node.js 24.24.0 ...'
    $stage = Join-Path $base ([guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Path $stage -Force | Out-Null
    $archive = Join-Path $stage "$name.zip"
    & curl.exe --fail --location --proto '=https' --retry 2 --output $archive "https://nodejs.org/dist/v24.24.0/$name.zip"
    if ($LASTEXITCODE -ne 0) { throw 'Node.js download failed.' }
    $hash = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($archive)
    try { $actual = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '') }
    finally { $stream.Dispose(); $hash.Dispose() }
    if ($actual -ne $sha) { throw 'Node.js checksum mismatch.' }
    & tar.exe -xf $archive -C $stage
    if ($LASTEXITCODE -ne 0) { throw 'Node.js extraction failed.' }
    [IO.Directory]::Move((Join-Path $stage $name), (Join-Path $base $name))
    Remove-Item -LiteralPath $archive
    Remove-Item -LiteralPath $stage
    if (!(Test-BridgeNode $exe)) { throw 'Node.js verification failed.' }
    return $exe
}

$node = Get-BridgeNode
if (!$env:CODEX_BIN -and (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue)) {
    $package = Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($package.InstallLocation) {
        $env:CODEX_BIN = Join-Path $package.InstallLocation 'app\resources\codex.exe'
    }
}
& $node (Join-Path $PSScriptRoot 'setup.mjs')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($args.Count -eq 2) {
    Write-Host "Installing in WSL ($($args[1])) ..."
    & wsl.exe --distribution $args[1] --cd $root --exec bash scripts/install-wsl.sh $node
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
Write-Host 'Installation complete. Restart Codex Desktop and Antigravity Desktop.'
