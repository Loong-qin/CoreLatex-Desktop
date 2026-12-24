$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $compiler = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    $opts = @('/nologo', '/target:exe', '/platform:x64', '/codepage:65001', '/main:HostUpdateTests',
        '/reference:.build/Microsoft.Web.WebView2.Core.dll', '/reference:.build/Microsoft.Web.WebView2.WinForms.dll')
    & $compiler @opts /out:.cache/HostUpdateTests.exe Host.cs Locations.cs tests\HostUpdateTests.cs
    if ($LASTEXITCODE) { throw 'Host update tests failed to compile.' }
    & .\.cache\HostUpdateTests.exe
    if ($LASTEXITCODE) { throw 'Host update tests failed.' }
} finally {
    Pop-Location
}
