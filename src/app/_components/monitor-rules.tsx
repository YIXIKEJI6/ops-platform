"use client";
import { ListRefresh } from "./list-refresh";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { RiAddLine, RiCloseLine, RiRefreshLine } from "@remixicon/react";
import { Button, ButtonLink } from "@/components/base/buttons/button";
import { IconButton } from "@/components/base/buttons/icon-button";
import { Counter } from "@/components/base/badges/counter";
import { Input } from "@/components/base/input/input";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/base/modal/modal";
import { DetailSheet } from "@/components/lii/detail-sheet/detail-sheet";
import type { Snapshot } from "@/domain/model";
import { memberSshHostPath } from "@/domain/wecom-scan";
import { monitorInventory, type InventoryRuleSeed } from "@/domain/monitor-inventory";
import {
  accountMetric, batchMonitorMetrics, chartMonitorMetrics, comparisons, displayReading, hostKey,
  monitorBatchRevision, monitorLevelMode, monitorMetrics, ruleCondition,
  type MonitorBatchPreview, type MonitorMetric, type MonitorRulePreview, type MonitorRuleView, type MonitorTarget, type MonitoringView,
} from "@/domain/monitoring";
import { dateTime, type Navigate, type Send } from "./catalog";
import { setupGroup } from "./connection-guide";
import { trendSectionId } from "./host-trends";
import { MonitorCatalog } from "./monitor-catalog";
import { EmptyState, RecordTable, Segments, SelectControl, Status } from "./pieces";

type Option = { value: string; label: string };
const choices = (values: string[]): Option[] => values.map((value) => ({ value, label: value }));
const sourceLabels = { all: "全部类型", host: "主机指标", billing: "阿里云费用与续费", custom: "自定义指标" };
type TypeFilter = keyof typeof sourceLabels;
const targetValue = (p: MonitorTarget) => hostKey(p.project, p.id);
const allSystems = "systems";
const scopeLabel = (project: string, target: string) =>
  !project || target === project || target.startsWith(project + " · ") ? target : project + " · " + target;
const gradeModeLabels = { default: "按指标默认", manual: "手动指定" };
const preflightLabels = {
  ready: "预检通过", pending: "待接入", interrupted: "采集中断", notApplicable: "不适用",
};
const preflightTones = { ready: "good", pending: "warn", interrupted: "warn", notApplicable: "muted" } as const;
const emptyNumbers = {
  threshold: "", urgent: "", duration: "5", recoverAt: "", recoverDuration: "5",
};
const initialValues = {
  ...emptyNumbers, name: "", comparison: "gte", level: "关键", levelMode: "default", unit: "", metricKey: "",
  period: "60", owner: "", backup: "", renewalDays: "7, 3, 1", enabled: true, notifyRecovery: true,
};

function metricDefaults(metric: MonitorMetric, target: MonitorTarget) {
  return {
    ...initialValues, owner: target.recipients[0] ?? "",
    name: metric === "custom" ? "" : monitorMetrics[metric],
    unit: metric === "memoryCapacity" ? "GB" : metric === "custom" ? "" : "%",
    duration: metric === "disk" ? "10" : "5", recoverDuration: metric === "disk" ? "10" : "5",
    comparison: metric === "memoryCapacity" ? "lte" : metric === "memory" ? "lt" : "gte",
    threshold: metric === "custom" || metric === "memoryCapacity" ? "" :
      metric === "memory" ? "20" : metric === "cpu" ? "85" : "80",
  };
}

function SelectField({ label, options, value, set }: {
  label: string; options: Option[]; value: string; set: (v: string) => void;
}) {
  return (
    <div className="form-field">
      <span>{label}</span>
      <SelectControl label={label} options={options} value={value} onChange={set} />
    </div>
  );
}

function PreflightDetails({ result }: { result: MonitorRulePreview }) {
  const { preflight, trigger } = result;
  return (
    <div className="preflight-result" aria-live="polite">
      <div className="tools">
        <Status tone={preflightTones[preflight.state]}>{preflightLabels[preflight.state]}</Status>
        <small className="muted">{preflight.source}</small>
      </div>
      <ul className="preflight-checks">
        {preflight.checks.map((check) => (
          <li key={check.label}>
            <div><b>{check.label}</b><p>{check.detail}</p></div>
            <Status tone={check.state === "通过" ? "good" : check.state === "不适用" ? "muted" : "warn"}>{check.state}</Status>
          </li>
        ))}
      </ul>
      {preflight.latest ? <p>读数 {displayReading(preflight.latest.value, preflight.latest.unit)} · {dateTime(preflight.latest.at, true)}</p> :
        preflight.lastValidAt && <p>最后有效采样 {dateTime(preflight.lastValidAt, true)}</p>}
      {trigger && <p>{trigger}</p>}
    </div>
  );
}

function RuleEditor({ edit, seed, targets, data, names, busy, send, close, onSaved }: {
  edit?: MonitorRuleView;
  seed?: InventoryRuleSeed;
  targets: MonitorTarget[];
  data: MonitoringView;
  names: Record<string, string>;
  busy: boolean;
  send: Send;
  close: () => void;
  onSaved?: () => void;
}) {
  const levelTitle = useId();
  const [targetKey, setTargetKey] = useState(edit ? hostKey(edit.project, edit.target) : targetValue(targets[0]));
  const target = targets.find((item) => targetValue(item) === targetKey) ?? targets[0];
  const bulk = !edit && targetKey === allSystems;
  const systems = [...new Set(data.targets.map((item) => item.project))];
  const [selectedSystems, setSelectedSystems] = useState([target.project]);
  const selected = systems.filter((id) => selectedSystems.includes(id));
  const nativeMetrics = bulk ? batchMonitorMetrics.filter((item) =>
    data.targets.some((option) => option.metrics.includes(item))) :
    target.metrics.filter((m) => m === "custom" || !accountMetric(m) && m !== "renewal");
  const [metric, setMetric] = useState<MonitorMetric>(edit?.metric ?? seed?.metric ?? nativeMetrics[0]);
  const [values, setValues] = useState(() => edit ? {
    name: edit.name, owner: edit.owner, backup: edit.backup, enabled: edit.enabled,
    level: edit.level as string, levelMode: monitorLevelMode(edit) as string, comparison: edit.comparison as string, unit: edit.unit,
    threshold: String(edit.threshold), urgent: edit.urgent === undefined ? "" : String(edit.urgent),
    duration: String(edit.duration / 60), recoverAt: edit.recoverAt === undefined ? "" : String(edit.recoverAt),
    recoverDuration: String(edit.recoverDuration / 60), notifyRecovery: edit.notifyRecovery,
    metricKey: edit.metricKey ?? "", period: String(edit.period ?? 60), renewalDays: edit.renewalDays?.join(", ") ?? "7, 3, 1",
  } : seed ? metricDefaults(seed.metric, target) : { ...initialValues, owner: target.recipients[0] ?? "" });
  const [error, setError] = useState("");
  const [preflight, setPreflight] = useState<MonitorRulePreview>();
  const [batch, setBatch] = useState<MonitorBatchPreview>();
  const [edited, setEdited] = useState(false);
  const invalidate = () => {
    setPreflight(undefined);
    setBatch(undefined);
    setEdited(true);
  };
  const change = <K extends keyof typeof values>(key: K, value: (typeof values)[K]) => {
    invalidate();
    setValues((before) => ({ ...before, [key]: value }));
  };
  const changeMetric = (next: MonitorMetric, nextTarget = target) => {
    invalidate();
    setMetric(next);
    setValues(metricDefaults(next, nextTarget));
  };
  const field = (key: "threshold" | "urgent" | "duration" | "recoverAt" | "recoverDuration" |
    "metricKey" | "unit" | "period" | "renewalDays", label: string, placeholder?: string) => (
    <Input label={label} placeholder={placeholder} value={values[key]} onChange={(v) => change(key, v)} />
  );
  const people = [{ value: "", label: "待指定" }, ...choices(target.recipients)];
  const timed = !accountMetric(metric) && metric !== "renewal";
  const levelMode = values.levelMode === "manual" ? "manual" : "default";
  const effectivePreflight = preflight ?? (!edited && edit ? { preflight: edit.preflight } : undefined);
  const checkedValue = (value: string) => value.trim() === "" ? NaN : Number(value);
  const optionalNumber = (value: string) => value.trim() ? Number(value) : undefined;
  const submit = async (preview: boolean) => {
    setError("");
    const threshold = metric === "arrears" || metric === "renewal" ? 0 : checkedValue(values.threshold);
    const duration = timed ? checkedValue(values.duration) * 60 : 0;
    const recoverDuration = timed ? checkedValue(values.recoverDuration) * 60 : 0;
    if (bulk && !selected.length) {
      setError("请选择至少一个适用系统。");
      return;
    }
    if (!values.name.trim() || !bulk && values.enabled && !values.owner ||
        ![threshold, duration, recoverDuration].every(Number.isFinite) ||
        metric === "custom" && (!values.metricKey.trim() || !values.unit.trim() || !Number.isFinite(checkedValue(values.period)))) {
      setError("请填写规则名称、指标与触发条件，并为启用的规则指定责任人。");
      return;
    }
    const payload = {
      id: edit?.id, expected: edit?.version,
      project: target.project, target: target.id, metric, name: values.name,
      owner: values.owner, backup: values.backup, enabled: values.enabled,
      unit: values.unit, comparison: values.comparison, level: values.level, levelMode,
      threshold, urgent: levelMode === "default" ? optionalNumber(values.urgent) : undefined, duration,
      recoverAt: optionalNumber(values.recoverAt), recoverDuration, notifyRecovery: values.notifyRecovery,
      metricKey: values.metricKey, period: checkedValue(values.period),
      renewalDays: values.renewalDays.split(/[,，、\s]+/).filter(Boolean).map(Number),
    };
    if (bulk) {
      if (preview) {
        await send("monitorBatchPreview", { ...payload, projects: selected }, (result) => {
          if ("batch" in result) setBatch(result);
        });
      } else if (batch && await send("monitorBatch", {
        ...payload, projects: selected, expectedBatch: monitorBatchRevision(batch.batch),
      })) close();
      return;
    }
    if (await send(preview ? "monitorPreview" : "monitorRule", payload, preview ? (result) => {
      if ("preflight" in result) setPreflight(result);
    } : undefined) && !preview) (onSaved ?? close)();
  };
  const form = (
      <form className={seed ? "monitor-form monitor-origin-form form-fields" : "monitor-form form-fields"}
        onSubmit={(event) => { event.preventDefault(); void submit(false); }}>
        {seed && <div className="monitor-rule-origin">
          <div>
            <small className="muted">监控指标</small>
            <h3>{seed.metric === "memoryCapacity" ? "可用内存容量" : monitorMetrics[seed.metric]}</h3>
            <small className="muted">{scopeLabel(names[target.project], target.name)} · {seed.source}</small>
          </div>
          <div>
            <small className="muted">最近读数</small>
            <strong>{displayReading(seed.latest.value, seed.latest.unit)}</strong>
            <small className="muted">{dateTime(seed.latest.at, true)}</small>
          </div>
        </div>}
        <div className={seed ? "monitor-fields single" : "monitor-fields"}>
          <Input label="规则名称" placeholder={metric === "custom" ? "例如 API P95 响应时间" : undefined}
            value={values.name} onChange={(value) => change("name", value)} />
          {seed ? null : edit ? (
            <div className="form-field"><span>适用范围</span><b>{scopeLabel(names[target.project], target.name)}</b></div>
          ) : (
            <SelectField label="适用范围" value={targetKey}
              set={(key) => {
                setTargetKey(key);
                if (key === allSystems) {
                  invalidate();
                  return;
                }
                const next = targets.find((item) => targetValue(item) === key)!;
                changeMetric(next.metrics.find((m) => m === "custom")!, next);
              }}
              options={[{ value: allSystems, label: "按系统批量应用" }, ...targets.map((option) => ({
                value: targetValue(option),
                label: scopeLabel(names[option.project], option.name),
              }))]} />
          )}
        </div>
        {bulk && <section className="monitor-metric-fields" aria-label="选择适用系统">
          <div className="tools monitor-system-buttons">
            <Button size="xs" type="button" variant="secondary" aria-pressed={selected.length === systems.length}
              onClick={() => { invalidate(); setSelectedSystems(systems); }}>
              全选系统
            </Button>
            <small className="muted">已选 {selected.length} / {systems.length} 个系统</small>
          </div>
          <div className="tools monitor-system-buttons">
            {systems.map((id) => <Button key={id} size="xs" type="button"
              variant={selected.includes(id) ? "primary" : "secondary"} aria-pressed={selected.includes(id)}
              onClick={() => {
                invalidate();
                setSelectedSystems((before) => before.includes(id) ? before.filter((item) => item !== id) : [...before, id]);
              }}>{names[id] ?? id}</Button>)}
          </div>
        </section>}
        {!seed && (edit ? <p className="muted">数据来源 · {edit.source}</p> :
          <SelectField label="监控指标" value={metric} set={(v) => changeMetric(v as MonitorMetric)}
            options={nativeMetrics.map((value) => ({ value, label: monitorMetrics[value] }))} />)}
        {metric === "custom" && (
          <div className="monitor-metric-fields">
            <div className="monitor-fields">
              {field("metricKey", "指标上报标识", "api.p95")}
              {field("unit", "指标单位", "ms")}
              {field("period", "采样周期（秒）")}
              <div className="form-field"><span>数据来源</span><b>已登记采集器</b></div>
            </div>
            {!effectivePreflight && <p className="muted">{data.collectorReady ?
              "保存后可按已登记的标识和单位接收上报。" : "自定义指标上报入口待配置。"}</p>}
          </div>
        )}
        {metric === "renewal" ? field("renewalDays", "到期前提醒天数", "7, 3, 1") :
          metric === "arrears" ? <p className="muted">阿里云可用额度低于零时触发。</p> :
            metric === "billingGap" ? field("threshold", "连续读取失败次数") :
            (
              <div className={timed ? "monitor-fields three" : "monitor-fields"}>
                <SelectField label="比较条件" value={values.comparison} set={(v) => change("comparison", v)}
                  options={Object.entries(comparisons).map(([value, label]) => ({ value, label }))} />
                {field("threshold", "阈值" + (values.unit && metric !== "inbound" ? "（" + values.unit + "）" : ""),
                  metric === "memoryCapacity" ? "例如 0.5" : undefined)}
                {timed && field("duration", "持续（分钟）")}
                {metric === "inbound" &&
                  <SelectField label="带宽单位" value={values.unit || "%"} set={(v) => change("unit", v)}
                    options={choices(["%", "Mbps"])} />}
              </div>
            )}
        <section className="monitor-metric-fields" aria-labelledby={levelTitle}>
          <h3 id={levelTitle}>告警等级</h3>
          <Segments label="告警等级分配" items={Object.values(gradeModeLabels)} value={gradeModeLabels[levelMode]}
            onChange={(value) => change("levelMode", value === gradeModeLabels.manual ? "manual" : "default")} />
          {levelMode === "manual" ?
            <SelectField label="手动等级" value={values.level} set={(v) => change("level", v)} options={choices(["关键", "紧急"])} /> :
            <p className="muted">{metric === "arrears" ? "欠费触发时为紧急。" : metric === "renewal" ?
              "进入最后一个提醒窗口或到期时升为紧急。" : timed ?
                "达到触发条件时为关键，达到适用的紧急阈值时升级。" : "达到触发条件时为关键。"}</p>}
        </section>
        <div className="monitor-fields">
          {bulk ? <div className="form-field"><span>企微接收人</span><b>沿用各系统的规则责任人</b></div> :
            <SelectField label="企微通知给" value={values.owner} set={(v) => change("owner", v)} options={people} />}
          {!bulk && target.recipients.length > 1 &&
            <SelectField label="超时通知后备" value={values.backup} set={(v) => change("backup", v)}
              options={[{ value: "", label: "不设置后备" }, ...choices(target.recipients.filter((v) => v !== values.owner))]} />}
          <SelectField label="规则状态" value={values.enabled ? "on" : "off"} set={(v) => change("enabled", v === "on")}
            options={[{ value: "on", label: "预检通过后启用" }, { value: "off", label: "停用" }]} />
        </div>
        <details className="monitor-advanced">
          <summary>恢复条件与升级提醒</summary>
          <div className="monitor-fields">
            {timed && field("recoverAt", "恢复阈值", "默认脱离触发条件")}
            {timed && field("recoverDuration", "恢复持续（分钟）")}
            {timed && levelMode === "default" && field("urgent", "紧急阈值（可选）", "留空使用指标默认值")}
            <SelectField label="恢复时通知" value={values.notifyRecovery ? "通知" : "静默"} set={(v) => change("notifyRecovery", v === "通知")}
              options={choices(["通知", "静默"])} />
          </div>
        </details>
        {batch && <section className="preflight-result" aria-label="批量预检结果" aria-live="polite">
          <b>{batch.message}</b>
          <ul className="preflight-checks">
            {batch.batch.map((item) => <li key={hostKey(item.project, item.target)}>
              <div>
                <b>{scopeLabel(names[item.project], item.targetName || names[item.project])}</b>
                <p>{item.effect} · {item.reason ?? item.preflight?.detail}</p>
                {item.preflight?.latest && <p>
                  {displayReading(item.preflight.latest.value, item.preflight.latest.unit)} · {dateTime(item.preflight.latest.at, true)}
                </p>}
              </div>
              {item.preflight ? <Status tone={preflightTones[item.preflight.state]}>{preflightLabels[item.preflight.state]}</Status> :
                <Status tone="muted">跳过</Status>}
            </li>)}
          </ul>
        </section>}
        {effectivePreflight && (preflight || effectivePreflight.preflight.state !== "ready" ?
          <PreflightDetails result={effectivePreflight} /> :
          <div className="tools"><Status tone="good">预检通过</Status>
            {effectivePreflight.preflight.latest && <small className="muted">
              最近读数 {displayReading(effectivePreflight.preflight.latest.value, effectivePreflight.preflight.latest.unit)}
            </small>}
          </div>)}
        {error && <p className="error-box" role="alert">{error}</p>}
        <div className="monitor-form-actions">
          <Button size="small" variant="ghost" disabled={busy} onClick={close}>取消</Button>
          {!seed && <Button size="small" variant="secondary" disabled={busy} onClick={() => void submit(true)}>
            {bulk ? "运行批量预检" : "运行预检"}
          </Button>}
          <Button size="small" type="submit" disabled={busy || bulk && !batch?.batch.some((item) => item.effect !== "跳过")}>
            {bulk ? "应用规则" : seed ? "预检并保存" : "保存规则"}
          </Button>
        </div>
      </form>
  );
  if (seed) return form;
  return (
    <section className="panel monitor-editor" aria-labelledby="monitor-rule-editor">
      <div className="panel-head">
        <h2 id="monitor-rule-editor">{edit ? "编辑告警规则" : "新增告警规则"}</h2>
        <IconButton icon={RiCloseLine} aria-label="关闭规则编辑" size="small" disabled={busy} onClick={close} />
      </div>
      {form}
    </section>
  );
}

export function MonitorRules({ snapshot, project, names, busy, send, group, selectedRule, go, refresh }: {
  snapshot: Snapshot;
  project: string;
  names: Record<string, string>;
  busy: boolean;
  send: Send;
  group: string;
  selectedRule?: string;
  go: Navigate;
  refresh: () => Promise<boolean>;
}) {
  const data = snapshot.monitoring;
  const [activeGroup, setActiveGroup] = useState(group === "catalog" ? "rules" : group);
  const precheck = activeGroup === "precheck";
  const showRemoved = activeGroup === "removed";
  const [filter, setFilter] = useState<TypeFilter>("all");
  const [editing, setEditing] = useState<MonitorRuleView | null>();
  const [selection, setSelection] = useState(selectedRule ?? "");
  const [removing, setRemoving] = useState<MonitorRuleView>();
  const [rechecked, setRechecked] = useState<{ id: string; result: MonitorRulePreview }>();
  const [catalogOpen, setCatalogOpen] = useState(group === "catalog");
  const [category, setCategory] = useState("");
  const [seed, setSeed] = useState<InventoryRuleSeed>();
  const inventory = useMemo(() => catalogOpen ? monitorInventory(snapshot, project) : [], [catalogOpen, snapshot, project]);
  const selectedName = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (selectedRule) selectedName.current?.closest("tr")?.scrollIntoView({ block: "nearest" });
  }, [selectedRule]);
  const within = (r: { project: string }) => !project || r.project === project;
  const targets = data?.targets.filter(within) ?? [];
  const newTargets = targets.filter((t) => t.metrics.includes("custom"));
  const seedTarget = seed && targets.find((item) =>
    item.project === seed.project && item.id === seed.target && item.metrics.includes(seed.metric));
  const editorTargets = editing ? targets.filter((t) => t.project === editing.project && t.id === editing.target) : newTargets;
  const isEditing = !!data && editing !== undefined && !!editorTargets.length;
  const scopedRules = data?.rules.filter((r) => within(r) && (filter === "all" ||
    (filter === "custom" ? r.metric === "custom" : filter === "billing" ?
      accountMetric(r.metric) || r.metric === "renewal" :
      !accountMetric(r.metric) && r.metric !== "renewal" && r.metric !== "custom"))) ?? [];
  const removed = scopedRules.filter((rule) => rule.removedAt !== undefined);
  const available = scopedRules.filter((rule) => rule.removedAt === undefined);
  const waiting = available.filter(({ preflight }) => preflight.state === "pending" || preflight.state === "notApplicable");
  const connected = available.filter(({ preflight }) => preflight.state === "ready" || preflight.state === "interrupted");
  const rules = showRemoved ? removed : precheck ? waiting : connected;
  const selected = precheck ? rules.find((r) => r.id === selection) ?? rules[0] : undefined;
  const detail = rechecked && rechecked.id === selected?.id &&
    rechecked.result.preflight.state === selected.preflight.state &&
    rechecked.result.preflight.lastValidAt === selected.preflight.lastValidAt
    ? rechecked.result : selected && { preflight: selected.preflight };
  const ruleFilters = [
    { group: "rules", label: "已接入", count: connected.length },
    { group: "precheck", label: "待接入", count: waiting.length },
    ...(showRemoved || removed.length ? [{ group: "removed", label: "已移除", count: removed.length }] : []),
  ];
  const open = (id: string) => {
    const rule = rules.find((r) => r.id === id);
    if (precheck) setSelection(id);
    else if (!showRemoved && rule?.editable) setEditing(rule);
  };
  const closeCatalog = () => {
    setCatalogOpen(false);
    setSeed(undefined);
  };
  return (
    <div className={isEditing || selected ? "monitor-rule-layout with-editor" : "monitor-rule-layout"}>
      <section className="panel monitor-rule-list">
        <div className="panel-head">
          <div className="panel-heading"><h2>告警规则</h2><ListRefresh label="告警规则列表"/></div>
          <div className="tools">
            {data && <Button variant="secondary" size="small" onClick={() => setCatalogOpen(true)}>查看监控项</Button>}
            {!!newTargets.length && <Button size="small" leadingIcon={RiAddLine} disabled={busy}
              onClick={() => setEditing(null)}>新增规则</Button>}
          </div>
        </div>
        <div className="monitor-rule-filters">
          <div className="tools monitor-rule-states" role="group" aria-label="按接入状态筛选规则">
            {ruleFilters.map((view) => <Button key={view.group} size="small"
              variant={view.group === activeGroup ? "secondary" : "ghost"}
              aria-pressed={view.group === activeGroup}
              onClick={() => {
                if (view.group === activeGroup) return;
                setActiveGroup(view.group);
                setSelection("");
                setEditing(undefined);
              }}>
              {view.label} <Counter>{view.count}</Counter>
            </Button>)}
          </div>
          <SelectControl label="规则类型" value={filter} onChange={(v) => {
            setFilter(v as TypeFilter);
            setEditing(undefined);
          }} options={Object.entries(sourceLabels).map(([value, label]) => ({ value, label }))} />
        </div>
        {rules.length ? (
          <RecordTable label="告警规则列表" className="monitor-rule-table"
            headings={precheck ? ["规则 / 范围", "数据来源", "状态", "操作"] : ["规则 / 范围", "触发条件", "告警等级", "通知对象", "状态", "操作"]}
            open={open}
            rows={rules.map((r) => {
              const highlighted = precheck ? selected?.id === r.id : selectedRule === r.id;
              const name = <div className="row-identity">
                <span className="record-name" ref={highlighted ? selectedName : undefined}
                  data-rule-selected={highlighted ? "" : undefined}>{r.name}</span>
                <small className="record-sub">{scopeLabel(names[r.project], r.targetName)}</small></div>;
              const state = r.preflight.state;
              const hostLink = r.memberSsh && <ButtonLink size="xs" variant="ghost" href={memberSshHostPath(r.memberSsh.hostId)}>
                {r.memberSsh.canMaintain ? "维护主机" : "查看主机"}
              </ButtonLink>;
              if (precheck) return { id: r.id, label: r.name, cells: [
                name, r.memberSsh ? <div className="row-identity">{r.source}<small className="record-sub">{ruleCondition(r)}</small></div> : r.source,
                <div className="row-identity">
                  <Status tone={preflightTones[state]}>{preflightLabels[state]}</Status>
                  <small className="record-sub">{r.preflight.detail}</small>
                </div>,
                <div className="tools monitor-row-actions">
                  <Button variant={selected?.id === r.id ? "secondary" : "ghost"} size="xs"
                    aria-label={"查看 " + r.name + " 预检"} onClick={() => open(r.id)}>查看原因</Button>{hostLink}
                </div>,
              ] };
              const manual = monitorLevelMode(r) === "manual";
              const interrupted = r.enabled && state === "interrupted";
              const chartMetric = chartMonitorMetrics.find((metric) => metric === r.metric);
              return { id: r.id, label: r.name, cells: [
                name, ruleCondition(r),
                <div className="row-identity">
                  <span>{manual ? gradeModeLabels.manual : gradeModeLabels.default}</span>
                  <small className="record-sub">{r.level}{!manual && r.urgent !== undefined ?
                    " · " + comparisons[r.comparison] + " " + displayReading(r.urgent, r.unit) + " 紧急" : ""}</small>
                </div>,
                r.owner || "待指定",
                <div className="row-identity" key="state">
                  <Status tone={showRemoved || !r.enabled ? "muted" : interrupted ? "warn" : "good"}>
                    {showRemoved ? "已移除" : !r.enabled ? "已停用" : interrupted ? "采集中断" : "已启用"}
                  </Status>
                  {!showRemoved && r.latest && <small className="record-sub">实测 {displayReading(r.latest.value, r.latest.unit)}</small>}
                  {!showRemoved && interrupted && r.preflight.lastValidAt && <small className="record-sub">
                    最后有效采样 {dateTime(r.preflight.lastValidAt)}
                  </small>}
                </div>,
                <div className="tools monitor-row-actions">
                  {hostLink}
                  {!showRemoved && r.latest && chartMetric &&
                    <Button variant="ghost" size="xs" aria-label={"查看 " + r.name + " 图表"}
                      onClick={() => go("overview", {
                        project: r.project, group: trendSectionId, trendTarget: r.target, trendMetric: chartMetric,
                      })}>图表</Button>}
                  {r.editable && (showRemoved ? <Button size="xs" variant="secondary" disabled={busy}
                    aria-label={"恢复 " + r.name}
                    onClick={() => void send("monitorRestore", { id: r.id, expected: r.version })}>恢复</Button> : <>
                    <Button variant="ghost" size="xs" aria-label={"编辑 " + r.name} onClick={() => open(r.id)}>编辑</Button>
                    <Button variant="ghost" size="xs" aria-label={"移除 " + r.name} disabled={busy}
                      onClick={() => setRemoving(r)}>移除</Button>
                  </>)}
                </div>,
              ] };
            })} />
        ) : (
          <EmptyState title={precheck ? "暂无待接入规则" : showRemoved ? "暂无已移除的规则" : "暂无匹配的规则"}
            detail={!data ? "真实数据工作台显示监控规则和接入状态。" : "可切换项目、规则类型或接入状态。"} />
        )}
      </section>
      {isEditing && <RuleEditor key={editing?.id || "new"} edit={editing ?? undefined} targets={editorTargets}
        data={data} names={names} busy={busy} send={send} close={() => setEditing(undefined)} />}
      {!isEditing && selected && detail && (
        <section className="panel monitor-editor" aria-label={selected.name + " 预检详情"}>
          <div className="panel-head"><div><h2>{selected.name}</h2>
            <small className="muted">{scopeLabel(names[selected.project], selected.targetName)}</small></div></div>
          <div className="monitor-form">
            <PreflightDetails result={detail} />
            {selected.editable && <div className="monitor-form-actions">
              {selected.metric !== "custom" && selected.preflight.checks.some((check) => check.state === "待配置" && check.label !== "通知责任人") &&
                <Button size="small" variant="ghost" onClick={() => go("station", { project: selected.project, group: setupGroup })}>
                  查看接入配置
                </Button>}
              <Button size="small" variant="ghost" onClick={() => setEditing(selected)}>编辑规则</Button>
              <Button size="small" variant="ghost" onClick={() => setRemoving(selected)}>移除规则</Button>
              <Button size="small" variant="secondary" leadingIcon={RiRefreshLine} disabled={busy}
                onClick={() => {
                  setSelection(selected.id);
                  void send("monitorRecheck", { id: selected.id }, (result) => {
                    if ("preflight" in result) setRechecked({ id: selected.id, result });
                  });
                }}>重新检测</Button>
            </div>}
          </div>
        </section>
      )}
      {catalogOpen && data && <DetailSheet open size="lg"
        title={seedTarget ? "新增告警规则" : "监控项"}
        titleAction={!seedTarget && <ListRefresh label="监控项明细"/>}
        status={seedTarget ? undefined : <Counter>{inventory.length}</Counter>}
        closeLabel="关闭监控项"
        isDismissable={!busy} isKeyboardDismissDisabled={busy}
        onOpenChange={(open) => { if (!open && !busy) closeCatalog(); }}
        onBack={seedTarget && !busy ? () => setSeed(undefined) : undefined}
        backLabel="返回监控项"
        className="monitor-catalog-sheet">
        {seed && seedTarget ? <RuleEditor seed={seed} targets={[seedTarget]} data={data} names={names}
          busy={busy} send={send} close={() => setSeed(undefined)}
          onSaved={() => {
            closeCatalog();
            setActiveGroup("rules");
          }} /> : <MonitorCatalog items={inventory} projectName={names[project]} names={names}
          category={category} setCategory={setCategory} refresh={refresh} onCreate={setSeed} onOpen={(item) => {
            if (!item.link) return;
            closeCatalog();
            go(item.link.view, { ...item.link, project: item.project });
          }} />}
      </DetailSheet>}
      {removing && <Modal size="sm" isOpen role="alertdialog" onOpenChange={(open) => {
        if (!open && !busy) setRemoving(undefined);
      }}>
        <ModalHeader title="移除告警规则" closeLabel="关闭移除确认" />
        <ModalBody><p className="muted">「{removing.name}」将停止触发和发送通知。历史记录可以继续查看，也可以恢复此规则。</p></ModalBody>
        <ModalFooter>
          <Button variant="secondary" disabled={busy} onClick={() => setRemoving(undefined)}>取消</Button>
          <Button variant="danger" disabled={busy} onClick={async () => {
            if (await send("monitorRemove", { id: removing.id, expected: removing.version })) setRemoving(undefined);
          }}>确认移除</Button>
        </ModalFooter>
      </Modal>}
    </div>
  );
}
