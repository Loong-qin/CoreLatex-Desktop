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
    if (!(Select-String -LiteralPath '.build/runtime/tex/release-texlive.txt' -Pattern 'version 2025' -Quiet)) {
        throw 'Expected the TeX Live 2025 base. Run prepare.ps1 first.'
    }
    $dist = '.build/runtime/tex/texmf-dist'
    $pdfMap = '.build/runtime/tex/texmf-var/fonts/map/pdftex/updmap/pdftex.map'
    if (!(Test-Path -LiteralPath "$dist/fonts/type1/public/cm-super/sfrm1000.pfb") -or
        !(Test-Path -LiteralPath "$dist/doc/fonts/cm-super/COPYING") -or
        !(Test-Path -LiteralPath "$dist/source/latex/ncctools/manyfoot.dtx") -or
        !(Test-Path -LiteralPath "$dist/tex/latex/ncctools/manyfoot.sty") -or
        !(Select-String -LiteralPath $pdfMap -Pattern '^tcrm1000\s+.*sfrm1000\.pfb' -Quiet)) {
        throw 'Incomplete TeX runtime. Rebuild without -ReuseRuntime to include CM-Super and manyfoot.'
    }
    # The extra 2026 macros are data only. No second engine ships in the payload.
    $extras = '.build/runtime/tex-addons/2026'
    New-Item -ItemType Directory -Force $extras | Out-Null
    $addons = Get-Content tex-addons-2026.json -Raw | ConvertFrom-Json
    foreach ($item in $addons.PSObject.Properties) {
        $file = $item.Name + '.tar.xz'
        $target = Join-Path '.cache/packages' $file
        if (!(Test-Path -LiteralPath $target)) {
            curl.exe -q -fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 300 -o "$target.part" "https://mirrors.tuna.tsinghua.edu.cn/CTAN/systems/texlive/tlnet/archive/$file"
            Assert-Exit "Download $file"
            if ((Get-FileHash -LiteralPath "$target.part").Hash -ne $item.Value) { throw "Unexpected package hash for $file" }
            Move-Item -LiteralPath "$target.part" -Destination $target
        }
        if ((Get-FileHash -LiteralPath $target).Hash -ne $item.Value) { throw "Invalid package $file" }
        tar.exe -xf $target -C $extras
        Assert-Exit "Unpack $file"
    }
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
    & $compiler @opts /out:.build/CoreLatex.exe Host.cs Locations.cs
    Assert-Exit 'Windows host compilation'
    & $compiler /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /define:DIRECTORY_HELPER /out:.cache/Locations.exe Locations.cs
    Assert-Exit 'Installer location checker'
    if (!$NoPackage) {
        $offline = Get-Item -LiteralPath .cache/MicrosoftEdgeWebView2RuntimeInstallerX64.exe
        $signature = Get-AuthenticodeSignature -LiteralPath $offline.FullName
        if ($offline.Length -lt 50MB -or $signature.Status -ne 'Valid' -or
            $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') {
            throw 'Invalid Microsoft WebView2 offline installer or signature'
        }
        $archive = Join-Path (Resolve-Path out).Path 'CoreLatex-Windows-x64.zip'
        $tempArchive = Join-Path (Resolve-Path .cache).Path ('payload-' + [Guid]::NewGuid().ToString('N') + '.zip')
        Push-Location .build
        try {
            & ../.cache/7za.exe a -tzip -mcu=on -mx=3 -mmt=6 -bsp0 $tempArchive '-x!runtime\tex\texmf-var\luatex-cache' '-x!runtime\tex\texmf-var\fonts\cache' '-xr!__pycache__' CoreLatex.exe Microsoft.Web.WebView2.Core.dll Microsoft.Web.WebView2.WinForms.dll WebView2Loader.dll WebView2-LICENSE.txt ThirdPartyNotices.txt Windows-使用说明.txt runtime server web
            Assert-Exit 'Portable ZIP'
        } finally { Pop-Location }
        Move-Item -LiteralPath $tempArchive -Destination $archive -Force
        & .cache/nsis/Bin/makensis.exe /V2 /INPUTCHARSET UTF8 setup.nsi
        Assert-Exit 'NSIS installer'
        Get-FileHash out/CoreLatex-Windows-x64.zip, out/CoreLatex-Setup-x64.exe | ForEach-Object {
            $_.Hash + '  ' + (Split-Path $_.Path -Leaf)
        } | Set-Content -Encoding ascii out/SHA256SUMS.txt
    }
} finally {
    $env:VITE_CORELATEX_DESKTOP = $oldDesktop
    Pop-Location
}
