import type { Metadata, Viewport } from "next";
import { getAppearanceBootstrap } from "@/components/lii/theme/appearance";
import { WorkbenchProviders } from "./_components/providers";
import "@/styles/ops.css";

export const metadata: Metadata = {
  title: "云巡 · 运维工作台",
  description: "本地阿里云运维工作台，查看监控、告警、资产与恢复记录。",
  icons: { icon: "/mark.svg" },
};
export const viewport: Viewport = { width: "device-width", initialScale: 1 };
const appearanceKey = "yunxun:appearance";

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN" dir="ltr" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: getAppearanceBootstrap(appearanceKey),
          }}
        />
      </head>
      <body>
        <WorkbenchProviders storageKey={appearanceKey}>
          {children}
        </WorkbenchProviders>
      </body>
    </html>
  );
}
