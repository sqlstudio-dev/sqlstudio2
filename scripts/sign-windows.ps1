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

# Dot-sourced only in the protected signing job. Keep secrets out of Invoke-Tool's
# command logging and out of the environment inherited by WiX.
$pfx = $env:WINDOWS_PFX_BASE64
$password = $env:WINDOWS_PFX_PASSWORD
$env:WINDOWS_PFX_BASE64 = $env:WINDOWS_PFX_PASSWORD = $null
if (-not $pfx -or -not $password) { throw 'Missing Windows signing credentials.' }

$sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits/10/bin'
$signTool = Get-ChildItem "$sdk/*/x64/signtool.exe" -File |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
if (-not $signTool) { throw 'Windows SDK signtool.exe not found.' }
"SignTool $($signTool.VersionInfo.FileVersion) ($($signTool.FullName))" |
    Add-Content -LiteralPath (Join-Path $release 'build-info.txt')

function Set-ReleaseSignature([string] $Path) {
    $file = [IO.Path]::GetTempFileName()
    try {
        [IO.File]::WriteAllBytes($file, [Convert]::FromBase64String($pfx))
        & $signTool.FullName sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /f $file /p $password $Path
        if ($LASTEXITCODE -ne 0) { throw "Authenticode signing failed for $Path." }
    }
    finally { Remove-Item -LiteralPath $file -Force }
    Invoke-Tool $signTool.FullName @('verify', '/pa', '/tw', $Path)
}
