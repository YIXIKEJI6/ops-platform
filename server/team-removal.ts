import { rmSync } from "node:fs";
import { join } from "node:path";
import { isActiveIncident, type Resource, type Workspace } from "../src/domain/model.ts";
import type { openStore } from "./db.ts";
import { audit, Problem } from "./rules.ts";
import { InspectionStore } from "./inspection-store.ts";

export function endMonitoring(state:Workspace,project:string,actor:string,reason:string,target?:string) {
  const at=Date.now();
  for (const alert of state.incidents) {
    if (alert.project!==project || (target!==undefined && alert.target!==target)) continue;
    for (const notice of alert.notices) {
      if (notice.status==="排队中") { notice.status="已取消"; notice.detail=reason; }
    }
    if (!isActiveIncident(alert)) continue;
    alert.status="已解除";
    alert.awaitingDispatch=false;
    alert.history.push({at,title:"停止监控，解除告警",detail:actor+" · "+reason});
  }
}

export function hostRemoval(store:ReturnType<typeof openStore>,dir:string) {
  const db=store.liveDatabase;
  const inspectionBook=new InspectionStore(db);
  db.exec("CREATE TABLE IF NOT EXISTS retired_ssh_keys(host_id TEXT PRIMARY KEY)");
  const validId=/^ssh-team-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  function cleanKeys() {
    for (const row of db.prepare("SELECT host_id FROM retired_ssh_keys").all()) {
      const id=String(row.host_id);
      if (!validId.test(id)) continue;
      try {
        rmSync(join(dir,"keys",id),{recursive:true,force:true});
        db.prepare("DELETE FROM retired_ssh_keys WHERE host_id=?").run(id);
      } catch { /* 下轮重试，已撤下的登记无法再调用这把密钥。 */ }
    }
  }
  cleanKeys();
  function remove(s:Workspace,r:Resource,actor:string) {
    if (!r.teamHost || !validId.test(r.id)) throw new Problem("找不到可删除的 SSH 主机登记。",404);
    db.prepare("DELETE FROM ssh_host_credentials WHERE host_id=?").run(r.id);
    if (r.teamHost.authMode!=="password") db.prepare("INSERT OR IGNORE INTO retired_ssh_keys VALUES(?)").run(r.id);
    s.resources=s.resources.filter(row=>row.id!==r.id && row.sshInventoryHost!==r.id);
    inspectionBook.retireHost(r.project,r.id);
    endMonitoring(s,r.project,actor,"已删除「"+r.name+"」的 SSH 监控登记。",r.code);
    audit(s,r.project,"删除 SSH 主机",r.id,actor,r.name,"接入人或值守管理员");
  }
  return {remove,cleanKeys};
}
