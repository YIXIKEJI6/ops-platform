import type { Resource, Workspace } from "../src/domain/model.ts";
import { hostObservation } from "../src/domain/host-observation.ts";
import type { LiveConfig } from "./config.ts";
import { inventoryReady } from "./aliyun.ts";

/** 只用当前读者可见的主机和服务构造来源记录。备份任务、恢复点由各自的执行器单独登记。 */
export function projectBackupSources(s: Workspace, c: LiveConfig, now = Date.now()) {
  const hosts = s.resources.filter((r) => r.group === "ECS 主机");
  const rows: Resource[] = [];
  const formatTime = (at: number) => new Date(at).toLocaleString("zh-CN", {timeZone: "Asia/Shanghai", hour12: false});
  for (const host of hosts) {
    const raw = host.diskSnapshots;
    delete host.diskSnapshots;
    const scope = c.ecs?.find((e) => e.project === host.project && e.snapshotDisks?.[host.code]?.length);
    const disks = scope?.snapshotDisks?.[host.code] ?? [];
    if (!host.sshSnapshot && !disks.length) continue;
    const fields: Resource["fields"] = [["主机", host.code], ["地域", scope?.region ?? new Map(host.fields).get("地域") ?? "待核实"]];
    if (host.sshSnapshot) fields.push(["根文件系统容量", (host.sshSnapshot.rootDiskKiB / 1048576).toFixed(1) + " GiB"]);
    let checked = 0, candidates = 0, attempted = 0;
    const ready = !!c.accountId && inventoryReady();
    for (const disk of disks) {
      const item = raw?.[disk];
      const match = item && item.account === c.accountId && item.region === scope?.region ? item : undefined;
      const sample = match?.reading;
      const recent = ready && !match?.issue && sample && now - sample.at <= 10 * 60000;
      if (recent) {
        checked++;
        if (sample.complete) candidates++;
      }
      attempted = Math.max(attempted, match?.attempted ?? 0);
      const line = [
        !ready ? "待接入云账号只读身份。" : match?.issue ?? (!sample ? "等待云侧读取。" : ""),
        sample ? (recent ? "清单" : "上次完整清单") + "（" + formatTime(sample.at) + "）包含 " +
          sample.complete + " 个成功、" + sample.pending + " 个创建中、" + sample.failed + " 个失败的快照。" : "",
        sample?.latest ? "最近成功快照 " + sample.latest.id + "，创建于 " + formatTime(sample.latest.created) + "（北京时间）。" : "",
      ].filter(Boolean).join("");
      fields.push(["源盘 " + disk, line]);
    }
    const diskRead = disks.length > 0 && checked === disks.length;
    const status = diskRead ? (candidates ? "已核对磁盘快照" : "登记盘暂无成功快照") :
      attempted ? "云侧清单待复核" : host.sshSnapshot ? "主机已识别" : "等待云侧清单";
    fields.push(["恢复点", candidates ? "磁盘快照可查 · 整机待验证" : "待核实"],
      ["采集来源", [host.sshSnapshot && "ECS 身份及根文件系统只读观测", disks.length && "阿里云登记源盘与快照清单"].filter(Boolean).join("、")],
      ["核验方式", "按同一实例核对全部挂载盘、可用快照和恢复点时间，再用独立测试机验证启动与业务。"]);
    rows.push({
      id: "backup-host/" + host.project + "/" + host.code, module: "backups", group: "整机备份",
      backupSource: "ecs", project: host.project, code: host.code, name: host.name, owner: host.owner,
      time: Math.max(host.sshSnapshot?.at ?? 0, attempted), status, tone: attempted && !diskRead ? "warn" : "info", fields,
    });
  }
  for (const service of s.resources) {
    const monitor = service.dockerService;
    if (!monitor) continue;
    const reading = monitor.directoryReading;
    delete monitor.directoryReading;
    const host = hosts.find((h) => h.project === service.project && h.code === monitor.instanceId);
    const route = c.routes.find((r) => r.project === service.project && r.target === service.code)?.dockerHealth;
    if (!host || !route?.dataDirectory || route.instanceId !== host.code) continue;
    const match = reading?.directory === route.dataDirectory ? reading : undefined;
    const mounts = match?.mounts ?? [];
    const current = !!match && hostObservation(host, now).currentDocker && host.dockerInventory?.at === match.at;
    const mounted = mounts.length > 0;
    const complete = mounted && mounts.length === match?.running && mounts.length >= route.minRunning;
    const temp = mounts.some((m) => m.kind === "tmpfs");
    const directories = [...new Set(mounts.map((m) => m.directory))];
    const fields: Resource["fields"] = [
      ["服务", route.service], ["容器目录", directories.join("、") || (route.usePgdata ? "等待核对 PGDATA" : route.dataDirectory)], ["主机", host.code],
      ["恢复点", "待核实"], ["采集来源", route.usePgdata ? "容器声明的 PGDATA 与 Docker 挂载配置" : "SSH 只读 · Docker 挂载配置"],
    ];
    if (match) fields.push(["已核对挂载 / 运行副本", mounts.length + " / " + match.running]);
    if (mounted) {
      const kinds = {volume: "Docker 卷", bind: "主机目录绑定", tmpfs: "内存挂载"};
      fields.push(["挂载方式", [...new Set(mounts.map((m) => kinds[m.kind] + (m.writable ? "（可写）" : "（只读）")))].join("、")]);
      const devices = [...new Set(mounts.flatMap((m) => m.device ? [m.device] : []))];
      const diskIds = [...new Set(mounts.flatMap((m) => m.diskId ? [m.diskId] : []))];
      if (devices.length) fields.push(["已识别块设备", devices.join("、")]);
      if (diskIds.length) fields.push(["已识别磁盘 ID", diskIds.join("、")]);
    }
    fields.push(["核验方式", "提供该服务独立备份的清单或只读目录、可接受的数据损失和恢复时长，在隔离位置验证一笔已知测试数据。"]);
    rows.push({
      id: "backup-source/" + service.project + "/" + service.code, module: "backups",
      group: "业务数据", backupSource: "docker", project: service.project, code: service.code,
      name: route.service, owner: service.owner, time: match?.at ?? 0,
      status: !current ? (mounted ? "历史挂载 · 待复核" : "等待读取挂载") :
        temp ? "检测到内存挂载" : complete ? "已定位数据目录" : mounted ? "部分副本已定位" : "挂载待核实",
      tone: current && complete && !temp ? "info" : "warn", fields,
    });
  }
  s.resources.push(...rows);
}
