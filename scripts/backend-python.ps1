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

# Shared Python version and backend readiness checks for development launchers.

function Test-BackendHealth([string] $Url) {
    try {
        $response = Invoke-WebRequest -Uri "$Url/api/health" -NoProxy -MaximumRedirection 0 -TimeoutSec 2 `
            -SkipHttpErrorCheck -ErrorAction SilentlyContinue
    }
    catch { return $false }
    if ($null -eq $response) { return $false }

    try { $body = ConvertFrom-Json -InputObject $response.Content -AsHashtable -NoEnumerate -ErrorAction Stop }
    catch { $body = $null }
    if ($body -is [System.Collections.IDictionary]) {
        if ($response.StatusCode -eq 401 -and 'Missing or invalid SQLStudio2 API credential.'.Equals($body['detail'])) { return $true }
        if ($response.StatusCode -eq 200 -and 'ok'.Equals($body['status'])) { return $true }
    }
    throw "Port $(([uri] $Url).Port) is serving an unexpected application. Stop that server before starting this backend."
}

function Test-BackendPythonVersion([string] $Interpreter) {
    $PSNativeCommandUseErrorActionPreference = $false
    & $Interpreter -c 'import sys; sys.exit(sys.version_info < (3, 12))' 1>$null 2>$null
    return ($LASTEXITCODE -eq 0)
}

function Assert-BackendPython([string] $Interpreter) {
    if (-not (Test-BackendPythonVersion $Interpreter)) {
        throw 'backend/.venv requires Python 3.12 or newer. Delete backend/.venv and rerun this command with Python 3.12+ on PATH.'
    }
}
