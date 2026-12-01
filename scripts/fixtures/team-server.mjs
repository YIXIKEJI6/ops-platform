import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTeamServer } from "../../server/team-server.ts";
import { fixturePassword,fixtureTransport } from "./team-password.mjs";
const stationProject={id:"ops",name:"值守项目",owner:"值守人",backup:""};
export async function isolated(t,cloudRequest,config={}) {
  const base=mkdtempSync(join(tmpdir(),"yunxun-remove-"));
  const portCheck=createServer();
  await new Promise(r=>portCheck.listen(0,"127.0.0.1",r));
  const {port}=portCheck.address();await new Promise(r=>portCheck.close(r));
  const transport=fixtureTransport(),origin="http://127.0.0.1:"+port;
  const app=buildTeamServer({base,port,address:"127.0.0.1",hostname:"localhost",tlsDir:"",localTest:true,passwordTransport:transport,cloudRequest,
    config:{operator:"值守人",projects:[stationProject],contacts:{值守人:{}},routes:[],keyMinutes:10,urgentMinutes:5,...config}});
  await new Promise(r=>app.server.listen(port,"127.0.0.1",r));
  t.after(async()=>{await new Promise(r=>app.server.close(r));app.members.db.close();app.store.close();rmSync(base,{force:true,recursive:true});});
  const cookies={};
  for (const login of ["owner","peer","admin"]) {
    await app.members.provision({login,password:"isolated-workbench-only"},"fixture",login==="admin");
    cookies[login]="yunxun_test="+app.members.startSession(login);
  }
  async function request(path,body,login="owner",status=200) {
    const res=await fetch(origin+path,{method:body ? "POST":"GET",headers:{Origin:origin,"X-Workbench":"team","Content-Type":"application/json",Cookie:cookies[login] ?? "",Connection:"close"},body:body && JSON.stringify(body)});
    const result=await res.json();assert.equal(res.status,status,path+" "+JSON.stringify(result.message));return result;
  }
  async function host(project,name) {
    const input={project,name,address:"10.23.45.67",port:22,user:"monitor",diskLimit:10};
    const {ticket}=await request("/api/team/host/identity",input);
    return (await request("/api/team/host",{...input,password:fixturePassword,ticket})).id;
  }
  return {app,base,origin,transport,request,host};
}
