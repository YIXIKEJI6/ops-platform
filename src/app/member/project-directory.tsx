"use client";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/base/buttons/button";
import { Modal, ModalBody, ModalHeader } from "@/components/base/modal/modal";
import { Segments } from "../_components/pieces";
import { ListRefresh, ListRefreshContext } from "../_components/list-refresh";
import { postTeam, type RemovalTarget } from "../_components/team-removal";
import { projectNameKey } from "@/domain/model";

export type MemberProject={id:string;name:string;canRemove?:boolean;intake?:boolean};
export type SavedProject=MemberProject & {message:string;created?:boolean};
type Entry=MemberProject & {used:boolean};
export function ProjectDirectory({onSelect,onRemove,close}:{onSelect:(p:SavedProject)=>void;onRemove:(p:RemovalTarget)=>void;close:()=>void}) {
  const [entries,setEntries]=useState<Entry[]>(),[tab,setTab]=useState("在用项目");
  const [busy,setBusy]=useState(false),[reading,setReading]=useState(false),[error,setError]=useState("");
  const readProjects=useCallback(async (signal?:AbortSignal)=>{
    setReading(true);setError("");
    try {
      const response=await fetch("/api/team/projects",{cache:"no-store",signal});
      const data=await response.json();
      if (!response.ok) throw Error(data.message || "无法读取项目目录。");
      if (!signal?.aborted) setEntries(data.projects);
    } catch (e) {
      if (!signal?.aborted) setError((e as Error).message);
    } finally {
      if (!signal?.aborted) setReading(false);
    }
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    void readProjects(controller.signal);
    return ()=>controller.abort();
  },[readProjects]);
  async function choose(p:Entry) {
    setBusy(true);setError("");
    try {const saved=await postTeam<SavedProject>("project",{id:p.id});onSelect({...saved,canRemove:p.canRemove});}
    catch(e){setError((e as Error).message);setBusy(false);}
  }
  const list=entries?.filter(p=>p.used===(tab==="在用项目"));
  return <Modal isOpen size="md" aria-label="管理项目" isDismissable={!busy} isKeyboardDismissDisabled={busy}
    onOpenChange={open=>{if(!open && !busy)close();}}>
    <ModalHeader title="管理项目"
      titleAction={<ListRefreshContext value={{busy:busy || reading,refresh:()=>readProjects()}}><ListRefresh label="项目目录"/></ListRefreshContext>}
      description="资源移除后，空项目会自动收起。重新选用即可接入首台主机。" closeLabel="关闭" showCloseButton={!busy}/>
    <ModalBody>
      <Segments label="项目状态" items={["在用项目","已收起项目"]} value={tab} onChange={setTab}/>
      {error && <p role="alert">{error}</p>}
      {!entries && !error && <p role="status">正在读取项目…</p>}
      {list?.length===0 && <p>当前没有{tab}。</p>}
      {list?.map(p=><div className="member-directory-row" key={p.id}><div><strong>{p.name}</strong>
        {entries!.some(other=>other.id!==p.id && projectNameKey(other.name)===projectNameKey(p.name)) && <small>{p.id}</small>}</div>
        <div className="action-wrap"><Button variant="secondary" size="small" disabled={busy} aria-label={"选用 "+p.name} onClick={()=>void choose(p)}>选用</Button>
          {!p.used && p.canRemove && <Button variant="ghost" size="small" className="remove-link" disabled={busy} aria-label={"删除 "+p.name}
            onClick={()=>onRemove({kind:"project",id:p.id,name:p.name})}>删除</Button>}</div></div>)}
    </ModalBody>
  </Modal>;
}
