<div align="center">

<img src="./assets/logo.svg" alt="ZeroGrok Logo" width="84" height="84" />

# ZeroGrok

**面向 Antigravity 的跨 CLI 多智能体编排、CoW 沙箱隔离与实时可视化控制面板**

[English](./README.md) | 简体中文

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933.svg)](https://nodejs.org/)
[![Rust Engine](https://img.shields.io/badge/Engine-Rust%20zerogrokd-orange.svg)](./engine/Cargo.toml)
[![MCP App](https://img.shields.io/badge/Protocol-MCP%20%2B%20MCP%20App-6366f1.svg)](#mcp-工具清单)

</div>

---

## ZeroGrok 是什么？有什么用？

**ZeroGrok** 是一个开源的 Antigravity 插件（集成了 MCP Server、MCP App 交互面板、PreInvocation Hook 与可选的原生 Rust 守护进程 `zerogrokd`），用于将单个 IDE 对话升级为**多智能体工程指挥台**。

它不把你锁定在单一模型或厂商里，也无需手动在十几个终端窗口间来回切换。ZeroGrok 让 Antigravity 直接调度你本机已安装并登录的外部编码 Agent CLI——**Codex (`codex`)**、**Pi (`pi`)**、**Cursor (`cursor`)**、**OpenCode (`opencode`)**、**Antigravity (`agy`)** 与 **通用 ACP (`acp`，如 `agy acp --stdio` 或 `claude-agent-acp`)**，严格复用各自的账号额度、模型配置和细粒度权限模式（`chat`、`plan`、`ask`、`agent`、`full`）。

- **单点路由 & 并行扇出**：匹配规则后自动派发任务，复杂任务可对同一 Bot 并发拉起最多 **5 个**独立实例。
- **Agent 间自主协作**：被授权的 Bot 可通过本地回环 MCP 桥接或 `$ZEROGROK_PEER_CLI` 自主派发、等待并验收下游子 Agent，无需主对话人工传话。
- **沙箱防冲突 & 实景驾驶舱**：支持 APFS 写时复制（CoW）隔离与串行三路合并、0-Token 契约门禁、旁路槽位热替换，并在右侧栏提供可缩放拖拽的实时协作拓扑图、Token/步数遥测与对话流追踪。

---

## 核心技术创新

1. **TypeScript MCP App + 原生 Rust `zerogrokd` 混合架构（零编译亦可降级使用）**
   - 纯 Node.js（`>= 24`）即可开箱运行，无 Rust 工具链也能使用全部核心编排与面板能力。
   - 编译 `engine/` 下的 Rust `zerogrokd` 后，控制面自动切换为 Unix Domain Socket RPC 守护进程（`[u32_be][UTF-8 JSON]` 帧协议、`0700` 私有目录 / `0600` socket、SQLite WAL 零外键锁设计）。
2. **APFS Copy-on-Write (`clonefile(2)`) 隔离沙箱 + 串行三路合并队列 (`SerialMergeQueue`)**
   - 多个可写模式（`agent` / `full`) Agent 并发修改同一项目时，不再互相覆盖或污染真实工作区 `cwd`。
   - `zerogrokd` 通过系统级 `clonefile(2)` 克隆隔离沙箱，执行完成后经 `SerialMergeQueue` 串行执行三路合并，具备软链接逃逸防护、冲突补丁导出与原子回滚能力。
3. **0-Token 确定性契约门禁 (`TaskContract`) + 零孤儿进程树收割**
   - 在写回工作区前零大模型 Token 消耗完成硬约束校验：`writeScopeGlobs`（允许写入路径白名单）、`forbiddenPatterns`（禁改正则/模式）、`objectiveGates`（如命令退出码、文件校验）以及 `blake3` 死循环熔断器（连续 3 次同签名工具报错立即熔断）。
   - 结合 macOS `kqueue` + `proc_listchildpids` + `proc_bsdinfo` 启动时间戳绑定，保证取消或超时后 `0` 孤儿孙进程残留。
4. **旁路槽位热替换 (`hot_swap_slot`) 与自动故障接替 (`fallbackBotIds`)**
   - 某个子节点卡死、越界或报错时，无需重启整棵任务树或上游父 Agent，可通过 `hot_swap_slot`（或预设的 `fallbackBotIds` 自动故障转移）在 `expected_epoch` CAS 栅栏令牌保护下将槽位从 `epoch N → epoch N+1` 原地换代，配合 `one_for_one` / `rest_for_one` 监督策略与 Saga 补偿完成局部自愈。
5. **摘要优先的 Peer 协作桥 (`<= 8 KB` `HandoffEnvelope`) + 16 MiB 流式扫描器**
   - 获准协作的子 Bot 自动获得按运行隔离的 Bearer 鉴权本地 HTTP MCP 桥（`submit_handoff`、`peer_list`、`peer_call`、`peer_batch`、`peer_dispatch`、`peer_wait`、`peer_read`、`peer_hot_swap`）。
   - `peer_wait` 严格将下游交接裁剪至 `<= 8 KB` 内返回，防止子任务日志撑爆主对话上下文（完整输出留盘按需 `peer_read` 读取）；Rust 侧 `ByteLineScanner` 支持单行高达 **16 MiB** 的 JSONL 事件解析，避免超长输出丢失 Token 与工具遥测。
6. **精密信号流 Live 驾驶舱 + 宿主对话联动 + 原地热重载**
   - 内置 MCP App 界面支持鼠标滚轮以指针为锚点平滑缩放（`0.35x`–`2.5x`）、画布平移、任意节点拖拽与全自动防穿卡贝塞尔连线重算、聚焦遥测卡片（红字 Token / 蓝字步数）、按对话聚合多项目运行树（`conv:<conversationId>`）、与宿主左侧对话列表毫秒级联动，以及无需重启会话的 `bots_reload` + `bots_read_ui_chunk` 原地热更新。

---

## 系统架构

```mermaid
flowchart LR
    Host["Antigravity 宿主<br/>(PreInvocation Hook + 概览面板 + 对话流)"] -->|stdio MCP + UI Resource| Mcp["ZeroGrok MCP Server<br/>(src/mcp/server.ts & runtime.ts)"]
    Mcp --> Router["BotRouter & 存储<br/>(并发准入 · 锁 · Peer 桥接)"]
    Router -->|可选 UDS RPC| Daemon["原生 Rust zerogrokd (engine/)<br/>SQLite WAL · APFS CoW · 0-Token 门禁<br/>SerialMergeQueue · kqueue 进程收割"]
    Router -->|本地 HTTP MCP / $ZEROGROK_PEER_CLI| CLIs["外部 Agent CLIs<br/>codex · pi · cursor · opencode · antigravity · acp"]
    Daemon -->|拉起并隔离| CLIs
```

---

## 和市面上其他同类工具有什么区别？

| 对比维度 | 单一厂商子代理 / Swarm（如 Claude Code Subagents 等） | 终端分屏管理工具（如 Claude Squad / tmux 脚本） | Python 多智能体框架（如 CrewAI / LangGraph） | **ZeroGrok** |
| :--- | :--- | :--- | :--- | :--- |
| **跨厂商 CLI 混编** | 绑定单一厂商与模型体系 | 手动在多个窗格启动不同命令 | 面向 API 编程，不原生调度 IDE CLI | 原生统一适配 **6 类接入**（`codex`、`pi`、`cursor`、`opencode`、`antigravity`、`acp`），混用各家额度 |
| **同仓并发写隔离** | 共享 `cwd` 或手动开 Git Worktree | 仅支持 Git Worktree | 无代码工作区文件系统级隔离 | **APFS `clonefile` CoW 沙箱** + `SerialMergeQueue` 串行三路合并与原子回滚 |
| **过程与结果护栏** | 依赖 Prompt 软约束 / 模型自检 | 无 | 需自行编写 Python 回调 | **0-Token `TaskContract` 硬门禁**、`blake3` 死循环熔断、分 Bot 强制权限分级 |
| **局部故障恢复** | 失败常需整体重跑或人工介入 | 手动重启对应窗格 | 图节点重试 | **旁路 `TaskSlot` 热替换**（`epoch N -> N+1`）+ `fallbackBotIds` 自动接替 + `RestForOne` |
| **上下文体积控制** | 容易将大段子输出灌入父上下文 | 人工复制粘贴 | 需手动裁剪 State | **摘要优先 `<= 8 KB` `HandoffEnvelope`** + 完整日志落盘 `peer_read` 按需读取 |
| **IDE 控制与可观测性** | 对话内纯文本流 | 终端纯文本 | 独立 Web 后端或无 UI | **IDE 内嵌驾驶舱**（可缩放拖拽信号拓扑、Token/步数遥测、概览联动、原地热重载） |

---

## 实测效果（基于本仓基准测试真实数据）

以下指标均在 macOS arm64（APFS）实机通过 `./engine/target/release/zerogrokd benchmark --workspace .` 直接测得（`status: "ACCEPTED"`）：

| 实测项 / 不变量 | 实测结果 | 对比基线与工程意义 |
| :--- | :--- | :--- |
| **UDS `daemon.ping` 中位 RTT** | **`0.026 ms`** | 对比传统 `30,000 ms` 定时轮询（控制面往返比 `1,153,846x`） |
| **事件驱动越界唤醒延迟** | **`246.83 ms`** | 对比 30s 定时轮询**提速 `121.5x`**（`events.wait_for_events` + 25ms 增量哈希哨兵） |
| **Rust 原生进程启动耗时** | **`4.028 ms`** | 毫秒级底座/子工具冷启动 |
| **原生 Mach-O `codex` vs npm `.js` 垫片** | **`19.753 ms` vs `73.762 ms`** | 自动解包 npm `.js` 垫片直连原生二进制，启动提速约 **`3.7x`** |
| **APFS `clonefile` vs `cp -R`（300 文件）** | **`71.903 ms` vs `116.503 ms`** | 小样本合成树提速 **`1.6x`**（`ApfsClonefile` 后端；大仓库体积越大优势越明显） |
| **旁路热替换 + `RestForOne` 校验耗时** | **`93.34 ms`** | 完成 Saga 补偿、epoch 换代及下游依赖槽位重置 |
| **孤儿孙进程残留** | **`0`（`orphanGrandchildAlive: false`）** | `kqueue` + `proc_listchildpids` 全树收割零残留 |
| **超长 JSONL 行遥测保真（>64 KiB）** | **`110 KiB` 单行完整保留** | 正确提取 `totalSteps: 1`、`totalTokens: 2300`、`totalToolCalls: 1` |
| **SQLite 外键检查** | **`0`（`sqliteForeignKeysPragma: 0`）** | WAL 模式无外键锁竞争 |

> **客观边界说明**：端到端任务总耗时（数秒至数分钟）仍由云端大模型推理速度与网络状况决定；ZeroGrok 消除的是**轮询空等、并发写冲突、上下文膨胀、孤儿进程残留与整树重跑**等调度与控制面开销。

---

## 如何安装

### 环境前置

- **Node.js** `>= 24.0.0`
- **Antigravity (`agy` CLI)** 已安装且在 `PATH` 中
- **至少一个外部 Agent CLI**（并已完成各自登录/鉴权）：`codex`、`pi`、`cursor-agent`、`opencode`、`agy` 或兼容 ACP 协议的 CLI（`acp`）
- **可选（推荐）**：**Rust 工具链 (`cargo`)**，用于编译原生 `zerogrokd` 引擎（`engine/`）。未安装 Rust 时插件会自动以纯 Node.js 模式运行。

### 方式零：从 npm 一键安装（纯 Node.js 模式）

```bash
npx zerogrok
```

`npx zerogrok` 会先用 `agy plugin validate --strict` 校验内置插件，再通过 `agy plugin install` 安装，并确认插件已启用。加 `--dry-run` 只校验不安装；若本机已有此前完整安装的原生 `zerogrokd` 二进制，会自动保留。安装后可在 ZeroGrok 设置抽屉中开启「自动更新」，后续新版本将自动从 npm 拉取。

### 方式一：从源码快速安装（纯 Node.js 模式，零编译门槛）

```bash
git clone https://github.com/TinkCarlos/zerogrok.git
cd zerogrok
npm install
npm run install:plugin
```

### 方式二：完整安装（含原生 Rust `zerogrokd` 引擎，推荐）

```bash
git clone https://github.com/TinkCarlos/zerogrok.git
cd zerogrok
npm install
npm run build:all
npm run install:plugin
```

`npm run build:all` 会编译 `engine/target/release/zerogrokd`，打包 MCP 服务、Hook 与前端 UI 到 `dist/`，并自动将 `dist/bin/zerogrokd` 随插件一起安装。

### 验证安装

```bash
npm run validate
agy plugin list --json
```

（使用 `npx zerogrok` 安装时，校验与 `agy plugin list` 检查已自动完成。）

确认输出包含 `"name": "zerogrok"`、`"enabled": true` 且 `"findings": []`。安装后建议重启当前 Antigravity 会话（或执行 `RefreshMcpServers`）以加载新插件。

---

## 如何使用

### 1. 打开 ZeroGrok 管理面板并自检

直接在 Antigravity 对话中发送：
- `打开 ZeroGrok 管理面板`（调用 `open_bot_manager`）
- 切换到 **健康检查（Health）** 页签，确认本机各个 CLI（`codex`、`pi`、`cursor`、`opencode`、`antigravity`、`acp`）的安装路径与登录状态。

### 2. 配置你的 Agent Bot 团队

在 **Bot 列表** 点击 **+ 新建 Bot**：
- **引擎类型（Agent）**：选择 `codex`、`pi`、`cursor`、`opencode`、`antigravity` 或 `acp`（标准 ACP stdio JSON-RPC 2.0 适配器，默认 `agy acp --stdio`，也可通过 `cliCommand` 接入 `claude-agent-acp` 等兼容引擎）
- **权限模式（Permission Mode）**：
  | 模式 | 行为边界 |
  | :--- | :--- |
  | `chat` | 纯对话问答，禁用文件修改与命令执行工具 |
  | `plan` | 仅只读探索、检索与方案规划 |
  | `ask` | 允许只读工具，写操作与危险命令 fail-closed 拦截（如 `pi-ask-guard`、ACP 审批门禁） |
  | `agent` | 允许读写工作区（启用 `zerogrokd` 时默认在隔离 CoW 沙箱内执行） |
  | `full` | 完整自主执行权限，配备沙箱隔离与 Peer 协作桥 |
- **路由提示词（Routing Prompt）**：用自然语言写明什么任务交给该 Bot，精简常驻 `rules/AGENTS.md`（≤ 3 KB）、按需加载 `skills/zerogrok-playbook` 与 `PreInvocation` Hook 会自动协同注入。
- **附加模型（`extraModels`）**：可为重要任务配置最多 4 个跨引擎附加模型（合计 ≤ 5 个），显式传 `multiModel: true` / `models: [...]` 做同任务对比；可写模式走 CoW `skipMerge: true` 导出独立 `.patch` 不污染工作区。
- **预算与隔离开关**：支持可选 `maxTotalTokens` / `tokenWarningThreshold`、`sessionPersistence`、`warmPool` 与 macOS `seatbeltProfile`（`off` / `read_only` / `workspace_write`）。
- **允许协作的 Peer（`allowedPeerIds`）**：指定该 Bot 运行时可以直接调用的下游 Bot 名单。
- **自动备援列表（`fallbackBotIds`）**：当该 Bot 发生可恢复故障时，按顺序自动热替换接管任务的备选 Bot。

### 3. 日常派发、并行与实时操控

启用插件与 Bot 后，直接像平时一样提需求即可：
- **单 Bot 委派**：*“让 Codex 后端 Bot 给登录接口加上限流中间件并补全单测。”*
- **同 Bot 多实例并行**：*“并发拉起 3 个代码审查 Bot，分别检查 `src/mcp/`、`src/adapters/` 和 `src/ui/`。”*
- **同任务多模型对比**：*“对这次高风险安全审计启用 `multiModel: true` 做跨模型独立复核。”*
- **多 Agent 自主接力**：*“让架构师 Bot 先完成接口重构，再自己调 QA Bot 跑完验收后汇总结果给我。”*

在 **当前运行情况（Live）** 驾驶舱中，你可以：
- **交互式拓扑**：滚轮缩放（`0.35x`–`2.5x`）、拖拽空白处平移、双击复位、直接拖动任意节点调整布局，点击节点查看实时进度与交接摘要浮层。
- **替换重新跑（Hot-Swap）**：对卡住或失败的节点直接触发 `hot_swap_slot`，无需打断主流程（支持 `zerogrokd` 重启后基于脱敏 `kv_state` 的恢复热替换）。
- **一键停止（Cancel）**：停止单棵运行树，一键停止当前项目下全部活跃 Bot，或通过 Antigravity `Stop` Hook（`dist/hooks/stop.mjs`）与概览停止监听即刻级联终止。
- **运行诊断与清理（Diagnose & GC）**：查看 `zerogrokd` 运行状态（`serve`/`rpc`/`benchmark`、`--build-id`）、锁状态、版本漂移，并清理冗余临时附属文件。

### 常用环境变量（可选）

| 环境变量 | 作用说明 | 默认值 |
| :--- | :--- | :--- |
| `ZEROGROKD_BIN` | 手动指定 `zerogrokd` 二进制路径 | 自动探测 `dist/bin/zerogrokd`、`engine/target/release/zerogrokd` 与 `PATH` |
| `ZEROGROKD_DISABLE` | 设为 `1` 强制走纯 Node.js 兼容模式 | 未设置 |
| `ZEROGROKD_SANDBOX_ROOT` | 自定义 APFS CoW 沙箱根目录 | `os.tmpdir()/zerogrokd-sandboxes/<hash>` |
| `ZEROGROK_MAX_CONCURRENT_RUNS` | 单数据目录全局并发运行上限 | `10`（面板可调至 50） |
| `ZEROGROK_MAX_CONCURRENT_RUNS_PER_ENGINE` | 单引擎并发运行上限 | `6`（面板可调至 30） |
| `ZEROGROK_MAX_CONCURRENT_RUNS_PER_BOT` | 单 Bot 并发运行上限 | `5`（硬上限 5） |
| `ZEROGROK_MAX_CALL_DEPTH` | Peer 协作最大嵌套深度 | `3`（上限 5） |
| `ZEROGROK_ENABLE_OVERVIEW_BRIDGE` / `ZEROGROK_DISABLE_OVERVIEW_BRIDGE` | 强制启用或关闭宿主概览 CDP 桥接 | 默认数据目录自动开启 |
| `ZEROGROK_ENABLE_CONVERSATION_TITLES` / `ZEROGROK_DISABLE_CONVERSATION_TITLES` | 启用或关闭会话标题解析 | 默认开启 |
| `ZEROGROK_WARM_POOL` / `ZEROGROK_WARM_POOL_MAX` / `ZEROGROK_WARM_POOL_IDLE_MS` | 启用 `codex app-server` / `pi --mode rpc` 常驻热池 | 默认关闭（上限 4，Codex 30m / Pi 10m） |
| `ZEROGROK_SEATBELT_MODE` | macOS `sandbox-exec` 可选加固档（`off` / `read_only` / `workspace_write` / `auto`） | `off` |

---

## MCP 工具清单

| 作用域 | 工具列表 |
| :--- | :--- |
| **主模型可见工具** | `list_bots`、`dispatch_bot`、`get_bot_runs`、`hot_swap_slot`、`cancel_bot_run`、`open_bot_manager` |
| **管理面板与运维专用工具** | `bots_list`、`bots_create`、`bots_update`、`bots_delete`、`bots_check_health`、`bots_run_history`、`bots_run_events`、`bots_test_dispatch`、`bots_set_locale`、`bots_agent_options`、`bots_set_all_enabled`、`bots_set_plugin_enabled`、`bots_update_settings`、`bots_check_update`、`bots_install_update`、`bots_read_ui_chunk`、`bots_cancel_run`、`bots_retry_run`、`bots_diagnose`、`bots_reload` |
| **子 Agent Peer 协作桥** *(自动注入子进程)* | `submit_handoff`、`peer_list`、`peer_call`、`peer_batch`、`peer_dispatch`、`peer_wait`、`peer_read`、`peer_hot_swap` |

---

## 开发与测试

```bash
# TypeScript 类型检查
npm run typecheck

# 完整构建（Rust 引擎 + Node/UI 打包）
npm run build:all

# 运行 Rust 引擎单元测试与守护进程测试
cargo test --manifest-path engine/Cargo.toml

# 运行 TypeScript 单元测试
npm test

# 严格校验 Antigravity 插件规范
npm run validate
```

更多架构与协议细节请参阅 [`docs/`](./docs/api.md)：
- [接口与 RPC 契约](./docs/api.md)
- [存储结构与锁协议](./docs/database.md)
- [功能与回归清单](./docs/features-and-regressions.md)
- [运行边界与工程说明](./docs/project-notes.md)

---

## 开源协议

[MIT](./LICENSE) © 2026 TinkCarlos
