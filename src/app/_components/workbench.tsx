"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  RiAddLine,
  RiAlarmWarningLine,
  RiArrowRightSLine,
  RiCalendarLine,
  RiCheckboxCircleLine,
  RiCloseLine,
  RiComputerLine,
  RiFolder3Line,
  RiMenuSearchLine,
  RiNotification3Line,
  RiRefreshLine,
  RiSearchLine,
  RiTerminalBoxLine,
  RiWallet3Line,
} from "@remixicon/react";
import {
  AppShell,
  type AppShellNavItem,
} from "@/components/lii/app-shell/app-shell";
import { Button, ButtonLink } from "@/components/base/buttons/button";
import { IconButton } from "@/components/base/buttons/icon-button";
import { Counter } from "@/components/base/badges/counter";
import { Modal, ModalBody, ModalHeader } from "@/components/base/modal/modal";
import { SearchField } from "@/components/base/search-field/search-field";
import { isActiveIncident, type Mode, type Snapshot, type View, type Workspace } from "@/domain/model";
import { isManagedHost, managedHostEntries } from "@/domain/host-observation";
import { billingSectionId, monitorRuleGroups } from "@/domain/project-scope";
import { memberDestination, memberDestinationKey } from "@/domain/wecom-scan";
import { AuditRecords } from "./audit-records";
import { InspectionPlans } from "./inspection-plans";
import { chartMonitorMetrics, type ChartMonitorMetric } from "@/domain/monitoring";
import { displayStorageCapacities } from "@/domain/storage-display";
import { displayAuditRecord } from "@/domain/audit-record";
import {
  day,
  dateTime,
  intro,
  links,
  navigation,
  time,
  type IncidentEntry,
  viewTitle,
  type Navigate,
  type Send,
} from "./catalog";
import { Overview } from "./overview";
import { trendSectionId } from "./host-trends";
import { Alerts, Records, Station } from "./modules";
import { MonitorRules } from "./monitor-rules";
import { billingSearchLabels, billingTitle } from "./billing-shortcuts";
import { Verification } from "./verification";
import { setupGroup } from "./connection-guide";
import { Detail } from "./detail";
import { ActionForm, GrantForm, RetentionForm } from "./forms";
import { Brand, EmptyState, Segments, SelectControl } from "./pieces";
import { ListRefresh, ListRefreshContext } from "./list-refresh";

type Location = {
  view: View;
  source?: string;
  review?: "1" | "close";
  apply?: string;
  project: string;
  group: string;
  id: string;
  trendTarget?: string;
  trendMetric?: ChartMonitorMetric;
  mode: Mode;
};
type Dialog =
  | ""
  | "search"
  | "request"
  | "signal"
  | "policy"
  | "grant"
  | "retention";
type SearchRecords = Pick<Workspace, "resources" | "runs">;
const initial: Location = {
  view: "overview",
  project: "",
  group: "",
  id: "",
  mode: "live",
};
const alertViews: Record<string, string> = { 告警列表: "", 告警规则: "rules" };
function resolveLocation(location: Location): Location {
  return location.view === "costs"
    ? { ...location, view: "overview", group: billingSectionId, id: "" }
    : location;
}
function readLocation(p: URLSearchParams): Location {
  const view = p.get("view");
  const review = p.get("review");
  const showTrend = (!view || view === "overview") && p.get("group") === trendSectionId;
  return resolveLocation({
    view: view === "costs" ? view : links.find((l) => l.id === view)?.id ?? "overview",
    project: p.get("project") ?? "",
    source: p.get("source") || undefined,
    id: p.get("id") ?? "",
    review: view === "alerts" && p.get("id") && (review === "1" || review === "close") ? review : undefined,
    apply:
      view === "access" && p.get("mode") === "live"
        ? (p.get("apply") ?? "").slice(0, 80)
        : "",
    group: p.get("group") ?? "",
    trendTarget: showTrend ? p.get("trendTarget") ?? undefined : undefined,
    trendMetric: showTrend ? chartMonitorMetrics.find((metric) => metric === p.get("trendMetric")) : undefined,
    mode: !p.size || p.get("mode") === "live" ? "live" : "demo",
  });
}
function href(location: Location) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(location)) {
    if (value && !(key === "view" && value === "overview"))
      params.set(key, value);
  }
  return params.size ? "/#" + params : "/";
}

export function Workbench() {
  const [loc, setLoc] = useState(initial),
    [ready, setReady] = useState(false);
  const [trainingOnly, setTrainingOnly] = useState(false);
  const [team, setTeam] = useState(false);
  const [resumeDestination, setResumeDestination] = useState("");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null),
    [error, setError] = useState("");
  const [toast, setToast] = useState(""),
    [busy, setBusy] = useState(""),
    [dialog, setDialog] = useState<Dialog>(""),
    [query, setQuery] = useState("");
  const [search, setSearch] = useState<{key:string; records?:SearchRecords}>();
  const modeRef = useRef<Mode>("live"),
    sourceRef = useRef(""),
    request = useRef(0),
    busyRef = useRef(false);
  const [refreshing,setRefreshing] = useState(false), refreshLock = useRef(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const inform = useCallback((message: string) => {
    setToast(message);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 5200);
  }, []);
  useEffect(() => {
    const training = !!document.querySelector('meta[name="yunxun-workspace"][content="training"]');
    const isTeam = !!document.querySelector('meta[name="yunxun-workspace"][content="team"]');
    setTeam(isTeam);
    if (isTeam) {
      try {
        const pending = sessionStorage.getItem(memberDestinationKey);
        if (pending) setResumeDestination(memberDestination(pending.slice(pending.indexOf("#"))));
      } catch { }
    }
    setTrainingOnly(training);
    const sync = () => {
      if (
        window.location.hash.length > 1 &&
        !window.location.hash.includes("=")
      )
        return;
      const params = new URLSearchParams(window.location.hash.slice(1));
      if (isTeam) {
        params.set("mode","live"); params.delete("apply");
        if (params.get("view")==="access") params.delete("view");
      } else params.delete("source");
      if (training) {
        if (!params.size) params.set("view", "alerts");
        params.set("mode", "demo");
      }
      const next = readLocation(params);
      if (training || isTeam || params.get("view") === "costs")
        window.history.replaceState({}, "", href(next));
      modeRef.current = next.mode;
      sourceRef.current = next.source ?? "";
      setLoc(next);
      setDialog(next.apply ? "request" : "");
    };
    const keyboard = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setQuery("");
        setDialog((d) => (d === "search" ? "" : "search"));
      }
    };
    sync();
    setReady(true);
    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);
    window.addEventListener("keydown", keyboard);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("keydown", keyboard);
      clearTimeout(toastTimer.current);
    };
  }, []);
  const includeTeamAudit=team && loc.view==="audit";
  const includeTasks=team && loc.view==="tasks";
  const taskRecord=includeTasks ? loc.id : "";
  const fetchState = useCallback(async (mode: Mode, source=sourceRef.current) => {
    const generation = ++request.current;
    try {
      const params=new URLSearchParams({mode});
      if (includeTeamAudit) params.set("view","audit");
      if (includeTasks) params.set("view","tasks");
      if (taskRecord) params.set("record",taskRecord);
      if (source) params.set("source",source);
      const response = await fetch("/api/state?" + params, {
        cache: "no-store",
      });
      if (response.status === 401 && document.querySelector('meta[name="yunxun-workspace"][content="team"]')) {
        window.location.assign("/member" + window.location.hash);
        return false;
      }
      if (!response.ok) throw Error(response.status===404 && source ? "该监控账号尚未接入。" : "无法读取工作台，请检查连接。");
      const data = (await response.json()) as Snapshot;
      if (modeRef.current === mode && sourceRef.current===source && generation === request.current) {
        displayStorageCapacities(data.data.resources, data.mode);
        setSnapshot(data);
        setError("");
        return true;
      }
    } catch (error) {
      if (generation === request.current && sourceRef.current===source)
        setError(error instanceof Error ? error.message : "无法读取工作台，请检查连接。");
    }
    return false;
  }, [includeTeamAudit,includeTasks,taskRecord]);
  useEffect(() => {
    if (!ready) return;
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll(force = false) {
      if (stopped || inFlight) return;
      clearTimeout(timer);
      if (force || (!document.hidden && !busyRef.current && !refreshLock.current)) {
        inFlight=true;
        try { await fetchState(loc.mode,loc.source); } finally { inFlight=false; }
      }
      if (!stopped) timer = setTimeout(poll, 4000);
    }
    const resume = () => { if (!document.hidden && !busyRef.current && !refreshLock.current) void poll(true); };
    void poll(true);
    document.addEventListener("visibilitychange",resume);
    window.addEventListener("focus",resume);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange",resume);
      window.removeEventListener("focus",resume);
    };
  }, [ready, loc.mode, loc.source, fetchState]);

  function move(target: Location, replace = false) {
    const next = resolveLocation(target);
    modeRef.current = next.mode;
    sourceRef.current = next.source ?? "";
    window.history[replace ? "replaceState" : "pushState"]({}, "", href(next));
    setLoc(next);
    setDialog("");
    if (loc.view !== next.view || (loc.group === billingSectionId && next.group !== billingSectionId))
      document.querySelector(".lii-workspace main")?.scrollTo(0, 0);
  }
  const go: Navigate = (view, opts = {}) =>
    move({
      ...loc,
      apply: "",
      review: undefined,
      view,
      project: opts.project ?? loc.project,
      group: opts.group ?? "",
      id: opts.id ?? "",
      trendTarget: view === "overview" ? opts.trendTarget : undefined,
      trendMetric: view === "overview" ? opts.trendMetric : undefined,
    });
  const send: Send = async (action, extras = {}, onResult) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(action);
    try {
      const response = await fetch("/api/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workbench": "local" },
        body: JSON.stringify({ mode: loc.mode, source:loc.source, action, ...extras }),
      });
      const body = await response.json();
      if (!response.ok) throw Error(body.message || "操作未完成");
      await fetchState(loc.mode);
      if (onResult && (body.preflight || body.batch)) onResult(body);
      else inform(body.message);
      return true;
    } catch (err) {
      inform(err instanceof Error ? err.message : "无法联系本地服务");
      return false;
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  };
  const readKey = useRef("");
  useEffect(() => {
    if (loc.mode !== "live" || !loc.id || (team && (loc.source || "station")!==snapshot?.station.sourceId)) {
      readKey.current = "";
      return;
    }
    const r =
      snapshot?.mode === "live"
        ? snapshot.data.resources.find((x) => x.id === loc.id)
        : undefined;
    if (
      !r || (team && r.id.startsWith("MEMOP-")) ||
      !(
        r.module === "audit" ||
        r.module === "costs" ||
        r.group === "项目交接"
      ) ||
      readKey.current === r.id
    )
      return;
    readKey.current = r.id;
    void fetch("/api/action", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workbench": "local" },
      body: JSON.stringify({ mode: "live", source:loc.source, action: "recordRead", id: r.id }),
    }).catch(() => {
      readKey.current = "";
    });
  }, [loc.mode, loc.source, loc.id, snapshot,team]);
  const accountSnapshot = snapshot?.mode === loc.mode &&
    (!team || (loc.source || "station") === snapshot.station.sourceId) ? snapshot : null;
  const data = accountSnapshot &&
    (!includeTeamAudit || accountSnapshot.station.auditIncluded) &&
    (!includeTasks || accountSnapshot.station.inspections) ? accountSnapshot : null;
  const s = data?.data;
  const overviewLoaded = !!data;
  useEffect(() => {
    if (!overviewLoaded || loc.view !== "overview" || ![billingSectionId, trendSectionId].includes(loc.group)) return;
    const chart = loc.trendMetric ? document.getElementById(trendSectionId + "-" + loc.trendMetric) : null;
    const section = chart ?? document.getElementById(loc.group);
    section?.scrollIntoView({ block: "nearest" });
    section?.focus({ preventScroll: true });
  }, [loc, overviewLoaded]);
  const projects = accountSnapshot?.data.projects ?? [];
  const archive = accountSnapshot?.station.archivedProjectNames;
  const historyView = loc.view==="audit" || (loc.view==="tasks" && loc.group!=="任务计划");
  const activeProject = projects.some(p=>p.id===loc.project);
  const archiveName = !activeProject && historyView && archive && Object.hasOwn(archive,loc.project) ? archive[loc.project] : "";
  const project = activeProject || archiveName ? loc.project : "";
  const projectUnavailable = !!accountSnapshot && !!loc.project && !project && loc.view!=="access" &&
    (loc.view!=="station" || loc.group===setupGroup);
  async function refreshRecords() {
    if (refreshLock.current || busyRef.current || projectUnavailable) return;
    refreshLock.current=true;
    setRefreshing(true);
    try {
      let message = "";
      if (team && loc.mode === "live" && (!loc.source || loc.source === "station") &&
          ["overview","alerts","resources","images","domains","backups"].includes(loc.view)) {
        const response=await fetch("/api/team/refresh",{method:"POST",headers:{"Content-Type":"application/json","X-Workbench":"local"},
          body:JSON.stringify({source:loc.source,project})});
        const result=await response.json();
        if (!response.ok) throw Error(result.message || "未能发起采集。");
        message=result.message;
      }
      if (await fetchState(loc.mode,loc.source)) inform(message || "已刷新列表。");
    } catch (e) { inform(e instanceof Error ? e.message : "刷新失败，请重试。"); }
    finally { refreshLock.current=false;setRefreshing(false); }
  }
  const showingRules = loc.view === "alerts" && monitorRuleGroups.includes(loc.group);
  const within = (r: { project: string }) => !projectUnavailable && (!project || r.project === project);
  const alerts =
    s?.incidents.filter((a) => isActiveIncident(a) && within(a)).length ?? 0;
  const items: AppShellNavItem[] = navigation.flatMap((g) =>
    g.items.filter(l=>!team || l.id!=="access").map((l) => ({
      key: l.id,
      label: l.name,
      icon: l.icon,
      group: g.title,
      href: href({ ...loc, view: l.id, group: "", id: "" }),
      badge:
        l.id === "alerts" && alerts ? (
          <Counter className="nav-count">{alerts}</Counter>
        ) : undefined,
    })),
  );
  const lookup = team && loc.mode === "live" && dialog === "search" && accountSnapshot && !projectUnavailable ? query.trim().slice(0,240) : "";
  const searchKey = lookup && JSON.stringify([loc.source,project,lookup]);
  useEffect(() => {
    if (!searchKey) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const params = new URLSearchParams({mode:"live",view:"search",record:lookup});
      if (loc.source) params.set("source",loc.source);
      if (project) params.set("project",project);
      try {
        const response = await fetch("/api/state?"+params,{cache:"no-store",signal:controller.signal});
        if (!response.ok) throw Error("无法读取巡检与审计记录。");
        const records = await response.json() as SearchRecords;
        if (!controller.signal.aborted) setSearch({key:searchKey,records});
      } catch {
        if (!controller.signal.aborted) setSearch({key:searchKey});
      }
    }, 200);
    return () => {clearTimeout(timer);controller.abort();};
  }, [searchKey,loc.source,project,lookup]);
  const searchResult = search?.key === searchKey ? search : undefined;
  const searchWorkspace = accountSnapshot?.data;
  const searchResources = team ? [...(searchWorkspace?.resources.filter(r=>r.module!=="tasks" && r.module!=="audit") ?? []),
    ...(searchResult?.records?.resources ?? [])] : searchWorkspace?.resources ?? [];
  const searchRuns = team ? searchResult?.records?.runs ?? [] : searchWorkspace?.runs ?? [];
  const term = query.trim().toLowerCase();
  const findBilling = !!term && billingSearchLabels.some((label) => label.includes(term));
  const matches =
    term && searchWorkspace
      ? [
          ...searchWorkspace.incidents.filter(within).map((a) => ({
            id: a.id,
            title: a.title,
            code: a.target,
            view: "alerts" as View,
            group: "",
            recordedAt: a.last,
          })),
          ...managedHostEntries(searchResources.filter(within)).filter(({records})=>
            records.some(r=>[r.name,r.id,r.code].join(" ").toLowerCase().includes(term))).map(({primary:r})=>({
            id:r.id,title:r.name,code:r.code,view:"resources" as View,group:"主机",hostMatch:true,recordedAt:0,
          })),
          ...searchResources.filter((r) => r.module !== "costs" && !isManagedHost(r) && within(r)).map((r) => ({
            id: r.id,
            title: r.name,
            code: r.module === "audit" ? displayAuditRecord(r).target || r.id : r.code,
            view: r.module as View,
            group: r.group,
            recordedAt: r.module==="audit" ? r.time : 0,
          })),
          ...searchRuns.filter(within).map((r) => ({
            id: r.id,
            title: r.name,
            code: r.target,
            view: "tasks" as View,
            group: "运行记录",
            recordedAt: r.at,
          })),
        ]
          .filter((r) =>
            "hostMatch" in r || [r.title, r.id, r.code].join(" ").toLowerCase().includes(term),
          )
          .sort((a,b)=>Number(b.id.toLowerCase()===term)-Number(a.id.toLowerCase()===term))
          .slice(0, 16)
      : [];
  const modules = links
    .filter(l=>!team || l.id!=="access")
    .filter((l) => !term || l.name.includes(term))
    .slice(0, term ? 11 : 5);
  const open = (id: string, entry?: IncidentEntry) => move({ ...loc, id, review: entry === "review" ? "1" : entry });
  const chooseProject = (p: string) => {
    if (projectUnavailable && p===loc.project) return;
    move({ ...loc, project: p, id: "", review: undefined, trendTarget:undefined,trendMetric:undefined });
  };
  function dismissDestination() {
    setResumeDestination("");
    try { sessionStorage.removeItem(memberDestinationKey); } catch { }
  }
  function continueToDestination() {
    dismissDestination();
    if (resumeDestination.startsWith("/member#")) location.assign(resumeDestination);
    else move(readLocation(new URLSearchParams(resumeDestination.slice(2))));
  }
  const demo = loc.mode === "demo";
  const demoRiskSetup = demo && loc.view === "verification" && loc.group === "停服风险";
  const monitoringAccounts = accountSnapshot?.station.sources ?? [];
  const billingOnly = loc.view === "alerts" && loc.group === billingSectionId;
  const refreshAtPageTitle = !projectUnavailable && (loc.view === "station" ||
    loc.view === "verification" || (loc.view === "alerts" && !showingRules && !billingOnly));
  const observationAction = !!data && !projectUnavailable &&
    (loc.view === "overview" || loc.view === "tasks") && data.station.operator !== "本地只读";
  const runInspection = observationAction && (demo || (!team && !!data?.station.probes));
  return (
    <>
      <ListRefreshContext value={{busy:refreshing || !!busy,refresh:refreshRecords}}><AppShell
        brand={(collapsed) => <Brand collapsed={collapsed} />}
        navigation={items}
        currentPath={href({ ...loc, group: "", id: "" })}
        onNavigate={(_, item) => go(item.key as View)}
        header={
          <div className="crumb">
            <RiComputerLine size={16} />
            <span>工作空间</span>
            <RiArrowRightSLine size={15} />
            <b>{viewTitle(loc.view)}</b>
          </div>
        }
        sidebarFooter={(collapsed) => (
          <Button
            variant="ghost"
            className="workspace-foot"
            aria-label="查看本地值守节点"
            onClick={() => go("station")}
            leadingIcon={RiTerminalBoxLine}
            iconOnly={collapsed}
          >
            {collapsed ? undefined : "本地值守节点"}
          </Button>
        )}
        headerActions={
          <div className="top-actions">
            <Button
              size="small"
              variant="secondary"
              aria-label="搜索工作台"
              className="search-trigger"
              leadingIcon={RiSearchLine}
              onClick={() => {
                setQuery("");
                setDialog("search");
              }}
            >
              <span className="search-name">搜索工作台</span>
              <kbd>⌘ K</kbd>
            </Button>
            {team ? (
              <ButtonLink href="/member" size="small" variant="secondary">接入监控</ButtonLink>
            ) : trainingOnly ? (
              <a className="select-value training-guide" href="/guide.html" target="_blank" rel="noreferrer"
                aria-label="打开内测演练使用手册"><i className="source-dot sample" />内测演练 · 手册</a>
            ) : <SelectControl
              label="数据来源"
              value={loc.mode}
              onChange={(v) =>
                move({ ...initial, mode: v as Mode, view: loc.view })
              }
              icon={
                <i className={"source-dot " + (demo ? "sample" : "live")} />
              }
              options={[
                { value: "demo", label: "本地演示" },
                { value: "live", label: "真实数据" },
              ]}
            />}
            <IconButton
              className="bell-trigger"
              icon={RiNotification3Line}
              aria-label="查看活动告警"
              onClick={() => go("alerts")}
            />
          </div>
        }
      >
        <div className="work-page">
          <div className="page-heading">
            <div>
              <div className="page-title">
                <h1>{viewTitle(loc.view)}</h1>
                {accountSnapshot && refreshAtPageTitle && <ListRefresh label={loc.view==="alerts" ? "告警列表" : viewTitle(loc.view)}/>}
                {observationAction && !runInspection && <ListRefresh label="观测" text="刷新观测"/>}
              </div>
              {loc.view === "overview" ? (
                <div className="page-meta">
                  <RiCalendarLine size={14} />
                  <span>
                    {s ? day(s.updated) : "本地工作空间"}
                  </span>
                  {s && (
                    <span className="last-sync">
                      ·　
                      {demo
                        ? "演示更新 " + time(s.updated, true)
                        : s.resources.length ||
                            s.runs.length ||
                            s.incidents.length
                          ? "工作区更新 " + dateTime(s.updated, true)
                          : "尚无业务观测"}
                    </span>
                  )}
                </div>
              ) : (
                <p>
                  {loc.view === "audit" && s
                    ? `保留最近 ${s.auditPolicy?.days ?? 180} 天的记录，按操作时间倒序排列。`
                    : intro[loc.view]}
                </p>
              )}
            </div>
            {accountSnapshot && (
              <div className="page-actions">
                {loc.view === "audit" && data?.station.administratorsView && (
                  <Button
                    variant="secondary"
                    onClick={() => setDialog("retention")}
                  >
                    调整保留期
                  </Button>
                )}
                {loc.view === "access" && project && !demo && !team && (
                  <Button
                    variant="secondary"
                    onClick={async () => {
                      const url =
                        window.location.origin +
                        href({
                          ...initial,
                          view: "access",
                          mode: "live",
                          apply: project,
                        });
                      try {
                        await navigator.clipboard.writeText(url);
                        inform("已复制本项目的定向申请链接");
                      } catch {
                        inform(url);
                      }
                    }}
                  >
                    复制定向申请链接
                  </Button>
                )}
                {loc.view === "access" && data?.station.administratorsView && (
                  <Button
                    variant="secondary"
                    leadingIcon={RiAddLine}
                    onClick={() => setDialog("grant")}
                  >
                    直接授权
                  </Button>
                )}
                {team && monitoringAccounts.length > 1 && <div className="monitor-account-select"><span>监控账号</span>
                  <SelectControl label="监控账号" value={loc.source || "station"}
                    options={monitoringAccounts.map(a=>({value:a.id,label:a.name}))}
                    onChange={id=>move({...initial,view:loc.view,source:id==="station" ? undefined : id})}/>
                </div>}
                {loc.view !== "station" && (
                  <SelectControl
                    label="项目范围"
                    icon={<RiFolder3Line size={15} />}
                    value={projectUnavailable ? loc.project : project}
                    onChange={chooseProject}
                    options={[
                      { value: "", label: "全部项目" },
                      ...projects.map((p) => ({
                        value: p.id,
                        label: p.name,
                      })),
                      ...(projectUnavailable || archiveName
                        ? [{value:loc.project,label:archiveName || "链接项目不可用"}]
                        : []),
                    ]}
                  />
                )}
                {runInspection && (
                  <Button
                    disabled={!!busy}
                    leadingIcon={demo ? RiMenuSearchLine : RiRefreshLine}
                    onClick={() => send("inspect", { project })}
                  >
                    {busy === "inspect" ? "巡检中" : "运行巡检"}
                  </Button>
                )}
                {!demo &&
                  loc.view === "images" &&
                  data?.station.imageScanProjects?.some(
                    (id) => !project || id === project,
                  ) &&
                  data?.station.operator !== "本地只读" && (
                    <Button
                      disabled={!!busy}
                      leadingIcon={RiRefreshLine}
                      onClick={() => send("discoverImages", { project })}
                    >
                      扫描镜像
                    </Button>
                  )}
                {demo && loc.view === "alerts" && (
                  <Button
                    leadingIcon={RiAlarmWarningLine}
                    onClick={() => setDialog("signal")}
                  >
                    模拟告警
                  </Button>
                )}
                {team && (!loc.source || loc.source==="station") && loc.view === "resources" && (
                  <ButtonLink href="/member#ssh" leadingIcon={RiAddLine}>接入 SSH 服务器</ButtonLink>
                )}
                {!team && (demo || data?.station.operator !== "本地只读") &&
                  loc.view === "access" && (
                    <Button
                      leadingIcon={RiAddLine}
                      onClick={() => setDialog("request")}
                    >
                      申请权限
                    </Button>
                  )}
                {(demo || data?.station.administratorsView) &&
                  loc.view === "station" && (
                    <Button
                      leadingIcon={RiMenuSearchLine}
                      onClick={() => setDialog("policy")}
                    >
                      {demo ? "演示通知策略" : "设置接手时限"}
                    </Button>
                  )}
              </div>
            )}
          </div>
          {error && (
            <div className="error-box" role="alert">
              {error}
              {team && loc.source && <ButtonLink href="/#mode=live" size="small" variant="secondary">返回值守机监控</ButtonLink>}
              <Button
                variant="ghost"
                size="small"
                onClick={() => fetchState(loc.mode)}
              >
                重新连接
              </Button>
            </div>
          )}
          {resumeDestination && loc.view==="overview" && !loc.project && !loc.source && (
            <div className="panel padded action-wrap">
              <span>可继续查看登录前打开的链接。</span>
              <Button size="small" variant="secondary" onClick={continueToDestination}>继续打开原链接</Button>
              <Button size="small" variant="ghost" onClick={dismissDestination}>忽略</Button>
            </div>
          )}
          {projectUnavailable ? (
            <div className="error-box" role="alert">
              链接中的项目在当前监控账号下不可用。请选择一个项目。
              <Button size="small" variant="secondary" onClick={()=>chooseProject("")}>查看全部项目</Button>
            </div>
          ) : !data ? (
            <div className="loading" role="status">
              正在读取本地工作台…
            </div>
          ) : loc.view === "audit" ? (
            <AuditRecords key={[loc.mode,loc.source,project].join("/")} snapshot={data} project={project} open={open} />
          ) : loc.view === "overview" ? (
            <Overview
              snapshot={data}
              project={project}
              trendTarget={loc.trendTarget}
              go={go}
              send={send}
              busy={!!busy}
            />
          ) : loc.view === "alerts" ? (
            <div className="monitor-center">
              <Segments label="监控告警视图" items={Object.keys(alertViews)}
                value={showingRules ? "告警规则" : "告警列表"}
                onChange={(v) => go("alerts", { group: alertViews[v] })} />
              {showingRules ? (
                <MonitorRules key={JSON.stringify([project, loc.group, loc.id])} snapshot={data} project={project}
                  group={loc.group} selectedRule={loc.id} go={go} refresh={() => fetchState(loc.mode)}
                  names={Object.fromEntries(data.data.projects.map((p) => [p.id, p.name]))} send={send} busy={!!busy} />
              ) : (
                <Alerts key={loc.group} snapshot={data} project={project} open={open}
                  billingOnly={billingOnly} showAll={() => go("alerts")} />
              )}
            </div>
          ) : loc.view === "verification" && !demoRiskSetup ? (
            <Verification snapshot={data} project={project} go={go} send={send} busy={!!busy}
              checklistHref={href({view:"station",mode:"live",source:loc.source,project,group:setupGroup,id:""})} />
          ) : includeTasks && loc.group==="任务计划" ? (
            <InspectionPlans key={[loc.source,project].join("/")} snapshot={data} project={project} setGroup={group=>go("tasks",{group})}
              open={open} refresh={()=>fetchState(loc.mode)} inform={inform}/>
          ) : loc.view === "station" ? (
            <Station
              snapshot={data}
              project={project}
              group={loc.group}
              setGroup={(group) => go("station", { group })}
              send={send}
              busy={!!busy}
            />
          ) : (
            <Records
              key={[loc.view,loc.source,loc.mode,project,loc.group].join("/")}
              view={loc.view === "verification" ? "costs" : loc.view}
              snapshot={data}
              project={project}
              group={loc.group}
              setGroup={(g) => move({ ...loc, group: g, id: "" })}
              open={open}
              go={go}
              send={send}
              busy={!!busy}
              onRemoved={message=>{inform(message);void fetchState(loc.mode);}}
            />
          )}
        </div>
        {data && !projectUnavailable && loc.id && !showingRules && (
          <Detail
            snapshot={data}
            id={loc.id}
            entry={loc.review === "1" ? "review" : loc.review}
            send={send}
            busy={!!busy}
            close={() => move({ ...loc, id: "", review: undefined }, true)}
            open={open}
            go={go}
            inform={inform}
          />
        )}
        {data &&
          (dialog === "request" ||
            dialog === "signal" ||
            dialog === "policy") && (
            <ActionForm
              key={dialog}
              kind={dialog}
              project={dialog === "request" && loc.apply ? loc.apply : project}
              snapshot={data}
              send={send}
              busy={!!busy}
              close={() =>
                loc.apply ? move({ ...loc, apply: "" }, true) : setDialog("")
              }
              onSaved={() => {
                setDialog("");
                if (dialog === "request") go("access", { group: "权限申请" });
              }}
            />
          )}
        {data && dialog === "grant" && (
          <GrantForm
            snapshot={data}
            send={send}
            busy={!!busy}
            close={() => setDialog("")}
          />
        )}
        {data && dialog === "retention" && (
          <RetentionForm
            current={data.data.auditPolicy?.days ?? 180}
            send={send}
            busy={!!busy}
            close={() => setDialog("")}
          />
        )}
        <Modal
          isOpen={dialog === "search"}
          onOpenChange={(v) => {
            if (!v) setDialog("");
          }}
          aria-label="搜索工作台"
        >
          <ModalHeader
            title="搜索工作台"
            description="按模块、资源、告警或任务编号查找。"
            closeLabel="关闭搜索"
          />
          <ModalBody>
            <SearchField
              aria-label="全局搜索词"
              placeholder="输入名称或编号"
              value={query}
              onChange={setQuery}
              autoFocus
            />
            <div className="search-results">
              {findBilling && (
                <Button
                  variant="ghost"
                  leadingIcon={RiWallet3Line}
                  onClick={() => go("overview", { group: billingSectionId })}
                >
                  {billingTitle}
                </Button>
              )}
              {modules.map((l) => (
                <Button
                  variant="ghost"
                  key={l.id}
                  leadingIcon={l.icon}
                  onClick={() => go(l.id)}
                >
                  {l.name}
                </Button>
              ))}
              {matches.map((r) => (
                <Button
                  variant="ghost"
                  key={r.id}
                  onClick={() => go(r.view, { id: r.id, group: r.group })}
                >
                  {r.title}
                  <small>{r.group || "告警"} · {r.code}{r.recordedAt ? " · "+dateTime(r.recordedAt,true) : ""}</small>
                </Button>
              ))}
              {lookup && !searchResult && <small role="status">正在查找巡检与审计记录…</small>}
              {searchResult && !searchResult.records && <small role="status">巡检与审计记录暂时无法读取，请重新搜索。</small>}
              {(!lookup || searchResult?.records) && !findBilling && !modules.length && !matches.length && <EmptyState />}
            </div>
          </ModalBody>
        </Modal>
      </AppShell></ListRefreshContext>
      {toast && (
        <div className="toast" role="status">
          <RiCheckboxCircleLine size={16} />
          {toast}
          <IconButton
            size="small"
            icon={RiCloseLine}
            aria-label="关闭提示"
            onClick={() => setToast("")}
          />
        </div>
      )}
    </>
  );
}
