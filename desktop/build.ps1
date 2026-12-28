[CmdletBinding()]
param([switch]$ReuseRuntime, [switch]$NoPackage)
$ErrorActionPreference = 'Stop'
$oldDesktop = $env:VITE_CORELATEX_DESKTOP
function Assert-Exit([string]$stage) {
    if ($LASTEXITCODE -ne 0) { throw "$stage failed ($LASTEXITCODE)" }
}
function Copy-Tree([string]$from, [string]$to) {
    robocopy.exe $from $to /E /MT:8 /R:1 /W:1 /XJ /NFL /NDL /NJH /NJS /NP /XD .bin __pycache__ /XF *.pyc *.map
    if ($LASTEXITCODE -gt 7) { throw "Cannot copy $from" }
}
Push-Location $PSScriptRoot
try {
    if (!$ReuseRuntime) { & ./prepare.ps1 }
    # Whitelist the application runtime. Development caches can contain all
    # optional environments, but new installations must start without them.
    if (!(Test-Path '.build/runtime/node/node.exe')) { throw 'Prepare the application runtime first.' }
    New-Item -ItemType Directory -Force out | Out-Null
    $node = (Resolve-Path '.build/runtime/node/node.exe').Path
    if (!(Test-Path ../web/node_modules/vite/bin/vite.js) -or !(Test-Path ../server/node_modules/better-sqlite3)) {
        throw 'Run npm ci in server and web with Windows Node 24 x64 first.'
    }
    & $node -e "require('../server/node_modules/better-sqlite3')(':memory:').close()"
    Assert-Exit 'Node native ABI check'
    $env:VITE_CORELATEX_DESKTOP = '1'
    Push-Location ../web
    try {
        & $node node_modules/vite/bin/vite.js build --outDir ../desktop/.build/web/dist --emptyOutDir
        Assert-Exit 'Desktop UI build'
    } finally { Pop-Location }
    if (Get-ChildItem .build/web/dist/assets -Name | Where-Object { $_ -match '^(LoginView|AdminView|ProjectAgentTokens|yjs)-' }) {
        throw 'Server-only frontend chunk in desktop package'
    }
    # Bundle a clean copy of the local service. Runtime assets keep their paths.
    if ((Get-Item -LiteralPath .build -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Unexpected build directory'
    }
    $staging = Join-Path (Resolve-Path .build).Path 'server'
    if (Test-Path -LiteralPath $staging) {
        $target = Get-Item -LiteralPath $staging -Force
        if ($target.FullName -ne (Join-Path $PSScriptRoot '.build\server') -or
            ($target.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected build directory' }
        Remove-Item -LiteralPath $target.FullName -Recurse -Force
    }
    Copy-Tree '../server/src' '.build/server/src'
    if (!(Test-Path -LiteralPath '../server/mcp/corelatex-mcp.mjs')) { throw 'Missing CoreLatex-MCP plugin' }
    Copy-Tree '../server/mcp' '.build/server/mcp'
    Copy-Tree '../server/node_modules' '.build/server/node_modules'
    Copy-Item ../server/package.json .build/server/package.json
    & $node server-bundle.mjs
    Assert-Exit 'Desktop backend bundle'
    # The host loads desktop.mjs and its .mjs chunks. Only discard the input
    # JavaScript inside the staging tree, keeping Python helpers and guides.
    $source = Get-Item -LiteralPath (Join-Path $staging 'src') -Force
    if ($source.FullName -ne (Join-Path $PSScriptRoot '.build\server\src') -or
        ($source.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        !(Test-Path -LiteralPath (Join-Path $source.FullName 'desktop.mjs') -PathType Leaf)) {
        throw 'Missing or unexpected desktop backend bundle'
    }
    foreach ($inputFile in (Get-ChildItem -LiteralPath $source.FullName -File -Recurse -Force -Filter '*.js')) {
        if ($inputFile.Extension -eq '.js' -and $inputFile.FullName.StartsWith($source.FullName + '\', [StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $inputFile.FullName -Force
        }
    }
    Copy-Item ThirdPartyNotices.txt .build/ThirdPartyNotices.txt
    Copy-Item Windows.md '.build/Windows-使用说明.txt'
    $compiler = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    & $compiler /nologo /target:exe /platform:x64 /optimize+ /codepage:65001 /out:.build/runtime/CoreLatex.Isolate.exe Isolate.cs
    Assert-Exit 'Windows isolation broker'
    & .build/runtime/CoreLatex.Isolate.exe --prepare
    Assert-Exit 'Isolated runtime access'
    $opts = @('/nologo','/target:winexe','/optimize+','/platform:x64','/codepage:65001','/win32manifest:app.manifest',
        '/win32icon:.cache/CoreLatex.ico','/reference:.build/Microsoft.Web.WebView2.Core.dll',
        '/reference:.build/Microsoft.Web.WebView2.WinForms.dll')
    & $compiler @opts /out:.build/CoreLatex.exe Host.cs Locations.cs UpdateHandoff.cs
    Assert-Exit 'Windows host compilation'
    & $compiler /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /define:DIRECTORY_HELPER `
        /reference:System.IO.Compression.dll /main:Install /out:.cache/Locations.exe Locations.cs Install.cs
    Assert-Exit 'Installer and location checker'
    if (!$NoPackage) {
        $bootstrap = Get-Item -LiteralPath .cache/MicrosoftEdgeWebview2Setup.exe
        $signature = Get-AuthenticodeSignature -LiteralPath $bootstrap.FullName
        if ($bootstrap.Length -gt 5MB -or $signature.Status -ne 'Valid' -or
            $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') {
            throw 'Invalid Microsoft WebView2 bootstrapper or signature'
        }
        # NSIS embeds this payload. It is not a separate release artifact.
        $archive = Join-Path (Resolve-Path .cache).Path 'CoreLatex-Windows-x64.zip'
        $tempArchive = Join-Path (Resolve-Path .cache).Path ('payload-' + [Guid]::NewGuid().ToString('N') + '.zip')
        Push-Location .build
        try {
            & ../.cache/7za.exe a -tzip -mcu=on -mx=3 -mmt=6 -bsp0 $tempArchive '-xr!__pycache__' CoreLatex.exe Microsoft.Web.WebView2.Core.dll Microsoft.Web.WebView2.WinForms.dll WebView2Loader.dll WebView2-LICENSE.txt ThirdPartyNotices.txt Windows-使用说明.txt runtime/node runtime/CoreLatex.Isolate.exe server web
            Assert-Exit 'Installer payload'
        } finally { Pop-Location }
        Move-Item -LiteralPath $tempArchive -Destination $archive -Force
        # Invalidate the previous metadata before NSIS replaces the installer.
        foreach ($file in 'out/update.json','out/SHA256SUMS.txt') {
            if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
        }
        & .cache/nsis/Bin/makensis.exe /V2 /INPUTCHARSET UTF8 setup.nsi
        Assert-Exit 'NSIS installer'
        & $node write-update.mjs
        Assert-Exit 'Update manifest and checksums'
    }
} finally {
    $env:VITE_CORELATEX_DESKTOP = $oldDesktop
    Pop-Location
}
