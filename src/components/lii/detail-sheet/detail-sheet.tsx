"use client";

import type { ReactNode } from "react";
import { RiArrowLeftLine } from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import { Drawer, DrawerHeader, DrawerBody, DrawerFooter, type DrawerProps } from "@/components/base/drawer/drawer";
import { Tabs, type TabsProps } from "@/components/base/tabs/tabs";
import { cx } from "@/utils/cx";

export interface DetailSheetProps {
  open:boolean;
  onOpenChange:(open:boolean)=>void;
  title:ReactNode;
  titleAction?:ReactNode;
  description?:ReactNode;
  status?:ReactNode;
  /** 标签列表等导航。使用 tabs 时可直接传入官方 TabList/Tab。 */
  navigation?:ReactNode;
  /** 传入受控 selectedKey / onSelectionChange；children 中放对应的 TabPanel。 */
  tabs?:Pick<TabsProps,"selectedKey"|"onSelectionChange"|"defaultSelectedKey"|"keyboardActivation">;
  footer?:ReactNode;
  onBack?:()=>void;
  backLabel?:string;
  closeLabel?:string;
  size?:DrawerProps["size"];
  isDismissable?:boolean;
  isKeyboardDismissDisabled?:boolean;
  className?:string;
  overlayClassName?:string;
  children:ReactNode;
}

/** 通用右侧详情。Drawer 在 Tabs 外层，避免 collection 的隐藏树重复挂载 portal。
 *  焦点约束、Escape 和关闭后焦点归还由官方 Drawer / React Aria 管理。
 *  页面只挂载一个宿主外壳与 AppearanceProvider。
 */
export function DetailSheet({open,onOpenChange,title,titleAction,description,status,navigation,tabs,footer,onBack,backLabel="返回",closeLabel="关闭详情",size="lg",isDismissable=true,isKeyboardDismissDisabled,className,overlayClassName,children}:DetailSheetProps) {
  const content=<>
    <DrawerHeader title={<span className="flex min-w-0 flex-wrap items-center gap-3"><span className="min-w-0 break-words">{title}</span>{status}</span>}
      titleAction={titleAction} description={description} closeLabel={closeLabel}>
      {(onBack || navigation != null)&&<div className="mt-4 flex min-w-0 flex-col gap-3">
        {onBack&&<Button variant="ghost" size="small" leadingIcon={RiArrowLeftLine} onClick={onBack} className="self-start">{backLabel}</Button>}
        {navigation}
      </div>}
    </DrawerHeader>
    <DrawerBody className="flex min-w-0 flex-col gap-6">{children}</DrawerBody>
    {footer != null&&<DrawerFooter className="border-t border-separator-border pt-4">{footer}</DrawerFooter>}
  </>;
  return <Drawer isOpen={open} onOpenChange={onOpenChange} placement="end" size={size} isDismissable={isDismissable} isKeyboardDismissDisabled={isKeyboardDismissDisabled} className={cx("gap-6",className)} overlayClassName={overlayClassName}>
    {tabs?<Tabs {...tabs} className="min-h-0 flex-1 gap-6">{content}</Tabs>:content}
  </Drawer>;
}
