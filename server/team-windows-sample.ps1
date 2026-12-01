$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$os = Get-CimInstance -ClassName Win32_OperatingSystem
$computer = Get-CimInstance -ClassName Win32_ComputerSystem
$cpu = Get-CimInstance -ClassName Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'"
$disk = Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DeviceID='$($os.SystemDrive)'"

if ($null -in @($cpu.PercentProcessorTime, $computer.NumberOfLogicalProcessors, $os.TotalVisibleMemorySize,
    $os.FreePhysicalMemory, $disk.Size, $disk.FreeSpace, $os.LastBootUpTime)) {
    throw 'Windows system metrics are unavailable'
}

$capacity = [ordered]@{
    cpu = [double]$cpu.PercentProcessorTime
    vcpu = [int]$computer.NumberOfLogicalProcessors
    memoryKiB = [long]$os.TotalVisibleMemorySize
    availableKiB = [long]$os.FreePhysicalMemory
    rootDiskKiB = [long][math]::Floor($disk.Size / 1KB)
    rootDiskUsedKiB = [long][math]::Floor(($disk.Size - $disk.FreeSpace) / 1KB)
    uptimeSeconds = [long][math]::Max(0, [math]::Floor(([datetime]::UtcNow - $os.LastBootUpTime.ToUniversalTime()).TotalSeconds))
}
[Console]::WriteLine(($capacity | ConvertTo-Json -Compress))
[Console]::Out.Flush()
