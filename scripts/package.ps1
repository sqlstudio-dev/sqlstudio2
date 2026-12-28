#requires -Version 7.0
# Copyright (c) 2026 dev4fun. All rights reserved.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License, version 2.0,
# as published by the Free Software Foundation.
#
# This program is designed to work with certain software (including
# but not limited to OpenSSL) that is licensed under separate terms, as
# designated in a particular file or component or in included license
# documentation.  The authors of MySQL hereby grant you an additional
# permission to link the program and your derivative works with the
# separately licensed software that they have either included with
# the program or referenced in the documentation.
# This program is distributed in the hope that it will be useful,  but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA


# Release packaging, called by ../build.ps1 -Target Package|Lock (see doc/packaging.md).
#   Lock:    resolve backend/requirements.txt with the bundled runtime into backend/packaging/<target>.lock.txt.
#   Package: stage the application (host, web/dist, backend, private runtime with the locked dependencies), smoke-test
#            the staged layout with its own interpreter, then build this platform's artifact into build/release.
# Both run on the target platform itself; nothing is cross-compiled.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Lock', 'Package')]
    [string] $Action,

    # Accepts the WiX Toolset v7 Open Source Maintenance Fee EULA for the Windows installer build (doc/packaging.md).
    [switch] $AcceptWixEula
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$packaging = Join-Path $root 'backend/packaging'
$runtimeManifest = Get-Content -LiteralPath (Join-Path $packaging 'python-runtime.json') -Raw | ConvertFrom-Json

function Invoke-Tool([string] $Name, [string[]] $Arguments) {
    Write-Host "> $Name $($Arguments -join ' ')" -ForegroundColor Cyan
    # To the console, not the pipeline: the functions below return paths.
    & $Name @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "$Name failed with exit code $LASTEXITCODE." }
}

function Get-Target {
    $arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    $os = if ($IsWindows) { 'windows' } elseif ($IsMacOS) { 'macos' } elseif ($IsLinux) { 'linux' } else { throw 'Unsupported operating system.' }
    $cpu = switch ($arch) { 'X64' { 'x64' } 'Arm64' { 'arm64' } default { throw "Unsupported architecture $arch." } }
    $target = "$os-$cpu"
    if (-not $runtimeManifest.targets.PSObject.Properties[$target]) {
        $known = ($runtimeManifest.targets.PSObject.Properties.Name) -join ', '
        throw "No release runtime is configured for $target. Configured targets: $known."
    }
    return $target
}

function Remove-Folder([string] $Path) {
    if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Recurse -Force }
}

# Downloads (once, into build/cache) and verifies the pinned runtime archive, then unpacks it as $Destination.
function Install-PythonRuntime([string] $Target, [string] $Destination) {
    $entry = $runtimeManifest.targets.$Target
    $cache = Join-Path $root 'build/cache/python'
    New-Item -ItemType Directory -Force -Path $cache | Out-Null
    $archive = Join-Path $cache $entry.file
    $valid = (Test-Path -LiteralPath $archive) -and (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -eq $entry.sha256
    if (-not $valid) {
        $url = "$($runtimeManifest.baseUrl)/$($runtimeManifest.release)/$([Uri]::EscapeDataString($entry.file))"
        Write-Host "Downloading $url" -ForegroundColor Cyan
        $partial = "$archive.partial"
        Invoke-WebRequest -Uri $url -OutFile $partial
        $hash = (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash
        if ($hash -ne $entry.sha256) {
            Remove-Item -LiteralPath $partial -Force
            throw "The runtime archive's SHA-256 is $hash, expected $($entry.sha256). Not using it."
        }
        Move-Item -LiteralPath $partial -Destination $archive -Force
    }
    # The archive holds one folder, python/.
    $unpack = "$Destination.unpack"
    Remove-Folder $unpack
    Remove-Folder $Destination
    New-Item -ItemType Directory -Force -Path $unpack | Out-Null
    # Windows' own bsdtar: a GNU tar from Git or MSYS earlier on PATH reads "D:\..." as a remote host.
    $tar = if ($IsWindows) { Join-Path $env:SystemRoot 'System32/tar.exe' } else { 'tar' }
    Invoke-Tool $tar @('-xzf', $archive, '-C', $unpack)
    Move-Item -LiteralPath (Join-Path $unpack 'python') -Destination $Destination
    Remove-Folder $unpack
    $python = Join-Path $Destination $entry.python
    if (-not (Test-Path -LiteralPath $python)) { throw "The runtime has no interpreter at $python." }
    return $python
}

function Get-LockFile([string] $Target) { Join-Path $packaging "$Target.lock.txt" }

# Resolves requirements.txt for this target with the bundled interpreter; every package pinned by version and hash.
function Update-Lock {
    $target = Get-Target
    $work = Join-Path $root "build/package/$target"
    $python = Install-PythonRuntime $target (Join-Path $work 'lock-runtime')
    $report = Join-Path $work 'resolution.json'
    Invoke-Tool $python @('-I', '-m', 'pip', 'install', '--disable-pip-version-check', '--dry-run', '--ignore-installed',
        '--only-binary=:all:', '--report', $report, '-r', (Join-Path $root 'backend/requirements.txt'))
    $resolved = (Get-Content -LiteralPath $report -Raw | ConvertFrom-Json).install
    $lines = foreach ($item in $resolved | Sort-Object { $_.metadata.name.ToLowerInvariant() }) {
        $hash = $item.download_info.archive_info.hashes.sha256
        if (-not $hash) { throw "pip reported no SHA-256 for $($item.metadata.name)." }
        "$($item.metadata.name.ToLowerInvariant())==$($item.metadata.version) \`n    --hash=sha256:$hash"
    }
    $header = @(
        "# Release dependencies for $target, generated by: pwsh ./build.ps1 -Target Lock"
        "# From backend/requirements.txt with CPython $($runtimeManifest.python) (python-build-standalone $($runtimeManifest.release))."
        '# Installed into the bundled runtime with --require-hashes --no-deps --only-binary=:all:. Do not edit by hand.'
    )
    $lockFile = Get-LockFile $target
    Set-Content -LiteralPath $lockFile -Value (($header + $lines) -join "`n") -NoNewline:$false -Encoding utf8NoBOM
    Write-Host "Lock file: $lockFile ($(@($resolved).Count) packages)" -ForegroundColor Green
}

# Copies a folder's files, leaving out caches and local state.
function Copy-Tree([string] $Source, [string] $Destination, [string[]] $Exclude = @()) {
    $sourceRoot = (Resolve-Path -LiteralPath $Source).Path
    foreach ($file in Get-ChildItem -LiteralPath $sourceRoot -Recurse -File) {
        $relative = [IO.Path]::GetRelativePath($sourceRoot, $file.FullName)
        $parts = $relative -split '[\\/]'
        if ($parts -contains '__pycache__' -or $file.Extension -in '.pyc', '.tmp') { continue }
        if ($Exclude | Where-Object { $relative -like $_ }) { continue }
        $target = Join-Path $Destination $relative
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
        Copy-Item -LiteralPath $file.FullName -Destination $target
    }
}

# The platform-neutral part of the application: web/dist, the backend and the runtime with its locked dependencies.
function New-ApplicationLayout([string] $Target, [string] $Application) {
    $lockFile = Get-LockFile $Target
    if (-not (Test-Path -LiteralPath $lockFile)) {
        throw "No lock file for $Target. Run pwsh ./build.ps1 -Target Lock on this platform and commit $lockFile."
    }
    if (-not (Test-Path -LiteralPath (Join-Path $root 'web/dist/index.html'))) { throw 'web/dist is missing.' }
    Copy-Tree (Join-Path $root 'web/dist') (Join-Path $Application 'web/dist')

    $backend = Join-Path $Application 'backend'
    Copy-Tree (Join-Path $root 'backend/app') (Join-Path $backend 'app')
    Copy-Tree (Join-Path $root 'backend/plugins') (Join-Path $backend 'plugins')
    foreach ($file in Get-ChildItem -LiteralPath (Join-Path $root 'backend') -File -Filter 'assistant_*') {
        Copy-Item -LiteralPath $file.FullName -Destination $backend
    }
    # The hosts start the backend through this launcher (port choice, readiness report, lifeline).
    Copy-Item -LiteralPath (Join-Path $root 'backend/desktop_backend.py') -Destination $backend
    Copy-Item -LiteralPath (Join-Path $root 'backend/mcp_server.py') -Destination $backend

    $python = Install-PythonRuntime $Target (Join-Path $Application 'runtime')
    Invoke-Tool $python @('-I', '-m', 'pip', 'install', '--disable-pip-version-check', '--no-cache-dir', '--require-hashes',
        '--no-deps', '--only-binary=:all:', '--no-warn-script-location', '-r', $lockFile)
    Invoke-Tool $python @('-I', '-m', 'pip', 'check')
    # The installed app never installs packages; pip would only be an unused updater inside a read-only folder.
    Invoke-Tool $python @('-I', '-m', 'pip', 'uninstall', '--yes', '--disable-pip-version-check', 'pip')
    # Byte code with content hashes: identical for identical sources, and nothing to write in a read-only install.
    Invoke-Tool $python @('-I', '-m', 'compileall', '-q', '-j', '0', '--invalidation-mode', 'unchecked-hash', $backend)
    return $python
}

function Test-ApplicationLayout([string] $Python, [string] $Application, [string] $Work) {
    $scratch = Join-Path $Work 'smoke test (scratch)'
    Remove-Folder $scratch
    Invoke-Tool $Python @('-I', (Join-Path $PSScriptRoot 'package_smoke.py'), $Application, $scratch)
    Remove-Folder $scratch
}

function Stage-Windows([string] $Work) {
    $application = Join-Path $Work 'SQLStudio2'
    Invoke-Tool 'dotnet' @('publish', (Join-Path $root 'hosts/windows/WindowsHost.csproj'), '--configuration', 'Release',
        '--runtime', 'win-x64', '--self-contained', 'true', '--output', $application, '--nologo')
    $python = New-ApplicationLayout 'windows-x64' $application
    Test-ApplicationLayout $python $application $Work
}

function New-WindowsInstaller([string] $Work, [string] $Release) {
    $application = Join-Path $Work 'SQLStudio2'
    $msiOutput = Join-Path $Work 'msi'
    Invoke-Tool 'dotnet' @('build', (Join-Path $root 'hosts/windows.installer/Installer.wixproj'), '--configuration', 'Release',
        "-p:StageDir=$application", "-p:ProductVersion=$NumericVersion", '-p:AcceptEula=wix7', '--output', $msiOutput, '--nologo')
    $artifact = Join-Path $Release "SQLStudio2-$Version-windows-x64.msi"
    Copy-Item -LiteralPath (Join-Path $msiOutput 'SQLStudio2.msi') -Destination $artifact -Force
    return $artifact
}

function Stage-MacOS([string] $Target, [string] $Work) {
    Invoke-Tool 'swift' @('build', '--package-path', (Join-Path $root 'hosts/macos'), '--configuration', 'release')
    $binPath = (& swift build --package-path (Join-Path $root 'hosts/macos') --configuration release --show-bin-path).Trim()
    $bundle = Join-Path $Work 'dmg/SQLStudio2.app'
    $contents = Join-Path $bundle 'Contents'
    $resources = Join-Path $contents 'Resources'
    New-Item -ItemType Directory -Force -Path (Join-Path $contents 'MacOS'), $resources | Out-Null
    Copy-Item -LiteralPath (Join-Path $binPath 'endless-control-mac') -Destination (Join-Path $contents 'MacOS')

    # The icon from the PNG the web app ships, at every size macOS asks for.
    $iconset = Join-Path $Work 'AppIcon.iconset'
    New-Item -ItemType Directory -Force -Path $iconset | Out-Null
    $png = Join-Path $root 'web/public/com.endlesscontrol.desktop.png'
    foreach ($size in 16, 32, 128, 256, 512) {
        Invoke-Tool 'sips' @('-z', "$size", "$size", $png, '--out', (Join-Path $iconset "icon_${size}x${size}.png"))
        Invoke-Tool 'sips' @('-z', "$($size * 2)", "$($size * 2)", $png, '--out', (Join-Path $iconset "icon_${size}x${size}@2x.png"))
    }
    Invoke-Tool 'iconutil' @('-c', 'icns', $iconset, '-o', (Join-Path $resources 'AppIcon.icns'))

    $plist = Join-Path $contents 'Info.plist'
    Copy-Item -LiteralPath (Join-Path $root 'hosts/macos/Info.plist') -Destination $plist
    Invoke-Tool 'plutil' @('-replace', 'CFBundleShortVersionString', '-string', $NumericVersion, $plist)
    Invoke-Tool 'plutil' @('-replace', 'CFBundleVersion', '-string', $NumericVersion, $plist)
    Invoke-Tool 'plutil' @('-replace', 'CFBundleIconFile', '-string', 'AppIcon', $plist)

    $python = New-ApplicationLayout $Target $resources
    Test-ApplicationLayout $python $resources $Work
}

# A .deb for the documented baseline (Ubuntu 24.04 / Debian 13, x86-64): /opt/sqlstudio2 plus launcher integration.
function Build-Linux([string] $Work, [string] $Release) {
    $buildDirectory = Join-Path $root 'build/linux/release'
    $setup = @('setup', $buildDirectory, (Join-Path $root 'hosts/linux'), '--buildtype', 'release')
    if (Test-Path -LiteralPath (Join-Path $buildDirectory 'meson-private/coredata.dat')) { $setup += '--reconfigure' }
    Invoke-Tool 'meson' $setup
    Invoke-Tool 'meson' @('compile', '-C', $buildDirectory)

    $packageRoot = Join-Path $Work 'deb'
    $application = Join-Path $packageRoot 'opt/sqlstudio2'
    New-Item -ItemType Directory -Force -Path $application | Out-Null
    Copy-Item -LiteralPath (Join-Path $buildDirectory 'endless-control') -Destination $application
    $python = New-ApplicationLayout 'linux-x64' $application
    Test-ApplicationLayout $python $application $Work

    $bin = Join-Path $packageRoot 'usr/bin'
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    Invoke-Tool 'ln' @('-sf', '/opt/sqlstudio2/endless-control', (Join-Path $bin 'sqlstudio2'))
    $applications = Join-Path $packageRoot 'usr/share/applications'
    New-Item -ItemType Directory -Force -Path $applications | Out-Null
    $desktop = (Get-Content -LiteralPath (Join-Path $root 'hosts/linux/com.endlesscontrol.desktop.desktop') -Raw) -replace '(?m)^Exec=.*$', 'Exec=/opt/sqlstudio2/endless-control'
    Set-Content -LiteralPath (Join-Path $applications 'com.endlesscontrol.desktop.desktop') -Value $desktop -NoNewline -Encoding utf8NoBOM
    $icons = Join-Path $packageRoot 'usr/share/icons/hicolor/512x512/apps'
    New-Item -ItemType Directory -Force -Path $icons | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'web/public/com.endlesscontrol.desktop.png') -Destination $icons

    $debian = Join-Path $root 'hosts/linux/debian'
    Copy-Tree (Join-Path $debian 'etc') (Join-Path $packageRoot 'etc')
    $installedSize = [long][Math]::Ceiling(((Get-ChildItem -LiteralPath $packageRoot -Recurse -File | Measure-Object Length -Sum).Sum) / 1KB)
    $control = Join-Path $packageRoot 'DEBIAN'
    Copy-Tree (Join-Path $debian 'DEBIAN') $control
    Invoke-Tool 'chmod' @('0755', (Join-Path $control 'postinst'), (Join-Path $control 'postrm'))
    Set-Content -LiteralPath (Join-Path $control 'control') -Encoding utf8NoBOM -Value @"
Package: sqlstudio2
Version: $DebianVersion
Section: database
Priority: optional
Architecture: amd64
Installed-Size: $installedSize
Depends: libgtk-4-1 (>= 4.14), libwebkitgtk-6.0-4 (>= 2.44)
Maintainer: SQLStudio2 maintainers
Description: SQL notebook and database console
 SQLStudio2 desktop application with a private Python runtime.
"@
    $artifact = Join-Path $Release "sqlstudio2_${DebianVersion}_amd64.deb"
    Invoke-Tool 'dpkg-deb' @('--root-owner-group', '--build', $packageRoot, $artifact)
    return $artifact
}

try {
    if ($Action -eq 'Lock') {
        Update-Lock
        return
    }
    # VERSION is the release version (scripts/version.py). Installers take its numeric part; Debian sorts a
    # prerelease before its release when it is written with ~.
    $Version = (Get-Content -LiteralPath (Join-Path $root 'VERSION') -Raw).Trim()
    $NumericVersion = $Version -replace '[-+].*$', ''
    $DebianVersion = ($Version -replace '\+.*$', '') -replace '-', '~'
    $target = Get-Target
    if ($IsWindows -and -not $AcceptWixEula) {
        throw ('The Windows installer is built with WiX Toolset v7, which requires accepting its Open Source Maintenance Fee ' +
            'EULA (https://wixtoolset.org/osmf/). Review it, then run: pwsh ./build.ps1 -Target Package -AcceptWixEula')
    }
    $work = Join-Path $root "build/package/$target"
    $release = Join-Path $root 'build/release'
    # Only signed CI builds split staging and assembly across runners. The protected job
    # supplies a signed host or app and signs/notarizes the installer before hashing it.
    $phase = $env:SQLSTUDIO_PACKAGE_PHASE
    if ($phase -and ($IsLinux -or $phase -notin 'stage', 'sign')) { throw 'Invalid package phase.' }
    New-Item -ItemType Directory -Force -Path $work, $release | Out-Null
    if ($phase -ne 'sign') {
        foreach ($folder in 'SQLStudio2', 'dmg', 'deb', 'msi', 'AppIcon.iconset') { Remove-Folder (Join-Path $work $folder) }
        if ($IsWindows) { Stage-Windows $work }
        if ($IsMacOS) { Stage-MacOS $target $work }
        if ($phase -eq 'stage') { return }
    }
    if ($IsWindows) {
        $exe = Join-Path $work 'SQLStudio2/WindowsHost.exe'
        if ($phase -eq 'sign') {
            . (Join-Path $PSScriptRoot 'sign-windows.ps1')
            Set-ReleaseSignature $exe
        }
        $artifact = New-WindowsInstaller $work $release
        if ($phase -eq 'sign') { Set-ReleaseSignature $artifact }
    }
    elseif ($IsMacOS) {
        $artifact = Join-Path $release "SQLStudio2-$Version-$target.dmg"
        Invoke-Tool 'bash' @((Join-Path $PSScriptRoot 'package-macos.sh'), (Join-Path $work 'dmg'), $artifact)
    }
    else { $artifact = Build-Linux $work $release }
    $hash = (Get-FileHash -LiteralPath $artifact -Algorithm SHA256).Hash.ToLowerInvariant()
    Set-Content -LiteralPath "$artifact.sha256" -Value "$hash  $(Split-Path -Leaf $artifact)" -Encoding utf8NoBOM
    Write-Host "Release artifact: $artifact" -ForegroundColor Green
    Write-Host "SHA-256: $hash" -ForegroundColor Green
}
catch {
    Write-Error $_ -ErrorAction Continue
    exit 1
}
