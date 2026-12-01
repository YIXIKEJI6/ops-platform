import {
  emptyWorkspace,
  type Incident,
  type Level,
  type Module,
  type Project,
  type Resource,
  type Tone,
} from "../src/domain/model.ts";

const minute = 60_000;
export const demoProjects: Project[] = [
  { id: "commerce", name: "商城交易", owner: "林舟", backup: "周宁" },
  { id: "customer", name: "客户中心", owner: "陈可", backup: "林舟" },
  { id: "warehouse", name: "数据中台", owner: "周宁", backup: "陈可" },
  { id: "portal", name: "协同门户", owner: "许知", backup: "林舟" },
];

export function makeDemo(now = Date.now()) {
  const state = emptyWorkspace(now);
  state.projects = structuredClone(demoProjects);
  const [commerce, customer, warehouse, portal] = state.projects;
  let serial = 0;
  const row = (
    module: Module,
    group: string,
    p: Project,
    name: string,
    code: string,
    status: string,
    tone: Tone,
    fields: [string, string][],
    action?: string,
  ): Resource => {
    const record: Resource = {
      id: "R" + (++serial).toString().padStart(3, "0"),
      module,
      group,
      project: p.id,
      name,
      code,
      status,
      tone,
      owner: p.owner,
      time: now - 3 * minute,
      fields,
      action,
    };
    state.resources.push(record);
    return record;
  };
  const alert = (
    id: string,
    p: Project,
    target: string,
    title: string,
    rule: string,
    level: Level,
    age: number,
    count: number,
    detail: string,
    claimed = false,
    recovered = false,
  ): Incident => {
    const first = now - age * minute;
    const last = first + (count - 1) * minute;
    const history = [
      {
        at: first,
        title: "发现异常",
        detail: "巡检观测命中规则，建立告警待办。",
      },
    ];
    const a: Incident = {
      id,
      project: p.id,
      target,
      title,
      rule,
      level,
      owner: p.owner,
      backup: p.backup,
      assignee: claimed ? p.owner : "",
      status: recovered ? "已恢复" : claimed ? "处理中" : "待接手",
      first,
      last,
      deadline: first + (level === "紧急" ? 5 : 15) * minute,
      count,
      escalated: false,
      observations: Array.from({ length: count }, (_, i) => ({
        at: first + i * minute,
        status: "异常" as const,
        source: "模拟巡检",
        detail,
      })),
      notices: [],
      history,
    };
    const channels =
      level === "紧急"
        ? (["企业微信", "语音电话"] as const)
        : (["企业微信"] as const);
    for (const channel of channels)
      a.notices.push({
        id: id + "-" + channel,
        channel,
        person: p.owner,
        stage: "首发",
        status: channel === "企业微信" ? "模拟送达" : "模拟接听",
        at: first + 1200,
        detail: "本地演练回执",
      });
    if (claimed)
      history.push({
        at: first + minute,
        title: "责任人接手",
        detail: p.owner + " 已在工作台接手。",
      });
    if (recovered) {
      a.observations.push({
        at: last + 3 * minute,
        status: "恢复",
        source: "模拟复查",
        detail: "连续三次业务检查通过。",
      });
      history.push({
        at: last + 3 * minute,
        title: "复查通过",
        detail: "原告警已关闭，后续提醒停止。",
      });
    }
    state.incidents.push(a);
    return a;
  };
  const gateway = alert(
    "ALT-1042",
    commerce,
    "trade-gateway",
    "交易网关健康检查失败",
    "服务可用性",
    "紧急",
    3,
    3,
    "ECS 主机心跳正常，交易网关连续 3 次返回 HTTP 503。",
  );
  const disk = alert(
    "ALT-1041",
    warehouse,
    "ecs-data-02",
    "数据节点磁盘使用率过高",
    "磁盘容量",
    "关键",
    12,
    4,
    "/data 使用率 92.4%，超过配置的 90% 提醒阈值。",
    true,
  );
  const cert = alert(
    "ALT-1040",
    customer,
    "api.customer.example",
    "证书续期后部分入口仍未生效",
    "证书入口核验",
    "关键",
    20,
    2,
    "两个入口中一个仍提供旧证书，距到期还有 3 天。",
    true,
  );
  const expiry = alert(
    "ALT-1039",
    portal,
    "ecs-portal-03",
    "门户实例即将到期",
    "实例到期",
    "关键",
    5,
    1,
    "ECS 预付费实例剩余 7 天，已进入项目提醒窗口。",
  );
  alert(
    "ALT-1038",
    commerce,
    "order-worker",
    "订单队列延迟超出阈值",
    "消息延迟",
    "关键",
    68,
    2,
    "消息队列积压触发检查。",
    true,
    true,
  );
  state.sequence = 1042;
  const names = [
    [
      "交易网关",
      "订单服务",
      "支付回调",
      "库存接口",
      "商品索引",
      "订单队列",
      "支付对账",
    ],
    [
      "会员入口",
      "身份服务",
      "客户 API",
      "画像服务",
      "订阅服务",
      "会话服务",
      "线索同步",
    ],
    [
      "数据入仓",
      "转换任务",
      "指标服务",
      "同步通道",
      "数仓查询",
      "文件接收",
      "指标归档",
    ],
    [
      "门户首页",
      "文档入口",
      "检索服务",
      "消息投递",
      "通知订阅",
      "协作接口",
      "旧版入口",
    ],
  ];
  const slugs = ["trade", "crm", "data", "portal"];
  state.projects.forEach((p, i) => {
    const region = i === 2 ? "华北 2 · 北京" : "华东 1 · 杭州";
    row("resources", "项目交接", p, p.name, p.id, "已纳管", "good", [
      ["项目负责人", p.owner],
      ["后备值守", p.backup],
      ["运行环境", "阿里云 · " + region],
      ["服务目录", "/srv/" + p.id],
      ["对象存储入口", "minio." + p.id + ".example"],
      ["访问范围", "本项目的服务和目录，整机操作单独授权"],
      ["凭据", "由管理员经独立授权渠道提供"],
    ]);
    for (let j = 1; j <= 3; j++) {
      const host = "ecs-" + slugs[i] + "-0" + j;
      const hostRow = row(
        "resources",
        "ECS 主机",
        p,
        host,
        "i-demo-" + p.id + "-0" + j,
        "运行中",
        "good",
        [
          ["地域", region],
          ["规格", j === 2 ? "8 vCPU / 16 GiB" : "4 vCPU / 8 GiB"],
          ["私网地址", "10.20." + i + "." + j],
          ["服务归属", p.name],
          ["主机心跳", "采样正常"],
          ["容量", host === disk.target ? "/data 92.4%" : "系统盘用量低于阈值"],
        ],
      );
      if (host === disk.target) hostRow.alertId = disk.id;
    }
    names[i].forEach((n, j) => {
      let status = "正常",
        reason = "服务探测返回 HTTP 200。",
        tone: Tone = "good";
      if (i === 0 && j === 0) {
        status = "异常";
        tone = "bad";
        reason = "服务返回 HTTP 503，所属主机心跳正常。";
      }
      if (i === 1 && j === 6) {
        status = "无数据";
        tone = "warn";
        reason = "已接入，最近一个采样窗口缺少指标。";
      }
      if (i === 2 && j === 6) {
        status = "未运行";
        tone = "warn";
        reason = "计划时点已过，本轮未记录执行。";
      }
      if (i === 3 && j === 6) {
        status = "未接入";
        tone = "muted";
        reason = "在预期清单内，采集器尚未关联。";
      }
      const srv = row(
        "resources",
        "项目服务",
        p,
        n,
        i === 0 && j === 0 ? gateway.target : slugs[i] + "-svc-0" + (j + 1),
        status,
        tone,
        [
          ["所属主机", "ecs-" + slugs[i] + "-0" + ((j % 3) + 1)],
          ["接入状态", status === "未接入" ? "待接入" : "已接入"],
          ["巡检结果", status],
          ["观测依据", reason],
          ["项目目录", "/srv/" + p.id],
        ],
      );
      if (i === 0 && j === 0) srv.alertId = gateway.id;
      if (i === 0 && j >= 1 && j <= 4)
        srv.fields.push(
          ["修复授权", "当前服务 · 仅一次演练重启"],
          [
            "单步修复演练结果",
            ["成功并复验通过", "执行失败", "执行超时", "结果未知"][j - 1],
          ],
        );
    });
  });
  const ssl = row(
    "domains",
    "证书续期",
    customer,
    "客户 API 免费证书",
    cert.target,
    "部分生效",
    "warn",
    [
      ["证书来源", "免费 DV 证书"],
      ["到期剩余", "3 天"],
      ["续期策略", "提前 5 天发起，提前 3 天转人工"],
      ["入口 A", "edge-a · 新证书已生效"],
      ["入口 B", "edge-b · 仍提供旧证书"],
      ["当前处置", "已暂停自动重试，等待责任人处理后复验"],
    ],
    "核验已处理入口",
  );
  ssl.alertId = cert.id;
  row(
    "domains",
    "证书续期",
    commerce,
    "商城入口证书",
    "shop.example",
    "全部生效",
    "good",
    [
      ["入口 A", "ALB · 新证书已生效"],
      ["入口 B", "ECS · 新证书已生效"],
      ["核验依据", "两处 TLS 握手返回目标指纹"],
    ],
  );
  for (const [code, status, reason] of [
    ["alb-primary", "保留", "公网入口承载交易"],
    ["edge-blue", "保留", "仍有有效依赖"],
    ["edge-retired", "待解绑", "已登记下线，无有效依赖"],
    ["edge-legacy", "待核查", "配置来源未核实"],
  ]) {
    const binding = row(
      "domains",
      "域名绑定",
      commerce,
      "shop.example",
      code,
      status,
      status === "保留" ? "good" : "warn",
      [
        ["配置来源", code === "alb-primary" ? "阿里云 ALB" : "主机反向代理"],
        ["目标绑定", code],
        ["保留入口", "alb-primary、edge-blue"],
        ["核验依据", reason],
        ["复查要求", "解除所选绑定后复验全部保留入口"],
      ],
      status === "待解绑" ? "核对并解绑" : undefined,
    );
    binding.checks = {
      binding: {
        dependencies: status === "保留" ? 1 : status === "待解绑" ? 0 : null,
        retired: status === "待解绑",
        sourceKnown: status !== "待核查",
        reachable: status === "保留",
        verified: status !== "待核查",
      },
    };
    binding.fields.push(
      [
        "下线登记",
        status === "待解绑"
          ? "已登记"
          : status === "保留"
            ? "持续承载业务"
            : "待核实",
      ],
      ["实际服务入口", code + ".shop.example"],
    );
  }
  for (const [tag, status, reason, size] of [
    ["2026.11.18", "在用", "2 处运行引用，1 处部署引用", "0 MB"],
    ["2026.11.16", "回滚保护", "最后引用解除后尚在 7 天保留期内", "0 MB"],
    ["2026.10.28", "可清理", "引用均解除，回滚保留期已满", "486 MB"],
    ["2026.10.12", "待核查", "最近扫描失败，当前引用未知", "待核实"],
  ]) {
    const img = row(
      "images",
      "镜像清单",
      commerce,
      "trade/gateway:" + tag,
      "ecs-trade-01",
      status,
      status === "可清理" ? "info" : status === "待核查" ? "warn" : "good",
      [
        ["归属服务", "交易网关"],
        ["发现方式", "云助手镜像清单 · 演示"],
        ["引用核验", reason],
        ["预计释放", size],
        ["共享层", "估算已剔除其他镜像在用层"],
        ["执行时段", "02:00–03:00 · 回滚保留 7 天"],
      ],
      status === "可清理" ? "复核清理候选" : undefined,
    );
    img.checks = {
      image: {
        running: status === "待核查" ? null : status === "在用" ? 2 : 0,
        deployments: status === "待核查" ? null : status === "在用" ? 1 : 0,
        protectedUntil:
          status === "回滚保护"
            ? now + 3 * 86400000
            : status === "待核查"
              ? null
              : now - 86400000,
        scanOk: status !== "待核查",
        bytes:
          status === "待核查"
            ? null
            : status === "可清理"
              ? 486 * 1024 * 1024
              : 0,
      },
    };
    img.fields.push(
      ["发现时间", new Date(now - 8 * 86400000).toISOString()],
      [
        "最近成功扫描",
        new Date(now - (status === "待核查" ? 1440 : 3) * minute).toISOString(),
      ],
      ["本次扫描", status === "待核查" ? "采集失败，保留上次结果" : "扫描完成"],
    );
  }
  const bills: [Project, string, string, number][] = [
    [commerce, "交易生产节点", "项目独享", 1286.4],
    [customer, "客户中心节点", "项目独享", 862.2],
    [warehouse, "数据计算节点", "项目独享", 1540.8],
    [portal, "门户应用节点", "项目独享", 416.5],
    [commerce, "共享网络实例", "共享", 168.6],
    [portal, "待归属云盘", "未归属", 42.8],
  ];
  bills.forEach(([p, name, scope, amount], i) => {
    const bill = row(
      "costs",
      "账单明细",
      p,
      name,
      "BILL-" + (7101 + i),
      "已出账",
      "good",
      [
        ["云账号", "主业务账号"],
        ["实例", name],
        ["费用归属", scope],
        [
          "统计区间",
          new Date(now).toLocaleDateString("zh-CN", {
            year: "numeric",
            month: "long",
            timeZone: "Asia/Shanghai",
          }),
        ],
        ["来源", "阿里云费用与成本 · 演示账单"],
        ["金额", "¥" + amount.toFixed(2)],
      ],
    );
    if (scope !== "项目独享") bill.project = "";
    bill.amount = amount;
  });
  const risk = row(
    "costs",
    "停服风险",
    portal,
    "预付费实例临期",
    expiry.target,
    "待处理",
    "warn",
    [
      ["风险范围", "单实例"],
      ["剩余期限", "7 天"],
      ["风险依据", "最近一次有效实例到期信息"],
      ["处理方式", "云侧续费后，用新的有效到期时间复核"],
    ],
    "复核续费观测",
  );
  risk.alertId = expiry.id;
  const debt = row(
    "costs",
    "停服风险",
    warehouse,
    "账号欠费核对",
    "主业务账号",
    "待核对",
    "muted",
    [
      ["可确认范围", "账号级"],
      ["观测", "最新账务数据缺失"],
      ["影响实例", "待核实，暂不归属到具体实例"],
    ],
  );
  debt.project = "";
  for (const p of [commerce, warehouse])
    for (const group of ["业务数据", "整机备份"]) {
      const whole = group === "整机备份";
      const b = row(
        "backups",
        group,
        p,
        whole ? p.name + "生产主机" : p.name + "业务库",
        whole ? "ECS 整机恢复点" : "数据库恢复点",
        "可用",
        "good",
        [
          [
            "最近恢复点",
            new Date(now - (whole ? 120 : 8) * minute).toISOString(),
          ],
          ["最大数据损失", whole ? "4 小时" : "15 分钟"],
          ["业务恢复时限", whole ? "2 小时" : "30 分钟"],
          ["恢复位置", "隔离环境"],
          ["同机影响", whole ? "生产切换前逐项目确认" : "当前项目"],
          ["验证状态", "恢复点可用，待隔离演练"],
        ],
        "隔离恢复演练",
      );
      b.time = now - (whole ? 120 : 8) * minute;
      b.checks = {
        recovery: {
          lossMinutes: whole ? 240 : 15,
          durationSeconds: whole ? 7200 : 1800,
        },
      };
    }
  row(
    "access",
    "权限申请",
    customer,
    "项目审计查阅",
    "REQ-207",
    "待审批",
    "warn",
    [
      ["申请人", "何川"],
      ["所需资源", "客户中心审计记录"],
      ["申请动作", "查阅"],
      ["用途", "核对上周证书变更"],
      ["当前权限", "审批前未授予"],
    ],
    "审批申请",
  );
  row(
    "access",
    "有效授权",
    commerce,
    "服务处置权限",
    "GRANT-116",
    "已生效",
    "good",
    [
      ["成员", "林舟"],
      ["作用范围", "交易网关及项目服务目录"],
      ["来源", "项目角色 · 值守负责人"],
      ["整机操作", "需另行授权"],
    ],
  );
  row(
    "access",
    "有效授权",
    warehouse,
    "整机操作限制",
    "GRANT-118",
    "明确限制",
    "warn",
    [
      ["成员", "何川"],
      ["对象", "共享主机"],
      ["动作", "整机恢复"],
      ["生效来源", "个人限制优先于角色模板"],
      ["期限", "持续有效"],
    ],
  );
  row(
    "access",
    "有效授权",
    portal,
    "临时费用查阅",
    "GRANT-120",
    "已生效",
    "good",
    [
      ["成员", "许知"],
      ["范围", "本项目费用"],
      ["来源", "个人临时授权"],
      ["到期时间", new Date(now + 86400000).toISOString()],
    ],
  );
  for (const [p, n, code, s, why] of [
    [commerce, "服务可用性巡检", "SVC-PROBE", "已启用", "每 5 分钟"],
    [commerce, "镜像发现与引用扫描", "IMG-SCAN", "已启用", "每天 02:00"],
    [customer, "证书逐入口核验", "CERT-CHECK", "已启用", "每天 08:00"],
    [portal, "到期与欠费核对", "BSS-RISK", "已启用", "每天 09:00"],
  ] as const) {
    row("tasks", "任务计划", p, n, code, s, "good", [
      ["计划周期", why],
      ["执行身份", "本地调度器 · 演示"],
      ["失败处理", "保留原结果，未知转人工"],
      ["授权来源", "项目任务模板"],
    ]);
  }
  for (const p of [commerce, warehouse])
    row("tasks", "任务计划", p, "关键项目备份", "BACKUP", "已启用", "good", [
      ["计划周期", "每天 03:00"],
      ["保护对象", "业务数据和关联整机"],
      ["执行身份", "本地调度器 · 演示"],
      ["恢复验证", "另行在隔离环境完成"],
    ]);
  const runTypes = [
    "服务可用性巡检",
    "主机指标采样",
    "账单同步",
    "备份恢复点核验",
    "证书入口核查",
    "镜像引用扫描",
  ];
  for (let i = 0; i < 48; i++) {
    const p = state.projects[i % 4],
      at = now - (8 + i * 26) * minute;
    const result =
      i === 1 ? "异常" : i === 8 ? "未运行" : i === 15 ? "结果未知" : "成功";
    state.runs.push({
      id: "RUN-" + (9100 - i),
      project: p.id,
      name: runTypes[i % 6],
      target: p.name,
      planned: at - minute,
      at,
      result,
      retrySafe: result === "未运行" && i % 6 === 2,
      detail:
        result === "成功"
          ? "执行完成，结果已记录。"
          : result === "未运行"
            ? "已错过计划时间，待核对补跑条件。"
            : result === "异常"
              ? "发现待处理的观测。"
              : "缺少回执，转人工核对。",
    });
  }
  for (const [p, name, who, obj, s, why] of [
    [
      customer,
      "证书入口复验",
      "巡检调度器",
      cert.target,
      "部分生效",
      "入口 A 已生效，入口 B 仍提供旧证书。",
    ],
    [
      warehouse,
      "接手容量告警",
      "周宁",
      disk.id,
      "已记录",
      "告警接手权来自项目值守角色。",
    ],
    [
      commerce,
      "关联主机资源",
      "林舟",
      "ecs-trade-01",
      "已记录",
      "项目管理员批准新增纳管关联。",
    ],
    [
      portal,
      "通过平台发起 SSH",
      "许知",
      "ecs-portal-01",
      "演练记录",
      "会话样例 · 独立整机授权，只展示脱敏摘要。",
    ],
  ] as const) {
    const audit = row("audit", "操作记录", p, name, obj, s, "info", [
      ["操作者", who],
      ["授权来源", who === "巡检调度器" ? "项目调度规则" : "项目授权"],
      ["证据", why],
      ["保留期", "180 天"],
    ]);
    audit.owner = who;
  }
  const end = Math.floor(now / (15 * minute)) * 15 * minute;
  state.projects.forEach((p, index) => {
    state.series[p.id] = Array.from({ length: 673 }, (_, i) => {
      const hour = i / 4,
        wave = Math.sin(hour * 0.72 + index) + Math.cos(i * 0.53 + index) * 0.5;
      const noise =
        Math.sin(i * 2.73 + index) * 3 + Math.sin(i * 0.43 + index) * 4;
      return {
        at: end - (672 - i) * 15 * minute,
        cpu: +(
          32 +
          wave * 7 +
          noise +
          Math.max(0, Math.sin(hour * 1.12)) * 12
        ).toFixed(1),
        mem: +(
          56 +
          Math.sin(hour * 0.52) * 7 +
          Math.cos(i * 0.46 + index) * 3 +
          noise * 0.62
        ).toFixed(1),
      };
    });
  });
  return state;
}
