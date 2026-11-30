[English](README.en.md) | [简体中文](README.md)

<div align="center">
  <img src="assets/logo.svg" alt="Antigravity Relay Logo" width="72" height="72" />
  <h1>Antigravity Relay</h1>
  <p>
    <b>Google Antigravity 2.0 原生多账号配额监控、独立通道池与免重载算力路由中心</b><br>
    全等级（Free / Plus / Pro / Ultra / GCP）精准识别、行内配额手风琴、漂移自愈代理、429/网络自动重试与跨个人号无感接力。
  </p>
  <p>
    <a href="https://antigravity.google/"><img src="https://img.shields.io/badge/Google%20Antigravity%202.0-Plugin-4285F4?style=flat-square&logo=google&logoColor=white" alt="Google Antigravity 2.0 Plugin" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D%2018-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js" /></a>
    <a href="docs/ARCHITECTURE.md"><img src="https://img.shields.io/badge/Dependencies-Zero-brightgreen?style=flat-square" alt="Zero Dependencies" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-orange?style=flat-square" alt="MIT License" /></a>
    <a href="https://github.com/ToruOlenyeva/antigravity-relay/stargazers"><img src="https://img.shields.io/github/stars/ToruOlenyeva/antigravity-relay?style=flat-square&logo=github" alt="GitHub Stars" /></a>
  </p>
</div>

> <b>告别单账号配额焦虑与跨通道切换报错</b>：专为 <b>Google Antigravity 2.0</b> 打造的多账号池与算力路由插件。支持同一客户端内管理多个个人账号（<code>Free</code> / <code>Plus</code> / <code>Pro</code> / <code>Ultra</code>）与 <code>GCP</code> 云项目通道，将「账号管理 + 行内配额展开」「会话思维签名」与「模型算力路由」融为极致紧凑的三大卡片，并提供 <code>SetCloudCodeURL</code> 漂移自愈与 <code>429</code> / 网络波动自动退避重试能力。

<div align="center">
  <img src="assets/preview-zh.png" width="840" alt="Antigravity Relay Preview" />
</div>

---

## ✨ 核心特性

- <b>三大高密度卡片融合与行内配额手风琴</b>：主面板精简为「会话思维签名」「通道与账号管理」「模型算力路由」三大核心卡片；点击任意账号卡片左侧标题即可零延迟展开/收起行内配额抽屉，实时透视 Gemini、Claude/GPT 与 Orchestrator 各配额池剩余百分比、重置倒计时及可用模型，并在展开错因抽屉后一键调起系统浏览器验证或重登。
- <b>全等级精准识别与原生模型列表对齐</b>：基于动态客户端版本握手与 CloudCode 原生探针，精准区分 <code>Free</code>、<code>Plus</code>、<code>Pro</code>、<code>Ultra</code> 与 <code>GCP</code> 通道等级（未确认订阅源按 <code>Unknown</code> 保底）；可用模型严格对齐 Antigravity <code>GetUserStatus</code> / <code>agentModelSorts</code> 原生白名单与 <code>dynamicModelRegistry</code> 动态自学习映射，内置 <code>translate="no"</code> 防 DOM 汉化劫持。
- <b>个人通道免重载无感路由与漂移自愈引擎</b>：内置本地透明反向代理（默认 <code>8091</code> 端口，支持 <code>8091..8099</code> 及随机端口自动回退），实时替换目标个人账号 <code>Bearer Token</code> 与私有伴生项目上下文；新增 <code>language_server.log</code> 字节尾游标检测与 Sidecar <code>3s</code> 看门狗，一旦宿主重连或 <code>[AuthProvider]</code> 事件将上游重置回直连端点，秒级自动重挂 <code>SetCloudCodeURL</code> 本地代理。
- <b>双层重置智能轮询与等级耗尽回退开关</b>：每个模型支持「跟随当前通道」「自动轮询有余额账号」「指定账号」或「等级优先」策略，按「先周限额重置时间、再 5 小时限额重置时间」两层排序选路，配合「目标耗尽自动回退」胶囊开关控制严格锁等级或跨号兜底。
- <b>429 限流与网络异常自动退避重试</b>：模型路由卡片内置「429 / 网络异常自动重试」开关（默认开启，可实时持久化切换）；当故障转移耗尽后仍遇 <code>429</code> 限流、上游 <code>500/502/503/504</code> 或 Socket 断连/超时时，基于可中断指数退避与 <code>Retry-After</code> 自动重发请求，客户端主动取消时立即终止不空转。
- <b>双层思维签名无损剥离、独立多开与四重登录态同步</b>：实时识别并一键清除当前会话或全项目错配 <code>thoughtSignature</code>（内置 <code>wal_checkpoint(TRUNCATE)</code> 防反弹），配合 <code>+ 多开实例</code> 独立目录隔离与 Antigravity <code>WinCred</code> + <code>state.vscdb</code> 四重登录态同步，跨通道切换 0 报错。
- <b>双外观风格、跟随宿主字体与面板内一键自更新</b>：「偏好设置」标签页内置现代无边框与经典卡片两种视觉风格、浅色/深色/跟随系统主题、4 档字号及跟随 Antigravity 宿主字号对齐，并支持面板内一键检测与拉取 Git/ZIP 更新。

---

## 🔄 核心工作流原理

```mermaid
flowchart TD
    A["用户在对话中发送消息 / 调用子智能体"] --> B{"当前主通道类型裁决"}
    B -- "个人通道 (Free / Plus / Pro / Ultra)" --> C["SetCloudCodeURL 挂载本地代理 + 3s 漂移自愈看门狗"]
    C --> D["按模型匹配路由策略 (跟随当前 / 自动轮询 / 等级优先 / 指定账号)"]
    D --> E["动态替换目标 Bearer Token + 剥离 JSON thoughtSignature + 429/5xx 退避重试"]
    E --> F["0 重载直连 CloudCode 完成推理并异步刷新目标号配额"]
    B -- "点击启用切换主通道 (含 GCP 与个人通道互切)" --> G["覆写四重登录态凭据 + SQLite 离线剥离 Protobuf 签名 + 重载 LS"]
```

---

## 🚀 快速安装

本项目采用纯原生 Node.js 构建，<b>零外部依赖（Zero Dependencies）</b>，克隆即可运行，无需执行 <code>npm install</code>。

### 1. 克隆插件至 Antigravity 插件目录

<b>macOS / Linux</b>:
```bash
git clone https://github.com/ToruOlenyeva/antigravity-relay.git ~/.gemini/config/plugins/antigravity-relay
```

<b>Windows (PowerShell)</b>:
```powershell
git clone https://github.com/ToruOlenyeva/antigravity-relay.git "$env:USERPROFILE\.gemini\config\plugins\antigravity-relay"
```

<b>Windows (CMD)</b>:
```cmd
git clone https://github.com/ToruOlenyeva/antigravity-relay.git %USERPROFILE%\.gemini\config\plugins\antigravity-relay
```

### 2. 生效与启动

克隆完成后，重启 Google Antigravity 或在插件设置列表中开启「账号与配额管理」即可在右侧辅助栏使用。

---

## 📖 使用方法指南

### 1. 行内配额展开、错误抽屉诊断与会话签名清理
在 Antigravity 右侧辅助栏打开「账号与配额管理」面板：
- <b>点击账号即看额度</b>：主列表每张账号卡片均自带「当前使用中 / 启用 / 删除 / 错因角标」，点击账号邮箱左侧箭头区域即可丝滑展开行内配额手风琴，查看 Gemini、Claude/GPT 周限额与 5 小时限额进度环及模型列表；再次点击即瞬时收起，不占首屏空间。
- <b>会话思维签名清理</b>：顶部「会话思维签名」卡片自动显示当前会话签名归属（<code>签名: GCP</code> / <code>签名: 个人</code> / <code>签名: 无签名</code>），右上角「清除签名」支持仅清当前会话或全项目扫描清理错配签名。

### 2. 独立通道池、旁路 OAuth 登录与独立多开实例
- <b>收录当前 / + 添加账号</b>：一键收录当前已登录凭据，或拉起独立本地端口浏览器完成 Google OAuth 2.0 + PKCE 授权，全程不打断当前对话。
- <b>启用切换与 + 多开实例</b>：一键跨个人账号或跨 <code>GCP</code> 主通道切换（自动完成四重状态同步与跨通道实例自重启）；点击 <code>+ 多开实例</code> 可在独立用户目录下拉起第二个互补实例并自动互锁防串扰。

### 3. 个人通道免重载路由、耗尽回退与自动重试
- 底部「模型算力路由」汇总个人池所有可用模型（<code>GCP</code> 通道完全独立不参与个人池混用）。
- 开启上方「目标耗尽自动回退」与「429 / 网络异常自动重试」开关后，遇单号耗尽将自动切换池内余量账号，遇全池临时限流或网络闪断则按退避策略自动重连完成输出。

### 4. 偏好设置与独立小窗模式
- 切换顶部「偏好设置」标签可调整主题、现代无边框/经典卡片风格、字号比例与自动更新策略；亦可双击 <code>open-panel.bat</code> 或访问 <code>http://127.0.0.1:8089</code> 使用独立小窗。

---

## 📚 官方技术文档中心

| 模块名称 | 说明与技术细节 | 链接 |
| :--- | :--- | :--- |
| <b>系统架构设计</b> | 3 卡片与行内配额 UI 架构、漂移自愈代理、429/5xx 退避重试状态机、双层签名剥离与 HTTP API 规范 | [查看架构文档](docs/ARCHITECTURE.md) |
| <b>示例配置档案</b> | 包含多等级个人通道、GCP 通道与模型路由策略的标准脱敏 JSON 模板 | [查看示例配置](agy-relay-config.example.json) |

---

## 🤝 贡献与共创团队

- <b>[Toru Olenyeva](https://github.com/ToruOlenyeva)</b>
- <b>[Google Antigravity](https://antigravity.google/)</b>

---

## 📄 开源协议

本项目基于 [<b>MIT License</b>](LICENSE) 开源。
