import { randomUUID } from "node:crypto";
import { Problem } from "./rules.ts";

const directBytes=14*1024,partBytes=9*1024,maxBytes=512*1024;
const maxParts=Math.ceil(maxBytes/partBytes);
type Body=Record<string,unknown>;

// 公网网关限制单次请求为 16 KiB。小报告直接发送，大报告在同一次同步中逐片确认。
export function inspectionFrames(body:Body):Body[] {
  const bytes=Buffer.from(JSON.stringify(body));
  if(bytes.length<=directBytes)return [body];
  if(bytes.length>maxBytes)throw new Problem("值守机巡检报告超过单批上限。",413);
  const transfer=randomUUID(),parts=Math.ceil(bytes.length/partBytes);
  return Array.from({length:parts},(_,index)=>({transfer,index,parts,
    data:bytes.subarray(index*partBytes,(index+1)*partBytes).toString("base64")}));
}
export function stationTransfers(){
  // 每个接收端仅配对一台值守机。一次只保留一份待合并报告，服务重启后发送端会重传。
  let transfer="",until=0,expected=0;
  let chunks:Buffer[]=[];
  return (frame:Body):Body|undefined=>{
    if(!Object.hasOwn(frame,"transfer"))return frame;
    const {index,parts,data}=frame;
    if(typeof frame.transfer!=="string" || !/^[\da-f-]{36}$/.test(frame.transfer) ||
       typeof index!=="number" || typeof parts!=="number" || !Number.isInteger(index) || !Number.isInteger(parts) ||
       parts<2 || parts>maxParts || index<0 || index>=parts || typeof data!=="string" ||
       !data.length || data.length>partBytes*4/3 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data))throw new Problem("值守机分片格式无效。");
    if(index===0){transfer=frame.transfer;until=Date.now()+90000;expected=parts;chunks=[];}
    if(transfer!==frame.transfer || expected!==parts || chunks.length!==index || Date.now()>until)throw new Problem("同步批次已失效，请重传。",409);
    const chunk=Buffer.from(data,"base64");
    if(chunk.length>partBytes || index<parts-1 && chunk.length!==partBytes)throw new Problem("值守机分片长度无效。");
    chunks.push(chunk);
    if(chunks.length!==parts)return;
    const report=Buffer.concat(chunks);chunks=[];transfer="";
    if(report.length>maxBytes)throw new Problem("值守机报告过大。",413);
    let body:unknown;try{body=JSON.parse(report.toString("utf8"));}catch{throw new Problem("值守机报告无效。");}
    if(!body || typeof body!=="object" || Array.isArray(body))throw new Problem("值守机报告无效。");
    return body as Body;
  };
}
