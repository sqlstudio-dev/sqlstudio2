# Used by the browser launcher and the VS Code desktop compound. Both start Uvicorn in backend/.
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
        $record.credential -cnotmatch '^[A-Za-z0-9_-]{32,256}\z') {
        throw 'Invalid API credential file.'
    }
    return $record.credential
}

function ConvertTo-Base64Url([byte[]] $Bytes) {
    return [Convert]::ToBase64String($Bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Get-HealthField([string] $Body, [string] $Name) {
    try {
        $document = [System.Text.Json.JsonDocument]::Parse($Body, [System.Text.Json.JsonDocumentOptions]::new())
    }
    catch [System.Text.Json.JsonException] { return $null }
    try {
        if ($document.RootElement.ValueKind -ne 'Object') { return $null }
        $fields = @($document.RootElement.EnumerateObject())
        if ($fields.Count -eq 1 -and $fields[0].Name.Equals($Name) -and $fields[0].Value.ValueKind -eq 'String') {
            return $fields[0].Value.GetString()
        }
    } finally {
        $document.Dispose()
    }
}

function Get-BackendResponse([string] $Uri) {
    try {
        Invoke-WebRequest -Uri $Uri -NoProxy -MaximumRedirection 0 -TimeoutSec 2 -SkipHttpErrorCheck `
            -Verbose:$false -Debug:$false -ErrorAction SilentlyContinue
    }
    catch { return $null }
}

function Test-BackendProof([string] $Proof, [string] $Address, [int] $Port, [string] $Nonce) {
    try { $credential = Get-BackendCredential }
    catch { return $false }

    $ascii = [Text.Encoding]::ASCII
    $hmac = [System.Security.Cryptography.HMACSHA256]::new($ascii.GetBytes($credential))
    try {
        $message = $ascii.GetBytes("sqlstudio2-identity-v1`n$Address`n$Port`n$Nonce")
        $expected = ConvertTo-Base64Url $hmac.ComputeHash($message)
    } finally {
        $hmac.Dispose()
    }
    # Each client-side check uses a fresh nonce, so comparison timing cannot help guess a future proof.
    if (-not [string]::Equals($expected, $Proof, [StringComparison]::Ordinal)) {
        throw "Port $Port is used by another SQLStudio2 backend or the credential file is stale."
    }
    return $true
}

$script:warnedBackendLocalhost = $false
function Test-BackendHealth([string] $Url) {
    $endpoint = [uri] $Url
    if ($endpoint.Host -eq 'localhost' -and -not $script:warnedBackendLocalhost) {
        Write-Warning 'For backend verification, use 127.0.0.1 or [::1]; localhost cannot be verified.'
        $script:warnedBackendLocalhost = $true
    }
    if ($endpoint.Host -notin '127.0.0.1', '[::1]') { return $false }
    $port = $endpoint.Port
    $bytes = [byte[]]::new(32)
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) }
    finally { $rng.Dispose() }
    $nonce = ConvertTo-Base64Url $bytes
    $response = Get-BackendResponse "$Url/api/identity?nonce=$nonce"
    if ($null -eq $response) { return $false }
    if ($response.StatusCode -eq 200) {
        $proof = Get-HealthField $response.Content 'proof'
        if ($proof -cmatch '^[A-Za-z0-9_-]{43}\z') {
            return Test-BackendProof $proof $endpoint.DnsSafeHost $port $nonce
        }
    } elseif ($response.StatusCode -eq 404) {
        # An explicitly unprotected backend has no identity endpoint or credential file.
        $response = Get-BackendResponse "$Url/api/health"
        if ($null -eq $response) { return $false }
        if ($response.StatusCode -eq 200 -and 'ok'.Equals((Get-HealthField $response.Content 'status'))) { return $true }
    }
    throw "Port $port is serving an unexpected application. Stop that server before starting this backend."
}
