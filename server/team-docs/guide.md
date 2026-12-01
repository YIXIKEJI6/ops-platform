# 云巡成员工作台安装与使用手册

## 同事首次使用

1. 打开管理员提供的工作台地址，点「使用企业微信扫码」，用本人企业微信确认。企业应用可见范围内的同事首次扫码会自动获得普通成员身份，随后进入「运维总览」。会话有效期为 12 小时。
2. 在「运维总览」或「监控告警」选择「监控账号」。所有已登录同事看到相同的账号和监控数据。值守机原有的 SSH、服务与历史告警在「值守机现有监控」，同事接入的阿里云账号按名称列出。
3. 在「监控告警」看原单与最新证据，按需接手和复核。工作台会记录实际操作的登录账号。在「接入监控」可复制给 Codex 的接入指令，也可登记 SSH 主机。

公网网址使用公信证书。使用办公网专用地址的同事，按 IT 提供的指引信任办公网 CA。

## 个人身份与添加主机

告警责任人、接手人按企业微信通讯录显示，可用姓名搜索告警。姓名待同步时，成员可重新扫码登录，让平台重新读取通讯录。操作审计保留实际操作账号和来源 IP。

已有账号需要沿用操作历史时，先从 `/member#account` 进入，在「接入监控」点击「扫码绑定企业微信」。绑定成功后，扫码会进入原账号。值守管理员可在「操作审计」查看团队成员的记录，普通成员可核对本人的请求和所在项目的相关记录。

如果企微提示无权限，请管理员核对成员是否在「运维中心」应用的可见范围内。提示 60020 时，需要在企微管理后台核对应用的「企业可信 IP」。

在含个人开关的内测版，打开「值守与通知 → 企业微信」可设置「接收告警」，首次默认开启。扫码登录会沿用本人的企微身份。关闭只暂停发给自己的新企微告警，重新登录仍然有效。再次开启，从新告警开始推送。成员接入的主机和云账号按登记人通知，原值守项目按项目分工通知。「接口已受理」表示企微已接受请求，实际收件可在手机「运维中心」核对单号。

「接入监控」默认打开「SSH 主机」。每位登录同事都可在这里添加服务器。「团队主机」、运维总览和项目资源按同一口径计数。同项目内已核实的 SSH 和 ECS 来源合为一台，点「查看读数」或「ECS 实例资料」查看原始记录。超过采集周期及宽限时间的读数标为「读数已过期」。

同一监控账号下，各页右上角的「全部项目」使用同一份在用项目目录。切换页面或标签会保留选中的项目。查询已收起项目的历史告警、巡检结果或审计记录时，选择「全部项目」并搜索原项目名。接入首台主机时，可新建项目，或从「接入监控 → 管理项目 → 已收起项目」选用旧项目。

在「巡检与任务 → 任务计划」点「新增巡检计划」，选择项目、巡检对象，填写名称和执行周期（秒）。到点后点「最近结果」查看计划时间、实际执行时间和结果。创建人、项目负责人或值守管理员可修改周期、暂停和恢复。原值守机计划由原机执行，联网后同步计划和运行结果。云端 SSH 计划由云端执行。

在「项目资源 → 主机」统一查看服务器。ECS 是阿里云的云服务器，SSH 是云巡登录服务器采集读数的方式。同项目内已核对为同一台的记录合为一行，可按来源筛选，并在详情切换 ECS 实例与 SSH 登记。「服务与资料」显示接口、容器等业务服务的巡检结果。有运维交接资料时，展开即可查看项目登记的资源入口、存储桶或地域。

SSH 登记有误时，接入人或值守管理员可在「项目资源 → 主机」点行末「删除」。同时标有 ECS 和 SSH 的主机点「移除 SSH」，ECS 实例资料仍可查看。确认前核对主机名、项目和地址。云巡会停止该登记的 SSH 采集，清除接入凭据，保留历史告警和审计记录。

要删除建错的项目，先移除其中的资源并处理相关监控、巡检和活动告警，再到「管理项目 → 已收起项目」点「删除」。要停止某个阿里云地域的监控，在「接入监控 → 阿里云账号」找到对应地域，点「移除地域监控」。服务器和云实例继续运行。

在「归属项目」选择这台主机所属的业务项目。接入新业务时，点旁边的「新建项目」，输入项目名称，再点「创建并选用」。主机表单会自动选中新项目，保留已经填好的服务器信息。同名项目只有一个时直接选用已有项目。空项目只在本人的接入表单临时选用，最长 12 小时。首台主机接入后，团队都能在下拉框选它。最后一项在用资源移除后，项目自动收起，历史告警、巡检结果及操作记录仍可查询。

## 通过 Codex 接入阿里云账号

成员在自己的电脑上打开 Codex，提供云巡地址、云账号显示名、阿里云地域和本人选定的只读配置名或私有文件路径。「接入监控 → 阿里云账号」可以复制这段指令。可直接对 Codex 说：

> 把我指定的阿里云只读配置接入团队云巡，显示名用「订单生产」，地域用 cn-hangzhou。下载该工作台的 /yunxun-connect.py，用 --member-code 和我指定的本机 CLI 配置或凭据文件运行。请给我在终端输入授权码的机会。完成后回读实例数、首轮采集时间、状态和团队监控链接。

1. 从已登录的「接入监控 → 阿里云账号」下载接入工具。工具需要 Python 3。在同一页生成一次性接入授权码，于 5 分钟内在终端按提示输入。阿里云 AccessKey 由工具从指定的本机配置或私有文件读取。
2. 值守机使用这份凭据向阿里云核对所属 UID，读取指定地域的 ECS 清单。后续由值守机持续采集，接入人的电脑可以关机。成员自己的电脑需要能到达云巡，值守机需要能访问阿里云接口。RAM 只读调用包括 ECS 实例清单和 CloudMonitor 指标。设备内存指标需要目标实例有相应监控数据。[阿里云身份核验](https://www.alibabacloud.com/help/en/ram/developer-reference/api-sts-2015-04-01-getcalleridentity) · [ECS 清单](https://www.alibabacloud.com/help/en/ecs/developer-reference/api-ecs-2014-05-26-describeinstances) · [CloudMonitor 指标](https://www.alibabacloud.com/help/en/cms/cloudmonitor-1-0/developer-reference/api-cms-2019-01-01-describemetriclist)
3. 先将环境变量 `YUNXUN_URL` 设为负责人提供的工作台根地址，再将配置名、显示名和地域换成成员指定的值。已通过系统信任公司 CA 的设备可以省略 `--ca`，已有脚本的设备可跳过下载。

```sh
curl --fail --cacert ./yunxun-lan-ca.crt "$YUNXUN_URL/yunxun-connect.py" -o yunxun-connect.py
python3 yunxun-connect.py --url "$YUNXUN_URL" --ca ./yunxun-lan-ca.crt --member-code --profile 订单只读 --name 订单生产 --region cn-hangzhou
```

使用阿里云 CLI 的 AK 或 StsToken 配置时显式指定 `--profile`。也可以用 `--credentials-file /私有目录/readonly.json` 替换它，JSON 字段为 `accessKeyId`、`accessKeySecret` 和可选的 `securityToken`。可用 `--account-id` 指定要核对的云账号 UID。值守机加密保存采集凭据，其他登录成员只能读取账号名称、地域、实例、采样和告警。

4. 默认发现这个地域中该凭据可读的 ECS。只采部分实例时重复指定 `--instance i-…`。需要容量告警时指定 `--cpu-limit` 或 `--mem-limit`，例如 `--cpu-limit 85` 表示新鲜 CPU 样本达到 85% 时建单。其他同事打开脚本输出的链接，或在工作台的「监控账号」下拉框中选择它，就能查看实例、CPU、内存和告警。
5. 首轮清单成功后开始采集指标，之后每五分钟复采。首轮脚本输出包括地域、实例数、清单读取时间和状态。地域无实例、云监控缺少近期读数和采集中断会分别显示。再次获得有效观测后复核原告警。更多地域使用同一账号、另一地域重新执行。凭据轮换由原接入人用相同地域重新接入；临时安全令牌需要到期前更新。一个云账号对应一个选择项。

## 接入第一台服务器

1. 打开「接入监控 → SSH 主机」，选项目，填主机名称、IPv4、端口、SSH 用户名和密码，点「测试并接入」。目标机须允许采集账号用 SSH 密码登录，且云巡能直达 SSH 端口。Linux 使用 Python 3 读取指标，Windows 使用 OpenSSH 和可读取系统指标的 PowerShell。
2. 首次连接时，用可信 SSH 客户端已保存的记录或请服务器负责人核对页面指纹，再点「指纹一致，继续」。在同一项目里与已验证主机的身份匹配时，云巡会自动核对。
3. 第一次读到 CPU、内存和系统盘后，主机显示「采集中」。云巡同轮读取可访问的 Nginx 或 IIS 站点配置证书、Docker 镜像与挂载，以及 Windows Server Backup 本机目录。盘点受限时保留上次成功结果。挂载盘点可定位备份对象，恢复点须由实际备份来源核对。各列表的「刷新」会读取最新记录，主机、域名、镜像与备份页面可同时触发当前范围的 SSH 重新采集。
4. 密码由采集服务加密保存。换密码后，由接入人或值守管理员点「更新密码」，验证成功即恢复采集。指纹变化或认证失败时，平台暂停自动连接。服务器重装后请先通过可信渠道重新核对身份。
5. 「暂停采集」可随时停止自动连接。已有密钥主机继续使用原配置。系统盘阈值可在新接入时选填，采集中断及恢复沿用原告警规则。

## 证书自动续签

进入「域名与证书 → 证书续期」，打开一条证书记录查看自动续签。新记录默认开启，项目负责人或值守管理员可以关闭。开关按项目和域名保存，证书更换后继续生效。

接入签发和部署服务后，工作台按任务周期检查证书，从配置的续签窗口开始处理临期或已过期证书。执行回执和入口 TLS 复查通过后，结果显示在证书旁。待接入、执行中和结果待核对也各有状态。

值守管理员可在成员工作台的 `integrations.json` 的 `jobs` 中登记证书任务。配置 `kind: "certificate"`、`managedBy: "member"`、`project`、`domain`、与执行器资源一致的 `id`、`name`、`minutes` 和 `renewDays`（默认 5 天）。将 `endpoint` 指向该证书执行器的 HTTPS `/v1/operations`，用 `tokenEnv` 引用 `integrations.env` 中的专用 `OPS_ADAPTER_` 凭据，保存后重启成员工作台。签发配置和入口部署由登记的执行器维护。

## 处理项目告警

在「监控告警」打开原单，核对项目、对象、观测时间和证据。点击「接手告警」后，原单记录本人账号。其他操作者可以查看处理进度。原接手人可以记录「确认故障」，或据实登记误报并填写原因。已登记的业务入口还支持「待上线」。数据恢复应以相同对象、相同规则的新观测验证，点击「复核恢复」可核对最新证据。当前仍异常时保留原单。

进入「操作审计」可按项目核对有权查阅的记录。成员端提供共享监控、账号接入及原单处置。原值守机的云侧配置、执行器、对外通知与备份作业由获授权的值守人员管理。

## 值守机安装

已从源码构建时，可在独立的本机状态目录启动成员端。以下命令会生成一个本地管理员账号，登录信息保存在新建文件中。按需换用空闲端口。

```sh
mkdir -p .local/member-dev
OPS_STATE_DIR=.local/member-dev node server/team-admin.ts create-admin local-admin .local/member-dev/login.txt
OPS_STATE_DIR=.local/member-dev node server/team-server.ts --local-only 4321
```

打开 `http://127.0.0.1:4321/member#account`，使用 `.local/member-dev/login.txt` 里的账号和密码验证成员入口。

安装包内是预构建的 macOS 成员入口。需要 Node.js 24 或以上、Python 3、系统的 OpenSSL 和 OpenSSH。以下命令在解压后的软件目录执行。将示例参数替换为实际办公网地址、网段和域名。

**仅在这台 Mac 使用**时，执行 `python3 scripts/install_team.py --local-only`，然后从 `http://127.0.0.1:4321/member#account` 使用已有账号登录。服务只监听本机回环地址，切换 Wi-Fi 后仍可使用。这里的 127.0.0.1 始终指打开浏览器的那台电脑。值守机上的 Codex 可将这个本机根地址传给 `yunxun-connect.py --url`。

**启用办公网共享**时，先确认值守机所在网络和同事可访问的固定地址，再使用办公网参数切换同一个成员服务。

```sh
python3 scripts/install_team.py --address 192.0.2.10 --prefix 24 --hostname ops.example.org --port 8443
```

安装器在当前 macOS 用户的 LaunchAgents 中登记成员服务，发布到 `~/Library/Application Support/YunxunOps/member-releases/`，数据和私钥保存在同一值守机的 `.local/`。已有值守平台时，成员服务读取原平台的真实项目数据库。空白值守机启动后提供「团队监控」，可以直接登记 SSH 主机或接入阿里云账号。需要运行原值守机的全部定时任务时，按原工作台 README 配置本机 Codex 与接入资源，再运行 `python3 scripts/install_local.py`。

选择办公网共享并安装完成后，将同一个 HTTPS 链接发给同事，每位同事在自己电脑上用公司企业微信验证。

局域网流量使用专用 TLS 证书。安装输出包含可分发的公开 CA 路径和指纹。`ca.key`、`server.key`、主机采集私钥、cloud-credentials.key 和 SQLite 数据仅保存在值守机。软件 ZIP 供安装程序使用，数据迁移应另作受控备份。

`--replace-shares` 可在原值守机上将旧的局域网 4319、4320 链接跳转到统一的 HTTPS 入口。以局域网 IP 访问原 4319 的 `/yunxun-lan-ca.crt` 可获取公开证书，安装前始终独立比对管理员提供的指纹。

域名启用需要办公网 DNS 将工作台域名解析到值守机的固定局域网地址。同事可使用 `https://ops.example.org:8443/` 这样的地址访问。省略端口需要内网 443 监听，或受控的 TCP 转发到值守机的 8443，同时保留浏览器原始域名。更换 IP 或域名后，用新参数重跑安装并分发新 CA。相同地址重跑会复用专用 CA，叶证书不足 30 天时重签。CA 到期前由管理员安排更新。

「操作审计 → 操作记录」可按项目、来源和状态筛选，也可搜索操作事项、姓名、企微账号或 IP。列表显示企微通讯录姓名，详情可查已验证的企业微信账号。通讯录姓名尚未同步时显示企微账号。旧的成员记录通过原成员的企微绑定补全，缺少绑定时显示「企微身份待核验」。后台任务显示执行器，未验证的登录尝试标为「未认证」。成员可查本人的请求和来源 IP，以及获授权的项目记录。值守管理员可查团队成员的请求。

IP 取当前连接对端。使用办公网 HTTPS 网关时，在可信网关用客户端连接地址覆盖 X-Real-IP，安装时用 `--trusted-proxy 网关IPv4` 指定网关。普通浏览器传来的转发头会被忽略。来源经过 NAT 时可能多人显示相同 IP。成员 API 可通过 `GET /api/state?mode=live&view=audit` 加载同一份合并记录，可选 `source` 指定监控账号。

浏览器扫码登录及绑定共用自建应用的 `OPS_WECOM_CORP_ID`、`OPS_WECOM_AGENT_ID` 和 `OPS_WECOM_SECRET`。

1. 在企业微信管理后台打开「应用管理 → 运维中心 → 企业微信授权登录 → 设置授权回调域」，填写办公网工作台的域名。浏览器通过非默认 HTTPS 端口访问时，回调域带上相同端口。例如使用 `https://ops.example.org:8443` 时填 `ops.example.org:8443`。工作台接收回调的路径为 `/api/team/wecom/qr/callback`。[企业微信官方配置说明](https://developer.work.weixin.qq.com/document/path/98151)
2. 在同一应用的「企业可信 IP」中放行值守机访问企微接口所用的固定出口 IP。检查应用可见范围包含要使用工作台的员工。通讯录读取权限决定能否显示姓名。
3. 从员工电脑用公司内网 HTTPS 链接发起扫码，确认浏览器从官方二维码页面回到工作台。在「操作审计」核对刚才的「登录工作台」记录及来源 IP。

## 公网入口

在 HTTPS 网关上为工作台域名配置独立站点，使用覆盖该域名的公信证书，后端在办公网运行 HTTPS。网关配置示例为 `deploy/docker/yunwei-public.nginx.conf.example`。使用前替换域名、上游地址、端口和证书路径。

在工作台的 `team-lan.json` 中设置 `publicProxy: true` 和 `publicPort: 10443`，并把 `trustedProxy` 设置为工作台实际看到的网关 IPv4 地址。网关覆盖客户端地址头，同时通过受保护的配置注入与值守机 `OPS_PUBLIC_GATEWAY_KEY` 一致的 32 字节十六进制密钥。网关用办公网 CA 校验上游证书。上线前从外部网络核对域名、证书、扫码返回和审计的客户端地址。

企微「授权回调域」填写实际公网域名和端口。值守机向企微请求身份接口的固定公网出口加入「企业可信 IP」。从已有账号入口绑定管理员后，管理员可从公网以同一企微扫码查看全员操作。

## 给成员的 AI

通过公网入口使用时，在允许 Codex 操作的浏览器中用本人企业微信登录。可让 Codex 填写项目、主机名称、地址、端口和用户名。由本人在密码框输入密码，按可信记录确认首次指纹。接入后通过「查看读数」核对采样。

从成员提供的办公网 HTTPS 根地址开始。在仅本机模式下，值守机上的 AI 使用本机回环地址。优先使用成员已登录的浏览器。办公网命令行客户端需要信任组织分发的 CA，使用独立 cookie jar。按成员指明的监控账号和原单执行写操作，源账号随查询和写入请求显式传递。

| 目的 | 方法和路径 | 参数及判据 |
| --- | --- | --- |
| 核对服务 | GET /health | service 为云巡成员工作台，mode 为 live |
| 发起浏览器扫码 | POST /api/team/wecom/qr/start | 使用返回的 authorizeUrl，在同一浏览器中由本人到企微官方页面扫码。登录成功后进入「运维总览」。已登录成员绑定本人企微时可提交 bind: true 和 returnTo，绑定完成后回到发起页 |
| 完成扫码 | GET /api/team/wecom/qr/callback | 企业微信带 code 与 state 返回，原浏览器自动回到工作台。可用 GET /api/team 核对 member 与 wecom |
| 终端接入工具使用的企微核验 | POST /api/team/wecom/login/start、/confirm | 接入工具使用同一个 Cookie jar 交换手机企微收到的验证码 |
| 已有账号登录 | POST /api/team/login | 原值守或已发放的个人账号使用 login 和 password |
| 查询成员操作记录 | GET /api/team/operations | 管理员看团队，普通成员看本人。next 非空时用 before=next 查询较早记录 |
| 获取成员及来源 | GET /api/team 或 GET /api/team/sources | 登录信息、共享项目、SSH 主机或 sources 列表。每个云账号有稳定 id、显示名及各地域的 lastRead、status、实例数 |
| 管理共享项目 | GET /api/team/projects | 已登录成员查看在用和已收起的项目，used 表示在用，canRemove 表示本人有删除权限 |
| 新建或选用共享项目 | POST /api/team/project | 提交 name（1–64 个字符）或用 id 选用一个已登记的项目。200 返回 id、name、created。created 为 false 表示复用已有项目。若旧数据有多个同名项目，409 提示按编号选用或改名 |
| 接入云账号 | POST /api/team/sources | name、region、accessKeyId、accessKeySecret，可选 accountId、securityToken、instances、cpuLimit、memLimit。201 返回真实 UID 和首轮清单信息 |
| 读取工作台 | GET /api/state?mode=live&source=账号UID | data.projects/resources/incidents/runs、monitoring；以原始观测时间和状态为准 |
| 核对主机身份 | POST /api/team/host/identity | 新增时传 project、name、address、port、user，更新时传 id。返回五分钟有效的一次性 ticket、fingerprint 和 trusted。首次由本人核对指纹 |
| 密码接入 | POST /api/team/host | 原连接信息、ticket、password，可选 diskLimit。读到真实指标后返回 id。通过 GET /api/team 核对状态和 lastRead |
| 更新 SSH 密码 | POST /api/team/host/password | id、该主机的一次性 ticket、password。由接入人或值守管理员验证新密码，成功后替换 |
| 手动采集 | POST /api/team/sample | id；通过后查看同一 host 的 lastRead 和真实读数。暂停用 POST /api/team/pause |
| 接手原告警 | POST /api/action | source、mode=live、action=claim、id。再次读取原单核对 assignee |
| 核实原告警 | POST /api/action | source、action=reviewIncident、mode、id、outcome、note、revision。revision 取当前原单 guide.reviewRevision |
| 复核和重新启用 | POST /api/action | source 标识监控账号，verify 需原接手人。resumeIncidentAlerts 另传当前 review.at 作为 reviewedAt |
| 停止会话 | POST /api/team/logout | 空 JSON 对象 |

POST 需要 `Content-Type: application/json`、`X-Workbench: team` 和与访问地址一致的 `Origin`（含实际端口）。source 省略或传 station 时读取值守机现有数据。401 表示需要登录，403 表示当前动作需要接入人或账户管理员，404 表示该来源或记录不存在，409 时重读记录，422 时核对账号或采集配置。AI 每次写入后通过 GET 核对同一对象；断线重连后先查询原单，避免重复创建。账单金额、通知送达、恢复和服务器运行情况分别查各自证据。

本说明供维护人员和 AI 使用，固定路径为 `/guide.md`。功能和实际闭环详见同站 `/features.md`。
