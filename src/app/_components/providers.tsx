"use client";
import type { ReactNode } from "react";
import { AppearanceProvider } from "@/components/lii/theme/appearance-provider";
import { DirectionProvider } from "@/components/foundations/direction/direction";

export function WorkbenchProviders({
  storageKey,
  children,
}: {
  storageKey: string;
  children: ReactNode;
}) {
  return (
    <DirectionProvider locale="zh-CN">
      <AppearanceProvider storageKey={storageKey}>
        {children}
      </AppearanceProvider>
    </DirectionProvider>
  );
}
