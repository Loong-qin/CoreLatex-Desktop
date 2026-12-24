# Build separately downloadable runtime assets. The client only accepts the
# exact lengths and SHA-256 hashes committed to desktopAssets.json.
[CmdletBinding()]
param([string]$Tag = 'v1.3.4')
$ErrorActionPreference = 'Stop'
if ($Tag -notmatch '^v\d+\.\d+\.\d+$') { throw 'Invalid release tag' }
Push-Location $PSScriptRoot
try {
    $stage = (New-Item -ItemType Directory ".cache/support-$([Guid]::NewGuid().ToString('N'))").FullName
    $out = (New-Item -ItemType Directory -Force 'out').FullName
    $manifest = [ordered]@{}
    function Write-Asset($key, $filename, $root, [string[]]$items) {
        $temp = Join-Path $stage "$key.zip"
        $zip = Join-Path $out $filename
        $tool = (Resolve-Path '.cache/7za.exe').Path
        Push-Location $root
        try {
            & $tool a -tzip -mx=5 -mmt=4 -mcu=on -bsp0 $temp '-xr!__pycache__' '-xr!*.pyc' @items
            if ($LASTEXITCODE) { throw "Packing $filename failed" }
        } finally { Pop-Location }
        $manifest[$key] = [ordered]@{ tag=$Tag; name=$filename; bytes=(Get-Item $temp).Length; sha256=(Get-FileHash $temp).Hash.ToLowerInvariant() }
        Move-Item -LiteralPath $temp -Destination $zip -Force
    }
    function Expand-Locked($file, $hash, $destination, [string[]]$entries = @()) {
        if ((Get-FileHash -LiteralPath $file).Hash -ne $hash) { throw "Invalid runtime input: $file" }
        New-Item -ItemType Directory -Force $destination | Out-Null
        tar.exe -xf $file -C $destination @entries
        if ($LASTEXITCODE) { throw "Extracting $file failed" }
    }
    $base = Get-Content tex-packages.json -Raw | ConvertFrom-Json
    $common = "$stage/common/texmf-dist"
    foreach ($name in 'yinshui','synctex','synctex.windows','cm-super','cm-super.doc','ncctools','ncctools.doc','ncctools.source','ttfutils') {
        $cache = if ($name -in 'yinshui','synctex','synctex.windows') { '.cache/packages' } else { '.cache/packages-2025' }
        $dest = if ($name -in 'synctex.windows','ttfutils') { "$stage/common" } else { $common }
        $entries = @()
        if ($name -match '\.(doc|source)$') { $entries = @($Matches[1]) }
        if ($name -eq 'ttfutils') { $entries = @('texmf-dist/fonts/sfd/ttf2pk/Unicode.sfd','texmf-dist/fonts/sfd/ttf2pk/UGBK.sfd') }
        Expand-Locked "$cache/$name.tar.xz" $base.$name $dest $entries
    }
    $latest = Get-Content tex-addons-2026.json -Raw | ConvertFrom-Json
    foreach ($year in '2024','2025','2026') {
        $cache = if ($year -eq '2026') { '.cache/packages' } else { ".cache/packages-$year" }
        $index = if ($year -eq '2025') { $base } else { Get-Content "tex-addons-$year.json" -Raw | ConvertFrom-Json }
        $dest = "$stage/$year/texmf-dist"
        foreach ($name in $latest.PSObject.Properties.Name) {
            Expand-Locked "$cache/$name.tar.xz" $index.$name $dest
        }
        if ($year -ne '2026') {
            Expand-Locked '.cache/packages/ctex.tar.xz' $latest.ctex $dest @('tex/latex/ctex/fontset/ctex-fontset-yinshui.def','tex/generic/ctex/zhmap/ctex-zhmap-yinshui.tex')
        }
    }
    Write-Asset tex 'CoreLatex-TeX-Support.zip' $stage @('common','2024','2025','2026')
    Write-Asset python 'CoreLatex-Python-x64.zip' '.build/runtime' @('python')
    Write-Asset poppler 'CoreLatex-Poppler-x64.zip' '.build/runtime' @('poppler')
    $manifest | ConvertTo-Json | Set-Content -Encoding utf8 '../server/src/services/desktopAssets.json'
} finally { Pop-Location }
