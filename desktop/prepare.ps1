# Requires a Windows build machine with curl and bsdtar. Never modifies user PATH.
param([switch]$Environments)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
New-Item -Force -ItemType Directory .cache, .cache/packages, .cache/packages-2025, .cache/nsis, .cache/webview, .build/runtime | Out-Null
function Get-BuildInput([string]$name, [string]$url, [string]$sha256) {
    $target = Join-Path '.cache' $name
    if (!(Test-Path -LiteralPath $target)) {
        Write-Host "Downloading $name"
        curl.exe --fail --location --silent --show-error --retry 3 --connect-timeout 30 --max-time 1800 --output "$target.part" $url
        if ($LASTEXITCODE) { throw "Cannot download $url" }
        if ((Get-FileHash -LiteralPath "$target.part").Hash -ne $sha256) { throw "Unexpected archive hash for $url. Check the upstream version before updating the lock." }
        Move-Item -LiteralPath "$target.part" -Destination $target
    }
    if ((Get-FileHash -LiteralPath $target).Hash -ne $sha256) { throw "Invalid cached file $target" }
}
function Expand-Payload {
    tar.exe @args
    if ($LASTEXITCODE) { throw "tar failed $args" }
}

Get-BuildInput 'node.zip' 'https://nodejs.org/dist/v24.14.0/node-v24.14.0-win-x64.zip' '313FA40C0D7B18575821DE8CB17483031FE07D95DE5994F6F435F3B345F85C66'
Get-BuildInput 'webview.zip' 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.3537.50/microsoft.web.webview2.1.0.3537.50.nupkg' '5EA526BBD728ADDA0DA4D31219267E96460494A427E4894C4E09D9F320F4B9AA'
Get-BuildInput 'nsis.7z' 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z' '9877DF902530F96357D13A7A31AE2B9DF67F48B11FFC9A1700A7C961574EC5FA'
Get-BuildInput 'resvg.tgz' 'https://registry.npmjs.org/@resvg/resvg-js-win32-x64-msvc/-/resvg-js-win32-x64-msvc-2.6.2.tgz' 'FE36F57BCF0654F5CAC5A3AF4D860A00B3A03404D107B05283BD76BBB4A0EEEB'
Get-BuildInput '7za.tgz' 'https://registry.npmjs.org/7zip-bin/-/7zip-bin-5.2.0.tgz' '04F9738EE00BE8BE53F5D06254A9E6E4B5117B17F8B74058477D870E62764A7D'
# Evergreen changes in place. Only a Microsoft-signed bootstrapper is packaged.
$bootstrap = '.cache/MicrosoftEdgeWebview2Setup.exe'
if (!(Test-Path $bootstrap)) {
    Invoke-WebRequest 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $bootstrap
}
$signature = Get-AuthenticodeSignature -LiteralPath $bootstrap
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') {
    throw 'Invalid Microsoft WebView2 bootstrapper'
}

Expand-Payload -xf .cache/nsis.7z -C .cache/nsis
Expand-Payload -xf .cache/7za.tgz -C .cache --strip-components 3 package/win/x64/7za.exe
Expand-Payload -xf .cache/webview.zip -C .cache/webview
Expand-Payload -xf .cache/resvg.tgz -C .cache --strip-components 1 package/resvgjs.win32-x64-msvc.node
$runtime = '.build/runtime'
New-Item -ItemType Directory -Force "$runtime/node" | Out-Null
Expand-Payload -xf .cache/node.zip --strip-components 1 -C "$runtime/node" node-v24.14.0-win-x64/node.exe node-v24.14.0-win-x64/LICENSE
if ($Environments) {
    Get-BuildInput 'python.zip' 'https://www.python.org/ftp/python/3.13.9/python-3.13.9-embed-amd64.zip' '91D828C2DA3A029B41699E918674A0CB379C02CF20DAB9C501306885F837402A'
    Get-BuildInput 'TinyTeX-v2026.02.zip' 'https://github.com/rstudio/tinytex-releases/releases/download/v2026.02/TinyTeX-v2026.02.zip' 'A6256D9407A0B1C18D1F8846C9B016B588DD091720B49E22348C25C9EC5B0F53'
    Get-BuildInput 'poppler.zip' 'https://github.com/oschwartz10612/poppler-windows/releases/download/v25.07.0-0/Release-25.07.0-0.zip' '435E6265738470B7AE6498B8A298A4025BACB9349656207EF54D0F069687CE57'
    Get-BuildInput 'crt.zip' 'https://conda.anaconda.org/conda-forge/win-64/vc14_runtime-14.44.35211-hb23f87c_46.conda' 'B30991EB5D5142BB97F062F9D56B737F4B0D024B0623C5AE117CA985943BA0EF'
    Expand-Payload -xf .cache/crt.zip -C .cache
    $tex = "$runtime/tex"
    New-Item -ItemType Directory -Force "$runtime/node", "$runtime/python", "$runtime/poppler", $tex | Out-Null
    Expand-Payload -xf .cache/python.zip -C "$runtime/python"
    & ./python.ps1 -PythonDir "$runtime/python"
    Expand-Payload -xf .cache/poppler.zip --strip-components 1 -C "$runtime/poppler"
    Expand-Payload -xf .cache/pkg-vc14_runtime-14.44.35211-hb23f87c_46.tar.zst -C "$runtime/poppler" Library/bin
    Expand-Payload -xf .cache/info-vc14_runtime-14.44.35211-hb23f87c_46.tar.zst -C "$runtime/poppler" info/licenses
    Expand-Payload -xf .cache/TinyTeX-v2026.02.zip --strip-components 1 -C $tex
    $packages = Get-Content tex-packages.json -Raw | ConvertFrom-Json
    # TinyTeX v2026.02 ships the TeX Live 2025 LaTeX format. Use its frozen
    # macro collection while keeping the standalone SyncTeX tools and Yinshui fonts.
    $archive2025 = 'https://mirror.nju.edu.cn/tex-historic/systems/texlive/2025/tlnet-final/archive'
    $archiveCurrent = 'https://mirrors.tuna.tsinghua.edu.cn/CTAN/systems/texlive/tlnet/archive'
    foreach ($item in $packages.PSObject.Properties) {
        $file = $item.Name + '.tar.xz'
        $standalone = $item.Name -in @('synctex', 'synctex.windows', 'yinshui')
        $cache = if ($standalone) { 'packages' } else { 'packages-2025' }
        $archive = if ($standalone) { $archiveCurrent } else { $archive2025 }
        Get-BuildInput "$cache/$file" "$archive/$file" $item.Value
        # Include upstream notices and sources without registering them as
        # separate installable macro packages in the desktop package manager.
        if ($item.Name -match '\.(doc|source)$') {
            Expand-Payload -xf ".cache/$cache/$file" -C "$tex/texmf-dist" $Matches[1]
            continue
        }
        if ($item.Name -eq 'ttfutils') {
            # pdfLaTeX needs just these two static mappings for the Yinshui fonts.
            Expand-Payload -xf ".cache/$cache/$file" -C $tex texmf-dist/fonts/sfd/ttf2pk/Unicode.sfd texmf-dist/fonts/sfd/ttf2pk/UGBK.sfd
            continue
        }
        $folder = if ($item.Name -eq 'synctex.windows') { $tex } else { "$tex/texmf-dist" }
        Expand-Payload -xf ".cache/$cache/$file" -C $folder
    }
    # Only take the Yinshui font definition and mapping from the newer CTEX
    # archive. Its classes require the 2026 LaTeX format.
    $ctex2026 = (Get-Content tex-addons-2026.json -Raw | ConvertFrom-Json).ctex
    Get-BuildInput 'packages/ctex.tar.xz' "$archiveCurrent/ctex.tar.xz" $ctex2026
    Expand-Payload -xf .cache/packages/ctex.tar.xz -C "$tex/texmf-dist" tex/latex/ctex/fontset/ctex-fontset-yinshui.def tex/generic/ctex/zhmap/ctex-zhmap-yinshui.tex
    # Re-extracting TinyTeX also resets the index of texmf-config, where
    # updmap-sys keeps the enabled maps from a previous build.
    & "$tex/bin/windows/mktexlsr.exe" (Resolve-Path "$tex/texmf-dist").Path (Resolve-Path "$tex/texmf-config").Path
    if ($LASTEXITCODE) { throw 'mktexlsr failed' }
    # The isolated pdfTeX cannot spawn mktexpk. Register the scalable EC/TC
    # replacements in the private distribution once, before shipping it.
    $tree = (Resolve-Path $tex).Path
    $mapTool = [Diagnostics.ProcessStartInfo]::new("$tree\bin\windows\updmap-sys.exe")
    $mapTool.UseShellExecute = $false
    $mapTool.CreateNoWindow = $true
    $mapTool.WorkingDirectory = $tree
    $mapTool.Environment.Clear()
    foreach ($key in 'SystemRoot','WINDIR','TEMP','TMP','COMSPEC','PATHEXT') {
        $mapTool.Environment[$key] = [Environment]::GetEnvironmentVariable($key)
    }
    $mapTool.Environment['PATH'] = "$tree\bin\windows;$env:SystemRoot\System32"
    $mapTool.Environment['USERPROFILE'] = $tree
    $mapTool.ArgumentList.Add('--force')
    foreach ($encoding in 't1','ts1','t2a','t2b','t2c','x2') {
        $mapTool.ArgumentList.Add('--enable')
        $mapTool.ArgumentList.Add("MixedMap=cm-super-$encoding.map")
    }
    $maps = [Diagnostics.Process]::Start($mapTool)
    $maps.WaitForExit()
    if ($maps.ExitCode) { throw 'Cannot register CM-Super in bundled TeX Live' }

    New-Item -Force -ItemType Directory .cache/packages-2024 | Out-Null
    foreach ($year in '2024','2026') {
        $cache = if ($year -eq '2024') { 'packages-2024' } else { 'packages' }
        $source = if ($year -eq '2024') { $archive2025.Replace('2025','2024') } else { $archiveCurrent }
        $index = Get-Content "tex-addons-$year.json" -Raw | ConvertFrom-Json
        foreach ($entry in $index.PSObject.Properties) {
            $file = $entry.Name + '.tar.xz'
            Get-BuildInput "$cache/$file" "$source/$file" $entry.Value
        }
    }
}
& "$runtime/node/node.exe" icon.cjs
if ($LASTEXITCODE) { throw 'Windows icon generation failed' }
Copy-Item .cache/webview/lib/net462/Microsoft.Web.WebView2.Core.dll,.cache/webview/lib/net462/Microsoft.Web.WebView2.WinForms.dll,.cache/webview/build/native/x64/WebView2Loader.dll -Destination .build
Copy-Item .cache/webview/LICENSE.txt .build/WebView2-LICENSE.txt
