"use client";

import { createContext, useContext } from "react";
import { RiRefreshLine } from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";

export const ListRefreshContext = createContext<{busy:boolean; refresh:()=>Promise<void>} | null>(null);

export function ListRefresh({label,text="刷新"}: {label?:string;text?:string}) {
  const action = useContext(ListRefreshContext);
  if (!action) return null;
  return <Button size="small" variant="ghost" leadingIcon={RiRefreshLine} disabled={action.busy}
    className="section-refresh" aria-label={label ? "刷新"+label : undefined}
    onClick={()=>void action.refresh()}>{action.busy ? "刷新中" : text}</Button>;
}
