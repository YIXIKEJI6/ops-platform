import {readFileSync} from "node:fs";
import {request} from "node:https";
import {join} from "node:path";

const base=process.env.OPS_STATE_DIR ?? "/data";
const {hostname,port,tlsDir}=JSON.parse(readFileSync(join(base,"team-lan.json"),"utf8"));
const headers={Host:port===443 ? hostname : hostname+":"+port};
const check=request({
  hostname:"127.0.0.1",servername:hostname,port,path:"/health",headers,
  ca:readFileSync(join(tlsDir,"ca.crt")),timeout:3000,
},res=>{
  let body="";
  res.setEncoding("utf8");
  res.on("data",part=>{body+=part;});
  res.on("end",()=>{
    if (res.statusCode!==200 || JSON.parse(body).service!=="云巡成员工作台") process.exitCode=1;
  });
});
check.on("timeout",()=>check.destroy());
check.on("error",()=>{process.exitCode=1;});
check.end();
