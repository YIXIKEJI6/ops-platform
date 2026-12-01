function Read-LocalIis {
    $library = Join-Path $env:windir 'System32\inetsrv\Microsoft.Web.Administration.dll'
    if (!(Test-Path -LiteralPath $library)) { return @{state='not-found'} }
    Add-Type -Path $library
    $manager = New-Object Microsoft.Web.Administration.ServerManager
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $result = @(foreach ($site in $manager.Sites) {
            foreach ($binding in $site.Bindings) {
                if ($binding.Protocol -notin 'http','https' -or !$binding.Host) { continue }
                $certs = @()
                if ($binding.Protocol -eq 'https' -and $binding.CertificateHash -and $binding.CertificateStoreName) {
                    $hash = [BitConverter]::ToString($binding.CertificateHash).Replace('-','')
                    $store = [Security.Cryptography.X509Certificates.X509Store]::new($binding.CertificateStoreName,'LocalMachine')
                    try {
                        $store.Open('ReadOnly')
                        foreach ($cert in $store.Certificates.Find('FindByThumbprint',$hash,$false)) {
                            $certs += @{expires=([DateTimeOffset]$cert.NotAfter).ToUnixTimeMilliseconds();
                                fingerprint=[BitConverter]::ToString($sha.ComputeHash($cert.RawData)).Replace('-','').ToLowerInvariant()}
                        }
                    } finally { $store.Close() }
                }
                @{domain=[string]$binding.Host;source=('IIS / '+$site.Name);ports=@($binding.EndPoint.Port);certs=$certs}
            }
        })
        if ($result.Count -gt 250) { throw 'Site inventory exceeds the collection bound' }
        return @{state='ok';data=$result}
    } finally {
        $sha.Dispose()
        $manager.Dispose()
    }
}

function Join-SiteInventory($sources) {
    $sites = @(foreach ($source in $sources) { if ($source.state -eq 'ok') { $source.data } })
    $incomplete = @($sources | Where-Object { $_.state -eq 'unavailable' -or $_.partial })
    $issue = if ($sites.Count -gt 250) { 'site-limit' } else { ($incomplete | Select-Object -First 1).issue }
    if (!$sites.Count) {
        return @{state=if ($incomplete.Count) {'unavailable'} else {'not-found'};issue=$issue}
    }
    return @{state='ok';data=@($sites | Select-Object -First 250);partial=($incomplete.Count -gt 0 -or $sites.Count -gt 250);issue=$issue}
}

function Read-DockerSites($engine) {
    if ($engine.state -eq 'not-found') { return @{state='not-found'} }
    if ($engine.state -ne 'ok') { return @{state='unavailable';issue='docker-scan-unavailable'} }
    $dockerEndpoint = $engine.endpoint
    $candidates = @($engine.data.containers | Where-Object {
        $_.state -eq 'running' -and $_.imageRef -match '(^|[/_.-])(nginx|openresty|tengine)([:@/_.-]|$)'
    })
    if (!$candidates.Count) { return @{state='not-found'} }
    $results = @(
        foreach ($container in ($candidates | Select-Object -First 24)) {
            try {
                $result = Read-ContainerNginx $container
                if ($result.partial) { $result.issue = 'docker-sites' }
                $result
            } catch { @{state='unavailable';issue='docker-sites'} }
        }
        if ($candidates.Count -gt 24) { @{state='unavailable';issue='site-limit'} }
    )
    return Join-SiteInventory $results
}

function Find-DockerCli {
    $command = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { return $command }
    $paths = @(
        Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe'
        Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\resources\bin\docker.exe'
    )
    $path = $paths | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if ($path) { return @{Source=$path} }
}

function Invoke-LocalDockerCli([string[]]$arguments, [string]$endpoint) {
    $ErrorActionPreference = 'Continue'
    $savedContext = $env:DOCKER_CONTEXT
    $savedHost = $env:DOCKER_HOST
    try {
        if ($endpoint) {
            $env:DOCKER_CONTEXT = $null
            $env:DOCKER_HOST = $null
            $arguments = @('--host', $endpoint) + $arguments
        }
        $response = @(& $docker.Source @arguments 2>&1)
        $code = $LASTEXITCODE
        $lines = @($response | Where-Object { $_ -is [string] })
        $errors = @($response | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] }) -join ' '
        if ($code -ne 0 -and !$errors) { $errors = $lines -join ' ' }
        return @{exitCode=$code;lines=$lines;errors=$errors}
    } finally {
        if ($endpoint) {
            $env:DOCKER_CONTEXT = $savedContext
            $env:DOCKER_HOST = $savedHost
        }
    }
}

function Get-DockerReadIssue([string]$message) {
    if ($message -match 'access is denied|permission denied|authorization denied|forbidden|拒绝访问|权限不足') { return 'permission' }
    if ($message -match 'cannot find the (file|path) specified|no such file or directory|connection refused|daemon is not running|docker daemon is running|找不到指定的[文件路径]+') {
        return 'engine-unavailable'
    }
    if ($message -match 'deadline exceeded|timed out|timeout|超时') { return 'timeout' }
    if ($message -match 'no such (image|container)|no such object') { return 'changed' }
    return 'engine'
}

function Find-LocalDockerEngine {
    $localPipe = '^npipe:/{4}\./pipe/[a-zA-Z0-9_.-]{1,120}$'
    $context = Invoke-LocalDockerCli @('context','inspect','--format','{{.Endpoints.docker.Host}}')
    $endpoints = @(
        if ($context.exitCode -eq 0) { $context.lines | Where-Object { $_ -match $localPipe } }
        if ($env:DOCKER_HOST -match $localPipe) { $env:DOCKER_HOST }
        'npipe:////./pipe/docker_engine'
        'npipe:////./pipe/dockerDesktopLinuxEngine'
        'npipe:////./pipe/dockerDesktopWindowsEngine'
    )
    $failure = $null
    foreach ($endpoint in ($endpoints | Select-Object -Unique)) {
        $answer = Invoke-LocalDockerCli @('version','--format','{{.Server.Version}}') $endpoint
        if ($answer.exitCode -eq 0 -and $answer.lines.Count -eq 1 -and $answer.lines[0].Trim()) {
            return @{state='ok';endpoint=$endpoint;version=$answer.lines[0].Trim()}
        }
        $issue = if ($answer.exitCode -eq 0) {'invalid'} else { Get-DockerReadIssue $answer.errors }
        if (!$failure -or ($failure.issue -eq 'engine-unavailable' -and $issue -ne 'engine-unavailable')) {
            $failure = @{state='unavailable';issue=$issue;stage='connect';exitCode=$answer.exitCode}
        }
    }
    return $failure
}

function Read-Docker([string[]]$arguments) {
    $answer = Invoke-LocalDockerCli $arguments $dockerEndpoint
    if ($answer.exitCode -ne 0) {
        $failure = [InvalidOperationException]::new('Local Docker read failed')
        $failure.Data['issue'] = Get-DockerReadIssue $answer.errors
        $failure.Data['exitCode'] = $answer.exitCode
        throw $failure
    }
    return $answer.lines
}

function Read-DockerBatches([string[]]$options, [string[]]$ids) {
    $batchSize = 48
    for ($start=0; $start -lt $ids.Count; $start += $batchSize) {
        $end = [Math]::Min($start + $batchSize, $ids.Count) - 1
        Read-Docker ($options + $ids[$start..$end])
    }
}

function Read-LocalDocker {
    if (!$docker) { return @{state='not-found'} }
    $engine = Find-LocalDockerEngine
    if ($engine.state -ne 'ok') { return $engine }
    $dockerEndpoint = $engine.endpoint
    try {
        $stage = 'image-list'
        $imageIds = @(Read-Docker @('image','ls','-aq','--no-trunc') | Sort-Object -Unique)
        if (@($imageIds -notmatch '^sha256:[a-f0-9]{64}$').Count) { throw 'Invalid image identifier' }
        $stage = 'container-list'
        $containerIds = @(Read-Docker @('container','ls','-aq','--no-trunc'))
        if (@($containerIds -notmatch '^[a-f0-9]{64}$').Count) { throw 'Invalid container identifier' }
        $stage = 'image-inspect'
        $images = @(foreach ($row in (Read-DockerBatches @('image','inspect','--format','{{.Id}}|{{.Size}}|{{json .RepoTags}}') $imageIds)) {
            $parts = $row -split '\|',3
            if ($parts.Count -ne 3) { throw 'Invalid image inventory row' }
            # Windows PowerShell 5.1 may send the whole JSON array as one pipeline object.
            $tags = @(foreach ($tag in ($parts[2] | ConvertFrom-Json)) { if ($null -ne $tag) { [string]$tag } })
            @{id=$parts[0];size=[long]$parts[1];tags=$tags}
        })
        $stage = 'container-inspect'
        $containers = @(foreach ($row in (Read-DockerBatches @('container','inspect','--format','{{.Id}}|{{.Name}}|{{.State.Status}}|{{.Image}}|{{.Config.Image}}|{{json .Mounts}}') $containerIds)) {
            $parts = $row -split '\|',6
            if ($parts.Count -ne 6) { throw 'Invalid container inventory row' }
            $mounts = @(foreach ($mount in ($parts[5] | ConvertFrom-Json)) {
                if ($mount.Type -in 'volume','bind' -and $mount.Destination) {
                    @{kind=$mount.Type;directory=$mount.Destination}
                }
            })
            @{id=$parts[0];name=$parts[1].TrimStart('/');state=$parts[2];imageId=$parts[3];imageRef=$parts[4];mounts=$mounts}
        })
        return @{state='ok';endpoint=$dockerEndpoint;data=@{engine=$engine.version;images=$images;containers=$containers}}
    } catch {
        $issue = $_.Exception.Data['issue']
        return @{state='unavailable';issue=if ($issue) {$issue} else {'invalid'};stage=$stage;exitCode=$_.Exception.Data['exitCode']}
    }
}

function Read-WbadminCatalog($lines, $exit) {
    $times = @(foreach ($line in $lines) {
        if ($line -match '^\s*[^:\d]+[:：]\s*(\d{2}/\d{2}/\d{4}-\d{2}:\d{2})\s*$') {
            $version = [datetime]::MinValue
            if ([datetime]::TryParseExact($Matches[1], 'MM/dd/yyyy-HH:mm', [Globalization.CultureInfo]::InvariantCulture,
                    [Globalization.DateTimeStyles]::AssumeLocal, [ref]$version)) {
                ([DateTimeOffset]$version).ToUnixTimeMilliseconds()
            }
        }
    })
    $times = @($times | Sort-Object -Unique)
    if ($exit -eq 0 -and $times.Count) {
        return @{state='ok';data=@{source='wbadmin';count=$times.Count;latest=$times[-1]}}
    }
    if ($lines -match '(?i)no backup (?:was|were|has been) found|no backups (?:available|found)|找不到.*备份|未找到.*备份|未发现.*备份|没有.*备份') {
        return @{state='ok';data=@{source='wbadmin';count=0;latest=$null}}
    }
    if ($lines -match '(?i)access is denied|elevated command|administrative privileges|拒绝访问|提升的命令|管理员权限') {
        return @{state='unavailable';issue='backup-permission'}
    }
    return @{state='unavailable';issue='backup-read'}
}

function Read-LocalBackups {
    $cmdlet = Get-Command Get-WBBackupSet -ErrorAction SilentlyContinue
    if ($cmdlet) {
        try {
            $backups = @(Get-WBBackupSet)
            $times = @($backups | Where-Object {$_.BackupTime -is [datetime]} | ForEach-Object {([DateTimeOffset]$_.BackupTime).ToUnixTimeMilliseconds()})
            if (!$backups.Count -or $times.Count) {
                return @{state='ok';data=@{source='windows-server-backup';count=$backups.Count;latest=($times | Measure-Object -Maximum).Maximum}}
            }
        } catch { }
    }
    $wbadmin = Get-Command wbadmin.exe -CommandType Application -ErrorAction SilentlyContinue
    if (!$wbadmin) {
        if ($cmdlet) { return @{state='unavailable';issue='backup-read'} }
        return @{state='not-found';issue='backup-source'}
    }
    $ErrorActionPreference = 'Continue'
    $lines = @(& $wbadmin.Source get versions 2>&1 | ForEach-Object { "$_" })
    return Read-WbadminCatalog $lines $LASTEXITCODE
}

function Write-InventorySection($value) {
    [Console]::WriteLine(($value | ConvertTo-Json -Compress -Depth 8))
    [Console]::Out.Flush()
}

$nativeSites = @(
    try { Read-LocalIis } catch { @{state='unavailable';issue='native-sites'} }
    try {
        $nativeNginx = Read-LocalNginx
        if ($nativeNginx.state -eq 'unavailable' -or $nativeNginx.partial) { $nativeNginx.issue = 'native-sites' }
        $nativeNginx
    } catch { @{state='unavailable';issue='native-sites'} }
)
$pendingSites = Join-SiteInventory ($nativeSites + @{state='unavailable';issue='docker-sites'})
Write-InventorySection @{os='Windows';kernel=[string]$os.Version;sites=$pendingSites}
try { $backupInventory = Read-LocalBackups } catch { $backupInventory = @{state='unavailable';issue='backup-read'} }
Write-InventorySection @{backups=$backupInventory}
try { $docker = Find-DockerCli; $dockerInventory = Read-LocalDocker }
catch { $dockerInventory = @{state='unavailable';issue='engine';stage='connect'} }
Write-InventorySection @{docker=$dockerInventory}
try { $dockerSites = Read-DockerSites $dockerInventory } catch { $dockerSites = @{state='unavailable';issue='docker-sites'} }
Write-InventorySection @{sites=(Join-SiteInventory ($nativeSites + $dockerSites))}
