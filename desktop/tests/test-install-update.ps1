# Run on Windows with pwsh -NoProfile -File desktop/tests/test-install-update.ps1.
# Exercise the installer's apply path without launching the desktop or registering it.
$ErrorActionPreference = 'Stop'
$desktop = (Resolve-Path -LiteralPath "$PSScriptRoot\..").Path
$cache = [IO.Directory]::CreateDirectory("$desktop\.cache")
if ($cache.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected test cache directory.' }
$id = [Guid]::NewGuid().ToString('N')
$name = 'install-test-' + $id.Substring(0, 16)
$run = $setupLock = $child = $null

function New-TestPackage([string]$revision) {
    [IO.File]::WriteAllText("$payload\server\src\desktop.mjs", $revision)
    [IO.File]::Delete("$run\CoreLatex.zip")
    [IO.Compression.ZipFile]::CreateFromDirectory($payload, "$run\CoreLatex.zip", 'NoCompression', $false)
}

function Invoke-TestInstall([string]$scenario, [int]$expected) {
    [IO.File]::Delete("$run\reason.txt")
    $info = [Diagnostics.ProcessStartInfo]::new("$run\Locations.exe", 'apply')
    $info.WorkingDirectory = $run
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.Environment['TEMP'] = $info.Environment['TMP'] = $run
    $process = [Diagnostics.Process]::Start($info)
    try {
        if (!$process.WaitForExit(45000)) {
            $process.Kill()
            $process.WaitForExit()
            throw "$scenario timed out."
        }
        if ($process.ExitCode -ne $expected) {
            $reason = Get-Content -LiteralPath "$run\reason.txt" -Raw -Encoding Unicode -ErrorAction SilentlyContinue
            throw "$scenario expected exit $expected, got $($process.ExitCode). $reason"
        }
    } finally { $process.Dispose() }
}

function Get-InstallSnapshot {
    (Get-ChildItem -LiteralPath $install, $profileDir -Recurse -Force | Sort-Object FullName | ForEach-Object {
        $hash = if (!$_.PSIsContainer) { (Get-FileHash -LiteralPath $_.FullName).Hash }
        "$($_.FullName) $hash"
    }) -join [Environment]::NewLine
}

function Assert-NodeRunning {
    if ($child.HasExited) { throw 'Installer stopped the external Node process.' }
    # An image moved into a backup directory may still be running. Its original
    # path must remain locked, even if a replacement would have identical bytes.
    try {
        [IO.File]::Open($node, 'Open', 'ReadWrite', 'None').Dispose()
    } catch [IO.IOException] {
        if (($_.Exception.HResult -band 0xffff) -eq 32) { return }
        throw
    }
    throw 'The installed node.exe is no longer locked.'
}

function Assert-BlockedUpdate([string]$scenario, [string]$before, [string]$lockFile) {
    $stream = $null
    try {
        if ($lockFile) { $stream = [IO.File]::Open($lockFile, 'Open', 'Read', 'None') }
        Invoke-TestInstall $scenario 7
    } finally { if ($stream) { $stream.Dispose() } }
    $reason = Get-Content -LiteralPath "$run\reason.txt" -Raw -Encoding Unicode
    $hint = if ($lockFile) { [IO.Path]::GetFileName($lockFile) } else { 'MCP' }
    if (!$reason.Contains($hint)) { throw "$scenario reported the wrong blocker. $reason" }
    Assert-NodeRunning
    if ((Get-InstallSnapshot) -cne $before) { throw "$scenario changed the previous installation or profile." }
    Write-Output "$scenario blocked safely."
}

try {
    $run = (New-Item -ItemType Directory -Path (Join-Path $cache.FullName $name)).FullName
    $install = "$run\app"
    $profileDir = "$run\profile"
    $payload = "$run\package"
    $node = "$install\runtime\node\node.exe"
    $sqlite = 'server\node_modules\better-sqlite3\build\Release\better_sqlite3.node'
    $runtime = "$payload\runtime\node"
    $source = [IO.File]::ReadAllText("$desktop\Install.cs")
    foreach ($mutex in 'Local\CoreLatex.Desktop', 'Local\CoreLatex.Setup.Active') {
        if (!$source.Contains($mutex)) { throw "Unexpected installer mutex name $mutex" }
        $source = $source.Replace($mutex, "$mutex.$id")
    }
    $setupLock = [Threading.Mutex]::new($false, "Local\CoreLatex.Setup.Active.$id")
    # Only the test copy skips shortcuts/registry and shortens the retry window.
    if (!$source.Contains('Register();')) { throw 'Unexpected installer registration call.' }
    $source = $source.Replace('Register();', '').Replace('timer.ElapsedMilliseconds >= 15000', 'timer.ElapsedMilliseconds >= 500')
    [IO.File]::WriteAllText("$run\Install.cs", $source)
    $compiler = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    $opts = @('/nologo', '/target:exe', '/platform:x64', '/codepage:65001')
    & $compiler @opts /define:DIRECTORY_HELPER /reference:System.IO.Compression.dll /main:Install "/out:$run\Locations.exe" "$desktop\Locations.cs" "$run\Install.cs"
    if ($LASTEXITCODE) { throw 'Installer test compilation failed.' }

    # Stub WebView, profile startup and ACL preparation. The occupied image is a real Node binary.
    [IO.File]::WriteAllText("$run\Stub.cs", 'class Stub { static int Main() { return 0; } }')
    & $compiler @opts "/out:$run\Stub.exe" "$run\Stub.cs"
    if ($LASTEXITCODE) { throw 'Installer stub compilation failed.' }
    [IO.File]::WriteAllLines("$run\choices.txt", @($install, $profileDir), [Text.Encoding]::Unicode)
    Copy-Item -LiteralPath "$run\Stub.exe" -Destination "$run\Uninstall.exe"
    New-Item -ItemType Directory -Path $runtime, "$payload\server\src" | Out-Null
    foreach ($item in 'CoreLatex.exe', 'runtime\CoreLatex.Isolate.exe') {
        Copy-Item -LiteralPath "$run\Stub.exe" -Destination "$payload\$item"
    }
    foreach ($item in $sqlite, 'server\mcp\corelatex-mcp.mjs', 'web\dist\index.html', 'runtime\node\LICENSE',
        'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll',
        'WebView2-LICENSE.txt', 'ThirdPartyNotices.txt', 'Windows-使用说明.txt') {
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName("$payload\$item")) | Out-Null
        [IO.File]::WriteAllText("$payload\$item", 'fixture')
    }
    $binary = "$desktop\.build\runtime\node\node.exe"
    if (!(Test-Path -LiteralPath $binary)) { $binary = (Get-Command node.exe -CommandType Application).Source }
    Copy-Item -LiteralPath $binary -Destination $runtime
    New-TestPackage 'original'
    Invoke-TestInstall 'Initial install' 0
    [IO.File]::WriteAllText("$profileDir\sentinel.txt", 'keep')

    $info = [Diagnostics.ProcessStartInfo]::new($node, '-e "process.stdin.resume(); console.log(''ready'')"')
    $info.WorkingDirectory = $run
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $info.RedirectStandardInput = $info.RedirectStandardOutput = $true
    $info.Environment.Remove('NODE_OPTIONS') | Out-Null
    $child = [Diagnostics.Process]::Start($info)
    $ready = $child.StandardOutput.ReadLineAsync()
    if (!$ready.Wait(10000) -or $ready.Result -ne 'ready') { throw 'External Node did not start.' }
    Assert-NodeRunning

    New-TestPackage 'updated'
    $before = Get-InstallSnapshot
    Assert-BlockedUpdate 'Locked desktop host' $before "$install\CoreLatex.exe"
    Assert-BlockedUpdate 'Locked backend module' $before "$install\$sqlite"
    Invoke-TestInstall 'Identical locked Node runtime' 0
    Assert-NodeRunning
    if ([IO.File]::ReadAllText("$install\server\src\desktop.mjs") -ne 'updated' -or
        [IO.File]::ReadAllText("$profileDir\sentinel.txt") -ne 'keep') { throw 'Incomplete upgrade or profile loss.' }
    Write-Output 'Identical runtime upgraded with the original Node process running.'

    $before = Get-InstallSnapshot
    [IO.File]::WriteAllText("$install\runtime\node\extra.txt", 'keep')
    Assert-BlockedUpdate 'Extra installed runtime file' (Get-InstallSnapshot)
    [IO.File]::Delete("$install\runtime\node\extra.txt")
    [IO.File]::WriteAllText("$runtime\LICENSE", 'changed')
    New-TestPackage 'next'
    Assert-BlockedUpdate 'Changed runtime license' $before
    [IO.File]::WriteAllText("$runtime\LICENSE", 'fixture')

    # Preserve length and change only the last byte of the disposable package copy.
    $image = [IO.File]::Open("$runtime\node.exe", 'Open', 'ReadWrite', 'None')
    try {
        $image.Position = $image.Length - 1
        $last = $image.ReadByte()
        $image.Position = $image.Length - 1
        $image.WriteByte($last -bxor 1)
    } finally { $image.Dispose() }
    New-TestPackage 'next'
    Assert-BlockedUpdate 'Changed same-size Node image' $before
    $child.StandardInput.Close()
    if (!$child.WaitForExit(5000) -or $child.ExitCode) { throw 'External Node did not exit cleanly.' }
    Invoke-TestInstall 'Unlocked retry' 0
    if ((Get-FileHash -LiteralPath $node).Hash -ne (Get-FileHash -LiteralPath "$runtime\node.exe").Hash -or
        [IO.File]::ReadAllText("$install\server\src\desktop.mjs") -ne 'next') { throw 'Unlocked retry did not publish the new files.' }
    Write-Output 'Changed Node image installed after the test process exited.'
} finally {
    if ($child) {
        $child.StandardInput.Close()
        if (!$child.WaitForExit(5000)) { $child.Kill(); $child.WaitForExit() }
        $child.Dispose()
    }
    if ($setupLock) { $setupLock.Dispose() }
    if ($run) {
        $folder = Get-Item -LiteralPath $run
        if ($folder.Parent.FullName -ne $cache.FullName -or $folder.Name -ne $name -or
            ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected installer test directory.' }
        Remove-Item -LiteralPath $folder.FullName -Recurse -Force
    }
}
