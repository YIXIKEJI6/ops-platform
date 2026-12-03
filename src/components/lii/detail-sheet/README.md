# DetailSheet

组合官方免费 Drawer 与 Tabs 的右侧详情。Drawer 始终位于 Tabs 外层，避免 React Aria collection 隐藏树重复挂载 portal。标题、状态、返回操作、导航、滚动正文与底部动作使用统一结构。

## 安装与普通详情

通过技能安装器安装 `lii/detail-sheet`；完整演示安装 `example/detail-sheet`。宿主需要 React 19、Tailwind CSS v4、`@/*` 源码别名，以及安装输出中的官方全局样式。

```tsx
import { DetailSheet } from "@/components/lii/detail-sheet/detail-sheet";

<Button onClick={() => setOpen(true)}>查看详情</Button>
<DetailSheet
  open={open}
  onOpenChange={setOpen}
  title="记录详情"
  description="由调用方提供说明"
  status={<span>处理中</span>}
  onBack={goBack}
  footer={<Button onClick={save}>保存</Button>}
>
  <RecordDetails record={record} />
</DetailSheet>
```

`Button`、状态、数据及回调由调用方定义。不要再把整个 DetailSheet 包进 Tabs。

## 受控标签页

`navigation` 放官方 `TabList/Tab`，`children` 放与之对应的官方 `TabPanel`；它们由 DetailSheet 内部的 Tabs 连接。普通详情省略 `tabs` 和标签导航。

```tsx
import { Tab, TabList, TabPanel } from "@/components/base/tabs/tabs";

<DetailSheet
  open={open}
  onOpenChange={setOpen}
  title="记录详情"
  tabs={{ selectedKey: tab, onSelectionChange: key => setTab(String(key)) }}
  navigation={
    <TabList aria-label="详情内容">
      <Tab id="summary">概览</Tab>
      <Tab id="history">记录</Tab>
    </TabList>
  }
>
  <TabPanel id="summary"><Summary /></TabPanel>
  <TabPanel id="history"><History /></TabPanel>
</DetailSheet>
```

## API

| 属性 | 含义 |
| --- | --- |
| `open: boolean` | 必填；受控打开状态 |
| `onOpenChange(open: boolean)` | 必填；关闭按钮、遮罩和 Escape 请求关闭时报告状态 |
| `title: ReactNode` | 必填；可访问的对话标题 |
| `children: ReactNode` | 必填；滚动正文，或对应的官方 TabPanel |
| `description / status: ReactNode` | 可选说明与标题旁状态；状态语义由业务提供 |
| `navigation: ReactNode` | 可选导航；标签用法放官方 TabList/Tab |
| `tabs` | 官方 Tabs 的 `selectedKey`、`onSelectionChange`、`defaultSelectedKey`、`keyboardActivation` 子集；业务通常使用受控前两项 |
| `onBack / backLabel` | 可选返回回调与文字；默认“返回”；触发回调不会自行关闭详情 |
| `footer: ReactNode` | 可选固定底部动作；调用方控制保存、取消及异步状态 |
| `closeLabel: string` | 默认“关闭详情” |
| `size: "sm" \| "md" \| "lg"` | 默认 `lg`，沿用官方 320/400/600px 上限；窄屏填满可用宽度 |
| `isDismissable: boolean` | 是否点击遮罩关闭；默认 `true` |
| `isKeyboardDismissDisabled: boolean` | 可关闭 Escape 退出；默认沿用官方 Drawer 行为 |
| `className / overlayClassName: string` | 合并到对话表面或全屏遮罩层的类名 |

Tab 的 `id` 与 TabPanel 的 `id` 必须对应。标签切换的内容与数据加载由调用方负责。`footer` 不放在滚动正文中，长内容在 DrawerBody 内滚动，标题和底部操作保持可见。

## 依赖、焦点与范围

同目录 `component.json` 声明 `boardui/globals`、`drawer`、`tabs`、`button`、`cx` 及 `@remixicon/react`；Drawer、Modal、React Aria 和方向上下文的传递依赖由安装器闭包提供。

打开后的焦点约束、Escape 和关闭后的焦点归还使用官方 Drawer / React Aria。示例通过有焦点的按钮触发 `setOpen(true)`，关闭后回到该按钮；若业务入口被卸载，调用方应提供仍存在且合理的后续焦点目标。

组件不创建 AppShell 或 AppearanceProvider，不包含任何算力业务依赖、网络请求或业务状态规则。宿主复用现有唯一外壳与外观 Provider。涉及不可关闭的任务时，由业务明确传入关闭策略。

当前为候选资产。本轮隔离安装、类型检查、生产构建与浏览器自验的证据位于项目 `boardui-lii-workspace/iteration-remediation-20261117/composition-worker/`；公共索引集成与独立验收由总控收口。可安装演示位于 `@/examples/detail-sheet/demo`，覆盖普通详情、受控标签和内存事件。
