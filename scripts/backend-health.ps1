# Used by the browser launcher and the VS Code desktop compound. Both start Uvicorn in backend/.
$script:warnedMissingLsof = $false

function Get-BackendCredential {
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
    $record = Get-Content -LiteralPath $path -Raw -ErrorAction Stop | ConvertFrom-Json -NoEnumerate -ErrorAction Stop
    if ($record -is [array] -or $record.credential -isnot [string] -or
        $record.credential -cnotmatch '^[A-Za-z0-9_-]{32,256}\z' -or
        ($record.pid -isnot [long] -and $record.pid -isnot [int]) -or $record.pid -le 0) {
        throw 'Invalid API credential file.'
    }
    return $record
}

function Test-BackendListener([int] $Port, [long] $BackendPid) {
    if ($IsWindows) {
        $owners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop |
            Select-Object -ExpandProperty OwningProcess)
    } else {
        if (-not (Get-Command lsof -CommandType Application -ErrorAction SilentlyContinue)) {
            if (-not $script:warnedMissingLsof) {
                Write-Warning 'Install lsof to verify the backend listener. The API credential will not be sent.'
                $script:warnedMissingLsof = $true
            }
            return $false
        }
        $owners = @(lsof -nP "-iTCP:$Port" -sTCP:LISTEN -t)
        if ($LASTEXITCODE -ne 0) { return $false }
    }
    # Different addresses on the same port may belong to different processes.
    return $owners.Count -gt 0 -and @($owners -ne $BackendPid).Count -eq 0
}

function Test-HealthBody([string] $Body, [string] $Name, [string] $Value) {
    try {
        $document = [System.Text.Json.JsonDocument]::Parse($Body, [System.Text.Json.JsonDocumentOptions]::new())
    }
    catch [System.Text.Json.JsonException] { return $false }
    try {
        if ($document.RootElement.ValueKind -ne 'Object') { return $false }
        $fields = @($document.RootElement.EnumerateObject())
        return $fields.Count -eq 1 -and $fields[0].Name.Equals($Name) -and
            $fields[0].Value.ValueKind -eq 'String' -and $fields[0].Value.GetString().Equals($Value)
    } finally {
        $document.Dispose()
    }
}

function Test-BackendHealth([string] $Url) {
    $endpoint = [uri] $Url
    if (-not $endpoint.IsLoopback) { return $false }
    $port = $endpoint.Port
    $headers = @{}
    while ($true) {
        try {
            $response = Invoke-WebRequest -Uri "$Url/api/health" -Headers $headers -NoProxy -MaximumRedirection 0 `
                -TimeoutSec 2 -SkipHttpErrorCheck -ErrorAction SilentlyContinue
        }
        catch { return $false }
        if ($null -eq $response) { return $false }
        if ($response.StatusCode -eq 200 -and (Test-HealthBody $response.Content 'status' 'ok')) { return $true }
        if ($response.StatusCode -ne 401 -or
            -not (Test-HealthBody $response.Content 'detail' 'Missing or invalid SQLStudio2 API credential.')) {
            throw "Port $port is serving an unexpected application. Stop that server before starting this backend."
        }
        if ($headers.Count -gt 0) { return $false }  # A stale credential was refused.

        # A matching refusal alone cannot identify the listener. Check ownership before retrying.
        try {
            $record = Get-BackendCredential
            if (-not (Test-BackendListener $port $record.pid)) { return $false }
        }
        catch { return $false }
        $headers = @{ 'X-Endless-Credential' = $record.credential }
    }
}
