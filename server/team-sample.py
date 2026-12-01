"""云巡受限 SSH 公钥只返回 Linux 主机的本次容量观测。"""
import json
import os
import time

def cpu():
    with open("/proc/stat", encoding="ascii") as source:
        values = list(map(int, source.readline().split()[1:9]))
    return sum(values), sum(values[3:5])

def capacity():
    first, idle = cpu()
    time.sleep(1)
    last, idle_last = cpu()
    with open("/proc/meminfo", encoding="ascii") as source:
        memory = {line.split(":")[0]: int(line.split()[1]) for line in source}
    with open("/proc/uptime", encoding="ascii") as source:
        uptime = int(float(source.read().split()[0]))
    disk = os.statvfs("/")
    unit = disk.f_frsize
    return {
        "cpu": round(100 * (1 - (idle_last - idle) / (last - first)), 2),
        "vcpu": os.cpu_count(), "memoryKiB": memory["MemTotal"], "availableKiB": memory["MemAvailable"],
        "rootDiskKiB": disk.f_blocks * unit // 1024, "rootDiskUsedKiB": (disk.f_blocks - disk.f_bfree) * unit // 1024,
        "uptimeSeconds": uptime,
    }


if __name__ == "__main__":
    print(json.dumps(capacity()), flush=True)
