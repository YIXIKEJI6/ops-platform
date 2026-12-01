"use client";
import { useRef, useState } from "react";
import { Button } from "@/components/base/buttons/button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/base/modal/modal";

export type RemovalTarget =
  | {kind:"host";id:string;name:string;context:string;keepsEcs?:boolean}
  | {kind:"project";id:string;name:string}
  | {kind:"sources";id:string;name:string;region:string;revision:string};

export async function postTeam<T extends {message:string}={message:string}>(path:string,body:Record<string,unknown>) {
  const response=await fetch("/api/team/"+path,{method:"POST",headers:{"Content-Type":"application/json","X-Workbench":"team"},body:JSON.stringify(body)});
  const result=await response.json() as T;
  if (!response.ok) throw Error(result.message || "请求未完成。");
  return result;
}

export function RemovalDialog({target,close,removed}:{target:RemovalTarget;close:()=>void;removed:(message:string)=>void}) {
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const sending=useRef(false);
  const host=target.kind==="host",cloud=target.kind==="sources";
  const title=host ? "删除 SSH 主机" : cloud ? "移除地域监控" : "删除项目";
  const context=host ? target.context : cloud ? target.region+" · "+target.id : "";
  async function confirm() {
    if (sending.current) return;
    sending.current=true;setBusy(true);setError("");
    try {
      const body=cloud ? {id:target.id,region:target.region,revision:target.revision} : {id:target.id};
      const result=await postTeam(target.kind+"/remove",body);
      removed(result.message);
    } catch (err) {
      setError((err as Error).message);sending.current=false;setBusy(false);
    }
  }
  return <Modal isOpen role="alertdialog" size="sm" aria-label={title} isDismissable={!busy} isKeyboardDismissDisabled={busy}
    onOpenChange={open=>{if (!open && !sending.current) close();}}>
    <ModalHeader title={title} showCloseButton={!busy} closeLabel="关闭确认框"/>
    <ModalBody><div className="removal-summary">
      <strong>{target.name}</strong>{context && <span className="muted">{context}</span>}
      <p>{host ? "删除这条登记会停止 SSH 采集，移除云巡保存的登录凭据。服务器继续运行，相关活动告警解除，历史记录保留。"+(target.keepsEcs ? "ECS 实例资料仍可查看。" : "") :
        cloud ? "云巡将清除该地域的接入凭据，停止采集并解除相关活动告警。阿里云实例继续运行。" :
        "项目将从团队列表移除，历史告警和操作记录仍可查阅。项目中如有资源或活动告警，需要先处理。"}</p>
      {error && <p role="alert" className="member-connection-error">{error}</p>}
    </div></ModalBody>
    <ModalFooter><Button variant="secondary" autoFocus disabled={busy} onClick={close}>取消</Button>
      <Button variant="danger" disabled={busy} onClick={()=>void confirm()}>{busy ? "正在处理…" : cloud ? "确认移除" : "确认删除"}</Button></ModalFooter>
  </Modal>;
}
