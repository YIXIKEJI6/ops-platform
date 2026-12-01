# 运维平台开发

- 使用 Node.js 24、`package.json` 中声明的 pnpm 和 `pnpm-lock.yaml`。运行 `pnpm install --frozen-lockfile`、`pnpm build`、`pnpm check` 和 `pnpm test`。
- 使用 `pnpm demo` 启动隔离演练。通过启动器输出的 HTTP 地址核对页面和交互。
- SSH 主机盘点在首次登记、定时巡检和手动刷新中共用。修改盘点链路后，使用 Windows PowerShell 5.1 执行 `scripts/team-windows-inventory.test.ps1`。
- 把真实监控配置、凭据和数据保存在本机状态目录。仓库使用示例配置和隔离测试数据。
