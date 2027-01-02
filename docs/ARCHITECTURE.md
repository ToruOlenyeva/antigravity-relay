[English](ARCHITECTURE.en.md) | [简体中文](ARCHITECTURE.md)

# Antigravity Relay 架构设计文档

本文档深入阐述 Antigravity Relay 的双层通道架构、全等级（`Free` / `Plus` / `Pro` / `Ultra` / `GCP`）配额探针矩阵、3 卡片融合与行内配额手风琴 UI、个人通道本地透明反向代理与 `SetCloudCodeURL` 漂移自愈机制、`429`/网络异常可中断退避重试状态机、双层思维签名（`thoughtSignature`）无损剥离机制以及 HTTP API 接口规范。

## 1. 核心架构与运行模型

本扩展运行于 <b>Google Antigravity 2.0</b> 桌面客户端环境，由两大协同组件构成：
- <b>前置路由与自愈钩子（relay-hook.cjs）</b>：挂载于宿主 `PreInvocation` 与 `Stop` 生命周期事件，负责在每次对话推理前确保 Sidecar 服务在线，结合 `language_server.log` 字节尾漂移检测将本地透明反向代理地址实时同步至 `language_server.exe`。
- <b>Sidecar 常驻微服务与可视化面板（sidecars/panel/）</b>：采用原生免构建前后端物理解耦架构，同时监听宿主动态分配端口与固定 `8089` 端口，并在内部自举启动 CloudCode 本地透明反向代理（默认 `8091` 端口，支持 `8091..8099` 及随机端口自动回退）与 `2s` 漂移看门狗。

### 1.1 模块化工程目录树

```
antigravity-relay/
├── assets/                      # 品牌矢量图标与双语高清预览图
├── docs/                        # 深度技术架构设计文档
├── lib/
│   └── proto-scrub.cjs          # Protobuf 跨通道思考签名离线剥离引擎
├── sidecars/
│   └── panel/                   # 原生免构建前后端物理分离 Sidecar 面板
│       ├── bridge/              # 后端高内聚业务子模块目录
│       │   ├── channel-catalog.mjs     # 通道等级判定、API 错误解析、模型目录与凭据归一化
│       │   ├── channel-switch.mjs      # GCP 卡片增改、配额池切换、切项目与四重切号动作
│       │   ├── cloudcode-discovery.mjs # CloudCode API gzip 传输、GCP 多源发现与响应解析
│       │   ├── cloudcode-proxy.mjs     # 本地反代、SetCloudCodeURL 探活看门狗与 429/5xx 退避重试
│       │   ├── ls-rpc.mjs              # LS 日志字节游标增量解析、进程发现与 Connect-RPC
│       │   ├── net-proxy.mjs           # 系统代理探测、防池化 CONNECT 与 SOCKS5 隧道适配器
│       │   ├── oauth-extract.mjs       # PE64 客户端二进制动态 OAuth 客户端提取器
│       │   ├── oauth-launcher.mjs      # 旁路 OAuth 登录、多开隔离实例与会话遥测
│       │   ├── plugin-updater.mjs      # Git/ZIP 独立插件自更新器与未提交改动保护
│       │   ├── quota-probe.mjs         # 多通道配额探测编排、in-flight 去重与 600s 冷却控制
│       │   ├── route-selector.mjs      # 模型家族映射与双层重置时间个人通道选路器
│       │   ├── signature-scrub.mjs     # SQLite Protobuf 思维签名离线无损剥离器
│       │   ├── snapshot-reconcile.mjs  # 宿主外观读取、实时凭据回填与模型/配额快照对账
│       │   ├── token-vault.mjs         # Windows DPAPI 本地静态 Token 加解密引擎
│       │   ├── wincred-auth.mjs        # 双 OAuth 客户端选型、WinCred P/Invoke 与令牌刷新
│       │   └── wincred-ls.mjs          # 实例存储同步 (app_storage/state.vscdb) 与统一兼容门面
│       ├── app.js               # 前端核心交互、自定义下拉、生命周期与状态同步引擎
│       ├── i18n.js              # 前端中英双语严格隔离词典
│       ├── index.html           # 前端 3 卡片骨架页面
│       ├── ls-bridge.mjs        # 后端主协调器、实时快照组装与统一导出门面
│       ├── main.mjs             # 后端双端口 HTTP 路由与 SSE 实时广播入口
│       ├── store.mjs            # 配置原子化落盘与脏模型自动清洗
│       ├── styles.css           # 前端深浅色与现代/经典双风格样式表
│       ├── ui-channels-drawers.js # 通道列表、行内配额手风琴与错因诊断抽屉模块
│       ├── ui-prefs.js          # 外观风格、4 档比例字号、宿主字号同步与自更新偏好模块
│       ├── ui-routing.js        # 模型算力路由、等级耗尽回退与自动重试开关模块
│       └── ui-session-quota.js  # 行内配额进度环、模型芯片与多池卡片节点构建器
├── agy-relay-config.example.json # 脱敏示例配置档案
├── hooks.json                   # Antigravity Hook 配置文件
├── open-panel.bat               # 独立小窗快速启动脚本
├── plugin.json                  # Antigravity 插件公开元数据契约
├── relay-hook.cjs               # 会话生命周期 Hook 拦截与漂移检测器
├── README.en.md                 # 英文说明文档
└── README.md                    # 中文说明文档
```

```
+-----------------------------------------------------------------------+
|                       Google Antigravity 2.0 宿主                      |
|  +---------------------------+       +-----------------------------+  |
|  |   language_server.exe     |       |   Auxiliary Pane / 8089     |  |
|  +-------------+-------------+       +--------------+--------------+  |
|                |                                    |                 |
+----------------|------------------------------------|-----------------+
                 | SetCloudCodeURL + 2s 漂移自愈       | HTTP + SSE
                 v                                    v
+-----------------------------------------------------------------------+
|              Antigravity Relay Sidecar (Port 8089 & Proxy)            |
|  +-----------------------------------------------------------------+  |
|  |  本地透明反向代理 (8091..8099 / 漂移看门狗 / 退避重试引擎)         |  |
|  |  - 动态替换目标个人账号 Authorization: Bearer <Token>            |  |
|  |  - 流式剥离请求体 JSON thoughtSignature 防止 400 签名校验失败    |  |
|  |  - 可中断指数退避重试 (429 限流 / 5xx / Socket 断连与超时)         |  |
|  +-----------------------------------------------------------------+  |
|  |  3 卡片融合界面（会话思维签名 / 通道与行内配额手风琴 / 算力路由）     |  |
|  +-----------------------------------------------------------------+  |
|  |  双轨零打断 OAuth PKCE 登录 + SQLite 离线 Protobuf 签名剥离器    |  |
|  +-----------------------------------------------------------------+  |
+-----------------------------------------------------------------------+
```

## 2. 全等级识别矩阵、配额探针与结构化错误诊断

### 2.1 动态客户端版本握手、LoadCodeAssist 回落机制与 Daily 配额获取
`wincred-ls.mjs` 与 `cloudcode-discovery.mjs` / `quota-probe.mjs` 实时从宿主 `language_server.log` 动态提取当前客户端版本号（如 `Language server version: 2.29.0`，随客户端升级自动同步），并在调用 `/v1internal:loadCodeAssist` 时携带完整 `{ ideType: "JETSKI", ideVersion: "<clientVersion>", pluginType: "GEMINI", platform: "WINDOWS_AMD64" }` 载荷（个人账号优先请求 `https://cloudcode-pa.googleapis.com`，失败或返回空体时自动回落至 `https://daily-cloudcode-pa.googleapis.com`）以获取私有伴生项目 ID（彻底规避漏传版本导致的 `"aicode-consumers"` 免费降级池 429 陷阱）。完成握手后，个人通道统一通过 Daily 官方服务池（`https://daily-cloudcode-pa.googleapis.com`）发起 `/v1internal:fetchAvailableModels` 与 `/v1internal:retrieveUserQuotaSummary`（`GCP` 计费通道固定请求 `cloudcode-pa.googleapis.com`）：
- 在携带动态原生请求头与有效伴生项目 ID 下，上游会对付费 `Pro` 与 `Ultra` 账户下发三大配额组：`Gemini Models`（5 小时 + 周限额）、`Claude and GPT Models`（5 小时 + 周限额）以及 `Gemini 4 Argon`（`bucketId: "gemini-argon-wtu-weekly"` 周限额）与可用模型列表，并缓存至 `acc.cachedQuota` 与 `acc.cachedQuotaByPool.daily`。
- 针对 Go `proto3` 零值序列化省略机制：当某个配额桶或模型的 `remainingFraction === undefined` 但存在 `resetTime` 时，系统精确判定为 `0%`（已耗尽），杜绝误判为 `100%`。

### 2.2 通道等级识别（含 Unknown 保底）、结构化错误抽屉与隔离多开
`channel-catalog.mjs`、`cloudcode-discovery.mjs` 与 `quota-probe.mjs` 严格依据 Google 官方元数据判定通道等级、构建动态模型白名单并抽提结构化错误：
1. <b>原生列表严格对齐、`dynamicModelRegistry` 动态自学习与 `Unknown` 保底</b>：前台活跃账号直读宿主 `GetUserStatus`（`clientModelConfigs`）真实可用列表并过滤 `disabled` / `Unavailable`；后台多账号探测以 `agentModelSorts` 原生白名单为准（剔除内部 `\bsonar\b` 代码分析节点），并通过 `dynamicModelRegistry` 实时学习占位符与 `Orchestrator (Argon)`（`MODEL_PLACEHOLDER_M668` $\rightarrow$ `gemini-pro-orchestrator-g1-pro`）映射，同时在 `index.html` 与徽章节点注入 `translate="no" class="notranslate"` 防外部 DOM 汉化劫持；未确认订阅源时保底标记为 `Unknown`。
2. <b>多 OAuth Client 刷新隔离、探测防风暴韧性与 600s 路由冷却</b>：`wincred-auth.mjs` 中的 `buildCleanChannelToken` 完整保留与 `refresh_token` 一致的 `refreshedForRt` 字段；`net-proxy.mjs` 对 HTTP `CONNECT` 强制传 `agent: false`（配合 `setNoDelay(true)`）杜绝 Node 26 默认 `keepAlive` 连接池复用半关闭隧道套接字，仅在 `ECONNREFUSED` / `ENOTFOUND` / `EHOSTUNREACH` / `ENETUNREACH` 代理端口彻底不可达时回退直连，其余隧道抖动优先以新套接字重试代理并透传 `proxyFailed: true`（严禁静默跌入被墙 IP 直连黑洞）；`callCloudCodeApi` 携带 `Accept-Encoding: gzip, deflate, br` 将 `fetchAvailableModels` 载荷从 `~264KB` 压缩至 `~15KB`，配合 `12s` 硬超时、1 次瞬态退避重试、`2` 路并发限制、`probeChannelQuotaSnapshot` 按 `channelId` 维度 in-flight Promise 去重、`cloudcode-proxy.mjs` 流式结束 `15s` 后台刷新防抖，并取消新版消费号 `companionProjectId === ""` 触发的循环重探；`parseCloudCodeApiError` 写入 `acc.lastProbeError` 时在 `network_error` 下隔离 `loadIneligibleInfo`，且对已持有效配额的账号仅在后台连续 `>= 2` 次网络超时后才写入红标，命中 `#3501` 或 `VALIDATION_REQUIRED` 时自动写入 `600000ms` 路由退避冷却；文本兜底提取 `validationUrl` 时强制校验受信任验证域名白名单（仅允许 `accounts`/`myaccount`/`support`/`one`/`payments`/`families.google.com` 并对 `auth_expired` 拦截 `developers.google.com` 401 文档链接），前端 `startIsolatedBrowserLogin` 校验 `res.ok` / `error` 并弹出 Toast 明示报错防止静默吞错；针对 `VALIDATION_REQUIRED` 账号在 `fetchAvailableModels` 返回 `200` 而 `retrieveUserQuotaSummary` 返回 `403` 或后者瞬态空分组的问题，`quota-probe.mjs` 自动以备用载荷补查并在 `hasValidModelsOnly` 中阻断 `401/403`/验证类硬错误与既有硬错（防止误清 `403 需验证` 标）、瞬态空分组时保留同等级既有 `quotaGroups`，配合 `snapshot-reconcile.mjs` 本地 LS 实时分组反向自愈、`store.mjs` 落盘非空分组防覆盖及 `main.mjs` 签名追踪 `cachedQuota.quotaGroups` 与桶余额。
3. <b>3 卡片融合 UI 与 CSS Grid 行内配额手风琴</b>：主面板仅保留「会话思维签名」「通道与账号管理」「模型算力路由」三张核心卡片；每张账号卡片内部通过 CSS Grid（`grid-template-rows: 0fr <-> 1fr` 配合 `.account-quota-drawer-clip` 裁剪容器、`140ms cubic-bezier(0.2, 0, 0, 1)` 缓动）承载行内配额抽屉，消除传统 `content-visibility: allow-discrete` 折叠延迟并防止与报错抽屉视觉冲突。
4. <b>独立多开实例（`+ 多开实例`）与双通道全链路硬隔离</b>：`oauth-launcher.mjs` 通过 `--user-data-dir=<path>` 实现 Chromium 实例目录隔离并保留主窗口 `writer_id`；OAuth 登录与删号归档按个人（`oauthTokensByEmail`）与 `GCP`（`gcpOAuthTokensByEmail`）物理分桶读写，`store.mjs` 并发落盘合并时校验通道类型、`savedAt` 与 `refresh_token` 轮换状态防止脏数据回滚。

### 2.3 Antigravity 原生双 OAuth Client 选择与 `SearchGCPProjects` 项目发现机制
为彻底对齐 Antigravity 客户端原生选项目行为，`wincred-ls.mjs`、`oauth-launcher.mjs` 与 `cloudcode-discovery.mjs` 实现原生双客户端分流与 GCP 扫描：
1. <b>PE64 动态双 OAuth Client 识别、三阶向后兼容提取链与 MCP 客户端过滤</b>：`wincred-ls.mjs` 通过 `getOAuthClientForChannel(channelType)` 按通道精确选型——个人通道选用消费级客户端（`1071006060591-`），`GCP` 通道选用具备 Cloud Resource Manager API 权限的原生 GCP-TOS 客户端（`884354919052-`），并在刷新池与扫描流程中显式排除无关的 MCP Google Pay 客户端（`1098991175725-`）。底层 [oauth-extract.mjs](../sidecars/panel/bridge/oauth-extract.mjs) 采用三阶向后兼容提取链（<b>Tier 1</b> 通配寄存器 Go x64 初始化序列，同步兼容 `<= 2.37.0` 的 `rcx`、`2.38.0+` 的 `rdx` 及后续 `r8..r15` 通用寄存器；<b>Tier 2</b> 先收集 `.rdata` RVA 再在 `.text` 按 `RIP-relative LEA` 邻近配对并按 35 字节截断防 `.rdata` 无 `\0` 串粘连；<b>Tier 3</b> 有界 `.rdata` 窗口正则兜底），确保新旧客户端零回归提取。
2. <b>`AGY_GCP_OAUTH_SCOPES` 作用域隔离</b>：`GCP` 通道旁路授权使用专用作用域集合 `AGY_GCP_OAUTH_SCOPES`（移除仅限消费级的 `aicode` scope，保留 `cloud-platform`、`userinfo.email` 等标准 GCP 权限），并在刷新 Token 时通过 `refreshOAuthAccessToken(refreshToken, preferChannelType)` 优先匹配对应通道客户端。
3. <b>原生 `SearchGCPProjects` 对齐与内嵌授权扫描引导</b>：`fetchCloudResourceV3Projects` 对齐宿主原生接口发起 `GET /v3/projects:search?query=state%3AACTIVE&pageSize=100`（不附带 `X-Goog-User-Project` 头），并在 `channel-catalog.mjs` 与前端 `app.js` 完整保留真实的 AI Studio GCP 项目（如 `gen-lang-client-` 开头项目，仅过滤内部消费池占位 ID）；当消费级 Token 触发 `403` 时返回 `reason: "gcp_oauth_required"`，由添加 GCP 抽屉警示条内嵌展示「授权 GCP 并扫描」一键补权按钮。

## 3. 双层通道架构：主通道重载切换 vs 个人通道免重载路由

### 3.1 第一层：独立通道池「启用」切换、四重登录态同步与双模式签名剥离
当用户在「通道与账号管理」点击某张卡片的「启用」按钮时：
1. <b>Antigravity 2.29+ / 2.43.1+ 四重登录态双轨同步与单实例无感自重启</b>：显式设置凭据 `auth_method: "consumer"` 或 `auth_method: "gcp"`，优先读取 `gemini:antigravity-unified` 并向后回退 `gemini:antigravity`，写入时经 Win32 `CredWriteW` 同步双写 `gemini:antigravity-unified`（含 `"unified": true`）与旧键 `gemini:antigravity`（或隔离实例双写），同步落盘 `state.vscdb` Protobuf Sentinel、`google.geminicodeassist` 与 `app_storage.json`；离线重启脚本通过 `return ,$set` 与 `[int[]]` 安全枚举并终止目标实例进程，再经 WMI 静默拉起并在启动前二次覆写防回写覆盖。
2. <b>会话级签名归属检测与离线 Protobuf 无损剥离</b>：在读取 `transcript.jsonl` 统计的同时检测 `.db` / `.db-wal` 思考签名归属（内置 `readOk` 锁守卫）；「清除签名」下拉菜单支持清理当前会话或全项目错配签名，提交事务后强制执行 `PRAGMA wal_checkpoint(TRUNCATE);` 防 `.db-wal` 反弹。

### 3.2 第二层：个人通道本地透明反向代理、漂移自愈与自动重试引擎
当主界面处于任意个人通道时，底部「模型算力路由」在不重载界面的前提下完成跨个人账号算力接力（`GCP` 通道完全独立）：
1. <b>`SetCloudCodeURL` 本地代理挂载、存活探活门禁、2.43.1+ 静默漂移自愈与家族去 4 归一</b>：Sidecar 启动时按 `[8091..8099, 0]` 绑定本地回环端口，全链路放行任意合法高端口（`1024..65535`），并在调用 `SetCloudCodeURL` 前强制执行 `/__agy_proxy_ping`（`350ms` 超时）探活门禁，杜绝向宿主推送死端口导致 `connectex` 报错。针对 2.43.1+ 自主 `/v1internal:loadCodeAssist` 与 `UseAICodeMendel` 会静默重置直连且 HTTP 429 不记录直连 URL 的陷阱：① 本地代理处理自主 `loadCodeAssist` 后（距上次同步 `> 8s`、`15s` 防抖）延迟 `200ms` 强制重挂 `SetCloudCodeURL`；② 共享 64KB 日志尾检测 `hasLsDriftedToDirectCloudCodeUrl` 仅以 `SetCloudCodeURL` 与本地推理端点（禁以 `loadCodeAssist`）作为锚点，覆盖 `UseAICodeMendel routing switch changed`、`Auth succeeded, refreshing features`、`HTTP 429` / `RESOURCE_EXHAUSTED (code 429)` 与 `connectex` 漂移信号；③ 配合 Sidecar `2s` `statSync` 看门狗（`4s` 防抖）与 `45s` 保活窗口实时重挂；④ 跨 `channel-catalog.mjs`、`route-selector.mjs`、`cloudcode-proxy.mjs` 与 `relay-hook.cjs` 将 `Gemini 4 X` 与 `Gemini X` 等价归一，确保客户端模型更名后路由零失配。
2. <b>全账号候选池 2 层自动轮询与低等级优先耗尽回退开关</b>：全池自动轮询（`auto_poll`）按「先周限额重置时间、再 5 小时限额重置时间」两层排序选路（同窗口锁定当前激活账号防跳变）；开启 `routing.tierFallbackToAny` 时，指定等级或指定账号耗尽 / 429 将按低等级优先顺序（`Free -> Plus -> Trial Pro -> Paid Pro -> Ultra`，同等级内仍按双层重置时间优先）跨号兜底以节省高阶付费额度。
3. <b>429 / 5xx / 网络异常可中断退避重试引擎（`autoRetryOnTransientError`）</b>：由模型路由卡片中第二个胶囊开关控制（默认 `true`）。请求执行前绑定 `req.on("aborted")` 与 `res.on("close")` 取消监听（`sleepAbortable`）；按三类故障分配独立预算重试（未开始回写响应头前生效）：① 网络断连/超时最多 3 次退避 `[800, 1800, 3200]ms`；② 上游 `500/502/503/504` 最多 3 次退避 `[1000, 2200, 4000]ms`；③ 池内全部账号均遇 `429` 耗尽故障转移后，最多 2 次依据响应头 `Retry-After`（限幅 `[500, 6000]ms`）或 `[1500, 3000]ms` 退避冷却，清空 `excludedIds` 后重跑完整选路。
4. <b>拦截 `/v1internal:fetchAvailableModels` 防 `0%` 锁死</b>：当主号配额归零但路由已配置可用个人号时自动注入目标余额百分比解除前端置灰；同时遵循 `GCP` 与个人通道上游网关、进程缓存锁及 Tink 密钥域三大物理边界，严格禁止反代直跨 `GCP`。

## 4. HTTP API 接口规范

所有接口由宿主分配的动态 Sidecar 端口与固定 `http://127.0.0.1:8089` 双端口同源提供。

### 4.1 获取实时系统快照与配额状态
- <b>路径</b>：`GET /api/status`
- <b>查询参数</b>：`force=1`（强制穿透缓存全量探测）、`light=1`（轻量同步复用 `30s` 内存缓存）。
- <b>返回格式</b>：包含 `lsOnline`、`activeAccount`、`availableModels`、`quotaGroups`、`accounts`、`routing`、`stateRevision`、`configMtimeMs` 与 `oauthPending` 的完整快照 JSON。

### 4.2 实时状态广播流（SSE）、嵌套轻量版本校验与僵尸自清理
- <b>独立端事件流</b>：`GET /api/events` 在 `127.0.0.1:8089` 维持长连接 `0ms` 推送；宿主网关侧限流 `<= 2` 路并在 `20s` 后平滑关闭。
- <b>嵌套面板版本探针</b>：`GET /api/state-version` 返回 `revision`、`frontendVersion`、`configMtimeMs`、`oauthPending` 与 `lastOAuthEventId`。`plugin://` 内置面板仅在可见时按需轻量轮询，规避 Chromium 6 连接池耗尽。
- <b>父级 LS 存活看门狗与零空写盘</b>：`main.mjs` 每 `5s` TCP 探测 `ANTIGRAVITY_LS_ADDRESS`；`store.mjs` 与 `relay-hook.cjs` 写盘前执行字节相等短路，`wincred-ls.mjs` 基于字节游标增量解析日志。

### 4.3 通道、多开与诊断管理接口
- <b>收录当前已登录账号</b>：`POST /api/save-current-account`
- <b>启动旁路零打断 OAuth 登录</b>：`POST /api/start-oauth-login`
- <b>取消进行中的 OAuth 登录</b>：`POST /api/cancel-oauth-login`
- <b>切换当前 GCP 计费项目</b>：`POST /api/switch-project`（请求体：`{ "projectId": "my-proj" }`）
- <b>扫描账号可用 GCP 项目列表</b>：`POST /api/discover-gcp-projects`（请求体：`{ "email": "user@gmail.com" }`）
- <b>添加独立个人通道</b>：`POST /api/add-personal-channel`（请求体：`{ "email": "user@gmail.com" }`）
- <b>添加独立 GCP 通道卡片</b>：`POST /api/add-gcp-channel`（请求体包含 `email`、`projectId`、`gcpBillingMode`、`gcpLocation`）
- <b>更新账号绑定项目或备注信息</b>：`POST /api/update-account`（请求体包含 `accountId`、`gcpProjectId`、`gcpBillingMode`、`gcpLocation`、`alias`）
- <b>启用指定通道</b>：`POST /api/switch-account`（请求体：`{ "accountId": "user@gmail.com#personal", "scrubSignatures": true, "conversationId": "<uuid>" }`）
- <b>静默模型算力借道检查</b>：`POST /api/route-channel`（请求体：`{ "accountId": "user@gmail.com#personal" }`）
- <b>拉起独立多开实例</b>：`POST /api/launch-instance`（请求体：`{ "accountId": "user@gmail.com#gcp:my-proj" }`）
- <b>双模式清除思考签名</b>：`POST /api/scrub-signatures`（请求体：`{ "mode": "current" | "mismatched", "conversationId": "<uuid>" }`）
- <b>主动探测指定通道配额与诊断状态</b>：`POST /api/probe-channel-quota`（请求体：`{ "channelId": "user@gmail.com#personal" }`）
- <b>在系统浏览器打开 Google 验证或帮助外链</b>：`POST /api/open-external-url`（仅放行 HTTPS 下的 Google 官方域）
- <b>切换个人通道配额账本兼容入口</b>：`POST /api/switch-quota-pool`（请求体：`{ "pool": "daily" | "prod" }`）
- <b>删除指定通道快照</b>：`POST /api/delete-account`（请求体：`{ "accountId": "user@gmail.com#personal" }`）

### 4.4 模型路由、偏好设置与自更新接口
- <b>保存模型路由与全局开关规则</b>：`POST /api/save-routing`（请求体包含 `modelId`、`variantIds`、`targetSpec`、`routeScope`、`tierFallbackToAny`、`autoRetryOnTransientError`、`autoRelayOnLowQuota`）
- <b>动态切换中英文界面并持久化</b>：`POST /api/set-language`（请求体：`{ "lang": "zh" }` 或 `{ "lang": "en" }`）
- <b>插件自更新接口组</b>：`GET /api/updater-status`、`POST /api/updater-check`、`POST /api/updater-config`（`manual` / `auto` / `off`）、`POST /api/updater-apply`
