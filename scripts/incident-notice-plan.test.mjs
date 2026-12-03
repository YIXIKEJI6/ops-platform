import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { sendNotice } from "../server/channels.ts";
import { incidentGuide } from "../server/incident-guide.ts";
import { wecomIncidentCard, wecomTextPlan } from "../server/wecom-plan.ts";

const domain = "orders.example.org", publicIp = "192.0.2.41", task = "tls-orders";
const project = {id:"p-001", name:"订单系统", owner:"主责", backup:"后备"};
const config = {operator:"主责", projects:[project], routes:[], contacts:{主责:{userId:"notice-fixture"}}, jobs:[
  {id:task, project:project.id, kind:"certificate", domain, renewDays:7},
  {id:task, project:"other", kind:"certificate", domain:"hidden.example.org", renewDays:30},
]};
const notice = {person:"主责", stage:"首发", channel:"企业微信"};
const failed = detail => ({
  id:"LIVE-18", target:task, project:project.id, owner:"主责", backup:"后备", status:"待接手", level:"关键", rule:"证书续签失败",
  title:domain+" · 证书续签失败", observations:[{status:"异常",source:"证书签发与入口复查",detail}], notices:[notice],
  location:{scope:"entry", projectName:project.name, domain, objectName:domain, certificate:true,
    hosts:[{name:"订单系统 · ECS 主机",addresses:[{label:"公网 IP",ip:publicIp},{label:"私网 IP",ip:"10.0.0.4"}],
      sources:["Nginx 站点配置"]}],
    entries:[{role:"entry",label:"登记入口",value:domain},{role:"issuer",label:"签发执行器 IP",value:publicIp,host:"订单系统 · ECS 主机"},
      {role:"observed",label:"证书握手 · 本机入口",value:"签发执行器本机 · 443 端口 · "+publicIp+" · 订单系统 · ECS 主机"}]},
});
const noAddress = "域名没有可用于 HTTP-01 的公网地址记录。";
const mismatch = "公网解析地址与登记的 HTTP-01 入口不一致。";
const unknown = "暂未取得可靠的 DNS 解析结果，等待下一轮核对。";

test("企微首屏只列一个有来源的主机，三种 DNS 回执与旧单各自引导行动",async()=>{
  for (const [detail, strategy, step] of [
    [noAddress,/补齐.*公网验证入口/,/补齐 A 记录/],
    [mismatch,/修正不一致/,/修正错误记录或网关转发/],
    [unknown,/取得可靠应答后再决定/,/区分超时、无记录及有效应答/],
    ["证书校验时 DNS 异常",/核对.*是否指向/,/对照权威 DNS/],
  ]) {
    const a=failed(detail), g=incidentGuide(a,config,[]);
    assert.match(g.strategy,strategy);assert.match(g.steps[0],step);assert.match(g.recovery,/指纹.*7 天/);
    const card=wecomIncidentCard({...a,guide:g},notice,config), all=JSON.stringify(card);
    assert.match(card.main_title.title,/订单系统.*证书续签失败/);
    assert.equal(card.main_title.desc,domain+" · ECS 主机 "+publicIp+"（Nginx 站点配置） · LIVE-18 · 首发");
    assert.match(card.quote_area.quote_text,/同一主机执行签发/);
    assert.match(card.quote_area.quote_text,/私网 IP 10\.0\.0\.4/);
    assert.match(card.quote_area.quote_text,/证书部署入口待核对/);
    assert.equal(all.split(publicIp).length-1,1);
    assert(!card.main_title.desc.includes(task));
    assert(!all.match(/127\.0\.0\.1:443|hidden.example.org|30 天/));
    const text=wecomTextPlan(a,config,g,notice.stage);
    assert.match(text.split("\n")[0],/^订单系统 · orders\.example\.org$/);
    assert.match(text,strategy);assert.match(text,step);assert.match(text,/恢复条件.*指纹/);
  }
  const old=failed("签发没有失败阶段详情");delete old.location;
  const g=incidentGuide(old,config,[]);
  assert.match(g.strategy,/查看这次失败停在/);
  assert.doesNotMatch(g.strategy,/补齐|修正 DNS/);
  assert.match(wecomIncidentCard(old,notice,config).main_title.desc,/服务器与 IP 待核对/);
});

test("不同告警按实际观测提供动作与恢复条件",()=>{
  const a=failed("收到 HTTP 503");delete a.location;
  const cases=[
    ["关键备份保护",{}, /恢复点/,/备份清单/],
    ["SSH 采集可用性",{},/SSH 主机/,/新的有效容量读数/],
    ["云账号采集可用性",{},/阿里云账号/,/同一地域/],
    ["磁盘使用率过高",{},/系统盘占用/,/新的正常读数/],
    ["内存异常",{},/可用内存/,/新的正常读数/],
    ["CPU 使用率过高",{},/高占用进程/,/新的正常读数/],
    ["实例到期",{},/阿里云续费页/,/离开预警窗口/],
    ["云侧欠费",{},/资金账户/,/欠费已解除/],
    ["入口状态",{probes:[{project:project.id,target:a.target,rule:"入口状态",url:"https://orders.example.org/health", expectedStatus:200}]},/上游/,/TLS.*HTTP 200/],
  ];
  for(const [rule, extra, expected, recovery] of cases) {
    const c={...config,...extra}, incident={...a,rule};
    const g=incidentGuide(incident,c,[]);
    assert.match(g.strategy,expected,rule);assert.match(g.recovery,recovery,rule);
    assert.match(wecomIncidentCard({...incident,guide:g},notice,c).sub_title_text,expected);
  }
});

test("机器人和应用明确拒卡后对同一收件人发文字，超时、撤权或不可信出口保留原结果",async t=>{
  const credentials = {OPS_WECOM_CORP_ID:"fixture-notice-plan",OPS_WECOM_AGENT_ID:"123",OPS_WECOM_SECRET:"fixture-only"};
  const old=Object.fromEntries(Object.keys(credentials).map(k=>[k,process.env[k]]));
  Object.assign(process.env,credentials);
  t.after(()=>{for(const [k,v] of Object.entries(old)) if(v===undefined) delete process.env[k]; else process.env[k]=v;});
  const url="https://member.example.org/#view=alerts&id=LIVE-18", a=failed(noAddress), samples=[];
  for(const transport of ["应用","机器人"]) {
    const outputs=[];
    const reply = (who,payload)=>{
      assert.equal(who,"notice-fixture");outputs.push(payload);
      return payload.msgtype==="template_card" ? {status:"失败",code:40008} : {status:"接口受理",providerId:"fixture-text"};
    };
    const request=async(value,init)=>{
      const path=new URL(value).pathname;
      if (path==="/cgi-bin/gettoken") return Response.json({errcode:0,access_token:"fixture-token",expires_in:60});
      assert.equal(path,"/cgi-bin/message/send");
      const payload=JSON.parse(init.body), ack=reply(payload.touser,payload);
      return Response.json({errcode:ack.code ?? 0,msgid:ack.providerId});
    };
    const result=await sendNotice(a,notice,config,request,false,{memberUrl:url},transport==="机器人" ? reply : undefined);
    assert.deepEqual(outputs.map(p=>p.msgtype),["template_card","text"]);
    const text=outputs[1].text.content;
    assert(text.startsWith("订单系统 · "+domain+"\nECS 主机 "+publicIp));
    assert.match(text,/补齐 A 记录/);assert.match(text,/80 端口/);
    assert.match(text,/TLS 复验.*指纹/);assert(text.includes(url));
    assert.equal(result.providerId,"fixture-text");assert.equal(result.status,"接口受理");assert.match(result.detail,/文字通知.*阅读状态待确认/);
    samples.push({transport,outputs,result});
  }
  for (const first of [{status:"待核对"},{status:"失败",code:60020},{status:"失败",code:40058}]) {
    let calls=0, permitted=true;
    const push=async()=>{calls++;permitted=false;return first;};
    const result=await sendNotice(a,notice,config,()=>{throw new Error("只允许隔离模拟");},false,{memberUrl:url},push,()=>permitted);
    assert.equal(calls,1);assert.equal(result.status,first.code===40058 ? "已取消" : first.status);
  }
  if(process.env.YUNXUN_ALERT_EVIDENCE)
    await writeFile(join(process.env.YUNXUN_ALERT_EVIDENCE,"企微卡片及文字兜底隔离回执.json"),JSON.stringify(samples,null,2)+"\n");
});
