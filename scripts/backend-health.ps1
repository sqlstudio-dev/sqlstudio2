# Used by the browser launcher and the VS Code desktop compound. Both start Uvicorn in backend/.
function Get-BackendHeaders {
    if ($env:SQL_API_NO_CREDENTIAL -ceq '1') { return @{} }
    # Mirror app.user_data.user_data_dir, including the XDG absolute-path rule.
    $directory = if ($env:ENDLESS_DATA_DIR) {
        [IO.Path]::GetFullPath($env:ENDLESS_DATA_DIR, (Join-Path (Split-Path -Parent $PSScriptRoot) 'backend'))
    } elseif ($IsWindows) {
        $base = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $HOME 'AppData/Roaming' }
        Join-Path $base 'SQLStudio2'
    } elseif ($IsMacOS) {
        Join-Path $HOME 'Library/Application Support/SQLStudio2'
    } elseif ($env:XDG_DATA_HOME -and [IO.Path]::IsPathFullyQualified($env:XDG_DATA_HOME)) {
        Join-Path $env:XDG_DATA_HOME 'sqlstudio2'
    } else {
        Join-Path $HOME '.local/share/sqlstudio2'
    }
    $path = Join-Path $directory 'api-credential.json'
    $record = Get-Content -LiteralPath $path -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    if ($record.credential -cnotmatch '^[A-Za-z0-9_-]{32,256}$') { throw 'Invalid API credential file.' }
    return @{ 'X-Endless-Credential' = $record.credential }
}

function Test-BackendHealth([string] $Url) {
    try { $headers = Get-BackendHeaders }
    catch { $headers = @{} }
    try {
        $response = Invoke-WebRequest -Uri "$Url/api/health" -Headers $headers -NoProxy -MaximumRedirection 0 `
            -TimeoutSec 2 -SkipHttpErrorCheck -ErrorAction SilentlyContinue
    }
    catch { return $false }
    if ($null -eq $response -or $response.StatusCode -eq 401) { return $false }
    if ($response.StatusCode -ne 200 -or $response.Content -cnotmatch '^\s*\{\s*"status"\s*:\s*"ok"\s*\}\s*$') {
        throw 'Port 8000 is serving an unexpected application. Stop that server before starting this backend.'
    }
    return $true
}
