import type { Snapshot, Workspace } from "./model.ts";
import { scopeEvidence, wecomReceipt } from "./verification-evidence.ts";
import { collectedAcrossRestart, hostObservation } from "./host-observation.ts";

export type AccessRequest = {
  title: string;
  need: string;
  grant: string;
  input: string;
  docs?: string;
};

export const firstRoundRequests: AccessRequest[] = [
  {
    title: "主机运维 · Docker 镜像明细",
    need: "请为指定 ECS 提供只读镜像采集入口。采集镜像 ID、仓库名和标签、容器与镜像的引用关系，并提供该项目的部署引用清单。如需估算空间，再读取 Docker 空间统计。",
    grant:
      "请确认工作台到采集入口的网络路径、主机标识、仓库范围、采集周期和令牌配置名。首轮只采集清单，可复用运维侧封装好的只读适配器。",
    input:
      "主机运维对接人／只读采集入口与主机标识／仓库或项目范围／部署引用清单位置／采集周期和令牌配置名",
  },
  {
    title: "阿里云管理员 · 持续主机监控",
    need: "使用云监控时，请为测试角色签发短期 STS 凭证（AccessKeyId、AccessKeySecret、SecurityToken）。请将 ecs:DescribeInstances 限到目标 ECS 实例 ARN。cms:QueryMetricList 使用 Resource 为 *，工作台按登记的实例读取指标。",
    grant:
      "请确认内存指标已有云监控插件上报。也可复用已有认证采集器持续上报 CPU、内存，此路径可独立开展。云账号资产核对仍使用 ECS 只读权限。",
    input:
      "选择云监控或已有采集器／账号 UID 或角色 ARN／凭据配置名及有效期或采集源／内存指标上报状态",
    docs: "https://help.aliyun.com/zh/cms/cloudmonitor-1-0/developer-reference/api-cms-2019-01-01-describemetriclist",
  },
  {
    title: "算力服务负责人 · 业务巡检与恢复",
    need: "请指定一个测试服务，提供工作台可访问的 HTTPS 健康地址、预期 HTTP 状态码、代表业务正常的返回字段或文本，以及巡检间隔。内网入口请注明所需的 VPN 或受限网络路径。",
    grant:
      "要演练异常及恢复，请指定可中断的测试对象、时段和恢复方式。需要工作台自动恢复时，再限定可重启的单个测试服务和执行身份。",
    input:
      "服务与环境／健康地址和网络路径／正常状态码及业务标记／巡检间隔／可演练的服务、时段和恢复方式",
  },
  {
    title: "值班负责人 · 告警规则与接手",
    need: "请登记主责和后备两位值班人，确认关键与紧急级别、CPU 和内存阈值、接手时限，以及首发和升级渠道。",
    grant:
      "请圈定能接收测试消息的企微成员、同意试呼的号码、测试时段和次数。测试后用同一告警编号核对接手人、恢复时间和复测结果。",
    input:
      "主责与后备／级别及阈值／接手时限与升级渠道／测试时段、试呼次数及联系人配置名",
  },
  {
    title: "企业微信管理员 · 指定成员接收告警",
    need: "请提供可向主责和后备发送应用消息的自建应用，交付 CorpID、AgentID、Secret 的配置名和两人的成员 UserID。将接收人纳入应用可见范围，按企业配置登记工作台可信出口 IP。",
    grant:
      "企微方案卡可直接阅读。要在卡片内接手、复测或关闭误报，请在自建应用的「接收消息」配置可达的 HTTPS 回调地址 /callbacks/wecom、Token 和 EncodingAESKey。",
    input:
      "企微管理员／CorpID 和 AgentID／Secret 配置名／主备 UserID／可信出口 IP／企微处置的回调域名及密钥配置名（如需）",
  },
  {
    title: "阿里云语音管理员 · 电话通知与回执",
    need: "请复用已开通语音通知的账号、已审核的 TTS 模板，提供模板编码、变量名（如有）和所用号池或已核准的主叫号码配置。",
    grant:
      "请向外呼身份授予 dyvms:SingleCallByTts 和 dyvms:QueryCallDetailByCallId，用同一 CallId 核对接听结果。请按值班负责人圈定的号码、时段和次数试呼。",
    input:
      "语音管理员／TTS 模板编码和变量／号池模式或主叫配置名／外呼凭据配置名及有效期／接听人配置名和试呼时段",
    docs: "https://help.aliyun.com/zh/vms/developer-reference/api-dyvmsapi-2017-05-25-singlecallbytts",
  },
];

export function firstRoundSheet(
  data: Pick<Workspace, "projects" | "resources">,
  project: string,
  account?: string,
) {
  const projects = data.projects.filter((p) => !project || p.id === project);
  const visible = new Set(projects.map((p) => p.id));
  const hosts = data.resources.filter(
    (r) => r.group === "ECS 主机" && visible.has(r.project),
  );
  const lines = [
    "算力运维联调 · 首轮权限与资料申请清单",
    "用于只读监控、业务巡检、镜像盘点及告警送达测试。请将相应一节转给该项负责人。",
    ...(account ? ["监控账号　" + account] : []),
    "项目　" + (projects.map((p) => p.name).join("、") || "待填写"),
    ...hosts.map((r) => {
      const fields = new Map(r.fields);
      return (
        "目标主机　" +
        [r.name, fields.get("地域"), fields.get("实例 ID") || r.code]
          .filter(Boolean)
          .join("　")
      );
    }),
    ...(hosts.length ? [] : ["目标主机　请填写地域与实例 ID"]),
    "交付方式　将密钥、令牌和电话号码通过已有密钥库或本机凭据配置交付。回填只写配置名、适用范围和有效期。",
    "通知渠道　可先验证一种渠道。要同时验证企微与紧急语音通知，请接入两种渠道。",
    "",
  ];
  for (const [i, item] of firstRoundRequests.entries()) {
    lines.push(
      i + 1 + ". " + item.title,
      item.need,
      item.grant,
      ...item.input
        .split("／")
        .map((name) => "  " + name + "　________________"),
      ...(item.docs ? ["官方说明　" + item.docs] : []),
      "",
    );
  }
  return lines.join("\n");
}

export function personalSetup(snapshot: Snapshot, project: string) {
  const resources = snapshot.data.resources.filter(
    (r) => r.project === project,
  );
  const hosts = resources.filter((r) => r.dockerInventory);
  const ecs = resources.filter((r) => r.group === "ECS 主机" && /^i-/.test(r.code));
  const ecsScope = ecs.map((r) => [new Map(r.fields).get("地域"), r.code].filter(Boolean).join(" / ")).join("、");
  const probe = resources.find(
    (r) => r.group === "项目服务" && !r.dockerService && r.fields.some(([k]) => k === "观测依据"),
  );
  const dockerServices = resources.filter((r) => r.dockerService);
  const receiptServices = resources.filter((r) => r.taskReceipt);
  const sources = resources.filter((r) => r.backupSource === "docker");
  const disks = [...new Set(sources.flatMap((r) => (new Map(r.fields).get("已识别磁盘 ID") ?? "").split("、").filter(Boolean)))];
  const businessReads = dockerServices.flatMap((r) => {
    const f = new Map(r.fields), observed = f.get("业务核验记录");
    return observed ? [r.code + "（" + f.get("业务核验时间（北京时间）") + "）" + observed] : [];
  });
  const wecom = snapshot.station.personalWecom;
  const receipts = snapshot.mode === "live" ? snapshot.data.incidents
    .filter((a) => a.project === project)
    .map((a) => ({ event: a.id, receipt: wecomReceipt(a, snapshot.station.operator) })) : [];
  const received = receipts.find((r) => r.receipt.client);
  const accepted = receipts.find((r) => r.receipt.accepted);
  const voiceForMe = snapshot.station.personalVoiceEnabled;
  const latest = probe?.fields.find(([k]) => k === "观测依据")?.[1];
  return [
    {
      title: "主机与 Docker",
      value: hosts.some((r) => hostObservation(r).active) ? "持续采集中" : hosts.length ? "已取得只读快照" : "待采集",
      detail:
        hosts
          .map((h) => {
            const d = h.dockerInventory!;
            return (
              h.name +
              " · Docker " +
              d.engine +
              "，" +
              d.images +
              " 个镜像、" +
              d.containers +
              " 个容器，其中 " +
              d.running +
              " 个运行中。" + (h.sshMonitor ? "每 " + h.sshMonitor.seconds + " 秒读取，当前" + hostObservation(h).label + "。" : "") +
              (collectedAcrossRestart(h, snapshot.station.since) ? "工作台重启后，原 SSH 连接已取得新读数。" : "") +
              (h.sshMonitor?.collector === "独立进程" ? "独立采集器随值守 Mac 登录运行。密码解锁后，当前进程可自动重连短时断线。采集器重启后需解锁，也可用专用只读 SSH 密钥自动采集。" : "")
            );
          })
          .join(" ") || "接入后可查看主机、镜像和容器明细。",
    },
    {
      title: "本人企业微信",
      value: wecom?.detail ?? "正在核验个人应用",
      detail: [
        wecom?.mobileKnown
          ? "已登记本人企微绑定手机号，用于通过官方接口匹配接收人。"
          : "可使用本人的成员账号或绑定手机号。",
        wecom?.needsTrustedIp
          ? "企微最近一次拒绝的公网出口为 " + wecom.needsTrustedIp +
            (wecom.at ? "（" + new Date(wecom.at).toLocaleString("zh-CN", {timeZone:"Asia/Shanghai", hour12:false}) + "，北京时间）" : "") +
            "。如果已保存过其他地址，请核对值守 Mac 访问企微接口时是否更换了出口。"
          : "",
        received ? received.event + " 已在本人企微客户端核实收件。" :
          accepted ? accepted.event + " 已有企微受理回执，客户端收件待核实。" :
          wecom?.ready ? "连接检查通过，等待实际告警的企微回执。" : "",
      ]
        .filter(Boolean)
        .join(" "),
      steps: wecom?.needsTrustedIp ? [
        "在电脑上打开企业微信管理后台，用手机企业微信扫码，选择这个应用所在的企业。",
        "进入「应用管理 → 应用 → 自建」，打开已有应用" +
          (wecom.agentId ? "，核对详情中的 AgentId 为 " + wecom.agentId : "") + "。",
        "向下找到「开发者接口 → 企业可信 IP」，点击「配置」。如果提示先设置可信域名，按提示验证企业已有的备案域名，再回到这里。",
        "确认值守 Mac 使用的企业公网出口。若出口会变化，先固定出口或确认企业管理的完整出口清单，再点「复核企微连接」读取当前地址。",
        "保留已有地址。确认本次地址属于该企业出口后，用英文分号分隔，追加 " + wecom.needsTrustedIp + "，点击「确定」并保存。",
        "回到工作台点击「复核企微连接」。应用与本人账号匹配后，队列自动发送仍有效的告警。",
      ] : undefined,
    },
    {
      title: "企微告警处置",
      value: "方案卡 · 操作回调" + (snapshot.station.wecomHandling?.reply ?? "待核对"),
      detail: [
        snapshot.station.wecomHandling?.transport === "智能机器人长连接"
          ? "在内测机器人的单聊中查看告警、处理结果和个人待办。值守 Mac 保持开机联网。"
          : "值守 Mac 开机联网时后台持续巡检。企微「运维中心」显示处置建议，手动关闭后向处理人发送结论和剩余待办。",
        snapshot.station.wecomHandling?.reply === "已验证" ?
          "可用本人卡片接手、复测或申请关闭误报。回复「我的告警」查当前待办，回复「方案 告警编号」查单条。关闭前需确认。" :
          snapshot.station.wecomHandling?.transport === "智能机器人长连接" ? "等待机器人与企微完成认证。连通后可点卡片或发「我的告警」。" :
          snapshot.station.wecomHandling?.reply === "待企微验证" ? "本机已准备接收参数。请在「运维中心 → 接收消息」验证公司 HTTPS 回调地址。验证后可在同一会话回复「我的告警」。" :
            "当前可在值守工作台登记处置。企微内处理需将自建应用的「接收消息」接到公司 HTTPS 网关的 /callbacks/wecom，并配置同一组 Token 和 EncodingAESKey。",
      ].join(" "),
    },
    {
      title: "业务入口巡检",
      value: probe?.status ?? "等待首次探测",
      detail: [
        latest,
        latest?.includes("证书已过期") ? "入口证书更新后会自动复测。" : "",
        dockerServices.length ? "另已登记 " + dockerServices.length + " 个容器服务，自检通过 " + dockerServices.filter((r) => r.status === "正常").length + " 个，详见项目资源。" : "",
        ...businessReads,
        ...receiptServices.map((r) => r.code + " · " + (r.taskReceipt!.taskId ? "任务 " + r.taskReceipt!.taskId + " · " : "") +
          r.taskReceipt!.status + "。" + (r.taskReceipt!.status === "待接入" ? "" : r.taskReceipt!.detail)),
        !receiptServices.length || receiptServices.some((r) => r.taskReceipt?.status === "待接入")
          ? "请提供一笔允许核验的任务编号、该笔任务的固定 HTTPS 只读查询地址、状态字段路径和成功值。如有，提供返回的编号字段、完成时间字段、处理中及失败值。需要鉴权时只需提供只读凭据的配置名。" : "",
      ]
        .filter(Boolean)
        .join(" "),
    },
    {
      title: "阿里云账号级资源（按需）",
      value: snapshot.station.accountBound ? "已登记账号" : "尚未绑定",
      detail: [
        ecsScope ? "目标 ECS 为 " + ecsScope + "。用团队 RAM 角色签发短期 STS 凭据。ecs:DescribeInstances 限定上述实例，查询云监控使用 cms:QueryMetricList，Resource 为 *。"
          : "按实际资源类型提供只读角色，登记地域及实例。轻量应用服务器使用对应的轻量实例与监控接口。",
        "核对费用时请提供一个有消费的账期（YYYY-MM）、实例归属，以及 bssapi:DescribeInstanceBill 只读权限，Resource 为 *。请通过已有凭据配置交付角色凭据。",
      ].join(" "),
    },
    {
      title: "备份清单与隔离恢复",
      value: resources.some((r) => r.module === "backups" && r.execution) ? "已登记备份任务" : "恢复点待核实",
      detail: [
        sources.length ? "主机侧已登记 " + sources.map((r) => r.name + " " + new Map(r.fields).get("容器目录") + "（" + r.status + "）").join("、") + "。" : "",
        ecsScope ? "云盘核对范围 " + ecsScope + (disks.length ? "，来宾系统识别到磁盘 " + disks.join("、") : "") + "。团队角色需要 ecs:DescribeDisks、ecs:DescribeSnapshots 只读权限，用实例、源盘、快照成功状态及创建时间匹配恢复点。" : "",
        "数据库请提供独立备份清单的只读入口及一笔可验证的测试数据。数据与整机各给一个最大数据损失、最长恢复时间及隔离恢复位置。"
      ].filter(Boolean).join(" "),
    },
    {
      title: "本人语音电话",
      value: voiceForMe === false ? "已停用" : snapshot.station.phone,
      detail: voiceForMe === false
        ? "当前个人告警仅通过企业微信发送。"
        : "使用电话通知时，登记接听号码、已审核的模板和外呼及通话回执权限。",
    },
    {
      title: "独立值守与整机离线通知",
      value: snapshot.station.watch ? "本机值守" + snapshot.station.watch.status : "等待本机值守记录",
      detail: [
        snapshot.station.watch?.reason,
        snapshot.station.watch?.fallbackConfigured ? "已配置独立通知入口，可在值守页核对故障的受理记录。" : "当前在本机保留值守记录，外部兜底入口待接入。",
        "整机离线验收需要另一台可持续运行的监测设备、可达的健康检查地址，以及本人同意接收通知的独立入口配置名。",
      ].filter(Boolean).join(" "),
    },
  ];
}

export function personalSetupSheet(snapshot: Snapshot, project: string, account?: string) {
  const name =
    snapshot.data.projects.find((p) => p.id === project)?.name ?? "个人项目";
  return [
    name + " · 个人实测接入清单",
    ...(account ? ["监控账号　" + account] : []),
    "通知接收人　本人",
    "",
    ...personalSetup(snapshot, project).flatMap((r) => [
      r.title + "　" + r.value,
      r.detail,
      ...(r.steps ?? []).map((step, i) => (i + 1) + ". " + step),
      "",
    ]),
    "全场景接入与验证",
    ...scopeEvidence(snapshot, project).flatMap((r) => [r.name + "　" + r.state, r.detail, ""]),
  ].join("\n");
}
