import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as serveTLS } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity, connect } from "node:tls";
import { buildTeamServer } from "../../server/team-server.ts";
import { inventoryKey } from "../../server/domain-inventory.ts";
import { jobKey } from "../../server/operations.ts";
import { recordTeamInventory } from "../../server/team-host-inventory.ts";

export const owner = "certificate-owner";
export const password = "certificate-workflow-demo-only";
export const project = {id:"certificate-lifecycle", name:"证书续签联调", owner:"成员/"+owner, backup:""};
export const another = {id:"certificate-other", name:"第二个证书项目", owner:"成员/certificate-other", backup:""};
export const windows = {id:"certificate-windows", name:"Windows 证书项目", owner:project.owner, backup:""};
const tokenEnv = "OPS_ADAPTER_WORKFLOW_FIXTURE";
const token = "workflow-fixture-local-adapter-only";
const day = 86400000;
const specifications = [
  {id:"manual", name:"manual.renewal.test", days:8, renewDays:10, automatic:false, ports:2},
  {id:"batch", name:"batch.renewal.test", days:-4, automatic:false, ports:1},
  {id:"batch-next", name:"batch-next.renewal.test", title:"边缘签发轮换工作项", days:3, automatic:false, ports:1},
  {id:"blocked", name:"blocked.renewal.test", days:-2, automatic:false, ports:1, failure:"dnsMissing"},
  {id:"issue-fails", name:"issue-fails.renewal.test", days:-2, automatic:false, ports:1, issueFailure:"challenge"},
  {id:"partial", name:"partial.renewal.test", days:-2, automatic:false, ports:2, stopBeforeSecondPort:true},
  {id:"uncertain", name:"uncertain.renewal.test", days:-2, automatic:false, ports:1, loseIssueReceipt:true},
  {id:"auto-due", name:"auto-due.renewal.test", days:3, automatic:true, ports:1},
  {id:"auto-expired", name:"auto-expired.renewal.test", days:-3, automatic:true, ports:1},
  {id:"healthy", name:"healthy.renewal.test", days:70, automatic:true, ports:2},
  {id:"other", name:"other.renewal.test", days:-2, automatic:false, ports:1, project:another.id},
];

function listen(server, port=0) {
  return new Promise((resolve,reject) => server.listen(port,"127.0.0.1",()=>resolve(server.address().port)).once("error",reject));
}
const close = server => new Promise(resolve => server.close(resolve));
const utc = ms => new Date(ms).toISOString().slice(0,19).replace(/\D/g,"")+"Z";

function localCA(base) {
  const root = join(base,"ca");
  mkdirSync(root);
  mkdirSync(join(root,"newcerts"));
  writeFileSync(join(root,"index.txt"),"");
  writeFileSync(join(root,"serial"),"0100\n");
  const openssl = args => execFileSync("openssl",args,{cwd:root,stdio:"pipe"});
  openssl(["req","-x509","-newkey","rsa:2048","-nodes","-days","3650","-subj","/CN=Isolated Renewal Test CA",
    "-addext","basicConstraints=critical,CA:TRUE","-addext","keyUsage=critical,keyCertSign,cRLSign",
    "-addext","subjectKeyIdentifier=hash","-addext","authorityKeyIdentifier=keyid:always",
    "-keyout","ca.key","-out","ca.pem"]);
  openssl(["genpkey","-algorithm","EC","-pkeyopt","ec_paramgen_curve:prime256v1","-out","tls.key"]);
  writeFileSync(join(root,"ca.cnf"),`[ca]
default_ca = issue
[issue]
certificate = ca.pem
private_key = ca.key
database = index.txt
serial = serial
new_certs_dir = newcerts
default_md = sha256
default_days = 75
policy = server_policy
unique_subject = no
[server_policy]
commonName = supplied
`);
  const caFile=join(root,"ca.pem"), ca=readFileSync(caFile), key=readFileSync(join(root,"tls.key"));
  const leaf = (domain,days) => {
    openssl(["req","-new","-subj","/CN="+domain,"-key","tls.key","-out","leaf.csr"]);
    writeFileSync(join(root,"leaf.cnf"),`[leaf]
basicConstraints = CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:${domain}
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
`);
    openssl(["ca","-batch","-notext","-config","ca.cnf","-extfile","leaf.cnf","-extensions","leaf","-in","leaf.csr",
      "-startdate",utc(Date.now()-30*day),"-enddate",utc(Date.now()+days*day),"-out","leaf.pem"]);
    const crt=readFileSync(join(root,"leaf.pem"));
    const cert=new X509Certificate(crt);
    return {cert:crt, fingerprint:cert.fingerprint256.replaceAll(":","").toLowerCase()};
  };
  const trusted = certificate => {
    const file=join(root,"observed-"+randomUUID()+".pem");
    try {
      writeFileSync(file,certificate.toString());
      openssl(["verify","-CAfile",caFile,"-purpose","sslserver",file]);
      return true;
    } catch {
      return false;
    } finally {
      rmSync(file,{force:true});
    }
  };
  return {ca,key,leaf,trusted};
}

async function tlsEvidence(domain, port, ca, trusted) {
  return new Promise((resolve,reject) => {
    // 读取握手实际发送的证书，再用本地 CA、证书用途和域名分别验证。
    const socket=connect({host:"127.0.0.1",port,servername:domain,ca,rejectUnauthorized:false},()=>{
      const peer=socket.getPeerCertificate(true);
      const leaf=new X509Certificate(peer.raw);
      const matches=checkServerIdentity(domain,peer)===undefined;
      const result={ip:"127.0.0.1",port,expiresAt:Date.parse(leaf.validTo),
        observed:leaf.fingerprint256.replaceAll(":","").toLowerCase(),verified:matches && trusted(leaf),
        safeRetry:matches};
      socket.end();
      resolve(result);
    });
    socket.once("error",reject);
    socket.setTimeout(3000,()=>socket.destroy(Error("fixture TLS timeout")));
  });
}

export async function startFixture({port:chosenPort, prime=true, beforeOperation=()=>{}}={}) {
  const base=mkdtempSync(join(tmpdir(),"yunxun-cert-workflow-"));
  const prior=process.env[tokenEnv];
  process.env[tokenEnv]=token;
  const {ca,key,leaf,trusted}=localCA(base);
  const sites=new Map(), requests=[];
  for (const spec of specifications) {
    const {cert}=leaf(spec.name,spec.days);
    const servers=Array.from({length:spec.ports},()=>serveTLS({key,cert},(_req,res)=>res.end("isolated fixture")));
    const bindings=await Promise.all(servers.map(async (server,index)=>({
      id:index ? "负载均衡上游" : "公网入口", port:await listen(server), server,
    })));
    sites.set(spec.id,{...spec,bindings});
  }
  const adapter=createServer(async (req,res)=>{
    try {
      const input=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      assert.equal(req.headers.authorization,"Bearer "+token);
      const site=sites.get(input.resource);
      assert.ok(site);
      assert.equal(input.project,site.project ?? project.id);
      assert.equal(input.renewDays,site.renewDays ?? 5);
      requests.push({id:site.id,operation:input.operation,renewDays:input.renewDays,target:input.target});
      await beforeOperation(input);
      const reply=parts=>res.end(JSON.stringify({project:input.project,resource:input.resource,observedAt:Date.now(),...parts}));
      if (input.operation==="inspect") {
        const bindings=await Promise.all(site.bindings.map(async (b,index)=>({id:b.id,...await tlsEvidence(site.name,b.port,ca,trusted),
          ...(index && site.stopBeforeSecondPort ? {safeRetry:false} : {}),
        })));
        return reply({complete:true,expiresAt:Math.min(...bindings.map(b=>b.expiresAt)),bindings,taskControl:1,
          expected:site.candidate?.fingerprint,issueSafe:!site.candidate && !site.failure,failureCode:site.failure,
          renewDays:input.renewDays});
      }
      assert.match(input.attemptId,/^[0-9a-f-]{36}$/);
      if (input.operation==="execution-status") {
        assert.equal(site.lostIssueReceipt?.attemptId,input.attemptId);
        return reply(site.lostIssueReceipt);
      }
      const success={accepted:true,outcome:"completed",attemptId:input.attemptId,
        receiptId:"fixture-"+input.attemptId,completedAt:Date.now()};
      if (input.operation==="issue") {
        assert.ok(!site.candidate && !site.failure);
        if (site.issueFailure) return reply({accepted:false,outcome:"failed",attemptId:input.attemptId,
          receiptId:"fixture-"+input.attemptId,completedAt:Date.now(),failureCode:site.issueFailure});
        site.candidate=leaf(site.name,75);
        if (site.loseIssueReceipt) {
          site.lostIssueReceipt=success;
          return reply({accepted:false,attemptId:input.attemptId});
        }
      } else {
        assert.equal(input.operation,"deploy");
        const b=site.bindings.find(binding=>binding.id===input.target);
        assert.ok(b && site.candidate && input.reference===site.candidate.fingerprint);
        b.server.setSecureContext({key,cert:site.candidate.cert});
      }
      return reply(success);
    } catch (error) {
      res.writeHead(500).end(JSON.stringify({error:String(error)}));
    }
  });
  const adapterPort=await listen(adapter);
  const originPort=chosenPort ?? await (async()=>{
    const listener=createServer();
    const free=await listen(listener);
    await close(listener);
    return free;
  })();
  const config={operator:project.owner, administrators:[project.owner],projects:[project,another,windows], contacts:{},routes:[],keyMinutes:10,urgentMinutes:5,jobs:
    [...sites.values()].map(site=>({id:site.id,kind:"certificate",managedBy:"member",domain:site.name,name:site.title ?? site.name,
      project:site.project ?? project.id,minutes:20,renewDays:site.renewDays,tokenEnv,endpoint:"http://127.0.0.1:"+adapterPort+"/v1/operations"}))};
  const app=buildTeamServer({base,port:originPort,address:"127.0.0.1",hostname:"localhost",tlsDir:"",localTest:true,config});
  const copyHost={id:"site-copy-host",code:"site-copy-host",name:"旧站点服务器",group:"SSH 主机",module:"resources",
    project:project.id,owner:project.owner,status:"运行中",tone:"good",time:Date.now(),fields:[["公网 IP","192.0.2.40"]]};
  const windowsHost={...copyHost,id:"windows-fixture-host", code:"windows-fixture-host",name:"Windows 网关样例",
    project:windows.id,fields:[["公网 IP","192.0.2.45"]]};
  const copy=(id,code,p=project)=>({id,code,name:code,group:"证书续期",module:"domains",project:p.id,owner:p.owner,
    status:"已过期",tone:"bad",time:Date.now(),fields:[["采集来源","主机配置证书"],["来源主机",copyHost.id]],
    sshInventoryHost:copyHost.id});
  app.store.change("live",workspace=>{
    workspace.resources.push(copyHost,windowsHost,copy("old-manual-copy","manual.renewal.test"),copy("unbound-copy","unbound.renewal.test"),
      copy("other-project-copy","manual.renewal.test",another));
    const at=Date.now();
    const firstExpiry=Math.floor((at+11*day)/1000)*1000;
    recordTeamInventory(workspace,windowsHost,{sites:{state:"ok",data:[
      {domain:"caixiao.renewal.test",source:"Nginx / Docker Windows 网关",ports:[80,443],certs:[{expires:firstExpiry,fingerprint:"a".repeat(64)}]},
      {domain:"maf.renewal.test",source:"Nginx / Docker Windows 网关",ports:[443],certs:[{expires:at+13*day,fingerprint:"b".repeat(64)}]},
    ]}},at);
    const windowsCertificate=workspace.resources.find(row=>row.code==="caixiao.renewal.test" && row.group==="证书续期");
    for (const [label,expiry] of [["iso-utc",new Date(firstExpiry).toISOString()],
      ["iso-offset",new Date(firstExpiry+8*3_600_000).toISOString().replace("Z","+08:00")],
      ["invalid-date","2026-02-31T08:51:03Z"]]) {
      const domain=`${label}.renewal.test`;
      const fields=windowsCertificate.fields.map(([name,value])=>[name,name==="到期时间（北京时间）" ? expiry : value]);
      workspace.resources.push({...windowsCertificate,id:label,code:domain,name:domain,fields});
    }
    for (let index = 0; index < 14; index++)
      workspace.resources.push(copy("batch-copy-"+index,index % 2 ? "batch-next.renewal.test" : "batch.renewal.test"));
    workspace.certificateAutoRenew=Object.fromEntries(specifications.map(site=>[
      inventoryKey(site.project ?? project.id,site.name),site.automatic,
    ]));
  });
  for (const login of [owner,"certificate-other","certificate-reader"]) await app.members.provision({login,password},"local");
  await listen(app.server,originPort);
  if (prime) await app.renewCertificates();
  return {
    app, config, requests, origin:"http://127.0.0.1:"+originPort,
    registration:id=>jobKey(config.jobs.find(job=>job.id===id)),
    restoreDomainValidation:id=>{delete sites.get(id).failure;},
    bindings:async id=>Promise.all(sites.get(id).bindings.map(async b=>({id:b.id,...await tlsEvidence(sites.get(id).name,b.port,ca,trusted)}))),
    async stop() {
      await app.renewCertificates();
      await close(app.server);
      await close(adapter);
      await Promise.all([...sites.values()].flatMap(site=>site.bindings.map(entry=>close(entry.server))));
      app.members.db.close();
      app.store.close();
      if (prior!==undefined) process.env[tokenEnv]=prior;
      else delete process.env[tokenEnv];
      rmSync(base,{recursive:true,force:true});
    },
  };
}
