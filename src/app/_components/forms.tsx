"use client";
import { useState } from "react";
import {
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
} from "@/components/base/modal/modal";
import { Input } from "@/components/base/input/input";
import { Textarea } from "@/components/base/textarea/textarea";
import { Button } from "@/components/base/buttons/button";
import type { Snapshot } from "@/domain/model";
import type { Send } from "./catalog";
import { SelectControl } from "./pieces";

const actions = [
  "查阅项目审计",
  "查阅项目费用",
  "处置项目服务",
  "查询项目服务",
  "治理指定对象",
  "切换恢复对象",
  "原地恢复",
  "整机操作",
];
export function RetentionForm({
  current,
  send,
  busy,
  close,
}: {
  current: number;
  send: Send;
  busy: boolean;
  close: () => void;
}) {
  const [original] = useState(current);
  const [value, change] = useState(String(original));
  const days = Number(value);
  const valid =
    /^\d+$/.test(value) && Number.isInteger(days) && days >= 1 && days <= 3650;
  return (
    <Modal
      isOpen
      aria-label="调整审计保留期"
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <ModalHeader
        title="调整审计保留期"
        description={`当前账号保留 ${current} 天的审计记录。`}
        closeLabel="关闭窗口"
      />
      <ModalBody>
        <form
          id="retention-form"
          className="form-fields"
          onSubmit={async (e) => {
            e.preventDefault();
            if (
              valid &&
              (await send("retention", { days, expectedDays: original }))
            )
              close();
          }}
        >
          <Input
            label="保留天数"
            value={value}
            onChange={change}
            maxLength={4}
            placeholder="1–3650"
          />
          {!valid && <p role="alert">请输入 1–3650 之间的整数。</p>}
          {valid && days < current && (
            <p role="status">保存后会清理超过 {days} 天的审计记录。</p>
          )}
        </form>
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" onClick={close} disabled={busy}>
          取消
        </Button>
        <Button
          type="submit"
          form="retention-form"
          disabled={busy || !valid || current === days}
        >
          {valid && days < current ? "确认缩短并清理" : "保存保留期"}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
type Props = {
  kind: "signal" | "request" | "policy";
  project: string;
  snapshot: Snapshot;
  send: Send;
  busy: boolean;
  close: () => void;
  onSaved: () => void;
};
export function ActionForm({
  kind,
  project,
  snapshot,
  send,
  busy,
  close,
  onSaved,
}: Props) {
  const s = snapshot.data;
  const [scope, setScope] = useState(
    project || (kind === "policy" ? "" : s.projects[0]?.id || ""),
  );
  const [target, setTarget] = useState(""),
    [level, setLevel] = useState("关键");
  const [purpose, setPurpose] = useState(""),
    [person, setPerson] = useState(
      snapshot.mode === "live" ? snapshot.station.operator : "何川",
    );
  const [operation, setOperation] = useState(actions[0]),
    [error, setError] = useState("");
  const platform = s.policy ?? { key: 15, urgent: 5, overrides: {} };
  const current = platform.overrides?.[scope] || platform;
  const [keyTime, setKeyTime] = useState(String(current.key)),
    [urgentTime, setUrgentTime] = useState(String(current.urgent));
  const assets = s.resources.filter(
    (r) => r.project === scope && r.group === "项目服务",
  );
  const chosen = assets.find((r) => r.code === target) ?? assets[0];
  const projects = s.projects.map((p) => ({ value: p.id, label: p.name }));
  const pickScope = (value: string) => {
    setScope(value);
    setTarget("");
    setError("");
    if (kind === "policy") {
      const interval = platform.overrides?.[value] || platform;
      setKeyTime(String(interval.key));
      setUrgentTime(String(interval.urgent));
    }
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError("");
    if (kind === "policy") {
      const key = Number(keyTime),
        urgent = Number(urgentTime);
      if (
        !Number.isInteger(key) ||
        !Number.isInteger(urgent) ||
        urgent < 1 ||
        key < urgent ||
        key > 1440
      ) {
        setError("填写 1–1440 的整数，紧急接手时限须小于或等于关键时限。");
        return;
      }
      if (scope && (key > platform.key || urgent > platform.urgent)) {
        setError("项目时限须小于或等于平台默认时限。");
        return;
      }
      if (await send("policy", { project: scope, key, urgent })) onSaved();
    } else if (kind === "request") {
      if (!scope.trim() || !person.trim() || purpose.trim().length < 2) {
        setError("请填写项目编号、申请人和至少两个字的用途。");
        return;
      }
      if (
        await send("request", {
          project: scope.trim(),
          ...(snapshot.mode === "live"
            ? { target: target.trim() || scope.trim() }
            : {}),
          person: person.trim(),
          operation,
          purpose: purpose.trim(),
        })
      )
        onSaved();
    } else if (chosen) {
      if (
        await send("signal", {
          project: scope,
          target: chosen.code,
          level,
          detail: purpose.trim() || "演练探针返回异常响应。",
        })
      )
        onSaved();
    }
  };
  const title =
    kind === "request"
      ? "申请已有资源权限"
      : kind === "signal"
        ? "模拟告警"
        : snapshot.mode === "demo"
          ? "演示通知策略"
          : "设置接手时限";
  const desc =
    kind === "request"
      ? "申请绑定到已有项目，审批和生效结果保存在同一记录中。"
      : kind === "signal"
        ? "生成本地告警和模拟通知回执。相同项目、对象与规则的持续异常会归入原单。"
        : "关键告警发企微，紧急告警同时发企微和语音电话。接手超时后通知后备值守。";
  return (
    <Modal
      isOpen
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
      aria-label={title}
    >
      <ModalHeader title={title} description={desc} closeLabel="关闭窗口" />
      <ModalBody>
        <form id="ops-action-form" className="form-fields" onSubmit={submit}>
          {kind === "request" ? (
            <>
              <PermissionRequestFields
                scope={scope}
                setScope={setScope}
                person={person}
                locked={snapshot.mode === "live"}
                setPerson={setPerson}
                operation={operation}
                setOperation={setOperation}
                purpose={purpose}
                setPurpose={setPurpose}
              />
              {snapshot.mode === "live" && (
                <Input
                  label="资源编号（可选）"
                  value={target}
                  onChange={setTarget}
                  maxLength={80}
                  placeholder="留空时申请项目范围"
                />
              )}
            </>
          ) : (
            <>
              <div className="form-field">
                <span>{kind === "policy" ? "适用范围" : "所属项目"}</span>
                <SelectControl
                  label="适用范围"
                  value={scope}
                  onChange={pickScope}
                  options={
                    kind === "policy"
                      ? [{ value: "", label: "平台默认" }, ...projects]
                      : projects
                  }
                />
              </div>
              {kind === "signal" ? (
                <>
                  <div className="form-field">
                    <span>监控服务</span>
                    <SelectControl
                      label="监控服务"
                      value={chosen?.code ?? ""}
                      onChange={setTarget}
                      options={assets.map((r) => ({
                        value: r.code,
                        label: r.name,
                      }))}
                    />
                  </div>
                  <div className="form-field">
                    <span>告警级别</span>
                    <SelectControl
                      label="模拟告警级别"
                      value={level}
                      onChange={setLevel}
                      options={[
                        { value: "关键", label: "关键 · 企业微信" },
                        { value: "紧急", label: "紧急 · 企业微信和语音电话" },
                      ]}
                    />
                  </div>
                  <Textarea
                    label="异常观测"
                    value={purpose}
                    onChange={setPurpose}
                    maxLength={400}
                    placeholder="补充本次观测结果（选填）"
                  />
                </>
              ) : (
                <>
                  <Input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]+"
                    isRequired
                    label="关键告警接手时限（分钟）"
                    value={keyTime}
                    onChange={setKeyTime}
                  />
                  <Input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]+"
                    isRequired
                    label="紧急告警接手时限（分钟）"
                    value={urgentTime}
                    onChange={setUrgentTime}
                  />
                </>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
        </form>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" disabled={busy} onClick={close}>
          取消
        </Button>
        <Button
          type="submit"
          form="ops-action-form"
          disabled={busy || (kind === "signal" && !chosen)}
        >
          {kind === "request"
            ? "提交申请"
            : kind === "signal"
              ? "生成演练告警"
              : "保存策略"}
        </Button>
      </ModalFooter>
    </Modal>
  );
}

interface RequestFieldsProps {
  scope: string;
  setScope: (v: string) => void;
  person: string;
  locked?: boolean;
  setPerson: (v: string) => void;
  operation: string;
  setOperation: (v: string) => void;
  purpose: string;
  setPurpose: (v: string) => void;
}
export function PermissionRequestFields({
  scope,
  setScope,
  person,
  setPerson,
  locked,
  operation,
  setOperation,
  purpose,
  setPurpose,
}: RequestFieldsProps) {
  return (
    <>
      <Input
        label="项目编号"
        value={scope}
        onChange={setScope}
        isRequired
        maxLength={80}
        placeholder="输入已知项目编号"
      />
      <Input
        label="申请人"
        isReadOnly={locked}
        value={person}
        onChange={setPerson}
        isRequired
        maxLength={40}
      />
      <div className="form-field">
        <span>申请操作</span>
        <SelectControl
          label="申请操作"
          value={operation}
          onChange={setOperation}
          options={actions.map((value) => ({ value, label: value }))}
        />
      </div>
      <Textarea
        label="申请用途"
        value={purpose}
        onChange={setPurpose}
        maxLength={200}
        isRequired
        placeholder="说明工作事项与所需权限"
      />
    </>
  );
}

export function GrantForm({
  snapshot,
  send,
  busy,
  close,
}: {
  snapshot: Snapshot;
  send: Send;
  busy: boolean;
  close: () => void;
}) {
  const members = snapshot.station.members ?? [],
    projects = snapshot.data.projects;
  const [member, setMember] = useState(members[0] ?? ""),
    [project, setProject] = useState(projects[0]?.id ?? ""),
    [target, setTarget] = useState(""),
    [operation, setOperation] = useState("查询项目服务"),
    [effect, setEffect] = useState("allow"),
    [minutes, setMinutes] = useState(""),
    [error, setError] = useState("");
  const choices = [
    "查询项目服务",
    "处置项目服务",
    "查阅项目费用",
    "查阅项目审计",
    "治理指定对象",
    "切换恢复对象",
    "原地恢复",
    "整机操作",
  ];
  return (
    <Modal
      isOpen
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
      aria-label="直接授权"
    >
      <ModalHeader
        title="直接授权"
        description="按成员、项目、资源和动作登记授权或限制。"
        closeLabel="关闭窗口"
      />
      <ModalBody>
        <form
          id="grant-form"
          className="form-fields"
          onSubmit={async (e) => {
            e.preventDefault();
            const duration = Number(minutes);
            if (
              !member ||
              !project ||
              (minutes &&
                (!Number.isSafeInteger(duration) ||
                  duration < 1 ||
                  duration > 525600))
            ) {
              setError("请填写有效的成员、项目和授权时长。");
              return;
            }
            if (
              await send("directGrant", {
                member,
                project,
                target: target.trim() || project,
                operation,
                effect,
                ...(minutes ? { expires: Date.now() + duration * 60000 } : {}),
              })
            )
              close();
          }}
        >
          <div className="form-field">
            <span>成员</span>
            <SelectControl
              label="授权成员"
              value={member}
              onChange={setMember}
              options={members.map((v) => ({ value: v, label: v }))}
            />
          </div>
          <div className="form-field">
            <span>项目</span>
            <SelectControl
              label="授权项目"
              value={project}
              onChange={setProject}
              options={projects.map((p) => ({ value: p.id, label: p.name }))}
            />
          </div>
          <Input
            label="资源编号"
            value={target}
            onChange={setTarget}
            placeholder={project}
            maxLength={80}
          />
          <div className="form-field">
            <span>操作</span>
            <SelectControl
              label="授权动作"
              value={operation}
              onChange={setOperation}
              options={choices.map((v) => ({ value: v, label: v }))}
            />
          </div>
          <div className="form-field">
            <span>权限效果</span>
            <SelectControl
              label="权限效果"
              value={effect}
              onChange={setEffect}
              options={[
                { value: "allow", label: "允许" },
                { value: "deny", label: "限制" },
              ]}
            />
          </div>
          <Input
            label="有效分钟数"
            value={minutes}
            onChange={setMinutes}
            placeholder="留空表示持续有效"
            maxLength={6}
          />
          {error && <p role="alert">{error}</p>}
        </form>
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" onClick={close} disabled={busy}>
          取消
        </Button>
        <Button type="submit" form="grant-form" disabled={busy}>
          确认授权
        </Button>
      </ModalFooter>
    </Modal>
  );
}
