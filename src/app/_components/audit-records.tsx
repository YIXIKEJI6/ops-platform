"use client";
import { useMemo, useState } from "react";
import { RiServerLine, RiUser3Line, RiWechat2Line } from "@remixicon/react";
import { ListRefresh } from "./list-refresh";
import { Counter } from "@/components/base/badges/counter";
import { SearchField } from "@/components/base/search-field/search-field";
import { displayAuditRecord } from "@/domain/audit-record";
import type { Resource, Snapshot } from "@/domain/model";
import { dateTime } from "./catalog";
import { EmptyState, RecordPager, RecordTable, Segments, SelectControl, Status } from "./pieces";

const pageSize=12;
const sourceChoices=["全部","成员操作","平台记录"];
function auditItem(r:Resource, project:string) {
  const { member, name, userid, ip, target, fields } = displayAuditRecord(r);
  const label=r.name==="登录" ? "登录工作台" : r.name==="退出" ? "退出工作台" : r.name;
  const origin=member ? "成员操作" : "平台记录";
  const search=[r.id,r.name,label,target,name,userid,project,r.status,...fields.map(([,value])=>value)].join(" ").toLowerCase();
  return {r,project,member,name,ip,label,target,origin,search,userid};
}

type Props={snapshot:Snapshot;project:string;open:(id:string)=>void};
export function AuditRecords({snapshot,project,open}:Props) {
  const [origin,setOrigin]=useState("全部"),[status,setStatus]=useState("全部状态"),[query,setQuery]=useState("");
  const [page,setPage]=useState(0);
  const items=useMemo(()=>{
    const names=new Map(Object.entries(snapshot.station.archivedProjectNames ?? {}));
    for (const p of snapshot.data.projects) names.set(p.id,p.name);
    return snapshot.data.resources.filter(r=>r.module==="audit" && (!project || r.project===project))
      .map(r=>auditItem(r,names.get(r.project) || r.project || "工作台"))
      .sort((a,b)=>b.r.time-a.r.time || b.r.id.localeCompare(a.r.id,undefined,{numeric:true}));
  },[snapshot,project]);
  const states=["全部状态",...new Set(items.map(item=>item.r.status))];
  const normalized=query.trim().toLowerCase(), activeStatus=states.includes(status) ? status : states[0];
  const matched=items.filter(item=>(origin==="全部" || origin===item.origin) && (activeStatus==="全部状态" || activeStatus===item.r.status) && item.search.includes(normalized));
  const pages=Math.max(1,Math.ceil(matched.length/pageSize)),current=Math.min(page,pages-1);
  const rows=matched.slice(current*pageSize,(current+1)*pageSize).map(item=>{
    const {r,name,member,ip,userid}=item;
    const time=dateTime(r.time,true);
    const systemTask=!member && /采集器|调度器|看门狗|后台|定时任务/.test(name);
    const Icon=userid ? RiWechat2Line : systemTask ? RiServerLine : RiUser3Line;
    return {id:r.id,label:item.label+" · "+name,cells:[
      <div className="audit-event"><strong>{item.label}</strong>
        {item.target && <small className="audit-target" title={item.target}>{item.target}</small>}
        <small className="audit-mobile-context">{item.project} · {time}</small>
      </div>,
      <div className="audit-person">
        <span className={member ? "audit-icon is-member" : "audit-icon"} aria-hidden><Icon size={15}/></span>
        <div><span className="audit-person-name" title={userid ? "企业微信账号 "+userid : name}>{name}</span>
          {ip && <small className="audit-ip">IP {ip}</small>}
        </div>
      </div>,
      <span className="audit-project">{item.project}</span>,
      <Status tone={r.tone} dot>{r.status}</Status>,
      <time className="mono" dateTime={r.time ? new Date(r.time).toISOString() : undefined}>{time}</time>
    ]};
  });
  return <section className="panel records-panel audit-panel" aria-label="操作记录">
    <div className="panel-head"><div className="panel-heading"><h2>操作记录</h2><Counter>{matched.length}</Counter><ListRefresh label="操作记录"/></div></div>
    <div className="audit-toolbar">
      <Segments label="操作来源" items={sourceChoices} value={origin} onChange={v=>{setOrigin(v);setPage(0);}}/>
      <div className="audit-tools"><SearchField aria-label="搜索操作、姓名、企微账号或 IP" placeholder="搜索操作、姓名、企微账号或 IP" value={query}
        onChange={v=>{setQuery(v);setPage(0);}}/>
        <SelectControl label="记录状态" value={activeStatus} options={states.map(s=>({value:s,label:s}))} onChange={v=>{setStatus(v);setPage(0);}}/>
      </div>
    </div>
    {rows.length ? <RecordTable label="操作记录" className="audit-table" headings={["操作事项","操作人","所属项目","状态","操作时间"]} rows={rows} open={open}/>
      : <EmptyState title="没有匹配的操作记录" detail={items.length ? "试试其他操作来源、状态或搜索词。" : "当前范围尚无操作记录。"}/>}
    <div className="table-footer"><span>{rows.length ? "显示第 "+(current*pageSize+1)+"–"+(current*pageSize+rows.length)+" 条" : "0 条记录"}</span><RecordPager page={current} pages={pages} change={setPage}/></div>
  </section>;
}
