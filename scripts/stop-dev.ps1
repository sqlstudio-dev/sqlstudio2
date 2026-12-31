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


# Stops this workspace's development processes: the native app (with its WebView2 children), the Vite server and the
# backend. Processes of other checkouts, VS Code itself and unrelated Node/Python work are left alone.
# -WhatIf lists what would be stopped.
[CmdletBinding(SupportsShouldProcess)]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$workspacePath = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$comparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }

function Test-Contains([string] $Text, [string] $Part) {
    -not [string]::IsNullOrEmpty($Text) -and $Text.Replace('\', '/').IndexOf($Part.Replace('\', '/'), $comparison) -ge 0
}

$namePattern = '^(WindowsHost|endless-control|endless-control-mac|dotnet|node|python.*)$'

# Id, name, executable and command line of the processes that could be ours. Windows answers in one CIM query;
# reading Process.CommandLine there would run a query per process.
function Get-Candidates {
    if ($IsWindows) {
        $filter = "Name='WindowsHost.exe' OR Name='dotnet.exe' OR Name='node.exe' OR Name LIKE 'python%'"
        foreach ($item in Get-CimInstance Win32_Process -Filter $filter) {
            [pscustomobject]@{ Id = [int] $item.ProcessId; Name = [IO.Path]::GetFileNameWithoutExtension($item.Name)
                Path = $item.ExecutablePath; CommandLine = $item.CommandLine }
        }
        return
    }
    foreach ($process in Get-Process | Where-Object ProcessName -Match $namePattern) {
        try { [pscustomobject]@{ Id = $process.Id; Name = $process.ProcessName; Path = $process.Path; CommandLine = $process.CommandLine } }
        catch { }  # exited or not ours to read
    }
}

function Test-WorkspaceProcess($Candidate) {
    switch -Regex ($Candidate.Name) {
        '^(WindowsHost|endless-control|endless-control-mac)$' { return (Test-Contains $Candidate.Path $workspacePath) }
        '^dotnet$' { return (Test-Contains $Candidate.CommandLine (Join-Path $workspacePath 'hosts/windows/bin')) }
        '^node$' { return (Test-Contains $Candidate.CommandLine (Join-Path $workspacePath 'web/node_modules/vite')) }
        '^python' {
            # Only the API server (uvicorn, or desktop_backend.py started by a host): VS Code's Python language servers run
            # on the same interpreter.
            $venv = Join-Path $workspacePath 'backend/.venv'
            return ((Test-Contains $Candidate.CommandLine 'uvicorn') -or (Test-Contains $Candidate.CommandLine 'desktop_backend.py')) -and
                ((Test-Contains $Candidate.Path $venv) -or (Test-Contains $Candidate.CommandLine $venv))
        }
    }
    return $false
}

$stopped = 0
foreach ($candidate in Get-Candidates) {
    if ($candidate.Id -eq $PID -or -not (Test-WorkspaceProcess $candidate)) { continue }
    if (-not $PSCmdlet.ShouldProcess("$($candidate.Name) (PID $($candidate.Id)) and its child processes", 'Stop')) { continue }
    $process = Get-Process -Id $candidate.Id -ErrorAction SilentlyContinue
    if (-not $process) { continue }
    try {
        $process.Kill($true)
        [void] $process.WaitForExit(5000)
        Write-Host "Stopped $($process.ProcessName) (PID $($process.Id))"
        $stopped++
    }
    catch [InvalidOperationException] { }  # it exited meanwhile
    catch [ComponentModel.Win32Exception] { Write-Warning "Could not stop PID $($process.Id): $($_.Exception.Message)" }
}
if (-not $WhatIfPreference) {
    Write-Host $(if ($stopped) { "Stopped $stopped process tree(s)." } else { 'No workspace processes were running.' }) -ForegroundColor Green
}
