param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9.:-]*$')]
    [string]$EdgeTarget,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_.-]*$')]
    [string]$GatewayContainer,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$')]
    [string]$CertificateDomain
)

$ErrorActionPreference = 'Stop'
$base = $PSScriptRoot
$ssh = Join-Path $env:ProgramFiles 'OpenSSH\ssh.exe'
$docker = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe'
$engine = 'npipe:////./pipe/dockerDesktopLinuxEngine'
try {
    $payload = & $ssh -F NUL -T -o BatchMode=yes -o ConnectTimeout=8 -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$base\known-hosts" -o GlobalKnownHostsFile=NUL -o ClearAllForwardings=yes -i "$base\edge-key" -- $EdgeTarget 'yunxun-origin-certificate'
    if ($LASTEXITCODE -ne 0) { throw 'Certificate delivery transport failed' }
    $delivery = $payload | ConvertFrom-Json
    $running = & $docker --host $engine inspect --format '{{.State.Running}}' $GatewayContainer
    if ($LASTEXITCODE -ne 0 -or $running -ne 'true') { throw 'Windows gateway is unavailable' }
    if ($delivery.pending -eq $true) {
        $program = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $base 'windows-origin.py')))
        $code = "exec(__import__('base64').b64decode('$program'))"
        $result = $payload | & $docker --host $engine exec -i --env "YUNXUN_ORIGIN_DOMAIN=$CertificateDomain" $GatewayContainer python3 -c $code
        if ($LASTEXITCODE -ne 0 -or $result -notin @('installed','unchanged')) { throw 'Certificate install or verification failed' }
        $result | Set-Content -Encoding UTF8 (Join-Path $base 'last-result.txt')
    } else {
        'ready' | Set-Content -Encoding UTF8 (Join-Path $base 'last-result.txt')
    }
} catch {
    'failed' | Set-Content -Encoding UTF8 (Join-Path $base 'last-result.txt')
    exit 1
}
