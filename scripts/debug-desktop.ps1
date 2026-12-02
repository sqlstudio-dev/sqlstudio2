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


# Steps of the VS Code "Endless Control: debug desktop" compound (.vscode/launch.json): prepare the build, then wait
# for each process the next debugger needs. Windows only, like the WebView2 attach it serves.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Prepare', 'WaitServers', 'WaitWebView')]
    [string] $Action,
    [int] $TimeoutSeconds = 60
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$workspacePath = Split-Path -Parent $PSScriptRoot
$viteUrl = 'http://127.0.0.1:5173'
$apiUrl = 'http://127.0.0.1:8000'
$webViewPort = 9222

function Test-Port([int] $Port) {
    $client = [Net.Sockets.TcpClient]::new()
    try { $client.Connect('127.0.0.1', $Port); return $true }
    catch { return $false }
    finally { $client.Dispose() }
}

function Test-Vite {
    $page = Invoke-WebRequest -Uri $viteUrl -TimeoutSec 2
    return $page.Content -match '/@vite/client' -and $page.Content -match 'SQL Notebook \| Endless Control'
}

function Test-Backend { (Invoke-RestMethod -Uri "$apiUrl/api/health" -TimeoutSec 2).status -eq 'ok' }

function Test-WebView {
    $pages = Invoke-RestMethod -Uri "http://127.0.0.1:$webViewPort/json/list" -TimeoutSec 2
    return @($pages | Where-Object { $_.url -like "$viteUrl/*" }).Count -gt 0
}

function Invoke-Checked([string] $Name, [string[]] $Arguments) {
    Write-Host "> $Name $($Arguments -join ' ')" -ForegroundColor Cyan
    & $Name @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Name failed with exit code $LASTEXITCODE." }
}

try {
    if (-not $IsWindows) { throw 'The desktop debug compound targets the Windows host (WebView2).' }
    if ($Action -eq 'Prepare') {
        foreach ($port in 5173, 8000, $webViewPort) {
            if (Test-Port $port) {
                throw "Port $port is in use. Run pwsh ./build.ps1 -Stop to stop this workspace's app, Vite and backend, then press F5 again."
            }
        }
        Push-Location -LiteralPath $workspacePath
        try {
            Invoke-Checked 'pwsh' @('-NoProfile', '-File', (Join-Path $workspacePath 'build.ps1'), '-Target', 'Backend')
            if (-not (Test-Path -LiteralPath 'web/node_modules')) { Invoke-Checked 'npm.cmd' @('--prefix', 'web', 'ci') }
            Invoke-Checked 'dotnet' @('build', 'hosts/windows/WindowsHost.csproj', '--configuration', 'Debug', '--nologo')
        }
        finally { Pop-Location }
        return
    }

    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        $ready = $false
        try {
            $ready = switch ($Action) {
                'WaitServers' { (Test-Vite) -and (Test-Backend) }
                'WaitWebView' { Test-WebView }
            }
        }
        catch { }  # not listening yet
        if ($ready) { Write-Host "$Action ready."; return }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "$Action timed out after $TimeoutSeconds seconds. Check the Vite, backend and native host Debug Consoles."
}
catch {
    Write-Error $_ -ErrorAction Continue
    exit 1
}
