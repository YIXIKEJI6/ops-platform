"use client";

import { type ComponentType, type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { RiArrowDownSLine, RiMenuLine, RiMoonLine, RiPaletteLine, RiSideBarFill, RiSunLine } from "@remixicon/react";

import { IconButton } from "@/components/base/buttons/icon-button";
import { Drawer, DrawerBody, DrawerHeader, DrawerTrigger } from "@/components/base/drawer/drawer";
import { ScrollFade, useScrollFade } from "@/components/foundations/scroll-fade/scroll-fade";
import { AppearancePanel } from "@/components/lii/appearance-panel/appearance-panel";
import { useAppearance } from "@/components/lii/theme/appearance-provider";
import { UserMenu, type UserMenuAction, type UserMenuUser } from "@/components/lii/user-menu/user-menu";
import { cx } from "@/utils/cx";

export type AppShellNavItem = {
  key: string;
  label: string;
  href: string;
  group?: string;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;
  badge?: ReactNode;
};

type SidebarSlot = ReactNode | ((collapsed: boolean) => ReactNode);

export type AppShellProps = {
  brand: SidebarSlot;
  navigation: readonly AppShellNavItem[];
  currentPath: string;
  onNavigate?: (href: string, item: AppShellNavItem) => void;
  user?: UserMenuUser;
  userActions?: readonly UserMenuAction[];
  header?: ReactNode;
  headerActions?: ReactNode;
  sidebarFooter?: SidebarSlot;
  sidebarHeader?: SidebarSlot;
  /** 组合现成侧栏；折叠由该组件管理，移动端关闭交还宿主抽屉。 */
  renderSidebar?: (options: { mobile: boolean; onClose: () => void }) => ReactNode;
  navigationVariant?: "application" | "documentation";
  /** 固定展开桌面导航，隐藏折叠入口及布局切换选项。 */
  sidebarCollapsible?: boolean;
  children: ReactNode;
};

function slot(content: SidebarSlot, collapsed: boolean) {
  return typeof content === "function" ? content(collapsed) : collapsed ? null : content;
}

export function AppShell({
  brand,
  navigation,
  currentPath,
  onNavigate,
  user,
  userActions,
  header,
  headerActions,
  sidebarFooter,
  sidebarHeader,
  renderSidebar,
  navigationVariant = "application",
  sidebarCollapsible = true,
  children,
}: AppShellProps) {
  const { preferences, update } = useAppearance();
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const mainId = useId();
  const fade = useScrollFade();
  const collapsed = sidebarCollapsible && preferences.layout === "compact";
  const brandContent = slot(brand, collapsed);
  const sidebarHeaderContent = slot(sidebarHeader, collapsed);
  const sidebarFooterContent = slot(sidebarFooter, collapsed);
  const currentPage = navigation.find(({ href }) => href === currentPath);
  const navigationGroups = useMemo(() => {
    const groups = new Map<string, AppShellNavItem[]>();
    for (const item of navigation) {
      const name = item.group ?? "";
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name)!.push(item);
    }
    return Array.from(groups, ([name, items]) => ({ name, items }));
  }, [navigation]);

  useEffect(() => {
    setNavigationOpen(false);
    if (currentPage?.group) {
      setCollapsedGroups((current) => {
        if (!current.has(currentPage.group!)) return current;
        const next = new Set(current);
        next.delete(currentPage.group!);
        return next;
      });
    }
  }, [currentPath, currentPage?.group]);

  const rows = (compact: boolean, surface: "desktop" | "drawer") => (
    <nav aria-label="主导航" className="flex min-w-0 flex-col gap-1">
      {navigationGroups.map(({ name, items }, index) => {
        const expanded = compact || !name || !collapsedGroups.has(name);
        const groupId = `${mainId}-${surface}-group-${index}`;
        return <div key={name} role={name ? "group" : undefined} aria-label={name || undefined} className={cx("min-w-0", name && index > 0 && "mt-4")}>
          {name && !compact && <button
            type="button"
            aria-expanded={expanded}
            aria-controls={groupId}
            onClick={() => setCollapsedGroups((current) => {
              const next = new Set(current);
              if (next.has(name)) next.delete(name);
              else next.add(name);
              return next;
            })}
            className="mb-1 flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-caption-1-semibold text-text-primary outline-none hover:bg-background-secondary-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring"
          >
            <span className="flex-1 text-start">{name}</span>
            <span className="text-caption-1-regular text-text-tertiary">{items.length}</span>
            <RiArrowDownSLine className={cx("lii-nav-group-indicator size-4 text-text-tertiary", !expanded && "-rotate-90")} aria-hidden />
          </button>}
          <div id={groupId} className="lii-nav-group-panel" data-expanded={expanded} inert={!expanded} aria-hidden={!expanded}>
            <div className={cx("flex min-h-0 min-w-0 flex-col gap-1 overflow-hidden", navigationVariant === "documentation" && !compact && name && "ms-3 border-s border-separator-border ps-3")}>
              {items.map((item) => {
                const selected = currentPath === item.href;
                const Icon = item.icon;
                return (
                  <a
                    key={item.key}
                    href={item.href}
                    aria-current={selected ? "page" : undefined}
                    aria-label={item.label}
                    title={compact ? item.label : undefined}
                    onClick={(event) => {
                      if (
                        event.defaultPrevented ||
                        event.button !== 0 ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey
                      )
                        return;
                      setNavigationOpen(false);
                      if (onNavigate) {
                        event.preventDefault();
                        onNavigate(item.href, item);
                      }
                    }}
                    className={cx(
                      "flex min-h-9 min-w-0 items-center gap-2 rounded-2lg p-2 text-body-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-border-focus-ring",
                      selected && navigationVariant === "documentation" && !compact
                        ? "bg-accent-50 text-accent-700"
                        : selected
                        ? "bg-linear-to-b from-accent-500 to-accent-600 text-text-white shadow-nav-selected"
                        : "text-text-secondary hover:bg-background-secondary-hover",
                      compact && "justify-center gap-0",
                    )}
                  >
                    {(navigationVariant !== "documentation" || compact) && <Icon className="size-5 shrink-0" aria-hidden />}
                    <span className="lii-nav-label min-w-0 flex-1 truncate" data-collapsed={compact} aria-hidden={compact || undefined}>{item.label}</span>
                    {item.badge != null && <span className="lii-nav-label shrink-0 text-caption-1-medium" data-collapsed={compact} aria-hidden={compact || undefined}>{item.badge}</span>}
                  </a>
                );
              })}
            </div>
          </div>
        </div>;
      })}
    </nav>
  );

  return (
    <div data-sidebar-collapsible={sidebarCollapsible} data-sidebar-composed={!!renderSidebar} className="lii-shell flex h-dvh w-full gap-4 overflow-hidden bg-background-full p-2 sm:p-3">
      <a
        href={`#${mainId}`}
        className="sr-only z-50 rounded-2lg bg-background-primary-default p-3 text-body-medium text-text-primary focus:not-sr-only focus:absolute"
      >
        跳到主要内容
      </a>
      {renderSidebar ? <div className="hidden h-full shrink-0 lg:block" data-lii-composed-sidebar>
        {renderSidebar({ mobile: false, onClose: () => setNavigationOpen(false) })}
      </div> : <aside
        aria-label="侧边栏"
        className={cx(
          "lii-desktop-sidebar hidden h-full shrink-0 flex-col gap-4 overflow-hidden rounded-3xl border border-border-button-white bg-background-secondary-default p-3 shadow-sidebar lg:flex",
          collapsed ? "w-[76px]" : "w-[260px]",
        )}
      >
        <div className={cx("flex shrink-0 items-center justify-between gap-2", collapsed && "flex-col")}>
          {brandContent && <div className="min-w-0 max-w-full">{brandContent}</div>}
          {sidebarCollapsible && <IconButton
            icon={RiSideBarFill}
            size="small"
            aria-label={collapsed ? "展开导航" : "收起导航"}
            title={collapsed ? "展开导航" : "收起导航"}
            aria-expanded={!collapsed}
            onClick={() => update({ layout: collapsed ? "default" : "compact" })}
          />}
        </div>
        {sidebarHeaderContent && <div className="min-w-0 shrink-0">{sidebarHeaderContent}</div>}
        <div className="-m-1 min-h-0 flex-1 overflow-y-auto p-1">{rows(collapsed, "desktop")}</div>
        {sidebarFooterContent && <div className="min-w-0 shrink-0">{sidebarFooterContent}</div>}
      </aside>}
      <div className="lii-workspace flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-2 px-2 pb-3 sm:px-4">
          <div className="flex min-w-0 items-center gap-2 text-body-medium text-text-primary">
            <DrawerTrigger isOpen={navigationOpen} onOpenChange={setNavigationOpen}>
              <IconButton
                icon={RiMenuLine}
                aria-label="打开导航"
                className={cx((renderSidebar || !sidebarCollapsible || preferences.layout !== "full") && "lg:hidden")}
              />
              <Drawer placement="start" size="sm" overlayClassName="lii-drawer-overlay" aria-label="主导航">
                <DrawerHeader title="导航" closeLabel="关闭导航" />
                <DrawerBody>
                  {renderSidebar ? renderSidebar({ mobile: true, onClose: () => setNavigationOpen(false) }) : <>
                  <div className="mb-6">{slot(brand, false)}</div>
                  {sidebarHeader && <div className="mb-4">{slot(sidebarHeader, false)}</div>}
                  {rows(false, "drawer")}
                  {sidebarFooter && <div className="mt-6">{slot(sidebarFooter, false)}</div>}
                  </>}
                </DrawerBody>
              </Drawer>
            </DrawerTrigger>
            <div className="min-w-0 truncate">{header ?? currentPage?.label}</div>
          </div>
          <div className="ms-auto flex shrink-0 items-center gap-2">
            {headerActions}
            <DrawerTrigger isOpen={appearanceOpen} onOpenChange={setAppearanceOpen}>
              <IconButton icon={RiPaletteLine} aria-label="外观设置" title="外观设置" />
              <AppearancePanel open={appearanceOpen} onOpenChange={setAppearanceOpen} showLayoutControls={sidebarCollapsible && !renderSidebar} showSidebarControls={!renderSidebar} />
            </DrawerTrigger>
            <IconButton
              icon={preferences.mode === "dark" ? RiSunLine : RiMoonLine}
              aria-label={preferences.mode === "dark" ? "切换至浅色模式" : "切换至深色模式"}
              title={preferences.mode === "dark" ? "切换至浅色模式" : "切换至深色模式"}
              onClick={(event) => update({ mode: preferences.mode === "dark" ? "light" : "dark" }, {
                element: event.currentTarget,
                origin: event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : null,
              })}
            />
            {user && <UserMenu user={user} actions={userActions} />}
          </div>
        </header>
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <main
            id={mainId}
            tabIndex={-1}
            onScroll={fade.onScroll}
            className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-2 pb-6 outline-none sm:px-4"
          >
            <div className="lii-content mx-auto flex w-full flex-col gap-6 py-3">{children}</div>
          </main>
          <ScrollFade progress={fade.progress} surfaceClassName="from-background-full" />
        </div>
      </div>
    </div>
  );
}
