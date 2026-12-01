"use client";
import { ListRefresh } from "./list-refresh";
import { useRef, useState } from "react";
import { Pressable } from "react-aria-components";
import { Button } from "@/components/base/buttons/button";
import { Counter } from "@/components/base/badges/counter";
import { Input } from "@/components/base/input/input";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/base/modal/modal";
import { inspectionKind, periodText, type InspectionPlan, type InspectionTarget } from "@/domain/inspections";
import type { Snapshot } from "@/domain/model";
import { dateTime } from "./catalog";
import { EmptyState, RecordPager, RecordTable, Segments, SelectControl, Status } from "./pieces";
import { postTeam } from "./team-removal";

type Editor = { plan?: InspectionPlan; action: "create"|"period"|"pause"|"resume" };
type Props = { snapshot:Snapshot; project:string; setGroup:(name:string)=>void; open:(id:string)=>void;
  refresh:()=>Promise<boolean>; inform:(message:string)=>void };
const editableTargets=(targets:InspectionTarget[])=>targets.filter(t=>!["receipt","image","job"].includes(t.kind));
export function InspectionPlans({snapshot,project,setGroup,open,refresh,inform}:Props) {
  const view=snapshot.station.inspections!;
  const [editor,setEditor]=useState<Editor>(),[page,setPage]=useState(0);
  const plans=view.plans.filter(p=>!project || p.project===project);
  const names=new Map(snapshot.data.projects.map(p=>[p.id,p.name]));
  const targets=new Map(view.targets.map(t=>[t.id,t]));
  const statuses=new Map(snapshot.data.resources.filter(r=>r.group==="任务计划").map(r=>[r.id,r]));
  const pages=Math.max(1,Math.ceil(plans.length/12)),current=Math.min(page,pages-1);
  const rows=plans.slice(current*12,(current+1)*12).map(p=>{
    const target=targets.get(p.target),record=statuses.get(p.id);
    return {id:p.id,label:p.name,cells:[
      <div className="row-identity"><span className="record-name">{p.name}</span>
        <small className="record-sub">{names.get(p.project)} · {target?.node==="cloud"?"云端":"值守机"}</small>
        <small className="mobile-table-detail">{periodText(p.seconds)} · {record?.status}</small></div>,
      target?.label ?? "原对象已移除",periodText(p.seconds),
      <Status tone={record?.tone ?? "muted"} dot>{record?.status}</Status>,
      <span className="mono">{p.enabled && p.next && p.available ? dateTime(p.next,true) : "—"}</span>,
      p.last ? <Pressable onPress={()=>open(p.last!.id)}><Button size="small" variant="ghost"
        aria-label={"查看最近结果 "+p.name}>{p.last.result} · {dateTime(p.last.at,true)}</Button></Pressable> : "等待首次执行",
      <div className="action-wrap">{p.canEdit && <><Pressable onPress={()=>setEditor({plan:p,action:"period"})}><Button variant="secondary" size="small">修改周期</Button></Pressable>
        <Pressable onPress={()=>setEditor({plan:p,action:p.enabled?"pause":"resume"})}><Button variant="ghost" size="small">{p.enabled?"暂停":"恢复"}</Button></Pressable></>}</div>
    ]};
  });
  const available=editableTargets(view.targets).some(t=>!project || t.project===project);
  return <section className="panel records-panel">
    <div className="page-tabs"><Segments items={["运行记录","任务计划"]} value="任务计划" label="记录分类" onChange={setGroup}/></div>
    <div className="list-toolbar"><div className="panel-heading"><h2>任务计划</h2><Counter>{plans.length}</Counter><ListRefresh label="巡检计划列表"/></div>
      <Button disabled={!available} onClick={()=>setEditor({action:"create"})}>新增巡检计划</Button></div>
    {rows.length ? <RecordTable className="inspection-table" label="巡检计划列表" headings={["计划 / 项目","巡检对象","周期","状态","下次执行","最近结果","操作"]} rows={rows} open={open}/> :
      <EmptyState title="暂无巡检计划" detail={available?"新增计划后可在这里设置周期、暂停巡检和查看结果。":"接入可巡检的主机或服务后即可新增计划。"}/>}
    <div className="table-footer"><span>共 {plans.length} 条计划</span><RecordPager page={current} pages={pages} change={setPage}/></div>
    {editor && <PlanEditor editor={editor} snapshot={snapshot} project={project} close={()=>setEditor(undefined)}
      saved={async message=>{setEditor(undefined);await refresh();inform(message);}}/>}
  </section>;
}
function PlanEditor({editor,snapshot,project,close,saved}:{editor:Editor;snapshot:Snapshot;project:string;close:()=>void;saved:(s:string)=>Promise<void>}) {
  const {plan,action}=editor,creating=action==="create",period=creating || action==="period";
  const targets=editableTargets(snapshot.station.inspections!.targets);
  const projects=snapshot.data.projects.filter(p=>targets.some(t=>t.project===p.id));
  const [selected,setSelected]=useState(plan?.project || project || projects[0]?.id || "");
  const options=targets.filter(t=>t.project===selected);
  const [target,setTarget]=useState(plan?.target || options[0]?.id || "");
  const [name,setName]=useState(plan?.name || ""),[seconds,setSeconds]=useState(String(plan?.seconds ?? 300));
  const [requestId]=useState(()=>crypto.randomUUID()),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const sending=useRef(false);
  const title={create:"新增巡检计划",period:"修改巡检周期",pause:"暂停巡检计划",resume:"恢复巡检计划"}[action];
  async function submit(){
    if(sending.current)return;
    sending.current=true;setBusy(true);setError("");
    try{
      const input=creating ? {action:"create",target,project:selected,name:name.trim(),seconds:Number(seconds),requestId} :
        {action:"update",id:plan!.id,revision:plan!.revision,seconds:Number(seconds),enabled:action==="pause"?false:action==="resume"?true:plan!.enabled};
      const result=await postTeam("inspection",{...input,source:snapshot.station.sourceId});
      await saved(result.message);
    }catch(err){setError((err as Error).message);sending.current=false;setBusy(false);}
  }
  return <Modal isOpen size="sm" aria-label={title} isDismissable={!busy} isKeyboardDismissDisabled={busy} onOpenChange={v=>{if(!v&&!busy)close();}}>
    <ModalHeader title={title} description={plan?.name} closeLabel="关闭" showCloseButton={!busy}/>
    <ModalBody><form id="inspection-editor" className="inspection-form" onSubmit={e=>{e.preventDefault();void submit();}}>
      {creating && <><Input label="计划名称" value={name} onChange={setName} isRequired maxLength={64} autoFocus/>
        <div><span>所属项目</span><SelectControl label="所属项目" value={selected} options={projects.map(p=>({value:p.id,label:p.name}))} onChange={id=>{setSelected(id);setTarget(targets.find(t=>t.project===id)?.id ?? "");}}/></div>
        <div><span>巡检对象</span><SelectControl label="巡检对象" value={target} options={options.map(t=>({value:t.id,label:t.label+" · "+inspectionKind[t.kind]}))} onChange={setTarget}/></div></>}
      {period ? <Input label="执行周期（秒）" value={seconds} onChange={setSeconds} isRequired inputMode="numeric"/> :
        <p>{action==="pause"?"暂停后停止安排新的巡检，历史结果仍可查看。":"恢复后将按每 "+periodText(Number(seconds))+" 执行一次。"}</p>}
      {error && <p role="alert" className="member-connection-error">{error}</p>}
    </form></ModalBody>
    <ModalFooter><Button variant="secondary" onClick={close} disabled={busy}>取消</Button>
      <Button type="submit" form="inspection-editor" disabled={busy || creating && (!name.trim() || !target)}>{busy?"正在保存…":creating?"创建计划":action==="pause"?"确认暂停":action==="resume"?"确认恢复":"保存周期"}</Button></ModalFooter>
  </Modal>;
}
