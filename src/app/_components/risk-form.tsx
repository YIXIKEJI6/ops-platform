"use client";
import { useState } from "react";
import { Button } from "@/components/base/buttons/button";
import { Input } from "@/components/base/input/input";
import {
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
} from "@/components/base/modal/modal";
import type { Resource, RiskSettings } from "@/domain/model";
import type { Send } from "./catalog";
import { SelectControl } from "./pieces";

export function RiskForm({
  row,
  members,
  send,
  busy,
  close,
}: {
  row: Resource;
  members: string[];
  send: Send;
  busy: boolean;
  close: () => void;
}) {
  const [initial] = useState(row.riskScope!),
    [values, setValues] = useState(initial.settings),
    [error, setError] = useState("");
  const set = (k: keyof RiskSettings, v: string | number | undefined) =>
    setValues((x) => ({ ...x, [k]: v }));
  const people = [
    { value: "", label: "待指定" },
    ...members.map((value) => ({ value, label: value })),
  ];
  return (
    <Modal
      isOpen
      aria-label="配置停服风险监测"
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <ModalHeader
        title="配置停服风险监测"
        description={row.project + " · " + row.code}
        closeLabel="关闭窗口"
      />
      <ModalBody>
        <form
          id="risk-form"
          className="form-fields"
          onSubmit={async (e) => {
            e.preventDefault();
            setError("");
            for (const k of [
              "intervalSeconds",
              "validSeconds",
              "windowDays",
            ] as const)
              if (
                values[k] !== undefined &&
                (!Number.isSafeInteger(values[k]) ||
                  values[k]! < 1 ||
                  (k === "windowDays" &&
                    !Number.isSafeInteger(values[k]! * 86400000)))
              ) {
                setError("请填写有效的正整数天数和秒数。");
                return;
              }
            if (
              await send("riskScope", {
                project: row.project,
                target: row.code,
                expected: initial.revision,
                settings: values,
              })
            )
              close();
          }}
        >
          <div className="form-field">
            <span>监测对象</span>
            <SelectControl
              label="监测对象类型"
              value={values.scopeType || ""}
              onChange={(v) => set("scopeType", v || undefined)}
              options={[
                { value: "", label: "待指定" },
                { value: "instance", label: "云实例" },
                { value: "account", label: "云账号" },
              ]}
            />
          </div>
          {(
            [
              ["intervalSeconds", "巡检周期（秒）"],
              ["validSeconds", "数据有效时长（秒）"],
              ["windowDays", "到期提前提醒窗口（天）"],
            ] as const
          ).map(([key, label]) => (
            <Input
              key={key}
              label={label}
              value={values[key] === undefined ? "" : String(values[key])}
              onChange={(s) => {
                if (/^\d*$/.test(s)) set(key, s ? Number(s) : undefined);
              }}
              maxLength={8}
            />
          ))}
          {(
            [
              ["owner", "责任人"],
              ["backup", "后备值守"],
            ] as const
          ).map(([k, label]) => (
            <div key={k} className="form-field">
              <span>{label}</span>
              <SelectControl
                label={label}
                value={values[k] || ""}
                onChange={(v) => set(k, v || undefined)}
                options={people}
              />
            </div>
          ))}
          <p>
            设置齐全，且两名成员均有此对象的查看和接手权限后，监测会自动启用。
          </p>
          {error && <p role="alert">{error}</p>}
        </form>
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" disabled={busy} onClick={close}>
          取消
        </Button>
        <Button type="submit" form="risk-form" disabled={busy}>
          保存范围配置
        </Button>
      </ModalFooter>
    </Modal>
  );
}
