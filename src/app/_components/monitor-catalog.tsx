"use client";

import { useState } from "react";
import { RiRefreshLine } from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import { monitorCategories, type InventoryItem, type InventoryRuleSeed } from "@/domain/monitor-inventory";
import { dateTime } from "./catalog";
import { EmptyState, RecordTable, SelectControl, Status } from "./pieces";

const tones = {
  告警监控: "good", 可设规则: "info", 有读数: "muted", 待接入: "warn", 待核验: "warn",
  采集中断: "warn", 已停用: "muted", 已移除: "muted", 不适用: "muted",
} as const;

type CatalogProps = {
  items: InventoryItem[];
  projectName?: string;
  names: Record<string, string>;
  category: string;
  setCategory: (category: string) => void;
  onOpen: (item: InventoryItem) => void;
  onCreate: (seed: InventoryRuleSeed) => void;
  refresh: () => Promise<boolean>;
};

function actionLabel(item: InventoryItem) {
  if (item.create) return "设告警";
  if (item.status === "待接入" || item.status === "待核验" || item.status === "不适用") return "查看原因";
  if (item.link?.view === "alerts" && item.link.id) return "查看规则";
  return "查看详情";
}

export function MonitorCatalog({ items, projectName, names, category, setCategory, onOpen, onCreate, refresh }: CatalogProps) {
  const [checkedAt, setCheckedAt] = useState<number>();
  const [checking, setChecking] = useState(false);
  const rows = items.filter((item) => !category || item.category === category);
  const open = (item: InventoryItem) => {
    if (item.create) onCreate(item.create);
    else if (item.link) onOpen(item);
  };
  return (
    <div className="monitor-catalog">
      <div className="monitor-catalog-head">
        <div className="panel-heading">
          <b>{projectName ?? "全部项目"}</b>
          <Button className="section-refresh" variant="secondary" size="small" leadingIcon={RiRefreshLine} disabled={checking}
            onClick={async () => {
              setChecking(true);
              try { if (await refresh()) setCheckedAt(Date.now()); }
              finally { setChecking(false); }
            }}>{checking ? "正在预检" : "刷新并预检"}</Button>
        </div>
        <SelectControl label="监控来源" options={[{ value: "", label: "全部来源" }, ...monitorCategories.map((item) =>
          ({ value: item, label: item }))]} value={category} onChange={setCategory} />
      </div>
      {checkedAt !== undefined && <p className="monitor-catalog-check muted" role="status">已核对当前读数 · {dateTime(checkedAt, true)}</p>}
      {rows.length ? (
        <RecordTable label="监控项明细" className="monitor-catalog-table"
          headings={["指标 / 来源", "最近读数", "规则状态", "操作"]}
          open={(id) => { const item = rows.find((row) => row.id === id); if (item) open(item); }}
          rows={rows.map((item) => {
            const system = names[item.project];
            const target = system && system !== item.target && !item.target.startsWith(system + " · ")
              ? system + " · " + item.target : item.target;
            const source = target.includes("ECS 主机") ? item.source.replace(/^ECS 主机 · /, "") : item.source;
            const action = actionLabel(item);
            return {
              id: item.id, label: item.name,
              cells: [
                <div className="row-identity" data-rule-candidate={item.create ? "" : undefined}>
                  <span className="record-name">{item.name}</span>
                  <small className="record-sub">{target}</small>
                  <small className="record-sub">{source}</small>
                </div>,
                <div className="row-identity">
                  <span>{item.reading ?? "等待有效观测"}</span>
                  {item.readingDetail && <small className="record-sub">{item.readingDetail}</small>}
                  {item.at && <small className="record-sub">{dateTime(item.at, true)}</small>}
                </div>,
                <div className="row-identity">
                  <Status tone={tones[item.status]}>
                    {item.status === "告警监控" && item.link?.view === "alerts" ? "已设规则" : item.status}
                  </Status>
                  {item.condition && <small className="record-sub">{item.condition}</small>}
                </div>,
                (item.create || item.link) && <Button variant={item.create ? "primary" : "ghost"} size="xs"
                  aria-label={action + " " + item.name + " " + target} onClick={() => open(item)}>{action}</Button>,
              ],
            };
          })} />
      ) : <EmptyState title="暂无匹配的监控项" detail="可切换监控来源或项目。" />}
    </div>
  );
}
