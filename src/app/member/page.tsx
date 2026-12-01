"use client";
import { ListRefresh, ListRefreshContext } from "../_components/list-refresh";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { RiAddLine, RiArrowLeftLine, RiServerLine, RiDashboardLine, RiAlarmWarningLine, RiPlugLine, RiFileListLine, RiQrScan2Line } from "@remixicon/react";
import { AppShell } from "@/components/lii/app-shell/app-shell";
import { Button, ButtonLink } from "@/components/base/buttons/button";
import { Input } from "@/components/base/input/input";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/base/modal/modal";
import { projectNameKey } from "@/domain/model";
import { memberDestination, memberDestinationKey, memberOverviewPath, wecomScanMessages, type WecomScanIssue, type WecomScanStatus } from "@/domain/wecom-scan";
import { Brand, Segments, SelectControl, Status } from "../_components/pieces";
import { dateTime } from "../_components/catalog";
import { postTeam as post, RemovalDialog, type RemovalTarget } from "../_components/team-removal";

import { ProjectDirectory, type MemberProject as Project, type SavedProject } from "./project-directory";
type Source = {id:string;name:string;regions:{region:string;status:string;lastRead:number;instances:number;removalRevision?:string}[]};
type Host = {id:string;name:string;project:string;group:string;ecsId?:string;otherRegistrations?:Host[];readingId?:string;readingGroup?:string;address?:string;port?:number;user?:string;status:string;enabled?:boolean;diskLimit?:number;lastRead?:number;keyLine?:string;canMaintain?:boolean;authMode?:"password"|"publickey";issue?:string;detail?:string;sample?:{cpu:number;mem:number;disk:number}};
type Profile = {member:{login:string}|null;wecom?:{userid?:string;name?:string};wecomScan:WecomScanStatus;publicEntry?:boolean;projects?:Project[];hosts?:Host[];sources?:Source[]};
type Result = {message:string;id?:string;authorizeUrl?:string};
function Intro() {
  return <div className="member-brand"><img src="/mark.svg" width={34} height={34} alt="" /><strong>云巡运维</strong></div>;
}
async function startScan(bindingReturnTo?:string,retry=false) {
  const result=await post<Result>("wecom/qr/start",bindingReturnTo ? {bind:true,returnTo:bindingReturnTo} : {});
  if (!result.authorizeUrl) throw Error("暂时无法打开企业微信扫码页面。");
  if (!bindingReturnTo) rememberDestination(retry);
  location.assign(result.authorizeUrl);
}
function rememberDestination(retry=false) {
  const target=memberDestination(location.hash);
  try {
    if (target) sessionStorage.setItem(memberDestinationKey,target);
    else if (!retry) sessionStorage.removeItem(memberDestinationKey);
  }
  catch { /* 登录在无法使用会话存储时仍可进入总览。 */ }
}
function Auth({status,error,clearError,publicEntry}:{status:WecomScanStatus;error:string;clearError:()=>void;publicEntry?:boolean}) {
  const [accountSelected,setAccount]=useState(()=>new URLSearchParams(location.hash.slice(1)).has("account"));
  const account=accountSelected && !publicEntry;
  const [login,setLogin] = useState(""), [password,setPassword] = useState("");
  const [message,setMessage] = useState(""), [busy,setBusy] = useState(false);
  function changeEntry(next:boolean) {
    setPassword("");setMessage("");clearError();setAccount(next);
  }
  async function signIn(event?:FormEvent) {
    event?.preventDefault(); if (busy) return;
    setBusy(true);setMessage("");clearError();
    try {
      if (!account) {
        await startScan(undefined,!!error);
        return;
      }
      await post("login",{login,password});
      rememberDestination();
      location.replace(memberOverviewPath);
    }
    catch(err) {setMessage((err as Error).message);setBusy(false);}
  }
  return <main className="member-auth"><section className="member-card">
    <Intro/><h1>{account ? "已有账号登录" : "企微扫码登录"}</h1>
    {!account && <p>{status==="ready" ? "用手机企业微信扫码，确认后即可进入云巡工作台。" : wecomScanMessages[status]}</p>}
    {(error || message) && <p role="alert">{error || message}</p>}
    {account ? <form className="form-fields" onSubmit={signIn}>
      <Input label="账号" value={login} onChange={setLogin} autoComplete="username" maxLength={40} isRequired/>
      <Input label="密码" type="password" value={password} onChange={setPassword} autoComplete="current-password" maxLength={128} isRequired/>
      <Button type="submit" disabled={busy}>{busy ? "正在登录…" : "登录工作台"}</Button>
    </form> : status==="ready" && <Button onClick={()=>void signIn()} leadingIcon={RiQrScan2Line} disabled={busy}>{busy ? "正在打开…" : "使用企业微信扫码"}</Button>}
    {!publicEntry && (account || status!=="ready") && <Button variant={account ? "ghost" : "secondary"} size="small" disabled={busy} onClick={()=>changeEntry(!account)}>{account ? "返回企微扫码登录" : "已有账号登录"}</Button>}
  </section></main>;
}
type Operation = (path:string,body:Record<string,unknown>,after?:(result:Result)=>void)=>Promise<void>;

function NewProjectDialog({onSave,close}:{onSave:(project:SavedProject)=>void;close:()=>void}) {
  const [name,setName] = useState(""), [error,setError] = useState(""), [saving,setSaving] = useState(false);
  async function submit(event:FormEvent) {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);setError("");
    try {
      const project = await post<SavedProject>("project",{name:name.trim()});
      onSave(project);
    } catch (err) {
      setError((err as Error).message);setSaving(false);
    }
  }
  return <Modal isOpen size="sm" aria-label="新建项目" isDismissable={!saving} isKeyboardDismissDisabled={saving}
    onOpenChange={open=>{if (!open && !saving) close();}}>
    <ModalHeader title="新建项目" description="团队成员都可以在这个项目下添加主机、查看监控和告警。" closeLabel="关闭" showCloseButton={!saving}/>
    <ModalBody>
      <form id="member-new-project" className="form-fields" onSubmit={submit}>
        <Input label="项目名称" value={name} onChange={value=>{setName(value);setError("");}} maxLength={64}
          placeholder="例如 订单系统" autoFocus isRequired isDisabled={saving}/>
        {error && <p role="alert">{error}</p>}
      </form>
    </ModalBody>
    <ModalFooter>
      <Button variant="secondary" disabled={saving} onClick={close}>取消</Button>
      <Button type="submit" form="member-new-project" disabled={saving || !name.trim()}>{saving ? "正在保存…" : "创建并选用"}</Button>
    </ModalFooter>
  </Modal>;
}

function projectOptions(projects:Project[]) {
  const counts = new Map<string,number>();
  for (const {name} of projects) {
    const key = projectNameKey(name);
    counts.set(key,(counts.get(key) ?? 0)+1);
  }
  return projects.map(({id,name})=>({
    value:id, label:counts.get(projectNameKey(name))! > 1 ? name+" · "+id : name,
  }));
}

type HostIdentity = Result & {ticket:string;fingerprint:string;algorithm:string;trusted:boolean};
function HostForm({projects,busy,editing,onSaved,onCancel,onProject,onRemove}:{projects:Project[];busy:boolean;editing?:Host;onSaved:(result:Result)=>void;onCancel:()=>void;onProject:(project:SavedProject)=>void;onRemove:(target:RemovalTarget)=>void}) {
  const [project,setProject] = useState(""), [name,setName] = useState(""), [address,setAddress] = useState("");
  const [creatingProject,setCreatingProject] = useState(false),[managing,setManaging]=useState(false);
  const [user,setUser] = useState(""), [port,setPort] = useState("22"), [disk,setDisk] = useState("");
  const [password,setPassword] = useState(""), [working,setWorking] = useState(false), [error,setError] = useState("");
  const [identity,setIdentity] = useState<HostIdentity>();
  const sending=useRef(false);
  const selected=projects.find(p=>p.id===project) ?? projects.find(p=>p.intake) ?? projects[0];
  const target=selected?.id;
  const options = projectOptions(projects);
  if (!target) options.unshift({value:"",label:"请选择项目"});
  const details=editing ? {id:editing.id} : {project:target,name,address,user,port,diskLimit:disk};
  async function test(confirmed?:HostIdentity) {
    if (sending.current || (!editing && !target)) return;
    sending.current=true;setWorking(true);setError("");
    try {
      const check=confirmed ?? await post<HostIdentity>("host/identity",details);
      if (!check.trusted && !confirmed) { setIdentity(check); return; }
      const result=await post(editing ? "host/password" : "host",{...details,ticket:check.ticket,password});
      setPassword("");setName("");setAddress("");setUser("");setPort("22");setDisk("");setIdentity(undefined);
      onSaved(result);
    } catch (err) { setIdentity(undefined);setError((err as Error).message); }
    finally {sending.current=false;setWorking(false);}
  }
  return <><form className="form-fields" onSubmit={e=>{e.preventDefault();if (!creatingProject && !identity) void test();}}>
    <fieldset className="form-fields member-connection" disabled={busy || working || !!identity}>
    {editing ? <p>{editing.name} · {editing.user}@{editing.address}:{editing.port}</p> : <>
    <div className="member-row member-equal">
      <Input label="主机名称" value={name} onChange={setName} isRequired placeholder="例如 订单服务器"/>
      <div className="member-select">
        <div className="member-project-label"><span>归属项目</span>
          <div className="action-wrap"><Button size="xs" variant="secondary" disabled={busy} aria-haspopup="dialog" onClick={()=>setManaging(true)}>管理项目</Button>
          <Button size="xs" variant="ghost" leadingIcon={RiAddLine} disabled={busy} aria-haspopup="dialog" onClick={()=>setCreatingProject(true)}>新建项目</Button></div>
        </div>
        <SelectControl label="归属项目" value={target ?? ""} onChange={setProject} options={options}/>
        {selected?.canRemove && <Button size="xs" variant="ghost" className="remove-link" disabled={busy || working}
          onClick={()=>onRemove({kind:"project",id:selected.id,name:selected.name})}>删除所选项目</Button>}
      </div>
    </div>
    <div className="member-row"><Input label="服务器 IPv4" value={address} onChange={setAddress} isRequired placeholder="例如 10.0.1.20"/>
      <Input label="SSH 端口" value={port} onChange={setPort} inputMode="numeric" isRequired/></div>
    <Input label="SSH 用户名" value={user} onChange={setUser} isRequired placeholder="例如 monitor" autoComplete="off"/></>}
    <Input label={editing ? "新 SSH 密码" : "SSH 密码"} type="password" value={password} onChange={setPassword} isRequired autoComplete="new-password" autoFocus={!!editing}/>
    {!editing && <details className="member-options"><summary>设置系统盘告警阈值（可选）</summary>
      <Input label="系统盘使用率阈值（%）" value={disk} onChange={setDisk} inputMode="numeric" placeholder="例如 90"/></details>}
    </fieldset>
    {error && <p role="alert" className="member-connection-error">{error}</p>}
    <Button type="submit" disabled={busy || working || !!identity || (!target && !editing)}>{working ? "正在测试连接…" : editing ? "验证并更新密码" : "测试并接入"}</Button>
    {editing && <Button variant="secondary" disabled={working} onClick={onCancel}>取消更新</Button>}
  </form>
  {identity && <Modal isOpen size="sm" aria-label="确认服务器指纹" isDismissable={!working} isKeyboardDismissDisabled={working}
    onOpenChange={open=>{if (!open && !working) setIdentity(undefined);}}>
    <ModalHeader title="确认服务器指纹" description="请与已信任的 SSH 客户端记录或服务器负责人核对。指纹一致后，云巡才会向这台主机提交密码。" showCloseButton={!working} closeLabel="关闭"/>
    <ModalBody><p>{editing?.address ?? address}:{editing?.port ?? port} · {identity.algorithm}</p><code className="member-fingerprint">{identity.fingerprint}</code></ModalBody>
    <ModalFooter><Button variant="secondary" disabled={working} onClick={()=>setIdentity(undefined)}>取消</Button>
      <Button disabled={working} onClick={()=>void test(identity)}>{working ? "正在读取指标…" : "指纹一致，继续"}</Button></ModalFooter>
  </Modal>}
  {managing && <ProjectDirectory close={()=>setManaging(false)} onSelect={saved=>{onProject(saved);setProject(saved.id);setManaging(false);}}
    onRemove={target=>{setManaging(false);onRemove(target);}}/>}
  {creatingProject && <NewProjectDialog close={()=>setCreatingProject(false)} onSave={saved=>{
    onProject(saved);setProject(saved.id);setCreatingProject(false);
  }}/>}</>;
}
function HostRow({host,project,run,busy,onEdit,onRemove}:{host:Host;project:Project;run:Operation;busy:boolean;onEdit:(host:Host)=>void;onRemove:(target:RemovalTarget)=>void}) {
  const [copied,setCopied] = useState(false);
  return <article id={host.id} tabIndex={-1} className="member-host"><div className="member-title"><h3>{host.name}</h3>
    <Status tone={host.status==="采集中" ? "good" : "warn"}>{host.status}</Status></div>
    <p>{project.name} · {host.address ? host.user+"@"+host.address+":"+host.port : "值守机现有监控"}</p>
    {host.sample && <dl className="member-readings">
      {([["CPU",host.sample.cpu],["内存",host.sample.mem],["系统盘",host.sample.disk]] as const).map(([label,value])=>
        <div key={label}><dt>{label} 使用率</dt><dd>{value.toFixed(1)}<small>%</small></dd></div>)}
    </dl>}
    {!!host.lastRead && <p>最近成功采样 {dateTime(host.lastRead,true)}{host.readingId && host.readingId!==host.id && " · ECS 来源"}</p>}
    {host.diskLimit !== undefined && <p>系统盘告警阈值 ≥ {host.diskLimit}%</p>}
    {host.detail && <p>{host.detail}</p>}
    <div className="action-wrap">
      <ButtonLink href={"/#"+new URLSearchParams({view:"resources",group:host.readingGroup ?? host.group,mode:"live",project:project.id,id:host.readingId ?? host.id})} variant="secondary" size="small">查看读数</ButtonLink>
      {host.ecsId && <ButtonLink href={"/#"+new URLSearchParams({view:"resources",group:"ECS 主机",mode:"live",project:project.id,id:host.ecsId})} variant="secondary" size="small">ECS 实例资料</ButtonLink>}
      {host.canMaintain && <>
        {host.authMode==="password" && <Button variant="secondary" size="small" disabled={busy} onClick={()=>onEdit(host)}>{host.issue==="identity" ? "核对指纹并恢复" : "更新密码"}</Button>}
        {!(host.issue && ["password","identity","storage"].includes(host.issue)) && <Button size="small" disabled={busy} onClick={()=>run("sample",{id:host.id})}>{host.enabled ? "立即采集" : "验证并开始采集"}</Button>}
        {host.status !== "已暂停" && <Button variant="ghost" size="small" disabled={busy} onClick={()=>run("pause",{id:host.id})}>暂停采集</Button>}
        <Button variant="ghost" size="small" className="remove-link" disabled={busy} onClick={()=>onRemove({
          kind:"host",id:host.id,name:host.name,keepsEcs:!!host.ecsId,context:project.name+" · "+host.address+":"+host.port})}>删除主机</Button>
      </>}
    </div>
    {host.keyLine && <details open={!host.lastRead || undefined}><summary>在目标服务器授权采集公钥</summary>
      <p>以 <b>{host.user}</b> 登录目标机，将下方完整一行添加到该账号的 <code>~/.ssh/authorized_keys</code>。每把公钥只允许读取容量指标。</p>
      <pre tabIndex={0}>{host.keyLine}</pre>
      <Button variant="secondary" size="small" onClick={async()=>{try{await navigator.clipboard.writeText(host.keyLine!);setCopied(true);}catch{setCopied(false);}}}>{copied ? "公钥已复制" : "复制完整公钥"}</Button>
    </details>}
    {!!host.otherRegistrations?.length && <details><summary>其他 SSH 登记（{host.otherRegistrations.length}）</summary>
      {host.otherRegistrations.map(other=><HostRow key={other.id} host={{...other,ecsId:host.ecsId}} project={project} busy={busy} run={run} onEdit={onEdit} onRemove={onRemove}/>)}</details>}
  </article>;
}
function CloudSources({sources,onRemove}:{sources:Source[];onRemove:(target:RemovalTarget)=>void}) {
  const [instruction,setInstruction] = useState(""), [copied,setCopied] = useState(false);
  const [grant,setGrant] = useState<{code:string;expiresAt:number}>();
  const [grantError,setGrantError] = useState(""), [authorizing,setAuthorizing] = useState(false);
  async function copyInstruction() {
    const origin=location.origin;
    const guide="请把我指定的阿里云只读配置接入团队云巡。下载 "+origin+"/yunxun-connect.py，运行 Python 3 接入工具，指定 --url "+origin+" 和 --member-code，并使用我提供的 --name、--region 以及 --credentials-file 或 --profile。请给我在本机终端输入一次性授权码的机会。密钥从本机配置读取。完成后回读实例数、首轮采集时间、状态和团队监控链接。";
    try { await navigator.clipboard.writeText(guide);setCopied(true); }
    catch { setInstruction(guide); }
  }
  async function authorize() {
    setAuthorizing(true);setGrantError("");setGrant(undefined);
    try { setGrant(await post<Result & {code:string;expiresAt:number}>("sources/authorize",{})); }
    catch (err) { setGrantError((err as Error).message); }
    finally { setAuthorizing(false); }
  }
  return <div className="member-grid">
    <section className="member-panel"><div className="member-title member-section-heading"><h2>已接入的监控账号</h2><ListRefresh label="监控账号"/></div>
      {sources.map(account=><article className="member-host" key={account.id}>
        <div className="member-title"><h3>{account.name}</h3>
          <ButtonLink size="small" variant="secondary" href={account.id==="station" ? "/#mode=live" : "/#mode=live&source="+encodeURIComponent(account.id)}>查看监控</ButtonLink></div>
        {account.regions.map(region=><div className="cloud-region-row" key={region.region}><p>{region.region} · {region.instances} 台 ECS · {region.status}
          {region.lastRead ? " · 最近读取 "+dateTime(region.lastRead,true) : ""}</p>
          {region.removalRevision && <Button size="small" variant="ghost" className="remove-link" onClick={()=>onRemove({
            kind:"sources",id:account.id,name:account.name,region:region.region,revision:region.removalRevision!})}>移除地域监控</Button>}</div>)}
      </article>)}
    </section>
    <section className="member-panel"><h2>通过 Codex 接入阿里云账号</h2>
      <p>在自己的电脑上告诉 Codex 要监控的地域，以及要使用的阿里云只读配置。接入成功后，所有登录同事都能选择这个账号。</p>
      <div className="action-wrap">
        <Button onClick={copyInstruction}>{copied ? "已复制给 Codex 的指令" : "复制给 Codex 的指令"}</Button>
        <ButtonLink variant="secondary" href="/yunxun-connect.py">下载接入工具</ButtonLink>
      </div>
      {instruction && <pre tabIndex={0}>{instruction}</pre>}
      <p>运行工具时，在本机终端输入授权码。每个码只能用一次，有效期为 5 分钟。</p>
      <div className="action-wrap">
        <Button variant="secondary" disabled={authorizing} onClick={()=>void authorize()}>
          {authorizing ? "正在生成…" : grant ? "重新生成授权码" : "生成一次性接入授权码"}
        </Button>
      </div>
      {grant && <Input label="一次性接入授权码" value={grant.code} isReadOnly hint={"有效至 "+dateTime(grant.expiresAt,true)}/>}
      {grantError && <p role="alert">{grantError}</p>}
    </section>
  </div>;
}
export default function MemberPage() {
  const [profile,setProfile] = useState<Profile>();
  const [error,setError] = useState(""), [message,setMessage] = useState(""), [busy,setBusy] = useState(false), [tab,setTab] = useState("SSH 主机");
  const [addedHost,setAddedHost] = useState(""), [editing,setEditing] = useState<Host>();
  const [removing,setRemoving]=useState<RemovalTarget>();
  const readSequence=useRef(0);
  const refresh = useCallback(async () => {
    const seq=++readSequence.current;
    const r=await fetch("/api/team",{cache:"no-store"}); if (!r.ok) throw Error("无法读取成员入口。");
    const data=await r.json() as Profile;
    if (seq===readSequence.current) setProfile(data);
  },[]);
  useEffect(()=>{
    const errorCode=new URLSearchParams(location.search).get("scan");
    if (errorCode && Object.hasOwn(wecomScanMessages,errorCode)) {
      setError(wecomScanMessages[errorCode as WecomScanIssue]);
      history.replaceState({}, "", location.pathname+location.hash);
    }
    const hash=new URLSearchParams(location.hash.slice(1));
    if (hash.has("join")) {
      hash.delete("join");
      history.replaceState({}, "", "/member" + (hash.size ? "#" + hash.toString() : ""));
    }
    if (hash.has("cloud")) setTab("阿里云账号");
    else if (hash.has("ssh")) setAddedHost(hash.get("host") ?? "");
    void refresh().catch(()=>setError("无法读取成员入口，请重新连接。"));},[refresh]);
  const signedIn=!!profile?.member;
  function selectSavedProject(saved:SavedProject) {
    // 创建前发出的轮询可能晚到，不能让它覆盖刚回执的项目。
    ++readSequence.current;
    setProfile(current=>{
      if (!current?.member) return current;
      const projects=(current.projects ?? []).filter(p=>!p.intake || p.id===saved.id);
      if (!projects.some(p=>p.id===saved.id)) projects.push({id:saved.id,name:saved.name,canRemove:saved.canRemove ?? saved.created,intake:saved.intake});
      return {...current,projects};
    });
    setError("");setMessage(saved.message);
  }
  useEffect(()=>{
    if (!addedHost) return;
    const row=document.getElementById(addedHost);
    if (row) {
      const registrations=row.closest("details");
      if (registrations) registrations.open=true;
      row.focus();
      setAddedHost("");
    }
  },[addedHost,profile]);
  useEffect(()=>{
    if (!signedIn) return;
    const update=()=>{if (!document.hidden) void refresh().catch(()=>{});};
    const timer=setInterval(update,4000);
    window.addEventListener("focus",update);
    return ()=>{clearInterval(timer);window.removeEventListener("focus",update);};
  },[signedIn,refresh]);
  const run:Operation = async(path,body,after)=>{
    if(busy) return; setBusy(true);setError("");setMessage("");
    try{
      const result=await post(path,body);
      if (path==="logout") {
        try { sessionStorage.removeItem(memberDestinationKey); } catch { }
      }
      try { await refresh(); } finally { after?.(result); }
      setMessage(result.message);
    }
    catch(e){setError((e as Error).message);await refresh().catch(()=>{});}finally{setBusy(false);}
  };
  async function refreshList() {
    if (busy) return;
    if (tab==="SSH 主机") {
      await run("refresh",{});
      return;
    }
    setBusy(true);
    setError("");
    try { await refresh();setMessage("已刷新监控账号。"); }
    catch (e) {setError((e as Error).message);}
    finally {setBusy(false);}
  }
  async function bindWecom() {
    setBusy(true);setError("");setMessage("");
    try {await startScan(tab==="阿里云账号" ? "/member#cloud" : "/member#ssh");}
    catch (err) {setError((err as Error).message);setBusy(false);}
  }
  if (!profile) return <main className="member-auth"><section className="member-card"><Intro/><p role="status">{error || "正在连接成员工作台…"}</p>
    {error && <Button onClick={()=>location.reload()}>重新连接</Button>}</section></main>;
  const projects=profile.projects ?? [], hosts=profile.hosts ?? [];
  return profile.member ? <ListRefreshContext value={{busy,refresh:refreshList}}><AppShell brand={collapsed=><Brand collapsed={collapsed}/>} currentPath="/member"
    navigation={[{key:"home",label:"运维总览",href:memberOverviewPath,icon:RiDashboardLine},
      {key:"alerts",label:"监控告警",href:"/#view=alerts&mode=live",icon:RiAlarmWarningLine},
      {key:"audit",label:"操作审计",href:"/#view=audit&mode=live",icon:RiFileListLine},
      {key:"member",label:"接入监控",href:"/member",icon:RiPlugLine}]}
    header={<span>接入监控</span>}
    headerActions={<div className="action-wrap"><ButtonLink href={memberOverviewPath} size="small" variant="secondary" leadingIcon={RiArrowLeftLine}>回到工作台</ButtonLink>
      <Button size="small" variant="ghost" onClick={()=>run("logout",{})}>退出账号</Button></div>}>
    <div className="member-area">
    <header><h1>接入监控</h1><div className="action-wrap"><p>{profile.wecom?.name || profile.wecom?.userid || profile.member.login}{profile.wecom?.userid && " · 企业微信已验证"}</p>
      {profile.wecomScan==="ready" && !profile.wecom?.userid && <Button size="xs" variant="ghost" disabled={busy} onClick={()=>void bindWecom()}>扫码绑定企业微信</Button>}</div></header>
    <div className="member-title"><Segments label="接入类型" items={["SSH 主机","阿里云账号"]} value={tab} onChange={next=>{
      setTab(next);setError("");setMessage("");history.replaceState({},"",next==="SSH 主机" ? "/member#ssh" : "/member#cloud");
    }}/></div>
    {(error || message) && <div className="member-feedback" role={error ? "alert" : "status"}>{error || message}</div>}
    {tab==="SSH 主机" ? <div className="member-grid">
      <section className="member-panel"><h2>{editing ? "更新主机凭据" : "添加 SSH 主机"}</h2><p>{editing ? "验证新密码并读到指标后，云巡会继续采集。" : "支持 Linux 和 Windows。接入后会读取容量，以及账号有权限查看的站点证书、Docker 清单和备份来源。"}</p>
        <HostForm key={editing?.id ?? "new"} projects={projects} busy={busy} editing={editing} onCancel={()=>setEditing(undefined)} onRemove={setRemoving}
          onSaved={result=>{setEditing(undefined);setError("");setMessage(result.message);if(result.id)setAddedHost(result.id);void refresh().catch(()=>{});}} onProject={selectSavedProject}/></section>
      <section className="member-panel"><div className="member-title member-section-heading"><h2><RiServerLine size={19}/> 团队主机 <span className="member-total">{hosts.length} 台</span></h2><ListRefresh label="团队主机"/></div>
        {hosts.length ? hosts.map(h=><HostRow key={h.id} host={h} project={projects.find(p=>p.id===h.project) ?? {id:h.project,name:h.project}} run={run} busy={busy} onRemove={setRemoving} onEdit={h=>{setMessage("");setError("");setEditing(h);}}/>) : <p>还没有接入的主机。添加第一台后，所有登录同事都能在这里查看采集状态和读数。</p>}
      </section>
    </div> : <CloudSources sources={profile.sources ?? []} onRemove={setRemoving}/>}
    {removing && <RemovalDialog target={removing} close={()=>setRemoving(undefined)} removed={message=>{
      if (removing.kind==="host" && editing?.id===removing.id) setEditing(undefined);
      setRemoving(undefined);setError("");setMessage(message);
      void refresh().catch(()=>setError(message+" 列表刷新失败，请重新加载。"));
    }}/>}
  </div></AppShell></ListRefreshContext> : <Auth status={profile.wecomScan} error={error} clearError={()=>setError("")} publicEntry={profile.publicEntry}/>;
}
