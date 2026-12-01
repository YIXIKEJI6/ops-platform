"use client";
import { useState, type ReactNode } from "react";
import { RiArrowDownSLine, RiArrowRightLine, RiExternalLinkLine } from "@remixicon/react";
import { Button, ButtonLink, buttonStyles } from "@/components/base/buttons/button";
import { Dropdown, DropdownPopover, DropdownTrigger } from "@/components/base/dropdown/dropdown";
import {
  MENU_ITEM,
  MENU_ITEM_COMPACT,
  MENU_ITEM_INTERACTIVE,
  MENU_POPOVER_COMPACT,
} from "@/components/base/dropdown/menu-styles";
import { cx } from "@/utils/cx";
import type { Incident } from "@/domain/model";
import { billingIncident } from "@/domain/monitoring";
import { Status } from "./pieces";

import { billingSectionId } from "@/domain/project-scope";
export const billingTitle = "阿里云费用与续费";
const consoleOrigin = "https://billing-cost.console.aliyun.com";
const billDetail = "/finance/expense-report/expense-detail-by-instance";
const shortcuts = [
  ["月账单概览", "/finance/month-bill/account"],
  ["待续费资源", "/renew/manual"],
] as const;
const moreLinks = [
  ["账号账单明细", billDetail + "?StatisticItem=ACCOUNT&StatisticCycle=MONTHLY"],
  ["按资源查账单", billDetail + "?StatisticItem=RESOURCE&StatisticCycle=MONTHLY"],
  ["资金账户", "/fortune/billing-account"],
] as const;
export const billingSearchLabels = [
  billingTitle, "费用与风险", ...[...shortcuts, ...moreLinks].map(([label]) => label),
];

export function BillingShortcuts({ alerts, showAlerts, precheck }: {
  alerts: Incident[];
  showAlerts: () => void;
  precheck?: ReactNode;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const scoped = alerts.filter(billingIncident);
  const count = (test: (a: Incident) => boolean) => new Set(scoped.filter(test).map((a) => a.target)).size;
  const renewals = count((a) => a.monitoring?.metric === "renewal" || a.rule === "实例到期");
  const arrears = count((a) => a.monitoring?.metric === "arrears" || a.rule === "云侧欠费");
  const balance = count((a) => a.monitoring?.metric === "balance" &&
    !scoped.some((x) => x.target === a.target && x.monitoring?.metric === "arrears"));
  const gaps = count((a) => a.monitoring?.metric === "billingGap");
  return (
    <section
      id={billingSectionId}
      className="billing-shortcuts"
      aria-labelledby="aliyun-billing-title"
      tabIndex={-1}
    >
      <div className="panel-heading billing-summary">
          <h2 id="aliyun-billing-title">{billingTitle}</h2>
          {renewals > 0 && <Status tone="warn">待续费 {renewals} 项</Status>}
          {arrears > 0 && <Status tone="bad">欠费 {arrears} 个账号</Status>}
          {balance > 0 && <Status tone="warn">额度不足 {balance} 个账号</Status>}
          {gaps > 0 && <Status tone="warn">数据待核对 {gaps} 个账号</Status>}
          {scoped.length > 0 && <Button size="xs" variant="ghost" trailingIcon={RiArrowRightLine}
            onClick={showAlerts}>查看告警</Button>}
      </div>
      <div className="tools">
        {shortcuts.map(([label, path]) => (
          <ButtonLink
            key={path}
            href={consoleOrigin + path}
            target="_blank"
            rel="noopener noreferrer"
            size="small"
            variant="secondary"
            trailingIcon={RiExternalLinkLine}
          >
            {label}
          </ButtonLink>
        ))}
        <Dropdown isOpen={moreOpen} onOpenChange={setMoreOpen}>
          <DropdownTrigger
            aria-label="更多阿里云入口"
            className={cx(buttonStyles.base, buttonStyles.size.small, buttonStyles.variant.secondary)}
          >
            <span className={buttonStyles.label.small}>更多</span>
            <RiArrowDownSLine className={buttonStyles.icon.small} aria-hidden />
          </DropdownTrigger>
          <DropdownPopover
            aria-label="更多阿里云链接"
            placement="bottom end"
            className={cx("w-44", MENU_POPOVER_COMPACT)}
          >
            {moreLinks.map(([label, path]) => (
              <a
                key={path}
                href={consoleOrigin + path}
                target="_blank"
                rel="noopener noreferrer"
                className={cx(MENU_ITEM, MENU_ITEM_COMPACT, MENU_ITEM_INTERACTIVE, "justify-between text-body-medium")}
                onClick={() => setMoreOpen(false)}
              >
                {label}
                <RiExternalLinkLine className="size-4 shrink-0" aria-hidden />
              </a>
            ))}
          </DropdownPopover>
        </Dropdown>
      </div>
      {precheck && <div className="billing-precheck">{precheck}</div>}
    </section>
  );
}
