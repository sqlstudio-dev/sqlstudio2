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

<#
.SYNOPSIS
Build SQLStudio2: the React frontend, the Python backend environment and the native host.
.EXAMPLE
pwsh ./build.ps1 -Help
.EXAMPLE
pwsh ./build.ps1
.EXAMPLE
pwsh ./build.ps1 -Target React
.EXAMPLE
pwsh ./build.ps1 -Target Native -Configuration Debug
.EXAMPLE
pwsh ./build.ps1 -Target Backend
.EXAMPLE
pwsh ./build.ps1 -Target Test
.EXAMPLE
pwsh ./build.ps1 -Target Package
.EXAMPLE
pwsh ./build.ps1 -Start
.EXAMPLE
pwsh ./build.ps1 -Stop
#>
[CmdletBinding()]
param(
    [ValidateSet('All', 'React', 'Web', 'Native', 'Backend', 'Test', 'Package', 'Lock', 'Stop')]
    [string] $Target = 'All',

    [ValidateSet('Auto', 'Windows', 'macOS', 'Linux')]
    [string] $Platform = 'Auto',

    [ValidateSet('Debug', 'Release')]
    [string] $Configuration = 'Release',

    [switch] $InstallDependencies,

    [switch] $AcceptWixEula,

    [switch] $Start,

    [switch] $Stop,

    [Alias('h')]
    [switch] $Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Show-Usage {
    Write-Host 'SQLStudio2 build' -ForegroundColor Cyan
    Write-Host 'Usage:' -ForegroundColor Yellow
    Write-Host '  pwsh ./build.ps1 [-Target All|React|Native|Backend|Test|Package|Lock|Stop] [-Platform Auto|Windows|macOS|Linux]'
    Write-Host '                   [-Configuration Debug|Release] [-InstallDependencies] [-AcceptWixEula] [-Start]'
    Write-Host '  pwsh ./build.ps1 -Help'
    Write-Host '  pwsh ./build.ps1 -Stop'
    Write-Host ''
    Write-Host 'Options:' -ForegroundColor Yellow
    Write-Host '  -Target               All (default): backend environment, React bundle and native host for this OS.'
    Write-Host '                        React (alias Web): web/dist only. Native: the host, using an existing web/dist.'
    Write-Host '                        Backend: create backend/.venv and install backend/requirements*.txt.'
    Write-Host '                        Test: web typecheck and tests, backend unit tests, Windows host tests.'
    Write-Host '                        Package: release artifact for this OS in build/release (Windows .msi, macOS .dmg'
    Write-Host '                        with SQLStudio2.app, Linux .deb), with a private Python runtime; see doc/packaging.md.'
    Write-Host '                        Lock: regenerate backend/packaging/<os>-<arch>.lock.txt for Package.'
    Write-Host '                        Stop: same as -Stop.'
    Write-Host '  -Platform             Native host OS; Auto (default) selects this machine.'
    Write-Host '  -Configuration        Native build configuration: Release (default) or Debug.'
    Write-Host '  -InstallDependencies  Run npm ci / pip install even when web/node_modules or backend/.venv exists.'
    Write-Host '  -AcceptWixEula        Accept the WiX v7 OSMF EULA (https://wixtoolset.org/osmf/), required for the Windows .msi.'
    Write-Host '  -Start                After building, start Vite (port 5173). With All/Native, open the native app'
    Write-Host '                        against Vite; it starts and owns its backend (config.json port, default 8000).'
    Write-Host '                        Otherwise start the backend on port 8000 for the browser. Vite keeps running.'
    Write-Host '  -Stop                 Stop this workspace''s native app, Vite and backend processes. Unsaved work is lost.'
    Write-Host '  -Help, -h             Show this help without building or installing anything.'
    Write-Host ''
    Write-Host 'Examples:' -ForegroundColor Yellow
    Write-Host '  pwsh ./build.ps1 -Target React' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Target Native -Configuration Debug' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Target Backend -InstallDependencies' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Target Test' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Target Package' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Start' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Stop' -ForegroundColor Green
    Write-Host ''
    Write-Host 'Requirements:' -ForegroundColor Yellow
    Write-Host '  React: Node.js ^22.22.2 || ^24.15.0 || >=26.0.0 with npm. Backend: Python 3.12+.'
    Write-Host '  Native: Windows .NET 10 SDK; macOS Swift 5.9+; Linux Meson/Ninja, GTK 4/WebKitGTK 6.'
    Write-Host '  Package: the Native and React requirements, network access for the pinned runtime and wheels;'
    Write-Host '           macOS Xcode tools (sips, iconutil, codesign, hdiutil); Linux dpkg-deb.'
}

if ($Help) {
    Show-Usage
    return
}

if ($Stop -or $Target -eq 'Stop') {
    if ($Start -or $InstallDependencies) { throw '-Stop cannot be combined with -Start or -InstallDependencies.' }
    try { & (Join-Path $PSScriptRoot 'scripts/stop-dev.ps1') }
    catch {
        Write-Error $_ -ErrorAction Continue
        exit 1
    }
    return
}

function Require-Tool([string] $Name, [string] $Instructions) {
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "Required tool '$Name' was not found. $Instructions"
    }
}

function Invoke-BuildTool([string] $Name, [string[]] $Arguments) {
    Write-Host "> $Name $($Arguments -join ' ')" -ForegroundColor Cyan
    & $Name @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Name failed with exit code $LASTEXITCODE."
    }
}

$hostPlatform = if ($IsWindows) { 'Windows' } elseif ($IsMacOS) { 'macOS' } elseif ($IsLinux) { 'Linux' } else { throw 'Unsupported operating system.' }
$selectedPlatform = if ($Platform -eq 'Auto') { $hostPlatform } else { $Platform }
$buildReact = $Target -in 'All', 'React', 'Web'
$buildNative = $Target -in 'All', 'Native'
$npm = if ($IsWindows) { 'npm.cmd' } else { 'npm' }
$venvPython = if ($IsWindows) { 'backend/.venv/Scripts/python.exe' } else { 'backend/.venv/bin/python' }
. (Join-Path $PSScriptRoot 'scripts/backend-python.ps1')

function Install-WebDependencies {
    Require-Tool 'node' 'Install Node.js ^22.22.2 || ^24.15.0 || >=26.0.0.'
    Require-Tool $npm 'Install Node.js with npm.'
    if ($InstallDependencies -or -not (Test-Path -LiteralPath 'web/node_modules')) {
        Invoke-BuildTool $npm @('--prefix', 'web', 'ci')
    }
}

# backend/.venv with the runtime (and, for tests, development) requirements.
function Install-Backend([switch] $Development) {
    $created = $false
    if (-not (Test-Path -LiteralPath $venvPython)) {
        $candidates = if ($IsWindows) { 'python', 'py', 'python3' } else { 'python3', 'python' }
        $python = foreach ($candidate in $candidates) {
            if ((Get-Command $candidate -CommandType Application -ErrorAction SilentlyContinue) -and
                (Test-BackendPythonVersion $candidate)) {
                $candidate
                break
            }
        }
        if (-not $python) { throw 'Python 3.12+ was not found. Install it and make sure python is on PATH.' }
        Invoke-BuildTool $python @('-m', 'venv', 'backend/.venv')
        $created = $true
    }
    else { Assert-BackendPython $venvPython }
    # The marker holds the hashes of the requirement files the development packages were installed from, so they are
    # installed again whenever either file changes.
    $marker = 'backend/.venv/.endless-dev-requirements'
    $fingerprint = (Get-FileHash -Algorithm SHA256 -LiteralPath 'backend/requirements.txt', 'backend/requirements-dev.txt').Hash -join ' '
    $installed = if (Test-Path -LiteralPath $marker) { "$(Get-Content -LiteralPath $marker -Raw)".Trim() } else { '' }
    $needsDevelopment = $Development -and $installed -ne $fingerprint
    if ($created -or $InstallDependencies -or $needsDevelopment) {
        $requirements = if ($Development) { 'backend/requirements-dev.txt' } else { 'backend/requirements.txt' }
        Invoke-BuildTool $venvPython @('-m', 'pip', 'install', '--disable-pip-version-check', '-r', $requirements)
        if ($Development) { Set-Content -LiteralPath $marker -Value $fingerprint -NoNewline }
    }
    Write-Host "Backend environment: $(Join-Path $PSScriptRoot 'backend/.venv')" -ForegroundColor Green
}

function Test-BackendHealth([string] $Url) {
    try { $response = Invoke-WebRequest -Uri "$Url/api/health" -TimeoutSec 2 }
    catch { return $false }
    if ($response.Content -notmatch '"status"\s*:\s*"ok"') {
        throw 'Port 8000 is serving an unexpected application. Stop that server before starting this backend.'
    }
    return $true
}

function Start-Backend {
    $apiUrl = 'http://127.0.0.1:8000'
    if (Test-BackendHealth $apiUrl) {
        Write-Host "Using running backend: $apiUrl" -ForegroundColor Green
        return
    }
    if (Test-Path -LiteralPath $venvPython) { Assert-BackendPython $venvPython }
    else { Install-Backend }

    $logDirectory = Join-Path $PSScriptRoot 'build/logs'
    New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
    $processOptions = @{
        FilePath = Join-Path $PSScriptRoot $venvPython
        ArgumentList = @('-m', 'uvicorn', 'app.main:app', '--app-dir', '.', '--host', '127.0.0.1', '--port', '8000')
        WorkingDirectory = Join-Path $PSScriptRoot 'backend'
        RedirectStandardOutput = Join-Path $logDirectory 'backend.log'
        RedirectStandardError = Join-Path $logDirectory 'backend-error.log'
        PassThru = $true
    }
    if ($IsWindows) { $processOptions.WindowStyle = 'Hidden' }
    $backendProcess = Start-Process @processOptions
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    try {
        while (-not (Test-BackendHealth $apiUrl)) {
            if ($backendProcess.HasExited) { throw "Backend exited. See $logDirectory/backend-error.log." }
            if ([DateTime]::UtcNow -ge $deadline) { throw "Backend did not become ready in 30 seconds. See $logDirectory/backend-error.log." }
            Start-Sleep -Milliseconds 250
        }
        Write-Host "Backend ready: $apiUrl (PID $($backendProcess.Id))" -ForegroundColor Green
    }
    catch {
        if (-not $backendProcess.HasExited) { Stop-Process -Id $backendProcess.Id -ErrorAction SilentlyContinue }
        throw
    }
}

function Invoke-Tests {
    Install-WebDependencies
    Invoke-BuildTool $npm @('--prefix', 'web', 'run', 'typecheck')
    Invoke-BuildTool $npm @('--prefix', 'web', 'test')
    Install-Backend -Development
    Push-Location 'backend'
    try {
        # Live-database tests skip themselves unless their server settings are present.
        Invoke-BuildTool (Join-Path $PSScriptRoot $venvPython) @('-m', 'unittest', 'discover', '-s', 'tests', '-v')
    }
    finally { Pop-Location }
    if ($hostPlatform -eq 'Windows' -and (Get-Command 'dotnet' -ErrorAction SilentlyContinue)) {
        # The desktop tests run the built host with the packaged React app (web/dist).
        Invoke-BuildTool $npm @('--prefix', 'web', 'run', 'build')
        Invoke-BuildTool 'dotnet' @('run', '--project', 'hosts/windows.tests/HostTests.csproj', '--nologo')
    }
    Write-Host 'All tests passed.' -ForegroundColor Green
}

# Resolve every project path relative to this script, regardless of caller cwd.
Push-Location -LiteralPath $PSScriptRoot
try {
    if ($Target -eq 'Test') {
        if ($Start) { throw '-Start is only supported for application build targets.' }
        Invoke-Tests
        return
    }
    if ($Target -in 'Package', 'Lock') {
        if ($Start) { throw '-Start is only supported for application build targets.' }
        if ($Platform -ne 'Auto' -and $Platform -ne $hostPlatform) { throw "Package $Platform on $Platform; this machine runs $hostPlatform." }
        $packageArguments = @{ Action = $Target }
        if ($Target -eq 'Package') {
            Require-Tool $(if ($hostPlatform -eq 'Windows') { 'dotnet' } elseif ($hostPlatform -eq 'macOS') { 'swift' } else { 'meson' }) 'See pwsh ./build.ps1 -Help.'
            Install-WebDependencies
            Invoke-BuildTool $npm @('--prefix', 'web', 'run', 'build')
            if ($AcceptWixEula) { $packageArguments.AcceptWixEula = $true }
        }
        & (Join-Path $PSScriptRoot 'scripts/package.ps1') @packageArguments
        if ($LASTEXITCODE -ne 0) { throw "Packaging failed with exit code $LASTEXITCODE." }
        return
    }
    if ($Target -in 'All', 'Backend') {
        Install-Backend
    }
    if ($Target -eq 'Backend') {
        if ($Start) { Start-Backend }
        return
    }

    if ($buildNative) {
        if ($selectedPlatform -ne $hostPlatform) {
            throw "Build the $selectedPlatform host on $selectedPlatform. This machine runs $hostPlatform; native cross-compilation is not configured. Use -Target React to build only the shared frontend."
        }
        switch ($selectedPlatform) {
            'Windows' { Require-Tool 'dotnet' 'Install the .NET 10 SDK.' }
            'macOS' { Require-Tool 'swift' 'Install Xcode Command Line Tools with Swift 5.9 or newer.' }
            'Linux' {
                Require-Tool 'meson' 'Install Meson, Ninja, a C compiler, GTK 4 and WebKitGTK 6 development packages.'
                Require-Tool 'ninja' 'Install Ninja.'
            }
        }
    }

    if ($buildReact -or $Start) {
        Install-WebDependencies
        if ($buildReact) {
            Invoke-BuildTool $npm @('--prefix', 'web', 'run', 'build')
            Write-Host "React output: $(Join-Path $PSScriptRoot 'web/dist')" -ForegroundColor Green
        }
    }

    if ($buildNative) {
        # With -Start the host loads the Vite server, so the static bundle is optional.
        if (-not $Start -and -not (Test-Path -LiteralPath 'web/dist/index.html')) {
            throw 'React output is missing. Run ./build.ps1 -Target React first, or use -Target All.'
        }
        $nativeConfig = $Configuration.ToLowerInvariant()
        switch ($selectedPlatform) {
            'Windows' {
                Invoke-BuildTool 'dotnet' @('build', 'hosts/windows/WindowsHost.csproj', '--configuration', $Configuration, '--nologo')
                $output = "hosts/windows/bin/$Configuration/net10.0-windows/WindowsHost.exe"
            }
            'macOS' {
                Invoke-BuildTool 'swift' @('build', '--package-path', 'hosts/macos', '--configuration', $nativeConfig)
                $output = "hosts/macos/.build/$nativeConfig/endless-control-mac"
            }
            'Linux' {
                $buildDirectory = "build/linux/$nativeConfig"
                $setup = @('setup', $buildDirectory, 'hosts/linux', '--buildtype', $nativeConfig)
                if (Test-Path -LiteralPath "$buildDirectory/meson-private/coredata.dat") {
                    $setup += '--reconfigure'
                }
                Invoke-BuildTool 'meson' $setup
                Invoke-BuildTool 'meson' @('compile', '-C', $buildDirectory)
                $output = "$buildDirectory/endless-control"
            }
        }
        Write-Host "Native output: $(Join-Path $PSScriptRoot $output)" -ForegroundColor Green
        if ($selectedPlatform -ne 'Windows') {
            Write-Host "When launching, set ENDLESS_CONTROL_WEB_ROOT to $(Join-Path $PSScriptRoot 'web/dist')."
        }
    }

    if ($Start) {
        # One backend owner per launch mode: the native host starts its own; a browser uses one on port 8000.
        $launchArguments = @{}
        if ($buildNative) {
            if (-not (Test-Path -LiteralPath $venvPython)) { Install-Backend }
            $launchArguments.NativeExecutable = Join-Path $PSScriptRoot $output
        }
        else { Start-Backend }
        & (Join-Path $PSScriptRoot 'scripts/start-dev.ps1') @launchArguments
    }
}
catch {
    Write-Error $_ -ErrorAction Continue
    exit 1
}
finally {
    Pop-Location
}
