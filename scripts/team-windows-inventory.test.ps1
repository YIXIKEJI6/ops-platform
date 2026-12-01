param([string]$ServerDir = (Join-Path (Split-Path -Parent $PSScriptRoot) 'server'))

$ErrorActionPreference = 'Stop'
foreach ($name in 'team-windows-nginx.ps1','team-windows-inventory.ps1') {
    $tokens = $null
    $errors = $null
    $path = Join-Path $ServerDir $name
    # The SSH sampler decodes the same source as UTF-8 before compiling it.
    $source = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($source, $path, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw (($errors | ForEach-Object { $_.Message }) -join ', ') }
    foreach ($item in $ast.EndBlock.Statements) {
        if ($item -is [System.Management.Automation.Language.FunctionDefinitionAst]) {
            . ([scriptblock]::Create($item.Extent.Text))
        }
    }
}

$docker = @{Source='test fixture'}
$image = 'sha256:' + ('a' * 64)
$untagged = 'sha256:' + ('b' * 64)
$fixtureContainer = 'c' * 64
$localEndpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine'
$script:scenario = 'active'
$script:versionChecks = @()
function Invoke-LocalDockerCli([string[]]$command, [string]$endpoint) {
    $operation = $command[0] + '/' + $command[1]
    if ($operation -eq 'context/inspect') {
        $contextEndpoint = if ($script:scenario -eq 'fallback') {'ssh://unrelated.example'} else {$localEndpoint}
        return @{exitCode=0;lines=@($contextEndpoint)}
    }
    if ($operation -eq 'version/--format') {
        $script:versionChecks += $endpoint
        if ($script:scenario -eq 'stopped' -or $endpoint -ne $localEndpoint) {
            return @{exitCode=1;errors='The system cannot find the file specified.'}
        }
        return @{exitCode=0;lines=@('29.2.1')}
    }
    if ($endpoint -ne $localEndpoint) { throw 'The selected Docker endpoint was not reused' }
    if ($script:scenario -eq 'inspect-denied' -and $operation -eq 'container/inspect') {
        return @{exitCode=1;errors='Access is denied.'}
    }
    $lines = @(switch ($operation) {
        'image/ls' { $image; $untagged }
        'image/inspect' {
            $image + '|200|["nginx:stable","nginx:latest"]'
            $untagged + '|10|null'
        }
        'container/ls' { $fixtureContainer }
        'container/inspect' {
            $fixtureContainer + '|/proxy|running|' + $image + '|nginx:stable|[{"Type":"bind","Destination":"/etc/nginx"}]'
        }
        'container/top' { 'nginx nginx: master process nginx -c /etc/nginx/nginx.conf' }
        default { throw 'Unexpected Docker command' }
    })
    return @{exitCode=0;lines=$lines}
}

$receipt = Read-LocalDocker
$tags = $receipt.data.images[0].tags
if ($receipt.state -ne 'ok' -or $tags.Count -ne 2 -or $tags[0] -isnot [string] -or $tags[1] -ne 'nginx:latest' -or
    $receipt.data.images[1].tags.Count -ne 0 -or $receipt.data.containers[0].mounts[0].directory -ne '/etc/nginx' -or
    $script:versionChecks.Count -ne 1 -or $script:versionChecks[0] -ne $localEndpoint) {
    throw 'Docker metadata was not serialized as a flat list'
}

function Read-NginxContainer($id, [string]$commands, [string[]]$paths) {
    if ($id -ne $fixtureContainer) { throw 'Unexpected container' }
    switch ($paths[0]) {
        '/etc/nginx/nginx.conf' {
            if ($commands -match 'for file do') { return $paths[0] }
            return 'http { include /etc/nginx/conf.d/*.conf; }'
        }
        '/etc/nginx/conf.d/*.conf' { return '/etc/nginx/conf.d/site.conf' }
        '/etc/nginx/conf.d/site.conf' {
            return 'server { listen 443 ssl; server_name site.example; ssl_certificate /etc/nginx/public.pem; ssl_certificate_key /etc/nginx/private.key; }'
        }
        default { throw 'Unexpected container path' }
    }
}
function Read-NginxCertificate($path, $sourceContainer) {
    if ($path -ne '/etc/nginx/public.pem' -or $sourceContainer -ne $fixtureContainer) { throw 'Unexpected certificate path' }
    return @{expires=1796212800000;fingerprint=('d' * 64)}
}

$sites = Read-DockerSites $receipt
if ($sites.state -ne 'ok' -or $sites.partial -or $sites.data.Count -ne 1 -or
    $sites.data[0].domain -ne 'site.example' -or $sites.data[0].ports[0] -ne 443 -or
    $sites.data[0].source -ne 'Nginx / Docker proxy' -or $sites.data[0].certs[0].fingerprint -ne ('d' * 64)) {
    throw 'Docker Nginx binding or certificate was not collected'
}
$partial = Join-SiteInventory @($sites, @{state='unavailable';issue='native-sites'})
if ($partial.data.Count -ne 1 -or !$partial.partial -or $partial.issue -ne 'native-sites') { throw 'Partial sites were lost' }

$script:scenario = 'fallback'
$script:versionChecks = @()
$fallback = Read-LocalDocker
if ($fallback.state -ne 'ok' -or $fallback.endpoint -ne $localEndpoint -or $script:versionChecks -match '^ssh:') {
    throw 'Docker fallback did not stay on the local host'
}
$script:scenario = 'stopped'
$stopped = Read-LocalDocker
if ($stopped.state -ne 'unavailable' -or $stopped.issue -ne 'engine-unavailable' -or $stopped.stage -ne 'connect' -or
    $stopped.exitCode -ne 1 -or (Read-DockerSites $stopped).issue -ne 'docker-scan-unavailable') {
    throw 'Stopped Docker Engine was not identified at the connection stage'
}
$script:scenario = 'inspect-denied'
$denied = Read-LocalDocker
if ($denied.state -ne 'unavailable' -or $denied.issue -ne 'permission' -or $denied.stage -ne 'container-inspect' -or $denied.exitCode -ne 1) {
    throw 'Docker container inspect failure lost its stage or reason'
}

$points = Read-WbadminCatalog @('Version identifier: 11/29/2026-17:30','Version identifier: 11/30/2026-17:10') 0
$empty = Read-WbadminCatalog @('ERROR - No backup was found.') 1
$blocked = Read-WbadminCatalog @('Access is denied.') 1
if ($points.data.count -ne 2 -or !$points.data.latest -or $empty.data.count -ne 0 -or
    $blocked.state -ne 'unavailable' -or $blocked.issue -ne 'backup-permission') { throw 'Backup catalog states were conflated' }

Write-Output 'Windows inventory checks passed'
