<div align="center">

# 巨天agent

**桌面 AI 工作台 — 对话 · 代码 · 集群 · 免费模型**

一句话,它把活干完。

[English · 完整英文版](README_EN.md) | **简体中文**

[![CI](https://img.shields.io/github/actions/workflow/status/deepseekv5/jutian-agent/ci.yml?branch=main&style=for-the-badge&label=CI&labelColor=0a0a0b)](https://github.com/deepseekv5/jutian-agent/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/deepseekv5/jutian-agent?style=for-the-badge&labelColor=0a0a0b&color=10a37f)](https://github.com/deepseekv5/jutian-agent/releases)
[![Stars](https://img.shields.io/github/stars/deepseekv5/jutian-agent?style=for-the-badge&labelColor=0a0a0b&color=f5b301)](https://github.com/deepseekv5/jutian-agent/stargazers)
[![Downloads](https://img.shields.io/github/downloads/deepseekv5/jutian-agent/total?style=for-the-badge&label=%E4%B8%8B%E8%BD%BD&labelColor=0a0a0b&color=3b82f6)](https://github.com/deepseekv5/jutian-agent/releases)
[![Platform](https://img.shields.io/badge/macOS%20·%20Windows%20·%20Linux%20·%20Android-3b82f6?style=for-the-badge&labelColor=0a0a0b)](https://github.com/deepseekv5/jutian-agent/releases)
[![Docs](https://img.shields.io/badge/docs-12%20篇-8b5cf6?style=for-the-badge&labelColor=0a0a0b)](#docs)
[![License](https://img.shields.io/badge/MIT-10a37f?style=for-the-badge&labelColor=0a0a0b)](./LICENSE)

[官网](https://deepseekv5.github.io/jutian-agent/) · [下载](https://github.com/deepseekv5/jutian-agent/releases) · [文档](#docs) · [快速开始](#quick-start) · [架构](#architecture) · [协议](docs/legal.html) · [FAQ](#faq)

</div>

<p align="center">
  <img src="docs/assets/readme/main-flow.gif" alt="主流程：输入目标 → 思考拆解 → 流式产出结果" width="880">
</p>

<p align="center">
  <img src="docs/assets/readme/workspace.png" alt="工作台：全部功能一屏直达" width="430">
  <img src="docs/assets/readme/chat-answer.png" alt="对话：Markdown 结构化回答" width="430">
</p>

---

<br>

> 桌面,是 AI 最好的位置。
>
> 科技不是高高在上,而是服务于人民。
>
> 浏览器里的 AI 要你迁就它。装在桌面上的 AI,直接住进你的文件、终端和工作流。
> 下载地址:https://github.com/deepseekv5/jutian-agent/releases/latest
初中生开发，请求支持，
<br>

## 📖 目录

| | | |
|---|---|---|
| [六件事,做到位](#highlights) | [四套内核 — 选择权可以交出去](#kernels) | [子代理 — AI 派出 AI](#swarm) |
| [免费模型 — AI 没有门槛](#free-models) | [用户扩展层 — AI 编辑界面](#uxl) | [手机远程](#remote) |
| [三条原则](#principles) | [快速开始](#quick-start) | [架构](#architecture) |
| [路线图](#roadmap) | [常见问题](#faq) | [参与贡献](#contributing) |

<br>

<a id="highlights"></a>

## ✦ 六件事,做到位

**01 — 说人话,它动手**

58 个内置工具直连真实终端与文件系统。你说目标,它拆步骤、调工具、验证、给结果。不是建议,是执行。

**02 — 代码模式**

完整开发环境,不离开窗口。文件树、多标签、语法高亮、内置终端;每轮对话前自动快照,一整轮改动一键撤销。

**03 — 集群指挥室**

一个目标,一支团队。总管拆任务,员工互相 @ 接管,自动汇总交付。员工可自定义,可拉群,可指定老板。

**04 — 终端即入口**

装上 jtcode,一行命令唤起助手。终端里、脚本里、CI 里都能用,不用切窗口。

**05 — 一切皆插件**

LY HARNESS 插件中心:58 个工具逐个开关、MCP 服务即插即用、Skills 按消息挂载。工具 schema 单一来源,桌面 / 手机 / 服务端三方同步。

**06 — 越用越懂你**

长期记忆只存索引,细节按需取;知识库文档随时检索。它记得你的偏好、你的项目、你说话的方式。

<br>

<a id="kernels"></a>

## ✦ 四套内核 — 选择权可以交出去

| 内核 | 机制 | 适合 |
|---|---|---|
| **JT Core Pro+** | 五阶段工具循环,只读工具并行 | 日常任务 |
| **JT Core Ultra** | gemini-cli 护栏:七态 FSM、三层循环检测、模型回落 | 复杂工程 |
| **JT Core Auto** | 自主目标闭环:独立评估器判完成度,未完成自动续跑 | "帮我把这件事做完" |
| **JT Core Super** | **全自动路由**:11 阶段流水线自动调度上面三套 | 不想选的时候 |

Super 自己分析任务(信号采集→复杂度评分→执行计划→内核路由→模型选择→护栏→反馈学习),每次决策的理由完整记录,诊断面板可查"为什么这样路由"。对用户完全静默——该把活干完就安静干完。

→ **完整文档**:[四套内核](docs/guide/kernels.md) · [超级内核架构](docs/dev/super-kernel.md)

<br>

<a id="swarm"></a>

## ✦ 子代理 — AI 派出 AI

主对话 AI 可自行派出 1–5 个并行子代理(worker 池,并发 3),每个子代理拥有完整工具能力。侧栏实时进度,随时可停。

```
  派出 ──▶ ┌─ 调研员 ──▶ 收集资料,输出 notes
           ├─ 开发   ──▶ 实现 + 自测
           └─ 审校   ──▶ 汇总交付
```

手机远程同样支持派发,进度卡片实时可见。

→ **完整文档**:[子代理集群](docs/guide/swarm.md)

<br>

<a id="free-models"></a>

## ✦ 免费模型 — AI 没有门槛

内置**免费模型面板**:默认 OpenRouter Free Models Router(`openrouter/free`,聚合 20+ 免费模型自动路由),共 21 个免费档免 key 一键切换,不注册、不付费、每 IP 200 次/小时,空响应自动重试;配一个 Kilo 账户密钥即可解锁全部 378 个付费档。科技不是高高在上,而是服务于人民。

```
  免费档 ──▶ kilo-auto 自动路由 · Nemotron 3 Ultra 550B · Step 3.7 Flash …
  付费档 ──▶ 配置 Kilo 密钥,同一切换体验
```

→ **完整文档**:[免费模型与模型接入](docs/guide/free-models.md)

<br>

<a id="remote"></a>

## ✦ 手机远程 — 把工作台装进口袋

局域网扫码配对,配对码守着每一道接口。

```
  手机发消息 ──▶ 电脑干活 ──▶ 进度回手机
```

Markdown 全渲染、工具调用全展示、子代理进度实时同步。

→ **完整文档**:[手机远程](docs/guide/remote.md)

<br>

<a id="standalone"></a>

## ✦ 手机独立运行 — 不需要电脑

安卓提供两个安装包，按需选一个：

| 安装包 | 体积 | 说明 |
|---|---|---|
| **jutian-local-<架构>.apk** | ~55MB | **本地版**：内置 Node 运行时与完整前端，装一个 APK 就能在手机上跑完整 Agent，不依赖电脑，数据存手机本地。按架构分包：arm64-v8a（主流）、armeabi-v7a（较早设备）、x86_64（模拟器） |
| jutian-remote-*.apk | ~60KB | 远控版：轻量界面壳，连电脑或 Termux 上的服务 |

本地版跑的是与桌面完全同一份后端与前端：对话、58 个工具、技能市场、记忆、语音全在。首次启动自动解压运行时，约 10-30 秒进入界面。**支持应用内更新**：关于页直接热更新内核包（下载→SHA-256 校验→原子替换→重启），无需重装 APK、无需 root。

另有 Termux 独立部署包 `jutian-mobile-*.zip`：解压后 `bash install.sh`，Node 22+ 上使用内置 SQLite（真 SQL，知识库可用）——同一份包也是安卓应用内更新的更新源。

<br>

<a id="skills"></a>

## ✦ 技能市场 — 真实来源,一键安装

接入 Anthropic 官方 Agent Skills 仓库(18 万 star)与 Superpowers 社区技能集,30+ 个专业级技能:PDF/PPT 处理、前端设计、品牌规范、MCP 构建、算法艺术、系统化调试……

安装前可预览完整 SKILL.md 说明;安装走白名单仓库目录递归拉取,不依赖 git,手机端同样可用。安全边界:目录名白名单、扩展名白名单(拒绝二进制载荷)、单文件与总量限额。

<br>

<a id="rich"></a>

## ✦ 富文本渲染 — 图表 · 公式 · 网页预览

- **Mermaid 图表**:` ```mermaid ` 块自动渲染成流程图/时序图/甘特图,图形与源码一键切换
- **数学公式**:KaTeX 排版,同时支持 `$..$` 与 `\(..\)` 两种写法
- **HTML Artifacts**:Agent 生成的完整网页,代码块头部一键「预览」,iframe 沙箱隔离

三者全部按需加载:不用图表和公式的会话零开销,主程序包仅增 0.4 KB。

<br>

<a id="uxl"></a>

## ✦ 用户扩展层 — AI 编辑自己的界面

对它说「给我做个番茄钟面板」或「加个日历小工具」,它会用 `create_extension` 工具生成一个独立 HTML 面板 + manifest,写入 `~/.lyclaw/extensions/`。到「扩展」页批准后,它就以一等公民标签页出现——运行在无同源权限的 iframe 沙箱里,只能通过白名单只读桥与宿主通信。

- **官方更新不覆盖** — 发版只替换 app.asar,扩展层在它外面
- **完全可逆** — 每个扩展可批准 / 禁用 / 删除;apiVersion 不兼容自动禁用,不白屏
- **契约可测** — manifest 校验逻辑服务端/渲染层共用,带测试

相关:设置 → Agent 内核 新增「Harness」选项,可嵌入 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 WebUI 作为外部内核(独立应用,以视图方式嵌入)。

<br>

<a id="principles"></a>

## ✦ 三条原则,从不例外

**本地优先** — 数据留在这台电脑上,断网也能干活。

**一次到位** — 不说「你可以试试」,直接给结果。

**克制** — 界面只做一件事:不打扰。

<br>

<a id="docs"></a>

## ✦ 📖 文档导航

### 用户指南

| 文档 | English | 一句话 |
|---|---|---|
| [📖 文档中心](guide.html) | Docs | 39 页在线文档站:全部指南可读、可搜索、可跳转 |
| [📥 安装与启动](docs/guide/install.md) | [Install](docs/en/guide/install.md) | 安装包 / 源码 / 手动三种方式,首次配置,常见安装问题 |
| [🧠 模型接入](docs/guide/models.md) | [Models](docs/en/guide/models.md) | OpenAI 兼容配置、拉取模型、思考档位、模式开关、语音 |
| [⚙️ 四套内核](docs/guide/kernels.md) | — | Pro+ / Ultra / Auto / Super 对照与切换方式 |
| [🧩 子代理集群](docs/guide/swarm.md) | [Swarm](docs/en/guide/swarm.md) | 集群指挥室 vs 并行池、团队模板、@接力、通知聚合 |
| [🎁 免费模型](docs/guide/free-models.md) | [Free models](docs/en/guide/free-models.md) | Kilo 免 key 免费档一键切换、账户密钥配置、付费档解锁 |
| [📱 手机远程](docs/guide/remote.md) | [Remote](docs/en/guide/remote.md) | 扫码配对、能力清单、局域网信任模型、常见问题 |
| [🔌 LY HARNESS](docs/guide/harness.md) | [Harness](docs/en/guide/harness.md) | 58 工具逐个开关、MCP 管理、Skills 挂载 |
| [📚 知识库与记忆](docs/guide/knowledge.md) | [Knowledge](docs/en/guide/knowledge.md) | RAG 检索、embedding 配置、记忆与知识库怎么选 |
| [🔒 数据与隐私](docs/guide/privacy.md) | [Privacy](docs/en/guide/privacy.md) | 数据目录总表、什么会上网、密钥掩码、备份、彻底删除 |

### 开发者

| 文档 | 一句话 |
|---|---|
| [🏗 架构](docs/dev/architecture.md) | 三层结构、一轮对话的数据流、端口约定、目录导览 |
| [🧬 内核架构](docs/dev/kernel-architecture.md) | Pro+ 五阶段拆分、LoopContext 与行为等价清单 |
| [🌌 超级内核](docs/dev/super-kernel.md) | Super 11 阶段流水线与五模块契约设计 |
| [📦 构建与发布](docs/dev/build.md) | 命令总表、mac/win 打包、补丁更新、CI 策略、发布 checklist |
| [🛠 新增一个工具](docs/dev/add-tool.md) | 从实现到 schema 到三端可用的完整步骤 |
| [🔐 安全审计](docs/dev/security-scan-2026-11-20.md) | 全项目扫描 591 项的逐条判定与证据 |

**分层门禁**（v18.4.1 起）：日常开发跑 `npm run fast`（3-15 秒，只验改动文件+关联测试+契约）；发版前跑 `npm run check:full`（4 分钟，全量 tsc/lint/test/构建/契约）。CI 同步分层——PR 走 `pr-fast.yml` 快门禁，push main/tag 走 `ci.yml` 双系统全门禁。

### 工程

| 文档 | 一句话 |
|---|---|
| [🤝 贡献指南](CONTRIBUTING.md) | 环境准备、提交规范、红线 |
| [🔐 安全策略](SECURITY.md) | 漏洞私密报告渠道、安全模型、支持版本 |
| [📜 更新日志](CHANGELOG.md) | 每个版本改了什么 |
| [⚖️ 版权说明](COPYRIGHT.md) | MIT + 第三方组件清单 |

<br>

<a id="quick-start"></a>

## ✦ 快速开始

```bash
git clone https://github.com/deepseekv5/jutian-agent.git
cd jutian-agent
./run.sh                  # macOS/Linux:自动装依赖 + 启动
run.bat                   # Windows:双击或命令行运行(同样自动装依赖)
npm run electron:build    # 打包 macOS (dmg + zip)
npm run electron:build:win  # 打包 Windows (setup.exe)
```

> 也可以手动执行 `npm install && npm start`。`run.sh` / `run.bat` 检测到缺依赖时会自动安装。

首次使用:**设置 → 推理** 填入任意 OpenAI 兼容服务的地址、密钥与模型名。
本软件不内置任何模型服务与密钥——你的配置只属于你。

→ **详细步骤**:[安装与启动](docs/guide/install.md) · [模型接入](docs/guide/models.md)

**Windows 用户**:内置免费模型(面板免 key,无需注册)、PowerShell 命令执行、系统信息/进程/端口检测均为原生实现;命令行客户端 `jtcode` 支持完整工具调用,详见 [docs/guide/free-models.md](docs/guide/free-models.md)。

<details>
<summary><b>📥 下载安装包</b></summary>

前往 [Releases](https://github.com/deepseekv5/jutian-agent/releases):

| 文件 | 说明 |
|---|---|
| 巨天agent-x.x.x-arm64.dmg | macOS Apple Silicon |
| 巨天agent-x.x.x-arm64-mac.zip | macOS 免安装 |

> 首次打开:右键 → 打开,或 xattr -cr /Applications/巨天agent.app

</details>

<br>

<a id="architecture"></a>

## ✦ 架构

```
┌──────────────────────────────────────────────────┐
│                  Electron 主进程                   │
│  ┌─────────────┐  ┌────────────────────────────┐ │
│  │  serve.cjs  │  │    窗口 / 托盘 / 状态记忆     │ │
│  │  58 工具     │  │    窗口 / 托盘 / 状态记忆     │ │
│  │  llm-proxy  │  └────────────────────────────┘ │
│  │  MCP 客户端  │                                  │
│  │  定时任务    │    ┌─────────────────────┐     │
│  │  diff 留底  │────│  手机远程 (配对码)     │     │
│  └─────────────┘    └─────────────────────┘     │
└──────────────────────────────────────────────────┘
        │ tools/execute         │ remote/file
        ▼                       ▼
  真实终端 · 文件系统       手机浏览器 (LAN)
```

<details>
<summary><b>📁 完整目录结构</b></summary>

```
├── index.html                 入口页面
├── serve.cjs                  后端服务(构建产物,源码在 src/server/serve.ts)
├── electron/                  主进程
├── src/
│   ├── renderer/
│   │   ├── app/               应用壳(TabBar/Sidebar/通知/LY HARNESS)
│   │   ├── chat/              主对话
│   │   ├── code/              代码模式
│   │   ├── agents/            集群
│   │   ├── panels/            独立面板(免费模型/知识库/PPT)
│   │   ├── media/             多媒体
│   │   ├── settings/          设置
│   │   ├── engine/            流式引擎/子代理/代理循环
│   │   └── hooks/ store/ types/ utils/
│   ├── server/serve.ts        后端唯一源码
│   └── shared/                工具 schema / 四内核(agentLoop·jtCoreUltra·autoCore·superCore)
│                              / super/ 五模块 / MCP / 约束知识库(guidance) / 员工模型 / CLI
├── docs/                      产品官网(Pages)+ 文档中心(guide.html 39 页)+ 全部文档
│   ├── guide/                 用户指南(12 篇)
│   ├── dev/                   开发者文档(7 篇)
│   ├── adr/                   架构决策记录(5 篇)
│   └── notes/                 工程笔记
├── public/                    手机端单页
└── scripts/                   构建与补丁
```

</details>

→ **深入阅读**:[架构](docs/dev/architecture.md) · [内核架构](docs/dev/kernel-architecture.md) · [超级内核](docs/dev/super-kernel.md) · [构建与发布](docs/dev/build.md)

<br>

<a id="stats"></a>

## ✦ 数据一览

| **58** | **5+** | **6** | **0** | **4** |
|:---:|:---:|:---:|:---:|:---:|
| 内置工具 | 数字员工 | 核心界面 | 字节上云 | 内核引擎 |

<br>

<a id="roadmap"></a>

## ✦ 路线图

- [x] 集群指挥室(员工对话 / 群聊 / 指定老板)
- [x] 子代理并行池(并发 3)
- [x] 可编辑 diff(主对话 + 代码模式)
- [x] 手机远程(配对码 + 子代理 + 截图)
- [x] LY HARNESS 插件中心
- [x] screenshot 工具(多模态回喂)
- [x] 安卓本地版(单 APK 内含 Node 运行时,离线可用)
- [x] Agent 性能打点(每轮首字/工具耗时,诊断面板可查)
- [x] 瞬时错误指数退避重试(429/5xx + Retry-After)
- [x] 文件上下文追踪(防旧内容覆盖外部修改)
- [x] 代码编辑器 VSCode 化(大纲/面包屑/查找替换/移动行/状态栏)
- [x] MCP SSE / streamable-http + 服务级权限 + 推荐服务市场
- [x] 定时任务 × 工具执行（agent 模式）与标准 cron
- [x] 内核五阶段拆分 + 自主闭环内核 Auto + append_file 增量写入（v17）
- [x] Super 超级内核:11 阶段全自动路由（v18）
- [x] Linux / 安卓应用内更新链路（v18.1.1）
- [ ] 定时任务 × 集群编排
- [x] 会话导出 HTML / PDF

<br>

<a id="faq"></a>

## ✦ 常见问题

**首次打开提示"无法验证开发者"?**
应用未做付费签名。右键 → 打开,或 xattr -cr /Applications/巨天agent.app

**模型服务怎么配置?**
设置 → 推理,填入任意 OpenAI 兼容服务。不内置任何服务与密钥。详细步骤见 [模型接入](docs/guide/models.md)。

**数据存在哪里,卸载会留痕迹吗?**
全部在 `~/.lyclaw/` 一个目录里。删除它 = 彻底清除。详见 [数据与隐私](docs/guide/privacy.md)。

**手机远程安全吗?**
局域网信任模型 + 配对码,陌生人连页面都看不到。前提是你信任同一网络。详见 [手机远程](docs/guide/remote.md)。

**可以商用吗?**
可以。MIT 许可证允许任意使用(含商用),仅需保留版权声明。

**和网页版 AI 有什么区别?**
网页版 AI 要你迁就它。桌面版直接住进你的文件、终端和工作流。

<br>

<a id="contributing"></a>

## ✦ 参与贡献

欢迎 Issue 与 PR:贡献流程见 [CONTRIBUTING.md](./CONTRIBUTING.md),安全漏洞走 [SECURITY.md](./SECURITY.md) 的私密渠道,更新历史见 [CHANGELOG.md](./CHANGELOG.md)。提交前请阅读 [COPYRIGHT.md](./COPYRIGHT.md) 中的第三方组件说明。

想给项目加一个新工具?十一行起步:[新增一个工具](docs/dev/add-tool.md)。

<br>

---

<div align="center">

**巨天agent**

桌面,是 AI 最好的位置。

[![License: MIT](https://img.shields.io/badge/License-MIT-10a37f?style=flat-square)](./LICENSE)
[![GitHub release](https://img.shields.io/github/v/release/deepseekv5/jutian-agent?style=flat-square&color=10a37f)](https://github.com/deepseekv5/jutian-agent/releases)
[![Stars](https://img.shields.io/github/stars/deepseekv5/jutian-agent?style=flat-square&color=f5b301)](https://github.com/deepseekv5/jutian-agent/stargazers)
[![Platform](https://img.shields.io/badge/platform-macOS%20·%20Windows-3b82f6?style=flat-square)]()

**巨天工作室** · 本地优先 · 数据归你

</div>
