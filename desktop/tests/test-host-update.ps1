$ErrorActionPreference = 'Stop'
$run = $null
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $cache = (Resolve-Path -LiteralPath '.cache').Path
    $id = [Guid]::NewGuid().ToString('N')
    $run = (New-Item -ItemType Directory -Path (Join-Path $cache "host-test-$id")).FullName
    New-Item -ItemType Directory -Path "$run/runtime/node", "$run/server/src" | Out-Null
    Copy-Item -LiteralPath '.build/runtime/node/node.exe' -Destination "$run/runtime/node"
    Copy-Item -LiteralPath 'tests/host-backend.mjs' -Destination "$run/server/src/desktop.mjs"
    Copy-Item -LiteralPath '.build/Microsoft.Web.WebView2.Core.dll', '.build/Microsoft.Web.WebView2.WinForms.dll', '.build/WebView2Loader.dll' -Destination $run

    # The test and its helper must never take an installed app's update mutex.
    $handoff = [IO.File]::ReadAllText((Resolve-Path -LiteralPath 'UpdateHandoff.cs').Path)
    foreach ($name in 'Local\CoreLatex.Update.Pending', 'Local\CoreLatex.Setup.Active') {
        if (!$handoff.Contains($name)) { throw "Unexpected update mutex name $name" }
        $handoff = $handoff.Replace($name, "$name.$id")
    }
    [IO.File]::WriteAllText("$run/UpdateHandoff.cs", $handoff)
    $compiler = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    $opts = @('/nologo', '/target:exe', '/platform:x64', '/codepage:65001', '/main:HostLifecycleTests',
        '/reference:.build/Microsoft.Web.WebView2.Core.dll', '/reference:.build/Microsoft.Web.WebView2.WinForms.dll')
    & $compiler @opts "/out:$run\HostUpdateTests.exe" Host.cs Locations.cs "$run\UpdateHandoff.cs" tests\HostUpdateTests.cs tests\HostLifecycleTests.cs
    if ($LASTEXITCODE) { throw 'Host update tests failed to compile.' }
    $test = Start-Process -FilePath "$run/HostUpdateTests.exe" -WindowStyle Hidden -PassThru -RedirectStandardOutput "$run/out.log" -RedirectStandardError "$run/err.log"
    try {
        if (!$test.WaitForExit(90000)) {
            $test.Kill()
            $test.WaitForExit()
            throw 'Host update tests timed out.'
        }
        $test.WaitForExit()
        Get-Content -LiteralPath "$run/out.log", "$run/err.log"
        if ($test.ExitCode) { throw "Host update tests failed ($($test.ExitCode))." }
    } finally { $test.Dispose() }
} finally {
    Pop-Location
    if ($run) {
        $folder = Get-Item -LiteralPath $run
        if ($folder.Parent.FullName -ne $cache -or $folder.Name -ne "host-test-$id" -or
            ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected host test directory.' }
        Remove-Item -LiteralPath $folder.FullName -Recurse -Force
    }
}
