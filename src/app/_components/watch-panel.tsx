"use client";
import { useState } from "react";
import { Button } from "@/components/base/buttons/button";
import { Input } from "@/components/base/input/input";
import type { Station } from "@/domain/model";
import { dateTime, type Send } from "./catalog";
import { Status } from "./pieces";

export function WatchPanel({ station, send, busy, openGuide }: {
  station: Station; send: Send; busy: boolean; openGuide: () => void;
}) {
  const report = station.watch;
  const limit = station.watchLimitMs ?? 300000;
  const [edit, setEdit] = useState<{ original: number; value: string } | null>(null);
  const minutes = Number(edit?.value);
  const valid = !!edit && /^\d+$/.test(edit.value) && minutes >= 1 && minutes <= 60;
  const stale = report?.status === "失联";
  const label = (status?: string) => status === "正常" ? "good" : status === "异常" || status === "失联" ? "bad" : "warn";
  return (
    <section className="panel padded watch-panel" aria-label="独立值守">
      <div className="watch-title">
        <div className="panel-heading"><h2>独立值守</h2><Status tone={label(report?.status)}>{report?.status || "等待检查"}</Status></div>
        <span className="muted">{report ? "最近检查 " + dateTime(report.at, true) : "等待值守进程首次上报"}</span>
      </div>
      {stale && <p role="status">{report.reason}。以下为上次观测。</p>}
      {report?.checks?.length ? (
        <ul className="watch-checks">
          {report.checks.map((item) => (
            <li key={item.name}>
              <div><strong>{item.name}</strong><Status tone={stale ? "muted" : label(item.status)}>{item.status}</Status></div>
              <span>{item.reason}</span>
              {item.status === "异常" && item.detectedAt > 0 && (
                <small>{dateTime(item.detectedAt, true)} 发现 · {item.fallback}</small>
              )}
              {item.status === "正常" && item.recoveredAt > 0 && <small>{dateTime(item.recoveredAt, true)} 已恢复</small>}
              {item.name === "本人企微" && item.status === "异常" && station.personalWecom?.needsTrustedIp &&
                <Button variant="secondary" size="small" onClick={openGuide}>查看可信 IP 设置</Button>}
            </li>
          ))}
        </ul>
      ) : report && <p>{report.reason}</p>}
      <div className="watch-policy">
        <span>发现时限 <strong>{limit / 60000} 分钟</strong>{report?.limitMs && report.limitMs !== limit ? " · 等待值守进程应用" : ""}</span>
        {station.administratorsView && !edit && <Button variant="ghost" size="small"
          onClick={() => setEdit({ original: limit, value: String(limit / 60000) })}>调整时限</Button>}
      </div>
      {edit && <form className="watch-edit" onSubmit={async (e) => {
        e.preventDefault();
        if (valid && await send("watchLimit", { minutes, expectedMs: edit.original })) setEdit(null);
      }}>
        <Input label="发现时限（1 至 60 分钟）" inputMode="numeric" value={edit.value} maxLength={2}
          onChange={(value) => setEdit({ ...edit, value })} />
        <Button type="submit" size="small" disabled={busy || !valid || minutes * 60000 === edit.original}>保存时限</Button>
        <Button type="button" variant="ghost" size="small" disabled={busy} onClick={() => setEdit(null)}>取消</Button>
      </form>}
      {report && <p className="watch-fallback">{report.fallbackConfigured
        ? "外部兜底入口已配置，受理结果见对应故障记录。"
        : "兜底记录保存在本机。整机离线时需由另一台设备监测和通知。"}</p>}
      {!!report?.episodes?.length && <details className="watch-history">
        <summary>值守故障记录（{report.episodes.length}）</summary>
        <ul>{report.episodes.slice().reverse().map((e) => (
          <li key={e.name + e.detectedAt}>
            <strong>{e.name} · {e.reason}</strong>
            <span>{dateTime(e.detectedAt, true)} 发现 · {e.fallback}</span>
            <small>{e.recoveredAt ? dateTime(e.recoveredAt, true) + " 恢复" : "等待恢复复核"}</small>
          </li>
        ))}</ul>
      </details>}
    </section>
  );
}
