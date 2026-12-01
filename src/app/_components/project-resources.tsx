"use client";
import { useId, useState } from "react";
import { RiArrowRightSLine } from "@remixicon/react";
import { Pressable } from "react-aria-components";
import { Button } from "@/components/base/buttons/button";
import { Counter } from "@/components/base/badges/counter";
import { SearchField } from "@/components/base/search-field/search-field";
import { hostRecordFor, isEcsRecord, isSshRecord, managedHostEntries, type HostEntry } from "@/domain/host-observation";
import type { Resource, Snapshot } from "@/domain/model";
import { ListRefresh } from "./list-refresh";
import { dateTime } from "./catalog";
import { EmptyState, RecordPager, RecordTable, SelectControl, Status } from "./pieces";
import { RemovalDialog, type RemovalTarget } from "./team-removal";

const pageSize=12;
const sourceOptions=[
  {value:"主机",label:"全部来源"},
  {value:"ECS 主机",label:"阿里云 ECS"},
  {value:"SSH 主机",label:"SSH 接入"},
];
function sourceLabel(entry:HostEntry) {
  return [entry.records.some(isEcsRecord) && "阿里云 ECS",entry.records.some(isSshRecord) && "SSH"].filter(Boolean).join(" · ");
}
function field(row:Resource,key:string) {
  return row.fields.find(([name])=>name===key)?.[1];
}
function hostAddress(row:Resource) {
  return field(row,"目标地址") || row.sshMonitor?.connectionAddress || row.sshSnapshot?.publicIp ||
    field(row,"公网 IP") || row.sshSnapshot?.privateIp || field(row,"私网 IP");
}

type HostsProps={snapshot:Snapshot;project:string;group:string;setGroup:(group:string)=>void;
  open:(id:string)=>void;onRemoved:(message:string)=>void};
export function HostInventory({snapshot,project,group,setGroup,open,onRemoved}:HostsProps) {
  const [query,setQuery]=useState(""),[status,setStatus]=useState("全部状态"),[page,setPage]=useState(0);
  const [removing,setRemoving]=useState<RemovalTarget>();
  const source=sourceOptions.find(o=>o.value===group)?.value ?? "主机";
  const nameOf=(id:string)=>snapshot.data.projects.find(p=>p.id===id)?.name ?? id;
  const entries=managedHostEntries(snapshot.data.resources.filter(r=>!project || r.project===project));
  const scoped=entries.flatMap(entry=>{
    const row=hostRecordFor(entry,source);
    return row ? [{entry,row}] : [];
  });
  const statuses=["全部状态",...new Set(scoped.map(({row})=>row.status))];
  const filter=statuses.includes(status) ? status : statuses[0];
  const needle=query.trim().toLowerCase();
  const matches=scoped.filter(({row,entry})=>(filter==="全部状态" || row.status===filter) &&
    (!needle || [nameOf(row.project),sourceLabel(entry),...entry.records.flatMap(r=>[r.name,r.code,r.owner,r.status,hostAddress(r),...r.fields.map(([,v])=>v)])]
      .join(" ").toLowerCase().includes(needle)));
  const canRemove=snapshot.station.team && scoped.some(({entry})=>entry.records.some(r=>r.memberCanRemoveHost));
  const pages=Math.max(1,Math.ceil(matches.length/pageSize)),current=Math.min(page,pages-1);
  const rows=matches.slice(current*pageSize,(current+1)*pageSize).map(({row,entry})=>{
    const sourceText=sourceLabel(entry),region=entry.records.map(r=>field(r,"地域")).find(Boolean);
    const address=hostAddress(row) || entry.records.map(hostAddress).find(Boolean) || row.code;
    const sub=[address,region].filter(Boolean).join(" · ");
    const registrations=entry.records.filter(r=>r.memberCanRemoveHost);
    const keepsEcs=entry.records.some(isEcsRecord);
    return {id:row.id,label:row.name,cells:[
      <div className="row-identity"><span className="record-name">{row.name}</span>
        <small className="record-sub" title={sub}>{sub}</small>
        <small className="mobile-table-detail">{nameOf(row.project)} · {sourceText}</small>
      </div>,
      nameOf(row.project),sourceText,<Status tone={row.tone} dot>{row.status}</Status>,row.owner || "待登记",
      <span className="mono muted">{row.time ? dateTime(row.time) : "等待读取"}</span>,
      ...(canRemove ? [<div className="action-wrap">{registrations.map(ssh=><Pressable key={ssh.id} onPress={()=>
        setRemoving({kind:"host",id:ssh.id,name:ssh.name,keepsEcs,context:[nameOf(ssh.project),hostAddress(ssh)].filter(Boolean).join(" · ")})}>
        <Button variant="ghost" size="small" className="remove-link" aria-label={"删除主机 "+ssh.name+" 的 SSH 登记"}>
          {registrations.length>1 ? "移除 "+ssh.name : keepsEcs ? "移除 SSH" : "删除"}</Button>
      </Pressable>)}</div>] : []),
    ]};
  });
  return <>
    <div className="list-toolbar"><div className="panel-heading"><h2>主机列表</h2><Counter>{matches.length}</Counter><ListRefresh label="主机列表"/></div>
      <div className="tools project-host-filters">
        <SearchField aria-label="搜索主机名称、地址或编号" placeholder="搜索主机名称、地址或编号" value={query} onChange={v=>{setQuery(v);setPage(0);}}/>
        <SelectControl label="主机来源" value={source} options={sourceOptions} onChange={setGroup}/>
        <SelectControl label="主机状态" value={filter} options={statuses.map(v=>({value:v,label:v}))} onChange={v=>{setStatus(v);setPage(0);}}/>
      </div></div>
    {rows.length ? <RecordTable label="主机列表" className="project-host-table"
      headings={["主机 / 地址","所属项目","来源","状态","负责人","最近记录",...(canRemove ? ["操作"] : [])]} rows={rows} open={open}/> :
      <EmptyState title={entries.length ? "没有匹配的主机" : "当前范围暂无主机"}
        detail={entries.length ? "可调整来源、状态或搜索条件。" : "接入服务器后，可在这里查看主机状态和采样记录。"}/>}
    <div className="table-footer"><span>共 {matches.length} 台主机</span><RecordPager page={current} pages={pages} change={setPage}/></div>
    {removing && <RemovalDialog target={removing} close={()=>setRemoving(undefined)} removed={message=>{
      setRemoving(undefined);onRemoved(message);
    }}/>}
  </>;
}

export function HandoverFiles({snapshot,project,expanded,open}:{snapshot:Snapshot;project:string;expanded:boolean;open:(id:string)=>void}) {
  const [query,setQuery]=useState(""),[page,setPage]=useState(0);
  const [showFiles,setShowFiles]=useState(expanded);
  const contentId=useId();
  const files=snapshot.data.resources.filter(r=>r.module==="resources" && r.group==="项目交接" && (!project || project===r.project));
  if (!files.length && !expanded) return null;
  const nameOf=(id:string)=>snapshot.data.projects.find(p=>p.id===id)?.name ?? id;
  const filtered=files.filter(r=>[r.name,r.code,nameOf(r.project),r.owner].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const pages=Math.max(1,Math.ceil(filtered.length/pageSize)),current=Math.min(page,pages-1);
  const rows=filtered.slice(current*pageSize,(current+1)*pageSize).map(r=>({id:r.id,label:r.name,cells:[
    <div className="row-identity"><span className="record-name">{r.name}</span><small className="mobile-table-detail">{nameOf(r.project)}</small></div>,
    nameOf(r.project),r.owner || "待补充"
  ]}));
  return <section className="resource-handover">
    <div className="panel-head"><div className="panel-heading">
      <h2><button type="button" className="handover-toggle" aria-expanded={showFiles} aria-controls={contentId}
        onClick={()=>setShowFiles(value=>!value)}><RiArrowRightSLine size={16} aria-hidden/>运维交接资料</button></h2>
      <Counter>{files.length}</Counter><ListRefresh label="运维交接资料"/>
    </div></div>
    <div id={contentId} hidden={!showFiles}>
      {files.length>pageSize && <div className="handover-search tools"><SearchField aria-label="搜索交接资料" placeholder="搜索资料、项目或负责人" value={query} onChange={v=>{setQuery(v);setPage(0);}}/></div>}
      {rows.length ? <RecordTable label="运维交接资料" headings={["资料名称","所属项目","负责人"]} rows={rows} open={open} className="handover-table"/> :
        <p className="handover-empty">{files.length ? "没有找到匹配的交接资料。" : "当前范围还没有登记交接资料。"}</p>}
      {pages>1 && <div className="table-footer"><span>共 {filtered.length} 份资料</span><RecordPager page={current} pages={pages} change={setPage}/></div>}
    </div>
  </section>;
}
