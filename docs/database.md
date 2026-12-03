# ZeroGrok 本地数据
- 基线｜2026-11-29 +08:00｜原有入口与数据格式。
- 版本 1｜2026-11-29 14:39 +08:00｜ZeroGrok 双开关与热重载｜本地构建 eaed35908559，最终证据见 历史验收记录。
- 版本 2｜2026-11-29 15:13 +08:00｜明确持锁错误、悬空链接和 Hook 缓存键｜隔离构建 63d3325fcc62，存储与 Hook 回归通过，见 历史验收记录。
- 版本 3｜2026-11-29 17:10 +0800｜项目归属、锁与保留规则｜实施及运行证据见 历史验收记录。
- 版本 4｜2026-11-29 17:37 +0800｜核对项目归属和运行记录格式。浏览器旧固定字段按会话短期缓存处理，插件数据文件格式沿用版本 3。 本轮证据见 历史归档记录。
- 版本 5｜2026-11-29 17:58 +0800｜核对旧版 MCP 管理页兼容。管理页 2b0f3ac7b297，后端 b87cc03bb43b，设置、名单和历史的持久化契约沿用版本 4。隔离 MCP 验证成功。
- 版本 6｜2026-11-29 18:06 +0800｜核对单卡保存与旧版兼容恢复重叠时的界面状态。持久化契约沿用版本 5。 管理页本地构建 8afc87813bd3，类型检查与定向回归通过。
- 版本 7｜2026-11-29 21:35 +08:00｜无表结构/文件 Schema 变更核对（沿用既有 `runs.json`、`bots.json`、`settings.json` 与 `run-outputs/<runId>.txt` 字段保存异步 `peer_dispatch` 子节点、三行文本 `structured_text` 交接及空输出 `[Last progress]` 诊断）｜影响 `BotRunRecord.handoff` / `output` / `error` 写入规则｜依据会话 a8af25c9 用户确认契约｜后端构建 833861b8331f｜存储与交接单测通过。
- 版本 8｜2026-11-29 22:30 +08:00｜无本地存储文件格式变更核对（管理页方案 A 升级沿用既有 `bots.json`、`runs.json`、`settings.json`、`ui-prefs.json` 及浏览器 `sessionStorage` 短期焦点缓存契约，严禁使用 `localStorage` / `indexedDB`）｜影响范围：无存储变更｜依据会话 b8855226 用户确认方案 A｜后端构建 833861b8331f、UI 构建 12fb63c894f5（macOS arm64）｜隔离真实快照读回与 CSP 存储边界单测通过。
- 版本 9｜2026-11-30 09:43 +08:00｜运行准入、死 PID 对账和交接原子写入｜沿用 runs.json Schema，不迁移历史｜依据当前会话 P1/P2｜本地后端 1e379e6d2ea2、UI 4e6fb873b1f3｜22 项定向用例通过，见 `.closed-loop/tasks/run-admission-handoffs/verification.md`。
- 版本 10｜2026-11-30 12:26 +08:00｜无本地存储文件格式变更核对｜核对第 5 个 Agent (`antigravity`) 接入后的健康检查测试与全量类型检查，存储契约沿用版本 9｜依据当前排查修复任务｜后端构建 `6cb2eb36ce54`、UI 构建 `e500fe0057a9`｜全量 `tsc --noEmit` 与定向回归通过。
- 版本 11｜2026-11-30 12:31 +08:00｜无本地存储文件格式变更核对｜管理页原生 `<dialog>` 弹窗编辑、前端原地热替换与顶部横幅定时自动消失仅调整前端内存状态与 `bots_read_ui_chunk` 只读接口，持久化契约沿用版本 9，严禁使用 `localStorage` / `indexedDB`｜依据会话 33f7f657 用户确认范围｜后端构建 `6cb2eb36ce54`、UI 构建 `3ce97b481c72`｜47/47 定向单测与安装数据无损校验通过。
- 版本 12｜2026-11-30 13:22 +08:00｜Codex 完成事件触发既有 telemetry 即时快照。不改变 runs.json 格式、持锁交接协议或历史数据。 依据本轮用户指定修复，适用版本和定向证据见 `.closed-loop/tasks/codex-handoff-telemetry/verification.md`。
- 版本 13｜2026-11-30 14:31 +08:00｜按本轮需求核对 `runs.json` 终态与 `bots.json` 局部更新。沿用原文件格式、锁和字段，无历史迁移｜后端构建 `4b4d34d1a4d5`，见 `.closed-loop/tasks/codex-plan-item-denial/verification.md`。
- 版本 14｜2026-11-30 15:13 +0800｜核对 partial 后拒绝落盘与 syncPeerCall 并发准入，文件格式和持锁协议无变化｜本机后端构建 `13a7efe5ecec`，见 `.closed-loop/tasks/codex-denial-checkpoint-review/verification.md`。
- 版本 15｜2026-11-30 19:10 +08:00｜无本地存储文件格式变更核对（概览运行态模块以纯只读 `stat`+尾部读取结合当前会话 `transcript.jsonl` 解析 `runId`/`rootRunId` 与在途 `dispatch_bot`，不修改 `runs.json`/`bots.json`/`settings.json` Schema，不阻塞写锁）｜后端构建 `231ee2f2d6ac`｜`TranscriptHintsCache` 路径校验与尾部读取单测通过。
- 版本 16｜2026-11-30 20:04 +08:00｜`BotRunRecord` 新增可选溯源字段 `retriedFromRunId`（无破坏性迁移，`retryRun` 默认保留原 `projectUnattributed` 归属）；淘汰旧运行树时联动清理 `run-outputs/` 与 `run-events/` 附属文件，新增 `BotStore.gcAuxiliaryFiles` 与 `getLockStatus`；补齐 `telemetry.ts` 漏采与空 `result.usage` 防清零规则｜后端构建 `aecd6dae079c`、UI 构建 `0e74c9441cd5`｜存储与遥测定向单测通过。
- 版本 17｜2026-11-30 20:58 +08:00｜`BotStore` 文件锁启用 `STALE_LOCK_MS = 10_000` / `LOCK_TIMEOUT_MS = 20_000` 接管梯度（构造器支持 `staleLockMs`/`lockTimeoutMs`），reaper `unlink` 容忍并发 `ENOENT`；停机通过 `shutdownAsync()` 确保运行记录 `cancelled` 终态落盘后退出｜后端构建 `b4c1e37ff27c`、UI 构建 `f1fa7dd09b26`｜存储、MCP Server 与路由定向单测通过。
- 版本 18｜2026-12-01 11:50 +08:00｜`BotRunRecord` 与 `BotRunRecordSchema` 新增可选字段 `slotId`、`slotEpoch`、`daemonRunId`、`isolationMode`（`cow|shared|readonly`）、`mergeStatus`（`pending|queued|merged|conflict|gate_failed|skipped`）与 `supersededByRunId`；`BotStore.busyReason` 对双方均为 `isolationMode='cow'` 的写运行放行同目录并发写（非 CoW 保持原有 `cwd_write_conflict` 互斥）；`zerogrokd` 自身 SQLite WAL 与 UDS `.sock`/`.addr` 存放在 `<dataDir>/zerogrokd/`，CoW 沙箱根目录默认置于 `os.tmpdir()/zerogrokd-sandboxes/<hash>`（同 APFS 卷且绝不落入 `real_cwd`）｜依据当前授权集成任务｜后端构建 `73486c23a015`｜`zerogrokd-router.test.ts` 与 `run-admission-handoffs.test.ts` 定向通过。
- 版本 19｜2026-12-01 12:38 +08:00｜无存储 Schema 变更核对：沿用 `runs.json` 与 `zerogrokd.db` 既有结构；写入层在 `mapDaemonTelemetryToRunTelemetry` 合并时提前归一化并去重 Codex/MCP 工具名，前端 `collapseDuplicateToolUsage`（`src/shared/run-projects.ts`）以 `Math.max` 只读折叠历史 `runs.json` 中已落盘的重复别名条目而不重写历史记录｜后端构建 `86d9241fe6ce`、UI 构建 `5f62d2dc2b52`｜`zerogrokd-router.test.ts` 与 `flow-avatar.test.ts` 定向通过。
- 版本 20｜2026-12-01 13:24 +08:00｜`BotStore.updateRun` 补齐终态热替换溯源边界（无存储 Schema 变更）：对已落盘非 `'running'` 记录允许一次性补写 `supersededByRunId`（不改写原终态 `status`/`output` 等字段），保障真实失败运行随后被 `hot_swap_slot` 替换时的血缘链路完整｜后端构建 `92f1e319ee89`｜`bot-store.test.ts` 与 `zerogrokd-router.test.ts` 定向通过。
- 版本 21｜2026-12-01 20:46 +08:00｜无本地存储文件格式变更核对：沿用 `runs.json`、`settings.json`、`bots.json` 与 `zerogrokd.db` 既有结构；`cancelAllActiveRuns` 持既有记录投影路径取消并支持 `settings.json` 停用开关联动停止全部运行树；本机插件数据目录下 `settings.json` 的 `pluginEnabled: false` 保持不变｜后端构建 `d0759a90a11e`、UI 构建 `3c6dc6dd5a47`｜`router.test.ts` 与 `mcp-ui-contract.test.ts` 回归通过。
- 版本 22｜2026-12-01 21:41 +08:00｜`BotRunRecord` / `BotRunRecordSchema` 新增可选协作溯源数组 `fromRunIds?: string[]`（最多 6 项）与 `peerReadRunIds?: string[]`（最多 16 项），无破坏性迁移并完全兼容历史 `runs.json`；`peer_read` 成功后持锁原子追加目标 `runId`（排除自身、`.catch(() => undefined)` 兜底）｜后端构建 `0a5671909f05`、UI 构建 `7de9a50bbb7e`｜`router.test.ts` 溯源与兼容用例通过（版本 25–27 前端重构无存储变更）。
- 版本 23｜2026-12-02 09:22 +08:00｜`BotRunRecord` / `BotRunRecordSchema` 新增可选 `conversationId?: string`（1..128），无外键约束且完全兼容历史 `runs.json`；底层 `BotStore` 200 条淘汰与写入锁定仍按物理 `groupRunsByRoot` 执行；无 `conversationId` 的历史记录由 `ConversationRunIndex` 在内存中只读反查 `transcript.jsonl`（按 `mtimeMs` 与 `lastCutoffMs` 过滤、仅解析 `dispatch_bot` 顶层对象防跨对话污染、测试隔离默认关闭）临时补齐，不改写历史 `runs.json`｜后端构建 `9ea7eb843d3e`、UI 构建 `e150bf66f3c8`｜`multiproject.test.ts`、`overview-running-bots.test.ts` 与 `flow-avatar.test.ts` 定向通过（版本 29 纯前端展示升级无存储变更）。
- 版本 24｜2026-12-02 10:30 +08:00｜无存储 Schema 与持久化策略变更核对：运行拓扑缩放倍率、画布平移偏移与节点拖拽位置仅保存在管理页前端内存中（随切树/切项目/切卡片模式及页面销毁清空），未使用 `localStorage` 或 `indexedDB`，`runs.json`/`bots.json`/`settings.json`/`ui-prefs.json` 保持完全兼容｜后端构建 `9ea7eb843d3e`、UI 构建 `62f42db2a388`｜`tsc --noEmit` 与 M3 77/77 定向单测通过。
- 版本 25｜2026-12-02 11:22 +08:00｜`BotConfig` / `BotConfigSchema`（`bots.json`）新增可选数组 `fallbackBotIds?: string[]`（最多 64 项去重 ID，更新支持 `null` 或空数组清除，无破坏性迁移并完全兼容历史 `bots.json`）；树级协调者里程碑事件（每根最多 50 条）与 per-slot 自动恢复锁仅保存在 `BotRouter` 运行期内存中并在停机时清空｜后端构建 `a18ad43e776a`、UI 构建 `0dc14d1e0128`｜`tsc --noEmit` 与 `bot-store.test.ts`/`zerogrokd-router.test.ts` 定向通过。
- 版本 26｜2026-12-02 14:22 +08:00｜无本地存储文件格式变更核对：`OverviewCdpBridge` 宿主活跃会话快照（`HostConversationSnapshot`）及管理页会话跟随序号（`lastSeenHostConvSeq`/`lastHandledHostConvSeq`，在 `handleReload()` 同步重置）仅保存在前后端运行期内存中，继续沿用 `sessionStorage` 短期焦点与 `runs.json`/`bots.json`/`settings.json` 既有格式（不使用 `localStorage` / `indexedDB`），本机 `plugin_data/settings.json` 的 `pluginEnabled: false` 保持不变｜后端构建 `16b507cd4623`、UI 构建 `2a751656bd25`｜`tsc --noEmit` 与 5 套件 74/74 定向单测通过。
- 版本 27｜2026-12-02 19:48 +08:00｜无本地存储 Schema 变更核对：沿用 `bots.json`（version 1）、`runs.json`、`settings.json` 既有字段契约（槽位热替换基础上下文与 `requireMcpHandoff` 标记保存在 `BotRouter.slotSwapMeta` 有界内存表中，停机清空）；本机 `plugin_data/zerogrok/bots.json` 完成 12 个 Bot 提示词与 `allowedPeerIds` 收敛并将原 6 个 `pi` Gemini Bot 迁至 `antigravity`（保留 `adversary-verifier` 的 `pi` + `cursor/grok-4.7` + `contextWindow: "500k"`，全量通过 `BotConfigSchema` 且 `collectPreflightWarnings` 0 告警），`settings.json` 保持 `pluginEnabled: false` 不变｜后端构建 `7d88e8e794dc`、UI 构建 `235932073228`｜`tsc --noEmit` 与存储/预检定向单测通过。
- 版本 28｜2026-12-03 08:39 +08:00｜无本地存储 Schema 变更核对（新增 `.github/workflows/release.yml` 自动发包流水线，保持本机 `settings.json` `pluginEnabled: false` 与 `bots.json`/`runs.json` 既有契约不变）｜工作流打包排除 `.github/` 与 `dist/bin/` 经 `npm pack --dry-run` 核对。
- 版本 29｜2026-12-03 09:11 +08:00｜无本地存储 Schema 变更核对：`0.1.1 -> 0.1.2` 仅更新包/清单/运行时声明版本，沿用 `bots.json`、`runs.json`、`settings.json`（保持本机 `pluginEnabled: false`）既有存储契约｜后端构建 `ad0594149e44`、UI 构建 `ba5d2cb4ce48`｜`tsc --noEmit` 与打包/校验单测通过。
- 数据由 BotStore 写入插件数据目录。bots.json 保存机器人配置，runs.json 保存运行记录（可选 `retriedFromRunId` 标识重派来源），ui-prefs.json 保存界面语言。以 botId、runId、rootRunId、parentRunId 关联。没有数据库外键。
- 写入经 .store.lock 串行化，使用 0600 临时文件原子替换。完整输出单独保存，历史记录可按产物指针读取。以 src/store/bot-store.ts 与 src/mcp/handoff.ts 为准。

## 开关数据

- 独立的 `settings.json` 保存 `{ version: 1, pluginEnabled: boolean }`，缺省启用。无效或不可读时返回关闭和错误提示，持锁写入会抛 `settings_unavailable` 并保留原件。恢复前需先校正该文件。存储和 Hook 共享目录优先级与设置读取。
- 批量修改严格验证 `bots.json`，兼容旧数组格式和当前版本 1 对象。持锁期间只改受影响记录的 `enabled` 和 `updatedAt`，保留其他字段和未变条目。读取遇到 `ENOENT` 时用 `lstat` 确认真正缺失才按空名单处理，悬空符号链接保留并报错。空名单和重复设置没有文件替换。
- Hook 在 `.hook-state` 下按会话 ID 的 SHA-256 存储去重状态，继续使用原子替换。旧缓存键可能曾被多个会话共享。升级后首次遇到空名单且发现对应旧文件时，补发当前启用和空名单状态，由新键记录去重。
- 派发在首次读取时校验总开关、目标和调用方权限，并在追加运行记录的同一文件锁内复核。正常的重载取消结果沿用 `runs.json` 的 `cancelled` 终态和错误原因字段。

## 项目归属、锁与保留规则

- 根任务显式传 cwd 时，`projectId` 为 realpath 向上遇到的最近 Git 根（包括 worktree 文件），普通目录用该 realpath。未显式传 cwd 时保留执行目录并写入 `projectUnattributed: true`，`projectId` 省略。子运行在写入锁内继承同树根归属，自己的 cwd 保留。历史无标记时从同树根 cwd 推导，缺根和归属证据时视为未归属。无需重写历史。
- `.store.lock` 发布完整的 `{pid, token, createdAt}`，默认采用 `10_000ms` 死锁过期与 `20_000ms` 等待超时梯度。持锁 PID 仍存活时等待或报忙，确认已退出且过期才回收。回收者串行校验同一旧锁并容忍并发 `ENOENT`，释放者核对自身令牌。旧版遗留的空锁无 PID，新版在超时后报告无法确认持有者，并保留文件。运行记录的终态一旦落盘即保持，`ownerPid` 允许其它进程区分仍在写入终态的路由进程。
- 达到默认 500 条保留目标（可配置 20–1000）时，任何含 running 节点的整树保留，终态树按整树最近结束时间从旧到新整棵淘汰，并联动删除被淘汰记录对应的 `run-outputs/<runId>.txt` 与 `run-events/<runId>.jsonl`。活跃节点总数可超过上限。`BotStore.gcAuxiliaryFiles` 支持只读统计或清理非保留 `runId` 孤儿输出/事件文件、超过 10 分钟的 `.tmp` 临时文件以及超期（默认 7 天）的 `.hook-state` 缓存。

## 运行准入与交接优化

- 新 `running` 记录占位前，在同一锁内按实际 PID 统计在途运行。还未发布 CLI PID 时，存活的 `ownerPid` 保护启动占位；已知 CLI PID 已退出时不再占用并发或目录，存活 owner 正在写终态则不抢写该记录。确认失联的旧运行与新占位在同一锁下对账，无需批量迁移。
- `submit_handoff` 复用已有 `handoff`、`lastActivityAt` 和 `lastProgress`，原子替换 `runs.json` 后才确认，终态写入保留最新 MCP 交接。`done` 门禁与子任务准入共用存储锁。空响应兜底和父终态在同一锁内读取直接子任务并一起确定；既有 `parentRunId`、状态、回执格式和原始输出文件保持兼容。
- Codex 本轮 `turn.completed` 的步数和原生 usage 复用 `BotRunRecord.telemetry` 即时快照及终态写入；Pi `message_end` 落盘后清理同源 `textBuffers` 避免 `finalize()` 覆写并锁定缓冲 `step`；Antigravity 计入 `thinking_tokens` 并采集 `event: 'error'` 与 Codex `turn.failed`；OpenCode 兼容大写 `modelID`；Cursor 与 Antigravity 的空/全零 `result.usage` 不清零此前已累计的 `usage`。缺失或不完整的原生 usage 不补零，requested 与 reported 不互相代填。
- plan 派发命中 [交接终态例外](api.md#运行准入与交接优化) 时，原子保存 `completed` 和已接受的原交接，不保存尾段拒绝的 `error`。若只提交了 MCP `partial` 检查点，则保留实际 `denied` 和错误信息，交接仍为 `partial`。单 Bot 的引擎、模型和思考强度通过 `BotStore.updateBot` 持锁局部更新，不重写未传业务字段的值。
