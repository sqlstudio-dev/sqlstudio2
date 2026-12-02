#requires -Version 7.0
<#
.SYNOPSIS
Build the web frontend and/or the native host on Windows, macOS, or Linux.
.EXAMPLE
pwsh ./build.ps1 -Help
.EXAMPLE
pwsh ./build.ps1 -Target Web
.EXAMPLE
pwsh ./build.ps1
.EXAMPLE
pwsh ./build.ps1 -Target React
.EXAMPLE
pwsh ./build.ps1 -Target Native -Configuration Debug
.EXAMPLE
pwsh ./build.ps1 -Platform Windows -InstallDependencies
.EXAMPLE
pwsh ./build.ps1 -Start
.EXAMPLE
pwsh ./build.ps1 -Stop
#>
[CmdletBinding()]
param(
    [ValidateSet('All', 'Web', 'React', 'Desktop', 'Native', 'Go', 'GoFormat', 'Coverage', 'Stop')]
    [string] $Target = 'All',

    [ValidateSet('Auto', 'Windows', 'macOS', 'Linux')]
    [string] $Platform = 'Auto',

    [ValidateSet('Debug', 'Release')]
    [string] $Configuration = 'Release',

    [switch] $InstallDependencies,

    # Licensing configuration embedded in the native helper (mstitch-native). Release builds need all three for
    # licensing to work; without them the helper fails closed (machine-file export is refused). Debug builds default
    # to the local development licensing server and its development key. Never pass a private key here.
    [string] $LicensePublicKey = $env:MSTITCH_LICENSE_PUBLIC_KEY,
    [string] $LicenseServerUrl = $env:MSTITCH_LICENSE_SERVER_URL,
    [string] $LicensePortalUrl = $env:MSTITCH_LICENSE_PORTAL_URL,

    [switch] $Start,

    [switch] $Stop,

    # Coverage: open the HTML overview when it is written.
    [switch] $Open,

    [Alias('h')]
    [switch] $Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Show-Usage {
    Write-Host 'mStitch build' -ForegroundColor Cyan
    Write-Host 'Usage:' -ForegroundColor Yellow
    Write-Host '  pwsh ./build.ps1 [-Target All|Web|React|Native|Go|GoFormat|Coverage|Stop] [-Platform Auto|Windows|macOS|Linux]'
    Write-Host '                   [-Configuration Debug|Release] [-InstallDependencies] [-Start] [-Open]'
    Write-Host '  pwsh ./build.ps1 -Help'
    Write-Host '  pwsh ./build.ps1 -Stop'
    Write-Host ''
    Write-Host 'Options:' -ForegroundColor Yellow
    Write-Host '  -Target               All (default): desktop bundle + native; Web: browser frontend + Go WASM only.'
    Write-Host '                        React is an alias for Web; Desktop: the desktop bundle (no in-browser export);'
    Write-Host '                        Native: licensing helper + host, using an existing desktop web/dist.'
    Write-Host '  -LicensePublicKey     Base64 Ed25519 public key(s), comma-separated, embedded in the helper.'
    Write-Host '  -LicenseServerUrl     Licensing API base URL (HTTPS), e.g. https://licenses.example.com/api.'
    Write-Host '  -LicensePortalUrl     Customer portal URL (HTTPS). Debug builds default to the local dev servers.'
    Write-Host '                        Go: format check, lint, vet, race tests; GoFormat: apply formatting.'
    Write-Host '                        Coverage: unit tests of web, licensing/client, backend and licensing/server'
    Write-Host '                        (not page) with HTML coverage reports in build/coverage (index.html).'
    Write-Host '  -Open                 Coverage: open build/coverage/index.html when done.'
    Write-Host '  -Platform             Native host OS; Auto (default) selects this machine.'
    Write-Host '  -Configuration        Native build configuration: Release (default) or Debug.'
    Write-Host '  -InstallDependencies  Run npm ci even when web/node_modules exists.'
    Write-Host '  -Start                Start the development server after building; launch native'
    Write-Host '                        app too for All/Native. Server stays running after exit.'
    Write-Host '  -Stop                 On Windows, kill this workspace''s web/app process trees, including'
    Write-Host '                        WebView2, backend helpers and Delve. Also available as -Target Stop.'
    Write-Host '                        Stops all configurations without building. Unsaved app changes are lost.'
    Write-Host '  -Help, -h             Show this help without building or installing anything.'
    Write-Host ''
    Write-Host 'Examples:' -ForegroundColor Yellow
    Write-Host '  pwsh ./build.ps1 -Target Web' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Target Web -InstallDependencies -Start' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Target Native -Configuration Debug' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Start' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Stop' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Target Go' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Target GoFormat' -ForegroundColor Green
    Write-Host '  pwsh ./build.ps1 -Target Coverage -Open' -ForegroundColor Green
    Write-Host ''
    Write-Host 'Requirements:' -ForegroundColor Yellow
    Write-Host '  Web: Node.js/npm and Go 1.26.2+. Output: web/dist (serve with a static web server).'
    Write-Host '  Native: Windows .NET 10 SDK; macOS Swift 5.9+; Linux Meson/Ninja, GTK 4/WebKitGTK 6.'
    Write-Host '  Go checks: golangci-lint v2.11.3; race tests also need CGO_ENABLED=1 and a C compiler.'
}

if ($Help) {
    Show-Usage
    return
}

if ($Stop -or $Target -eq 'Stop') {
    if ($Start -or $Open -or $InstallDependencies) { throw '-Stop cannot be combined with -Start, -Open or -InstallDependencies.' }
    try { & (Join-Path $PSScriptRoot 'scripts/stop-dev.ps1') }
    catch {
        Write-Error $_ -ErrorAction Continue
        exit 1
    }
    return
}

if ($Target -in 'Go', 'GoFormat') {
    if ($Start) { throw '-Start is only supported for application build targets.' }
    & (Join-Path $PSScriptRoot 'scripts/check-go.ps1') -Format:($Target -eq 'GoFormat')
    return
}

if ($Target -eq 'Coverage') {
    if ($Start) { throw '-Start is only supported for application build targets.' }
    try {
        & (Join-Path $PSScriptRoot 'scripts/coverage.ps1') -InstallDependencies:$InstallDependencies -Open:$Open
    }
    catch {
        Write-Error $_ -ErrorAction Continue
        exit 1
    }
    return
}
if ($Open) { throw '-Open is only supported with -Target Coverage.' }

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
$buildReact = $Target -in 'All', 'Web', 'React', 'Desktop'
# The desktop hosts ship the desktop bundle, whose engine cannot export machine files by itself.
$desktopBundle = $Target -in 'All', 'Desktop'
$buildNative = $Target -in 'All', 'Native'

# Builds backend/cmd/mstitch-native with the licensing settings embedded, into build/native.
function Build-LicensingHelper([string] $Platform, [string] $Configuration) {
    $development = $Configuration -eq 'Debug'
    $key, $server, $portal = $LicensePublicKey, $LicenseServerUrl, $LicensePortalUrl
    if ($development) {
        if (-not $server) { $server = 'http://localhost:8080/api' }
        if (-not $portal) { $portal = 'http://127.0.0.1:5174' }
        if (-not $key -and (Test-Path -LiteralPath 'licensing/server/license.key')) {
            # Only the public half is read, through the server's own tool.
            Push-Location 'licensing/server'
            try { $key = (& go run ./cmd/keygen -show-public | Select-String 'Public key \(base64\): (.+)').Matches[0].Groups[1].Value }
            finally { Pop-Location }
        }
    }
    if (-not ($key -and $server -and $portal)) {
        Write-Warning ('Building the licensing helper WITHOUT a complete licensing configuration (-LicensePublicKey, ' +
            '-LicenseServerUrl, -LicensePortalUrl). It will refuse machine-file export until rebuilt with them.')
    }
    foreach ($url in @($server, $portal)) {
        if ($url -and -not $development -and -not $url.StartsWith('https://')) { throw "Release licensing URLs must use HTTPS: $url" }
    }
    $package = 'mstitch/backend/desktop/licensing'
    $mode = if ($development) { 'development' } else { 'production' }
    $flags = @("-X $package.buildMode=$mode")
    if ($key) { $flags += "-X $package.trustedKeys=$key" }
    if ($server) { $flags += "-X $package.serverURL=$server" }
    if ($portal) { $flags += "-X $package.portalURL=$portal" }
    if (-not $development) { $flags += '-s -w' }
    $name = if ($Platform -eq 'Windows') { 'mstitch-native.exe' } else { 'mstitch-native' }
    $output = Join-Path $PSScriptRoot "build/native/$name"
    New-Item -ItemType Directory -Force -Path (Split-Path $output) | Out-Null
    Push-Location 'backend'
    try {
        # macOS needs cgo for the Keychain; elsewhere the helper is pure Go.
        if ($Platform -eq 'macOS') { $env:CGO_ENABLED = '1' }
        # Keep local source paths and disable optimization/inlining for Delve in Debug.
        $debugFlags = if ($development) { @('-gcflags', 'all=-N -l') } else { @('-trimpath') }
        Invoke-BuildTool 'go' (@('build') + $debugFlags + @('-ldflags', ($flags -join ' '), '-o', $output, './cmd/mstitch-native')) | Out-Host
    }
    finally { Pop-Location }
    Write-Host "Licensing helper ($mode): $output" -ForegroundColor Green
    return $output
}

# The native hosts refuse a browser bundle; say so before building them.
function Assert-DesktopBundle {
    $marker = 'web/dist/mstitch-build.json'
    $target = if (Test-Path -LiteralPath $marker) { (Get-Content -Raw -LiteralPath $marker | ConvertFrom-Json).target } else { $null }
    if ($target -ne 'desktop') {
        throw 'web/dist is not the desktop bundle. Run ./build.ps1 -Target Desktop (or -Target All) first.'
    }
}

# Resolve every project path relative to this script, regardless of caller cwd.
Push-Location -LiteralPath $PSScriptRoot
try {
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
        if ($buildReact) { Require-Tool 'go' 'Install Go 1.26.2 or newer to compile the WebAssembly engine.' }
        Require-Tool 'node' 'Install a Node.js version supported by web/package.json and Vite.'
        $npm = if ($IsWindows) { 'npm.cmd' } else { 'npm' }
        Require-Tool $npm 'Install Node.js with npm.'
        if ($InstallDependencies -or -not (Test-Path -LiteralPath 'web/node_modules')) {
            Invoke-BuildTool $npm @('--prefix', 'web', 'ci')
        }
        if ($buildReact) {
            $script = if ($desktopBundle) { 'build:desktop' } else { 'build' }
            Invoke-BuildTool $npm @('--prefix', 'web', 'run', $script)
            $kind = if ($desktopBundle) { 'desktop' } else { 'browser' }
            Write-Host "React output ($kind bundle): $(Join-Path $PSScriptRoot 'web/dist')" -ForegroundColor Green
        }
    }

    if ($buildNative) {
        if (-not $Start -and -not (Test-Path -LiteralPath 'web/dist/index.html')) {
            throw 'React output is missing. Run ./build.ps1 -Target Desktop first, or use -Target All.'
        }
        if (-not $Start) { Assert-DesktopBundle }
        Require-Tool 'go' 'Install Go 1.26.2 or newer to build the licensing helper.'
        $helper = Build-LicensingHelper $selectedPlatform $Configuration
        $nativeConfig = $Configuration.ToLowerInvariant()
        switch ($selectedPlatform) {
            'Windows' {
                Invoke-BuildTool 'dotnet' @('build', 'hosts/windows/WindowsHost.csproj', '--configuration', $Configuration, '--nologo')
                $output = "hosts/windows/bin/$Configuration/net10.0-windows/WindowsHost.exe"
            }
            'macOS' {
                Invoke-BuildTool 'swift' @('build', '--package-path', 'hosts/macos', '--configuration', $nativeConfig)
                $output = "hosts/macos/.build/$nativeConfig/endless-control-mac"
                Copy-Item -LiteralPath $helper -Destination "hosts/macos/.build/$nativeConfig/" -Force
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
                Copy-Item -LiteralPath $helper -Destination "$buildDirectory/" -Force
            }
        }
        Write-Host "Native output: $(Join-Path $PSScriptRoot $output)" -ForegroundColor Green
        if ($selectedPlatform -ne 'Windows') {
            Write-Host "When launching, set ENDLESS_CONTROL_WEB_ROOT to $(Join-Path $PSScriptRoot 'web/dist')."
        }
    }

    if ($Start) {
        $launchArguments = @{}
        if ($buildNative) { $launchArguments.NativeExecutable = Join-Path $PSScriptRoot $output }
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
