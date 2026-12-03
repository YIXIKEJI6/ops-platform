import { incidentScopeView } from "@/domain/incident-scope-view";
import type { Incident } from "@/domain/model";

/** 列表保留可定位故障的关键行；详情展示完整的角色与依据。 */
export function IncidentScope({incident, detailed=false}: {incident:Incident;detailed?:boolean}) {
  const {objectLabel, object, locations, step} = incidentScopeView(incident, detailed);
  return <div className={detailed ? "incident-scope scope-detail" : "incident-scope scope-preview"}>
    <div className="scope-object"><span>{objectLabel}</span><strong>{object}</strong></div>
    {locations.length>0 && <div className="scope-locations" aria-label="主机和入口">
      {locations.map(line=><div key={line}>{line}</div>)}
    </div>}
    {!detailed && step && <div className="scope-next"><span>先做什么</span>{step}</div>}
  </div>;
}
