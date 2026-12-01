# 只读取运行中 Nginx 的站点配置及其声明的叶证书。
function Get-NginxLocalPath($base, [string]$value) {
    $value = $value.Replace('/', '\')
    if (!$value -or $value.Contains('$') -or $value.StartsWith('\') -or $value -match '^[a-z]:[^\\]' -or $value -match '^[a-z]:$') {
        return $null
    }
    if ($value -match '^[a-z]:\\' -and !$value.Substring(2).Contains(':')) { return $value }
    if ($value.Contains(':')) { return $null }
    return Join-Path $base $value
}

function Get-NginxPath($base, [string]$value, $container) {
    if (!$container) { return Get-NginxLocalPath $base $value }
    if ($value -notmatch '^[A-Za-z0-9_/.*?\[\]:+@ -]+$') { return $null }
    if ($value.StartsWith('/')) { return $value }
    return $base.TrimEnd('/') + '/' + $value
}

function Read-NginxContainer($id, [string]$commands, [string[]]$paths) {
    if ($id -notmatch '^[a-f0-9]{64}$') { throw 'Invalid Docker container identity' }
    # Windows PowerShell passes escaped quotes through the native argument parser.
    $nativeCommands = $commands.Replace('"', '\"')
    return Read-Docker (@('container','exec',$id,'/bin/sh','-c',$nativeCommands,'sh') + $paths)
}

function Read-NginxConfig($path, $base, $parent, $inheritedSite, $scan, [string[]]$trail, $container) {
    if ($path -match '\.(key|pem|crt|cer|pfx|p12)$' -or $trail.Count -ge 24 -or $scan.files -ge 96) {
        throw 'Nginx configuration read bound reached'
    }
    if ($container) {
        if ($path -cin $trail) { throw 'Nginx configuration includes itself' }
        $commands = @'
[ -f "$1" ] && [ -r "$1" ] || exit 4
head -c 2097153 "$1"
'@
        $contents = (Read-NginxContainer $container $commands @($path)) -join "`n"
        $length = [Text.Encoding]::UTF8.GetByteCount($contents)
    } else {
        $file = Get-Item -LiteralPath $path
        $path = $file.FullName
        $length = $file.Length
        if ($file.PSIsContainer -or $path -in $trail -or $length -gt 2MB) { throw 'Nginx configuration read bound reached' }
        $contents = [IO.File]::ReadAllText($path)
    }
    if ($length -gt 2MB -or $scan.bytes + $length -gt 4MB) { throw 'Nginx configuration read bound reached' }
    $scan.files++
    $scan.bytes += $length
    $pattern = @'
#[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]|(?:\\.|[$]\{[^}\s]+\}|[^\\\s"'{};#])+
'@
    $tokens = [regex]::Matches($contents, $pattern)
    $stack = [Collections.Generic.List[object]]::new()
    $stack.Add(@{kind=$parent;site=$inheritedSite})
    $words = [Collections.Generic.List[string]]::new()
    foreach ($match in $tokens) {
        $token = $match.Value
        if ($token.StartsWith('#')) { continue }
        $context = $stack[$stack.Count - 1]
        if ($token -eq '{') {
            $next = @{kind='other';site=$null}
            if ($context.kind -eq 'root' -and $words[0] -eq 'http') { $next.kind = 'http' }
            if ($context.kind -eq 'http' -and $words[0] -eq 'server') {
                $next.kind = 'server'
                $next.site = @{names=@();ports=@();certificates=@()}
                $scan.sites.Add($next.site)
            }
            $stack.Add($next)
        } elseif ($token -eq '}') {
            if ($stack.Count -le 1) { throw 'Nginx configuration block mismatch' }
            $stack.RemoveAt($stack.Count - 1)
        } elseif ($token -eq ';') {
            if ($words.Count -ge 2 -and $context.kind -in 'root','http','server') {
                $key = $words[0]
                $value = $words[1]
                if ($key -eq 'include' -and $words.Count -eq 2) {
                    try {
                        $include = Get-NginxPath $base $value $container
                        if (!$include) { throw 'Nginx include path unavailable' }
                        $entries = if ($value -notmatch '[*?\[]') {
                            $include
                        } elseif ($container) {
                            $commands = @'
IFS=
for file in $1; do
    [ ! -f "$file" ] || printf '%s\n' "$file"
done
'@
                            Read-NginxContainer $container $commands @($include)
                        } else {
                            Get-ChildItem -Path $include -File | Select-Object -ExpandProperty FullName
                        }
                        foreach ($entry in $entries) {
                            try { Read-NginxConfig $entry $base $context.kind $context.site $scan ($trail + $path) $container }
                            catch { $scan.partial = $true }
                        }
                    } catch { $scan.partial = $true }
                } elseif ($key -eq 'ssl_certificate' -and $context.kind -eq 'http') {
                    $scan.inherited += $value
                } elseif ($context.kind -eq 'server') {
                    switch ($key) {
                        'ssl_certificate' { $context.site.certificates += $value }
                        'server_name' { $context.site.names += @($words | Select-Object -Skip 1) }
                        'listen' {
                            if ($value -match '(?:^|:)(\d{1,5})$') {
                                $port = [int]$Matches[1]
                                if ($port -gt 0 -and $port -le 65535) { $context.site.ports += $port }
                            }
                        }
                    }
                }
            }
        } else {
            $words.Add($token.Trim([char[]]@('"',"'")))
            continue
        }
        $words.Clear()
    }
    if ($stack.Count -ne 1) { throw 'Nginx configuration block mismatch' }
}

function Read-NginxCertificate($path, $container) {
    if (!$path -or $path -match '\.(key|pfx|p12)$') { return $null }
    try {
        if ($container) {
            $commands = @'
[ -f "$1" ] && [ -r "$1" ] || exit 4
awk '
NR==1 && $0 !~ /^-----BEGIN CERTIFICATE-----\r?$/ { exit 4 }
NR>512 || length($0)>4096 { exit 4 }
{ print }
/^-----END CERTIFICATE-----\r?$/ { done=1; exit }
END { if (!done) exit 4 }
' "$1"
'@
            $reader = [IO.StringReader]::new(((Read-NginxContainer $container $commands @($path)) -join "`n"))
        } else {
            $file = Get-Item -LiteralPath $path
            if ($file.PSIsContainer -or $file.Length -gt 128KB) { return $null }
            $reader = $file.OpenText()
        }
        try {
            if ($reader.ReadLine().Trim() -ne '-----BEGIN CERTIFICATE-----') { return $null }
            $lines = [Collections.Generic.List[string]]::new()
            while (($line = $reader.ReadLine()) -and $line -ne '-----END CERTIFICATE-----' -and $lines.Count -lt 512) { $lines.Add($line.Trim()) }
            if ($line -ne '-----END CERTIFICATE-----') { return $null }
            $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new([Convert]::FromBase64String(($lines -join '')))
            $sha = [Security.Cryptography.SHA256]::Create()
            try {
                return @{expires=([DateTimeOffset]$cert.NotAfter).ToUnixTimeMilliseconds();
                    fingerprint=[BitConverter]::ToString($sha.ComputeHash($cert.RawData)).Replace('-','').ToLowerInvariant()}
            } finally { $sha.Dispose(); $cert.Dispose() }
        } finally { $reader.Dispose() }
    } catch { return $null }
}

function Read-NginxSiteBindings($path, $container, $source = 'Nginx') {
    $base = if ($container) { $path.Substring(0, $path.LastIndexOf('/')) } else { Split-Path -Parent $path }
    $scan = @{files=0;bytes=0;inherited=@();sites=[Collections.Generic.List[object]]::new();partial=$false}
    Read-NginxConfig $path $base 'root' $null $scan @() $container
    $cache = @{}
    $partial = $scan.partial
    $bindings = @{}
    foreach ($site in $scan.sites) {
        $names = @($site.names | ForEach-Object {$_.TrimEnd('.').ToLowerInvariant()} |
            Where-Object {$_.Length -le 253 -and $_ -match '^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$'} | Sort-Object -Unique)
        if (!$names.Count) { continue }
        $paths = if ($site.certificates.Count) { $site.certificates } else { $scan.inherited }
        $certs = @(foreach ($value in ($paths | Sort-Object -Unique)) {
            if (!$cache.ContainsKey($value)) { $cache[$value] = Read-NginxCertificate (Get-NginxPath $base $value $container) $container }
            if ($cache[$value]) { $cache[$value] } else { $partial = $true }
        })
        foreach ($name in $names) {
            if (!$bindings.ContainsKey($name)) { $bindings[$name] = @{domain=$name;source=$source;ports=@();certs=@()} }
            $bindings[$name].ports += $site.ports
            $bindings[$name].certs += $certs
        }
    }
    $sites = @(foreach ($binding in $bindings.Values) {
        $binding.ports = @($binding.ports | Sort-Object -Unique)
        $binding.certs = @($binding.certs | Sort-Object { $_.fingerprint } -Unique)
        $binding
    })
    return @{state='ok';data=$sites;partial=$partial}
}

function Read-ContainerNginx($container) {
    $master = $null
    try {
        $master = Read-Docker @('container','top',$container.id,'-eo','comm,args') |
            Where-Object { $_ -match '^\s*(nginx|openresty|tengine)\s+.*master process' } | Select-Object -First 1
    } catch { } # Docker Desktop may return no process list. Probe known Nginx configuration paths independently.
    $defaults = @('/etc/nginx/nginx.conf','/usr/local/nginx/conf/nginx.conf','/usr/local/openresty/nginx/conf/nginx.conf',
        '/opt/bitnami/nginx/conf/nginx.conf','/www/server/nginx/conf/nginx.conf')
    $flags = @{}
    foreach ($flag in [regex]::Matches([string]$master,'(?:^|\s)-([pc])\s*(?:"([^"]+)"|''([^'']+)''|(\S+))')) {
        $flags[$flag.Groups[1].Value] = @($flag.Groups[2..4] | Where-Object Success | Select-Object -ExpandProperty Value)[0]
    }
    if ($flags.c) {
        $bases = if ($flags.p) { @($flags.p) } else { @('/usr/local/nginx','/etc/nginx','/usr/local/openresty/nginx','/opt/bitnami/nginx') }
        $defaults = @(foreach ($base in $bases) { Get-NginxPath $base $flags.c $container.id })
    } elseif ($flags.p) {
        $defaults = @((Get-NginxPath $flags.p 'conf/nginx.conf' $container.id)) + $defaults
    }
    $paths = @($defaults | Where-Object {$_ -and $_.StartsWith('/')} | Select-Object -Unique)
    $commands = @'
for file do
    if [ -f "$file" ]; then
        [ -r "$file" ] || exit 4
        printf '%s\n' "$file"
        exit 0
    fi
done
exit 4
'@
    $main = Read-NginxContainer $container.id $commands $paths
    if (!$main) { throw 'Nginx container configuration is unavailable' }
    $name = $container.name.Substring(0, [Math]::Min(150, $container.name.Length))
    return Read-NginxSiteBindings $main $container.id ('Nginx / Docker ' + $name)
}

function Read-LocalNginx {
    $processes = @(Get-CimInstance Win32_Process -Filter "Name='nginx.exe'")
    if (!$processes.Count) { return @{state='not-found'} }
    $configs = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $partial = $false
    $sites = @(foreach ($process in $processes) {
        if ($process.ParentProcessId -in $processes.ProcessId) { continue }
        if (!$process.ExecutablePath) { $partial = $true; continue }
        $folder = Split-Path -Parent $process.ExecutablePath
        $flags = @{}
        foreach ($flag in [regex]::Matches([string]$process.CommandLine,'(?:^|\s)-([pc])\s*(?:"([^"]+)"|(\S+))')) {
            $flags[$flag.Groups[1].Value] = if ($flag.Groups[2].Success) { $flag.Groups[2].Value } else { $flag.Groups[3].Value }
        }
        $prefix = if ($flags.p) { Get-NginxLocalPath $folder $flags.p } else { $folder }
        $config = if ($flags.c) { $flags.c } else { 'conf/nginx.conf' }
        $path = if ($prefix) { Get-NginxLocalPath $prefix $config }
        if (!$path) { $partial = $true; continue }
        if (!$configs.Add($path)) { continue }
        try {
            $result = Read-NginxSiteBindings $path
            if ($result.partial) { $partial = $true }
            $result.data
        } catch { $partial = $true }
    })
    if ($partial -and !$sites.Count) { return @{state='unavailable'} }
    return @{state='ok';data=$sites;partial=$partial}
}
