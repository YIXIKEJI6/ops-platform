import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { InspectionOverride } from "../src/domain/inspections.ts";
import type { PeriodicTask } from "./operation-schedule.ts";

export const nativeId=(kind:string,project:string,target:string,rule="")=>"SOURCE-"+createHash("sha256").update(JSON.stringify([kind,project,target,rule])).digest("hex").slice(0,24);
export const policyFile=(base:string)=>resolve(base,"inspection-policy.json");
export const controlledKey=(key:string,policy?:InspectionOverride)=>policy ? key+"/"+policy.revision : key;
export function controlledTask(task:PeriodicTask,policy?:InspectionOverride):PeriodicTask {
  return policy ? {...task,key:controlledKey(task.key,policy),period:policy.seconds*1000,legacyAnchor:()=>policy.since} : task;
}
const cache=new Map<string,{mtime:number;rules:Record<string,InspectionOverride>}>();
export function readInspectionPolicy(base:string):Record<string,InspectionOverride> {
  const path=policyFile(base);
  try {
    const mtime=statSync(path).mtimeMs, old=cache.get(path);
    if(old?.mtime===mtime)return old.rules;
    const rules=JSON.parse(readFileSync(path,"utf8"));
    cache.set(path,{mtime,rules});return rules;
  } catch {return cache.get(path)?.rules ?? {};}
}
