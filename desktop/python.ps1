# Populate the private CPython 3.13 x64 distribution. No system Python, pip,
# user site, registry or PATH changes are needed. Run from the desktop folder.
[CmdletBinding()]
param([string]$PythonDir = '.build/runtime/python')
$ErrorActionPreference = 'Stop'

$python = (Resolve-Path -LiteralPath $PythonDir).Path
foreach ($file in 'python.exe','python313.zip','python313._pth') {
    if (!(Test-Path -LiteralPath (Join-Path $python $file) -PathType Leaf)) {
        throw "Expected the CPython 3.13 embedded distribution in $python"
    }
}
$cache = Join-Path $PSScriptRoot '.cache\wheels'
New-Item -ItemType Directory -Force -Path $cache | Out-Null
$lock = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'python-wheels.json') -Raw | ConvertFrom-Json
if (!$lock) { throw 'Missing Python package lock' }

# Verify the entire wheel set before touching the embedded installation.
$wheels = foreach ($entry in $lock) {
    if ($entry.sha256 -notmatch '^[a-f0-9]{64}$' -or
        $entry.url -notmatch '^https://files\.pythonhosted\.org/packages/[a-f0-9]{2}/[a-f0-9]{2}/[a-f0-9]{60}/([a-z0-9_.+-]+-(?:any|win_amd64)\.whl)$') {
        throw "Invalid wheel lock entry: $($entry.url)"
    }
    $name = $Matches[1]
    $wheel = Join-Path $cache $name
    if (!(Test-Path -LiteralPath $wheel -PathType Leaf) -or
        (Get-FileHash -LiteralPath $wheel -Algorithm SHA256).Hash -ne $entry.sha256) {
        Write-Host "Downloading $name"
        curl.exe --fail --location --silent --show-error --retry 3 --connect-timeout 30 --max-time 600 --output "$wheel.part" $entry.url
        if ($LASTEXITCODE) { throw "Cannot download $name" }
        if ((Get-FileHash -LiteralPath "$wheel.part" -Algorithm SHA256).Hash -ne $entry.sha256) {
            throw "SHA-256 mismatch for $name"
        }
        Move-Item -LiteralPath "$wheel.part" -Destination $wheel -Force
    }
    $wheel
}

$lib = Join-Path $python 'Lib'
$site = Join-Path $lib 'site-packages'
$marker = Join-Path $site '.corelatex-wheels'
New-Item -ItemType Directory -Force -Path $lib | Out-Null
if ((Get-Item -LiteralPath $lib -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "Unexpected Python library path: $lib"
}
if (Test-Path -LiteralPath $site) {
    $old = Get-Item -LiteralPath $site -Force
    if ($old.FullName -ne $site -or ($old.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        !(Test-Path -LiteralPath $marker -PathType Leaf)) {
        throw "Refusing to replace an unmanaged Python package directory: $site"
    }
    Remove-Item -LiteralPath $old.FullName -Recurse -Force
}
New-Item -ItemType Directory -Path $site | Out-Null
Set-Content -LiteralPath $marker -Encoding ASCII -Value 'CoreLatex embedded Python'
foreach ($wheel in $wheels) {
    # Retain each wheel's .dist-info, license files, data and native DLLs.
    tar.exe -xf $wheel -C $site
    if ($LASTEXITCODE) { throw "Cannot extract $wheel" }
}
# Keep isolated mode: no 'import site', user-installed packages or .pth hooks.
Set-Content -LiteralPath (Join-Path $python 'python313._pth') -Encoding ASCII -Value @('python313.zip', '.', 'Lib\site-packages')
Write-Host "Installed $($wheels.Count) verified Python wheels in $site"
