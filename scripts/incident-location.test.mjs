import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibleData } from "../server/access.ts";
import { openStore } from "../server/db.ts";
import { listen, close } from "../server/lab/fixtures.mjs";
import { waitFor, workstation } from "../server/lab/governance.mjs";
import { monitorRuleAction } from "../server/monitoring.ts";
import { observe } from "../server/rules.ts";
import { TeamIdentity } from "../server/team-identity.ts";
import { TeamMembers, teamDirectory } from "../server/team-members.ts";
import { deliverMemberNotices } from "../server/team-notifications.ts";
import { incidentContext, incidentLocationLines } from "../src/domain/incident-location.ts";
import { emptyWorkspace } from "../src/domain/model.ts";

const project = {id:"location", name:"服务器归属联调", owner:"主责", backup:"后备"};
const account = "1234567890123456";
const protectedIp = "192.0.2.200";
const config = {operator:"管理员", administrators:["管理员"], projects:[project], routes:[],
  contacts:{主责:{userId:"fixture-primary"},后备:{userId:"fixture-backup"}}, keyMinutes:10, urgentMinutes:5};
const host = (id, name, fields, projectId=project.id) => ({id:"ecs/"+projectId+"/"+id, code:id, project:projectId,
  name, fields, group:"ECS 主机", module:"resources", status:"运行中", tone:"good", time:Date.now()});
const hostA = host("i-host-a","入口主机 A",[["公网 IP","192.0.2.21"],["私网 IP","10.8.0.21、2001:db8::21"]]);
const hostB = host("i-host-b","入口主机 B",[["公网 IP","192.0.2.22"]]);
const add = (state, target, rule, at=Date.now(), p=project) => {
  const id=observe(state,"live",p,{project:p.id,target,rule,title:rule,level:"关键",eventId:target+rule,
    source:"隔离观测",detail:"联调异常",status:"异常",observedAt:at},{key:10,urgent:5},at).id;
  return state.incidents.find(row=>row.id===id);
};
const writeEvidence = (name, sample) => process.env.YUNXUN_ALERT_EVIDENCE &&
  writeFile(join(process.env.YUNXUN_ALERT_EVIDENCE,name),JSON.stringify(sample,null,2)+"\n");

test("历史告警按账号及项目授权定位主机、绑定和共享入口，拒绝时不泄露主机 IP",()=>{
  const other={...project,id:"other-project",name:"其他项目"};
  const s=emptyWorkspace(), domain="gateway.example.org", target="gateway-availability", rule="检查入口";
  const alias={...hostA,id:"ssh-project-alias",code:"ssh-project-alias",group:"SSH 主机",name:"同一主机的 SSH 登记",
    fields:[],teamHost:{address:"192.0.2.21",port:22,verified:true,enabled:true}};
  const bound=(h,p)=>({id:h.id+"-site",code:domain,name:domain,project:p,module:"domains",group:"域名绑定",
    sshInventoryHost:h.id,fields:[],time:Date.now()});
  const secret=host("i-hidden","无权访问服务器",[["公网 IP",protectedIp]]);
  const foreign=host("i-host-a","其他项目同名编号",[["公网 IP","198.51.100.199"]],other.id);
  const c={...config,operator:project.owner,accountId:account,projects:[project,other],
    roleGrants:[{member:project.owner,project:project.id,target:account,operation:"cost"}],
    routes:[{project:project.id,target:"service-id",rule:"容器检查",dockerHealth:{instanceId:hostB.code}}],
    sshMonitors:[{project:project.id,instanceId:hostA.code,host:"192.0.2.21",port:22}],
    probes:[{project:project.id,target,rule,url:"https://"+domain+"/private-health-path",seconds:60}]};
  s.resources.push(hostA,hostB,alias,foreign,secret,bound(hostA,project.id),bound(hostB,project.id),bound(secret,project.id),bound(foreign,other.id),
    {project:project.id,time:Date.now(),module:"access",grant:{member:project.owner,target:secret.code,operation:"view",effect:"deny"}});
  const direct=add(s,alias.code,"历史 SSH 告警"), gateway=add(s,target,rule), service=add(s,"service-id","容器检查");
  const unknown=add(s,"unknown-object","默认告警"), limited=add(s,"203.0.113.55","IP 入口"), cloud=add(s,account,"欠费");
  cloud.monitoring={metric:"arrears"};
  const legacy=add(s,account,"云侧欠费");
  const tls=add(s,"tls-gateway","证书续签失败");
  c.jobs=[{id:tls.target,project:project.id,kind:"certificate",domain,certificateSsh:{host:"192.0.2.21"}}];
  s.resources.push({id:"job/"+project.id+"/"+tls.target,code:tls.target,name:"证书任务",project:project.id,module:"domains",group:"证书续期",
    fields:[],time:Date.now(),certificateEvidence:{bindings:[{name:"代理上游",ip:"2001:db8::22",port:10443}]}});
  const view=structuredClone(s);
  visibleData(view,c);
  const lines=id=>incidentLocationLines(view.incidents.find(a=>a.id===id));
  assert.deepEqual(lines(direct.id),["服务器 入口主机 A · 公网 IP 192.0.2.21 · 私网 IP 10.8.0.21 · 私网 IP 2001:db8::21 · 监控对象"]);
  assert.deepEqual(lines(service.id),["服务器 入口主机 B · 公网 IP 192.0.2.22 · 服务或采集绑定"]);
  assert.deepEqual(lines(gateway.id),[
    "服务器 入口主机 A · 公网 IP 192.0.2.21 · 私网 IP 10.8.0.21 · 私网 IP 2001:db8::21 · 站点配置",
    "服务器 入口主机 B · 公网 IP 192.0.2.22 · 站点配置", "登记入口 https://"+domain, "入口后端服务器待核对",
  ]);
  assert.deepEqual(lines(unknown.id),["服务器与 IP 待核对"]);
  assert.deepEqual(lines(limited.id),["登记入口 IP 203.0.113.55","入口后端服务器待核对"]);
  assert.deepEqual(lines(cloud.id),["云账号级 · 未定位到单台服务器及 IP"]);
  assert.deepEqual(lines(legacy.id),lines(cloud.id));
  assert(lines(tls.id).includes("证书握手 · 代理上游 IP [2001:db8::22]:10443"));
  assert(lines(tls.id).includes("签发执行器 IP 192.0.2.21"));
  assert(!JSON.stringify(view.incidents).match(/192\.0\.2\.200|198\.51\.100\.199|private-health-path/));
  assert.equal(view.resources.find(r=>r.code===tls.target).certificateEvidence.bindings,undefined);
  s.resources.push({project:project.id,time:Date.now()+1,module:"access",
    grant:{member:project.owner,target:domain,operation:"view",effect:"deny"}});
  visibleData(s,c);
  assert.deepEqual(incidentLocationLines(s.incidents.find(a=>a.id===tls.id)),["服务器与 IP 待核对"]);
});

test("值守机的首发、升级和恢复卡经过真实发送函数并保留原单入口",{timeout:35_000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"yx-location-station-")), out=[];
  const provider=createServer(async (req,res)=>{
    res.setHeader("Content-Type","application/json");
    const path=new URL(req.url,"http://127.0.0.1").pathname;
    if (path.endsWith("/cgi-bin/gettoken")) return res.end(JSON.stringify({errcode:0,access_token:"loopback",expires_in:3600}));
    if (path.endsWith("/cgi-bin/message/send")) {
      const payload=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const receipt={errcode:0,msgid:"fixture-station-"+(out.length+1)};
      out.push({payload,receipt});
      return res.end(JSON.stringify(receipt));
    }
    res.writeHead(404).end();
  });
  const port=await listen(provider), store=openStore(join(dir,"workbench.sqlite"));
  let app;
  t.after(async()=>{await app?.stop();store.close();await close(provider);await rm(dir,{recursive:true,force:true});});
  const target=hostA.code, shared="gateway.example.org", sharedRule="共用入口观察";
  const c={...config,routes:[{project:project.id,target,rule:"本机服务"},{project:project.id,target:shared,rule:sharedRule}]};
  const spec={project:project.id,target,metric:"custom",metricKey:"fixture.disk",period:60,unit:"%",name:"磁盘占用告警",
    owner:project.owner,backup:project.backup,enabled:true,level:"关键",levelMode:"default",comparison:"gte",
    threshold:75,urgent:90,recoverAt:70,duration:0,recoverDuration:0,notifyRecovery:true};
  store.change("live",s=>{
    s.resources.push(hostA,hostB);
    for (const host of [hostA,hostB]) s.resources.push({...host,id:host.id+"-shared",code:shared,module:"domains",group:"域名绑定",sshInventoryHost:host.id});
    monitorRuleAction(s,c,spec,Date.now(),false);
  });
  const token="location-collector-fixture-only";
  app=await workstation(dir,c,c.operator,token,undefined,false,{url:"http://127.0.0.1:"+port});
  const reading=async (value,stage)=>{
    const response=await fetch(app.origin+"/api/collector/custom-metric",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
      body:JSON.stringify({project:project.id,target,metric:spec.metricKey,unit:spec.unit,observedAt:Date.now(),value,eventId:"fixture-"+value})});
    assert.equal(response.status,200,await response.text());
    const notices=()=>store.load("live").incidents[0]?.notices;
    const notice=await waitFor(()=>notices()?.find(n=>n.stage===stage && n.status!=="排队中" && n.status!=="发送中"),stage,12_000);
    assert.equal(notice.status,"接口受理",JSON.stringify(notices()));
    return notice;
  };
  const receipts=[await reading(81,"首发"),await reading(99,"升级"),await reading(60,"恢复回执")];
  const alert=store.load("live").incidents[0];
  assert.equal(alert.status,"已恢复");
  assert.equal(out.length,3);
  for (let i=0;i<out.length;i++) {
    const {payload,receipt}=out[i], card=payload.template_card;
    assert.equal(payload.touser,"fixture-primary");
    assert.equal(payload.msgtype,"template_card");
    assert.match(card.quote_area.quote_text,/服务器 入口主机 A · 公网 IP 192\.0\.2\.21 · 私网 IP 10\.8\.0\.21/);
    assert(!card.quote_area.quote_text.includes("192.0.2.22"));
    assert(card.main_title.desc.endsWith(receipts[i].stage));
    assert.equal(receipts[i].providerId,receipt.msgid);
    assert.equal(new URL(card.card_action.url).pathname,"/alert/"+project.id+"/"+alert.id);
  }
  assert.match(out[2].payload.template_card.main_title.title,/^已恢复/);
  const response=await fetch(app.origin+"/api/collector/observation",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
    body:JSON.stringify({project:project.id,target:shared,rule:sharedRule,observedAt:Date.now(),eventId:"fixture-shared",
      status:"异常",level:"关键",title:sharedRule,source:"隔离观测",detail:"连接超时"})});
  assert.equal(response.status,200,await response.text());
  const sharedReceipt=await waitFor(()=>store.load("live").incidents.find(a=>a.target===shared)?.notices.find(n=>n.status==="接口受理"),"共享入口回执");
  const sharedCard=out[3].payload.template_card;
  assert.match(sharedCard.quote_area.quote_text,/服务器 入口主机 A[^\n]+\n服务器 入口主机 B[^\n]+\n登记入口 gateway\.example\.org\n入口后端服务器待核对/);
  await writeEvidence("企微值守机最终卡片与隔离回执.json",{incident:alert.id,samples:out.map((sample,i)=>({...sample,workbenchReceipt:[...receipts,sharedReceipt][i]}))});
});

test("成员端最终企微卡只带原账号的主机和 IP，并保留带账号的接手链接",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"yx-location-member-")), samples=[];
  const members=new TeamMembers(teamDirectory(dir)), store=openStore(join(dir,"accounts.sqlite")), second=openStore(join(dir,"second.sqlite"));
  const credentials={OPS_WECOM_CORP_ID:"fixture-location",OPS_WECOM_AGENT_ID:"9",OPS_WECOM_SECRET:"fixture-only"};
  const previous=Object.fromEntries(Object.keys(credentials).map(key=>[key,process.env[key]]));
  Object.assign(process.env,credentials);
  t.after(async()=>{
    members.db.close();store.close();second.close();
    for (const [key,value] of Object.entries(previous)) {
      if (value===undefined) delete process.env[key]; else process.env[key]=value;
    }
    await rm(dir,{recursive:true,force:true});
  });
  const request=async (value,init)=>{
    const path=new URL(value).pathname;
    if (path==="/cgi-bin/gettoken") return Response.json({errcode:0,access_token:"fixture",expires_in:3600});
    assert.equal(path,"/cgi-bin/message/send");
    const receipt={errcode:0,msgid:"fixture-member-"+(samples.length+1)};
    samples.push({payload:JSON.parse(init.body),receipt});
    return Response.json(receipt);
  };
  await members.provision({login:"lab.owner",password:"fixture-isolated-only"},"fixture");
  const identity=new TeamIdentity(members,request);
  identity.linkVerifiedMember(members.member("lab.owner"),credentials.OPS_WECOM_CORP_ID,"isolated-user");
  const p={...project,owner:"成员/lab.owner"};
  const c={...config,accountId:account,operator:p.owner,projects:[p]};
  store.change("live",s=>{s.resources.push(hostA);add(s,hostA.code,"实例告警",Date.now(),p);});
  second.change("live",s=>{s.resources.push({...hostA,name:"其他账号同编号主机",fields:[["公网 IP",protectedIp]]});add(s,hostA.code,"实例告警",Date.now(),p);});
  const origin="https://member.example.org";
  await deliverMemberNotices({id:account,store,config:c,extra:[]},identity,origin,()=>true);
  const {payload,receipt}=samples[0], card=payload.template_card;
  const active=store.load("live").incidents[0];
  assert.equal(payload.touser,"isolated-user");
  assert.equal(card.jump_list[0].title,"打开云巡原单");
  const url=new URL(card.card_action.url), link=new URLSearchParams(url.hash.slice(1));
  assert.equal(url.origin,origin);
  assert.deepEqual(Object.fromEntries(link),{view:"alerts",project:p.id,id:active.id,mode:"live",source:account});
  assert.match(card.quote_area.quote_text,/服务器 入口主机 A · 公网 IP 192\.0\.2\.21/);
  assert(!JSON.stringify(payload).includes(protectedIp));
  assert.equal(active.notices[0].providerId,receipt.msgid);
  assert.equal(active.notices[0].status,"接口受理");
  await writeEvidence("企微成员最终卡片与隔离回执.json",{incident:active.id,source:account,...samples[0],workbenchReceipt:active.notices[0]});
});

test("原证书单以同项目同域名重建站点、执行器本机 TLS 及实际部署回执，不混入同名资源",()=>{
  const domain="orders.example.org", target="tls-orders", first=Date.now()-1000;
  const other={...project,id:"foreign",name:"其他客户"};
  const incident=(s)=>{const x=add(s,target,"证书续签失败",first);x.title=domain+" · 证书续签失败";x.last=first+900;return x;};
  const state=emptyWorkspace(), x=incident(state);
  const job={id:target,kind:"certificate",project:project.id,domain,certificateSsh:{host:"192.0.2.21",
    identityFile:"/hidden/private-key",knownHostsFile:"/hidden/known_hosts"}};
  const c={...config,projects:[project,other],jobs:[job,{...job,project:other.id,certificateSsh:{host:"198.51.100.222"}}]};
  const bindings=[{name:"本机入口",ip:"127.0.0.1",port:443},{name:"IPv6 本机",ip:"::1",port:8443},
    {name:"独立监听",ip:"192.0.2.22",port:10443}];
  const receipt={id:"job/"+project.id+"/"+target,code:target,name:"证书任务",project:project.id,module:"domains",
    group:"证书续期",fields:[],execution:{domain},certificateEvidence:{bindings}};
  state.resources.push(hostA,hostB,receipt);
  state.resources.push({...hostB,id:"observed-certificate",module:"domains",group:"证书续期",code:domain,
    fields:[["来源主机",hostA.code],["路径","/another/private-file"]]});
  state.resources.push({...hostA,id:"foreign-copy",project:other.id,fields:[["公网 IP","198.51.100.222"]]});
  state.resources.push({...hostB,id:"other-site",module:"domains",group:"证书续期",code:"other.example.org",
    fields:[["来源主机",hostB.code]]});
  const view=()=>{const copy=structuredClone(state);visibleData(copy,c);return incidentContext(copy.incidents.find(a=>a.id===x.id));};
  const before=view();
  assert.equal(before.project,project.name);
  assert.equal(before.domain,domain);assert.equal(before.object,domain);
  assert.equal(before.siteHosts.length,1);assert.match(before.siteHosts[0],/入口主机 A/);
  assert.equal(before.hosts.length,0);
  assert(before.observed.some(l=>/本机入口.*签发执行器本机.*443 端口.*192\.0\.2\.21.*入口主机 A/.test(l)));
  assert(before.observed.some(l=>/IPv6 本机.*签发执行器本机.*8443 端口/.test(l)));
  assert(before.observed.some(l=>l.includes("192.0.2.22:10443")));
  assert.deepEqual(before.deployment,[]);assert(before.unknown.includes("证书部署入口待核对"));
  assert.match(before.issuer[0],/签发执行器 IP 192\.0\.2\.21 · 同址台账主机 入口主机 A/);
  assert.doesNotMatch(JSON.stringify(before),/127\.0\.0\.1|::1[^0-9]|private-|known_hosts|198\.51\.100\.222|other\.example/);

  const run={id:"job-run",at:first+100,project:project.id,target,certificate:{domain,server:"SSH · 192.0.2.21",
    steps:[{at:first+100,operation:"deploy",entry:"独立监听",result:"成功"}],endpoints:[bindings[2]]}};
  state.runs.push(run);
  assert.match(view().deployment[0],/部署回执 · 独立监听 成功 · 192\.0\.2\.22:10443 · 同址台账主机 入口主机 B/);
  state.resources.push({...hostB,id:"second-visible",code:"i-second",name:"同址第二台"});
  assert.match(view().deployment[0],/同址台账主机有多个/);
  assert.doesNotMatch(view().deployment[0],/入口主机 B|同址第二台/);

  // 相同任务编号改绑新域名后，历史单仍读取原单域名，不引用新执行器和新握手。
  c.jobs[0]={...job,domain:"replacement.example.org",certificateSsh:{host:"198.51.100.111"}};
  receipt.execution.domain=c.jobs[0].domain;
  receipt.certificateEvidence.bindings=[{name:"新任务",ip:"198.51.100.111",port:443}];
  const past=view();
  assert.equal(past.domain,domain);assert.doesNotMatch(JSON.stringify(past),/replacement|198\.51\.100\.111|新任务/);
  state.runs=[];c.jobs=[];
  assert.equal(view().domain,domain);assert.equal(view().issuer.length,0);assert.equal(view().deployment.length,0);
  state.resources.push({id:"deny-domain",fields:[],project:project.id,module:"access",time:first,grant:{member:c.operator,target:domain,operation:"view",effect:"deny"}});
  assert.equal(view().domain,undefined);assert.deepEqual(view().siteHosts,[]);assert.deepEqual(view().issuer,[]);
});

test("同项目共享域名有多个签发任务时不猜签发服务器，SSH 与登记服务名按精确对象展示",()=>{
  const s=emptyWorkspace(), domain="shared.example.org";
  const cert=add(s,domain,"证书续签失败");
  const hostReading=add(s,hostA.code,"主机容量");
  const alert=add(s,"public-check","订单可用性");
  s.resources.push(hostA,hostB);
  const c={...config,expectedServices:[{project:project.id,target:alert.target,name:"订单查询"}],
    probes:[{project:project.id,target:alert.target,rule:alert.rule,url:"https://"+domain+"/private?secret=do-not-expose"}],
    jobs:[hostA,hostB].map((h,i)=>({project:project.id,id:"job"+i,kind:"certificate",domain,certificateSsh:{host:h.fields[0][1]}}))};
  const views=()=>{const v=structuredClone(s);visibleData(v,c);return new Map(v.incidents.map(a=>[a.id,incidentContext(a)]));};
  const m=views();
  assert.deepEqual(m.get(cert.id).issuer,[]);assert.equal(m.get(hostReading.id).object,hostA.name);
  assert.equal(m.get(alert.id).object,"订单查询");assert.equal(m.get(alert.id).domain,domain);
  assert.deepEqual(m.get(alert.id).hosts,[]);assert(!JSON.stringify(m.get(alert.id)).includes("private"));
  c.jobs.pop();assert.match(views().get(cert.id).issuer[0],/192\.0\.2\.21/);
  s.resources.push({id:"deny-job",fields:[],project:project.id,module:"access",time:Date.now(),grant:{member:c.operator,target:"job0",operation:"view",effect:"deny"}});
  assert.deepEqual(views().get(cert.id).issuer,[]);
});
