"use client";
import { RiCheckLine, RiRestartLine } from "@remixicon/react";

import { Button } from "@/components/base/buttons/button";
import { IconButton } from "@/components/base/buttons/icon-button";
import { RadioGroup } from "@/components/base/radio/radio";
import { RadioCard } from "@/components/base/radio/radio-card";
import { useAppearance } from "@/components/lii/theme/appearance-provider";
import { Drawer, DrawerBody, DrawerFooter, DrawerHeader } from "@/components/base/drawer/drawer";
import { type Appearance, normalizeAppearance, PRESET_OPTIONS } from "@/components/lii/theme/appearance";
import { cx } from "@/utils/cx";

type Axis = Exclude<keyof Appearance, "mode">;
type Option = { value: string; label: string };

function Preview({ axis, value }: { axis: Axis; value: string }) {
  if (axis === "preset") return <span className="lii-appearance-swatch" data-swatch={value} />;
  if (axis === "font")
    return (
      <span className="lii-appearance-font-preview" data-font-preview={value}>
        Aa
      </span>
    );
  if (axis === "radius") return <span className="lii-appearance-corner" data-radius-preview={value} />;
  if (axis === "density")
    return (
      <span className="lii-appearance-lines" data-density-preview={value}>
        <i />
        <i />
        <i />
        <i />
      </span>
    );
  return (
    <span className="lii-appearance-mini" data-preview-axis={axis} data-preview-value={value}>
      <span className="lii-appearance-mini-nav">
        <i />
        <i />
        <i />
      </span>
      <span className="lii-appearance-mini-content">
        <i />
        <i />
        <span />
      </span>
    </span>
  );
}

function Choices({
  axis,
  title,
  options,
  columns,
  hint,
}: {
  axis: Axis;
  title: string;
  options: readonly Option[];
  columns: string;
  hint?: string;
}) {
  const { preferences, update } = useAppearance();
  const defaultValue = normalizeAppearance(null)[axis];
  return (
    <section className="flex flex-col gap-3" aria-label={title}>
      <div className="flex items-center gap-2">
        <h3 className="text-headline-medium">{title}</h3>
        <IconButton
          icon={RiRestartLine}
          size="small"
          aria-label={`重置${title}`}
          title={`重置${title}`}
          disabled={preferences[axis] === defaultValue}
          onClick={() => update({ [axis]: defaultValue })}
        />
      </div>
      <RadioGroup
        aria-label={`选择${title}`}
        value={preferences[axis]}
        onChange={(value) => update({ [axis]: value } as Partial<Appearance>)}
        className={cx("grid gap-3", columns)}
      >
        {options.map(({ value, label }) => (
          <RadioCard
            key={value}
            value={value}
            aria-label={`${title}：${label}`}
            className={({ isSelected, isFocusVisible }) =>
              cx(
                "lii-appearance-option",
                isSelected && "border-border-focus-ring ring-1 ring-border-focus-ring",
                isFocusVisible && "outline-2 outline-offset-4 outline-border-focus-ring",
              )
            }
            title={
              <span className="lii-appearance-option-body">
                <span className="lii-appearance-option-preview" aria-hidden>
                  <Preview axis={axis} value={value} />
                </span>
                <span className="lii-appearance-option-label">{label}</span>
                {preferences[axis] === value && (
                  <span className="lii-appearance-option-check bg-accent-600 text-text-white" aria-hidden>
                    <RiCheckLine className="size-3.5" />
                  </span>
                )}
              </span>
            }
          />
        ))}
      </RadioGroup>
      {hint && <p className="text-body-2-regular text-text-tertiary">{hint}</p>}
    </section>
  );
}

export function AppearancePanel({ open, onOpenChange, showLayoutControls = true, showSidebarControls = true }: { open: boolean; onOpenChange: (open: boolean) => void; showLayoutControls?: boolean; showSidebarControls?: boolean }) {
  const { reset, storageError } = useAppearance();
  return (
    <Drawer
      isOpen={open}
      onOpenChange={onOpenChange}
      aria-label="外观设置"
      size="lg"
      overlayClassName="lii-drawer-overlay lii-appearance-overlay"
    >
      <DrawerHeader
        title="外观设置"
        closeLabel="关闭外观设置"
        description="即时预览并自动保存。深浅模式通过顶栏太阳／月亮按钮切换。"
      />
      <DrawerBody className="flex flex-col gap-6">
        <Choices axis="preset" title="颜色预设" options={PRESET_OPTIONS} columns="grid-cols-2 sm:grid-cols-4" />
        <Choices
          axis="font"
          title="字体"
          options={[
            { value: "auto", label: "Auto" },
            { value: "sans", label: "Sans" },
            { value: "serif", label: "Serif" },
          ]}
          columns="grid-cols-3"
          hint="Auto 跟随预设；Anthropic 使用衬线字体。中文采用本机适配字体，代码保持等宽。"
        />
        <Choices
          axis="radius"
          title="圆角"
          options={[
            { value: "auto", label: "Auto" },
            { value: "0", label: "0" },
            { value: "0.3", label: "0.3" },
            { value: "0.5", label: "0.5" },
            { value: "0.75", label: "0.75" },
            { value: "1.0", label: "1.0" },
          ]}
          columns="grid-cols-3 sm:grid-cols-6"
          hint="Auto 跟随预设；数字表示控件基础圆角（rem），头像与胶囊保持原样。"
        />
        <Choices
          axis="density"
          title="密度"
          options={[
            { value: "compact", label: "紧凑" },
            { value: "default", label: "默认" },
            { value: "spacious", label: "宽松" },
            { value: "large", label: "超大" },
          ]}
          columns="grid-cols-2 sm:grid-cols-4"
        />
        {showSidebarControls && <Choices
          axis="sidebar"
          title="侧边栏"
          options={[
            { value: "inset", label: "内嵌" },
            { value: "floating", label: "浮动" },
            { value: "standard", label: "侧边栏" },
          ]}
          columns="grid-cols-3"
          hint="桌面侧栏样式；窄屏继续使用抽屉导航。"
        />}
        {showLayoutControls && <Choices
          axis="layout"
          title="布局"
          options={[
            { value: "default", label: "默认" },
            { value: "compact", label: "紧凑" },
            { value: "full", label: "全屏布局" },
          ]}
          columns="grid-cols-3"
          hint="默认展开导航，紧凑仅保留图标，全屏布局通过顶栏菜单打开导航。"
        />}
        {showLayoutControls && <Choices
          axis="width"
          title="内容宽度"
          options={[
            { value: "full", label: "全宽" },
            { value: "centered", label: "居中" },
          ]}
          columns="grid-cols-2"
        />}
      </DrawerBody>
      <DrawerFooter className="items-center justify-between border-t border-separator-border pt-4">
        <p className="text-body-2-regular text-text-tertiary" role="status">
          {storageError
            ? "浏览器未能保存偏好，本次调整仍然有效。"
            : "自动保存 · 仅影响当前浏览器；恢复默认会保留深浅模式"}
        </p>
        <Button variant="secondary" leadingIcon={RiRestartLine} onClick={reset}>
          恢复外观默认
        </Button>
      </DrawerFooter>
    </Drawer>
  );
}
