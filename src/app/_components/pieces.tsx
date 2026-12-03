import type { ReactNode } from "react";
import { RiArrowLeftSLine, RiArrowRightSLine, RiInbox2Line } from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import { Chip, type ChipColor } from "@/components/base/badges/chip";
import { Select, SelectItem } from "@/components/base/select/select";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import {
  Table,
  TableHeader,
  TableColumn,
  TableBody,
  TableRow,
  TableCell,
} from "@/components/base/table/table";
import { cx } from "@/utils/cx";
import type { Tone } from "@/domain/model";

const colors: Record<Tone, ChipColor> = {
  good: "lime",
  warn: "orange",
  bad: "rose",
  info: "blue",
  muted: "soft",
};
export function Status({
  children,
  tone = "muted",
  dot = false,
}: {
  children: ReactNode;
  tone?: Tone;
  dot?: boolean;
}) {
  return (
    <Chip
      variant="caption"
      color={colors[tone]}
      className={cx("status", "s-" + tone)}
    >
      {dot && <i aria-hidden />}
      {children}
    </Chip>
  );
}

type Option = { value: string; label: string };
export function SelectControl({
  label,
  value,
  onChange,
  options,
  icon,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Option[];
  icon?: ReactNode;
}) {
  const key = (v: string) => v || "__all__";
  return (
    <Select
      aria-label={label}
      selectedKey={key(value)}
      size="sm"
      className="ops-select"
      onSelectionChange={(id) => {
        if (id != null) onChange(id === "__all__" ? "" : String(id));
      }}
      renderValue={
        <span className="select-value">
          {icon}
          {options.find((o) => o.value === value)?.label}
        </span>
      }
    >
      {options.map((o) => (
        <SelectItem key={key(o.value)} id={key(o.value)} textValue={o.label}>
          {o.label}
        </SelectItem>
      ))}
    </Select>
  );
}

export function Segments({
  items,
  value,
  onChange,
  label,
}: {
  items: string[];
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <SegmentedControl
      aria-label={label}
      selectedKeys={[value]}
      className="ops-segments"
      onSelectionChange={(keys) => {
        const [first] = keys;
        if (first != null) onChange(String(first));
      }}
    >
      {items.map((item) => (
        <SegmentedControlItem id={item} key={item}>
          {item}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

export type DataRow = { id: string; label: string; cells: ReactNode[] };
export function RecordPager({page,pages,change}:{page:number;pages:number;change:(page:number)=>void}) {
  if (pages<=1) return null;
  return <div className="pager">
    <Button size="xs" variant="secondary" leadingIcon={RiArrowLeftSLine} iconOnly aria-label="上一页"
      disabled={page===0} onClick={()=>change(page-1)}/>
    {page+1} / {pages}
    <Button size="xs" variant="secondary" leadingIcon={RiArrowRightSLine} iconOnly aria-label="下一页"
      disabled={page>=pages-1} onClick={()=>change(page+1)}/>
  </div>;
}

export function RecordTable({
  label,
  headings,
  rows,
  open,
  className,
  columnClasses,
}: {
  label: string;
  headings: string[];
  rows: DataRow[];
  open?: (id: string) => void;
  className?: string;
  columnClasses?: readonly string[];
}) {
  return (
    <Table
      aria-label={label}
      size="sm"
      className={cx("ops-table", className)}
      containerClassName="ops-table-scroll"
      onRowAction={open ? (id) => open(String(id)) : undefined}
    >
      <TableHeader>
        {headings.map((name, i) => (
          <TableColumn key={name} id={name} isRowHeader={i === 0} className={columnClasses?.[i]}>
            {name}
          </TableColumn>
        ))}
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.id} id={row.id} textValue={row.label}>
            {row.cells.map((cell, i) => (
              <TableCell key={headings[i]} className={columnClasses?.[i]}>{cell}</TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function EmptyState({
  title = "暂无匹配记录",
  detail = "可切换项目或调整筛选条件。",
}: {
  title?: string;
  detail?: string;
}) {
  return (
    <div className="empty-state">
      <RiInbox2Line size={25} />
      <strong>{title}</strong>
      <span>{detail}</span>
    </div>
  );
}
export function InfoPairs({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="pairs">
      {items.map(([k, v], i) => (
        <div key={k + "/" + i}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
export function Brand({ collapsed }: { collapsed: boolean }) {
  return (
    <div className="brand">
      <img
        src="/mark.svg"
        width={36}
        height={36}
        alt={collapsed ? "云巡" : ""}
      />
      {!collapsed && (
        <div>
          <strong>云巡</strong>
          <small>运维工作台</small>
        </div>
      )}
    </div>
  );
}
export function Avatar({ name }: { name: string }) {
  const palette = ["mint", "lilac", "peach", "blue"];
  return (
    <span
      className={cx(
        "avatar",
        "a-" + palette[(name.charCodeAt(0) || 0) % palette.length],
      )}
      aria-hidden
    >
      {name.slice(-1)}
    </span>
  );
}
