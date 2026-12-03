# ZeroGrok 项目注意事项
- 基线｜2026-11-29 +08:00｜原有入口与数据格式。
- 版本 1｜2026-11-29 14:39 +08:00｜ZeroGrok 双开关与热重载｜本地构建 eaed35908559，最终证据见 历史验收记录。
- 版本 2｜2026-11-29 15:13 +08:00｜明确桥接关闭与重载恢复、取消边界｜隔离构建 63d3325fcc62，macOS arm64、Node 26.4.0 后端回归通过，见 历史验收记录。
- 版本 3｜2026-11-29 17:10 +0800｜多项目面板与本机安装｜实施及运行证据见 历史验收记录。
- 版本 4｜2026-11-29 17:37 +0800｜移除管理页旧状态栏、Bot 栏和流程固定，更新浏览器会话恢复规则。本机管理页构建 87ffbd4bf1c4。 本轮证据见 历史归档记录。
- 版本 5｜2026-11-29 17:58 +0800｜旧版常驻 MCP 首次激活指引及本机安装核对。管理页 2b0f3ac7b297，后端 b87cc03bb43b，安装后的隔离 stdio MCP 可读取管理页并重载。
- 版本 6｜2026-11-29 18:06 +0800｜核对旧版 MCP 与单卡更新交错时的兼容恢复，保留现代模式下对过期名单回包的保护。 管理页本地构建 8afc87813bd3，类型检查与定向回归通过。
- 版本 7｜2026-11-29 21:35 +08:00｜补充异步子任务生命周期回收与本机 `pi` `context-mode` 免折叠运行边界｜影响 `src/mcp/router.ts`、`rules/AGENTS.md` 与本机 `~/.pi/agent/settings.json`｜依据会话 a8af25c9 用户确认契约｜后端构建 833861b8331f、UI 构建 932b36b75e1b｜`scripts/install.mjs --no-build --target` 同步校验通过。
- 版本 8｜2026-11-29 22:30 +08:00｜管理页方案 A 增量 DOM 复用、深浅色切换防灰闪与本机 `--target` 同步核对｜影响 `src/ui/app.ts`、`src/ui/styles.css` 与 `~/.gemini/config/plugins/zerogrok`｜依据会话 b8855226 用户确认方案 A｜后端构建 833861b8331f、UI 构建 12fb63c894f5（macOS arm64）｜`scripts/install.mjs --no-build --target` 校验 0 告警并保留用户停用状态，ego-browser 隔离真实快照验收通过。
- 版本 9｜2026-11-30 09:05 +08:00｜管理页方案 B 宽屏展开卡片/紧凑胶囊切换与 `.flow-stage` 防裁切节点实时进度/交接浮层｜影响 `src/ui/{flow.ts,i18n.ts,app.ts,styles.css}`、`tests/unit/m3/{flow-avatar.test.ts,ui-manager.test.ts}` 与 `~/.gemini/config/plugins/zerogrok`｜后端构建 833861b8331f、UI 构建 7ab7a8470609（macOS arm64）｜m3 定向单测 41/41 通过，`scripts/install.mjs --no-build --target` 同步校验待验收。
- 版本 10｜2026-11-30 09:43 +08:00｜四项 P1/P2 后端优化及旧内联卡准入拒绝兼容｜仅源码目录、本地 dist，不安装或热重载宿主｜依据当前会话 P1/P2｜本地后端 1e379e6d2ea2、UI 4e6fb873b1f3｜22 项定向用例通过，见 `.closed-loop/tasks/run-admission-handoffs/verification.md`。
- 版本 11｜2026-11-30 12:26 +08:00｜核对第 5 个 Agent（`antigravity`）接入后的 `router.test.ts` 与 E2E 健康检查断言、全量 `tsc --noEmit` 及本机安装插件目录 `~/.gemini/config/plugins/zerogrok`（`buildId: 6cb2eb36ce54`、`uiBuildId: e500fe0057a9`）一致性校验｜未改动 `src/` 与运行中插件启用态｜全量 `tsc --noEmit`、`router.test.ts`、`registry-router.test.ts`、`T1-45`、`T2-44` 与 `agy plugin validate --strict` 均通过；常驻宿主实时滚动流待用户开启插件并刷新后实操验收。
- 版本 12｜2026-11-30 12:31 +08:00｜管理页原生 `<dialog>` 弹窗编辑、面板前端原地热替换与顶部消息自动消失，并明确旧驻留宿主会话切换规范｜影响 `src/mcp/runtime.ts`、`src/ui/{app.ts,styles.css}`、M1/M3 单测与 `~/.gemini/config/plugins/zerogrok`｜后端构建 `6cb2eb36ce54`、UI 构建 `3ce97b481c72`｜47/47 单测、Playwright 实机验证及 `install:plugin` + `RefreshMcpServers` 重启核对通过。
- 版本 13｜2026-11-30 13:22 +08:00｜Codex 交接尾段保护。本轮仅按授权同步插件文件，不热重载、不终止运行中的 ZeroGrok。 依据本轮用户指定修复，适用版本和定向证据见 `.closed-loop/tasks/codex-handoff-telemetry/verification.md`。
- 版本 14｜2026-11-30 14:31 +08:00｜按本轮需求区分 Codex 单项噪声和整轮错误，补窄范围 plan 交接终态规则｜后端构建 `4b4d34d1a4d5`，见 `.closed-loop/tasks/codex-plan-item-denial/verification.md`。
- 版本 15｜2026-11-30 15:13 +0800｜修正 Codex 单项拒绝与 MCP partial 终态，完成本机安装和产物读回｜本机后端构建 `13a7efe5ecec`，见 `.closed-loop/tasks/codex-denial-checkpoint-review/verification.md`。
- 版本 16｜2026-11-30 19:19 +08:00｜在 ZeroGrok 插件内独立新增宿主「概览」面板当前对话运行中 Bot 注入模块（`src/overview/*`、不修改 `agy-powertools`；含热重载兼容默认启用判断 `shouldAutoEnableOverviewBridge`）并同步至 `~/.gemini/config/plugins/zerogrok`｜后端构建 `5f667a827a84`、UI 构建 `155241c3297b`｜`typecheck`、`agy plugin validate --strict`、定向单测/集成测试与无头 Chromium 均通过，并已在真实 Antigravity 宿主窗口通过 `dispatch_bot`（`product-pm`，runId `afa8e943-5ff4-4b27-823c-4692745f8c2b`）完成实机位置、动画、点击聚焦右侧面板及结束后自动隐藏全链路验收。
- 版本 17｜2026-11-30 20:04 +08:00｜完成仓库 Git 基线初始化（`.gitignore` + `7af4f5c`）、6 项 P0 止血修复、取消/重试/自检/GC 闭环及 5 引擎健康检查/终态/遥测/E2E `T2-42` 对齐并同步安装至 `~/.gemini/config/plugins/zerogrok`｜后端构建 `aecd6dae079c`、UI 构建 `0e74c9441cd5`｜全量 `tsc --noEmit`、M1/M2/M3 定向单测、`T2-42`、`agy plugin validate --strict` 与 `install:plugin` 均通过（含 `server.mjs` `REQUIRED_TOOLS` 扩展，须重启会话更新常驻 MCP 进程）。
- 版本 18｜2026-11-30 20:18 +08:00｜补齐 5 引擎能力矩阵与降级告警、前端 `allowedPeerIds`/`idleTimeoutMs`/`includeFullOutput` 闭环及 Live 历史回放/轮询节流/事件流断链修复并同步安装｜后端构建 `78ad17fe3f6c`、UI 构建 `f1fa7dd09b26`｜全量 `tsc --noEmit`、M1/M2/M3 定向单测、`validate` 与 `install:plugin` 通过。
- 版本 19｜2026-11-30 20:58 +08:00｜完成 4 项后端 P1 边界加固（停机等待异步 `shutdownAsync()`、`.store.lock` 10s/20s 梯度与 `ENOENT` 容忍、`peer_call`/`peer_batch` 幂等指纹及中止拦截、`pi-ask-guard` 环境变量清理与 fail-closed）并保持 `pluginEnabled: false` 同步安装至 `~/.gemini/config/plugins/zerogrok`｜后端构建 `b4c1e37ff27c`、UI 构建 `f1fa7dd09b26`｜全量 `tsc --noEmit`、M1/M2/M3 定向 8 套件 83/83 项、`validate` 与 `install:plugin` 通过（含 `server.mjs` 停机异步等待更新，重启会话更新常驻 MCP 壳层后生效）。
- 版本 20｜2026-12-01 11:50 +08:00｜在仓库内接入 `engine/target/release/zerogrokd`（`ZEROGROKD_BIN` 可覆盖，`ZEROGROKD_DISABLE=1` 或自定义 `runner` 走回退兼容路径；通过 `BUILTIN_AGENT_ADAPTERS` 保护 mock adapter 单测）；内置 `mkfifo` + `tee` + `exec` 无缓冲流捕获兼顾 `zerogrokd` 16 MiB 遥测与实时 `RunStreamEvent`；本轮完成本地构建与无头 Chromium 实机联调，尚未覆盖安装至 `~/.gemini/config/plugins/zerogrok`（待安装授权）｜后端构建 `73486c23a015`、UI 构建 `346776de8f3f`｜`typecheck`、`zerogrokd-router.test.ts`、M1/M2/M3 定向回归、`agy plugin validate --strict`、`install.mjs --dry-run` 及亮暗双主题无头 Chromium 验收通过。
- 版本 21｜2026-12-01 12:38 +08:00｜修复 Live 面板热替换后拓扑终点误显「已取消」、Codex 工具别名重复统计、遥测卡 `ep.N` 截断、对话流页签/作者行缺少 epoch 标识及页脚人数与顶部不一致问题，同步对齐 `.flow-spec-*` / `.tc-epoch-badge` / `.flow-tab-epoch` / `.flow-hotswap-form` 的主题变量与暗黑模式对比度，并在维持 `~/.gemini/antigravity/plugin_data/zerogrok/settings.json` `pluginEnabled: false` 不变前提下完成 `--target ~/.gemini/config/plugins/zerogrok` 同步安装（驻留宿主旧面板可通过「重新加载」更新至新版 UI）｜后端构建 `86d9241fe6ce`、UI 构建 `5f62d2dc2b52`｜`typecheck`、4 套件 55/55 定向单测、两轮 `/code-review` PASS、`agy plugin validate --strict` 与 `chrome-headless-shell` 真实 `#217059a1` 样本亮/暗/窄屏复验通过。
- 版本 22｜2026-12-01 13:24 +08:00｜补齐 `dispatch_bot` 契约门禁透传、`cancel_bot_run` 模型取消工具、`mcp__<server>__<tool>` 工具名缩短与 `hotSwapSlot` 并发竞态加固并同步安装（保留 `pluginEnabled: false`）；同时完成 Model B（`slot.mark_waiting_on_slots`）源码评估并决定暂不接入（Model A `peer_wait` 已全 5 引擎可用，强接须重构无状态 `--ephemeral`/`--no-session` 策略与跨进程桥接及日志 FIFO 生命周期）；因修改 `src/mcp/server.ts` `REQUIRED_TOOLS` 至 23 工具，须重启会话或调用 `RefreshMcpServers` 更新常驻 MCP 进程｜后端构建 `92f1e319ee89`、UI 构建 `196f7dbc31a6`｜6 套件 44/44 定向单测、`typecheck`、`validate` 与同步安装校验通过。
- 版本 23｜2026-12-01 20:46 +08:00｜完成 `agy:plan` 只读 MCP 白名单、`BotRouter` 休眠防误杀与建槽取消竞态保护、管理页单项目切树条及停用确认/一键取消活跃任务全链路实现与验证，并同步更新 `rules/AGENTS.md` 与安装至 `~/.gemini/config/plugins/zerogrok`（保持 `pluginEnabled: false` 不变）；本轮未改动 `server.ts` `REQUIRED_TOOLS`（仍为 23 工具），驻留新会话面板可通过「重新加载」更新，且 `agy` 运行仍依赖网络节点支持地域访问｜后端构建 `d0759a90a11e`、UI 构建 `3c6dc6dd5a47`｜5 套件 96/96 定向单测、`tsc --noEmit`、`agy plugin validate --strict`、真实 `agy` TodoNotch 只读复测与 `chrome-headless-shell` 验收通过。
- 版本 24｜2026-12-01 21:41 +08:00｜完成运行拓扑 2D 自适应缩放、`+1/3` 画布高度与外层页面滚动、以及后端 `fromRunIds`/`peerReadRunIds` 溯源驱动的双向有向箭头动画全链路实现与验收，并保持 `~/.gemini/antigravity/plugin_data/zerogrok/settings.json` 不变同步安装至 `~/.gemini/config/plugins/zerogrok`；本轮未改动 `server.ts` `REQUIRED_TOOLS`（仍为 23 工具），已打开面板可通过「重新加载」原地更新 UI｜后端构建 `0a5671909f05`、UI 构建 `6a4788609506`｜5 套件 94/94 定向单测、`tsc --noEmit`、`agy plugin validate --strict`、`chrome-headless-shell` 热替换/多节点滚动/窄屏暗黑减动效实机截图与同步安装读回核对通过。
- 版本 25｜2026-12-01 22:45 +08:00｜完成多跳返程端口错开/发送方色相锚点与跨列平滑大弧线外绕改造，并在无头 Chromium 核实多跳树（`f6270c67` 结构）与跨列直连场景全路径 0 穿过中间节点，同步安装至 `~/.gemini/config/plugins/zerogrok`（保持 `settings.json` `pluginEnabled: false` 不变）｜后端构建 `0a5671909f05`、UI 构建 `d4ca2ee947aa`｜M3 53/53 定向单测、`tsc --noEmit`、`agy plugin validate --strict` 与同步安装读回通过。
- 版本 26｜2026-12-01 22:55 +08:00｜按 `/gemini-frontend-design` 完成运行拓扑画布整体视觉重构（左侧色条去边框节点卡、精密信号连线配色与选中聚焦高亮、单段连续舒展贝塞尔大弧线、径向圆环锚点及克制起止圆环比例），完成 6 场景亮/暗/窄屏/减动效无头 Chromium 验收并同步安装至 `~/.gemini/config/plugins/zerogrok`（保持 `settings.json` `pluginEnabled: false` 不变）｜后端构建 `0a5671909f05`、UI 构建 `eff4ed77d2e4`｜M3 53/53 定向单测、`tsc --noEmit`、`agy plugin validate --strict` 与同步安装读回核对通过。
- 版本 27｜2026-12-02 08:25 +08:00｜完成每节点真实半高实测、箭头与线段 `0px` 贴边接入及全节点矩形碰撞避障路由（含跨列直连、邻列窄屏弧线与圆周勾股贴边），6 场景 69 条边实测 0 穿卡且最大间隙 `<= 0.5px`，并保持 `settings.json` `pluginEnabled: false` 不变同步安装至 `~/.gemini/config/plugins/zerogrok`｜后端构建 `0a5671909f05`、UI 构建 `7de9a50bbb7e`｜M3 53/53 定向单测、`tsc --noEmit`、`agy plugin validate --strict` 与同步安装读回核对通过。
- 版本 28｜2026-12-02 09:22 +08:00｜完成全站去 `1280px` 宽屏限制 + Live 桌面高屏 `100dvh` 独立滚动去留白，以及全链路同对话单运行图聚合（`dispatch_bot` 持久化/继承 `conversationId` + `ConversationRunIndex` 内存补齐历史、整对话合并归主项目、`handleCancelActiveTree` 统一 `conv:` 锁键与多根级联取消），并按授权同步安装至 `~/.gemini/config/plugins/zerogrok`（保持 `settings.json` `pluginEnabled: false` 不变）；本轮保持 `server.ts` 23 工具契约不变，已打开面板点「重新加载」即可生效｜后端构建 `9ea7eb843d3e`、UI 构建 `e150bf66f3c8`｜`tsc --noEmit`、89/89 定向单测、`agy plugin validate --strict`、实机 7 视口截图（1440×1400/1920×1080/1280×800/1280×700/640×900/暗色减动效）及两轮 `/code-review` 通过。
- 版本 29｜2026-12-02 09:46 +08:00｜完成紧凑拓扑节点卡片（`38–42px` 仅展示图标/名称/模型、仅失败显式标「失败」）与左侧「执行遥测」卡片改造（已调用工具默认折叠支持点击及键盘 `Enter`/`Space` 独立开关、Token 数值红字、步数数值蓝字），并保持 `settings.json` `pluginEnabled: false` 不变同步安装至 `~/.gemini/config/plugins/zerogrok`｜后端构建 `9ea7eb843d3e`、UI 构建 `d5bae94d0531`｜`tsc --noEmit`、M3 76/76 全部通过、`agy plugin validate --strict`、Chromium 实机亮/暗/窄屏/键盘 `Enter` 验收及两轮 `/code-review`（`NO_ISSUES`）通过。
- 版本 30｜2026-12-02 10:30 +08:00｜完成运行拓扑鼠标滚轮缩放（`[0.35, 2.5]`）、左下角悬浮缩放/重置控制条（避开右上角 `.flow-node-popover`）、空白画布平移/双击复位、任意节点（含 Coordinator/Sink）`4px` 阈值拖拽及全方向连线实时跟随（`src/ui/{app,i18n}.ts`、`src/ui/styles.css`、`tests/unit/m3/ui-manager.test.ts`），保持 `server.ts` 23 工具契约与 `settings.json` `pluginEnabled: false` 不变同步安装至 `~/.gemini/config/plugins/zerogrok`（已打开面板可通过「重新加载」原地更新 UI）｜后端构建 `9ea7eb843d3e`、UI 构建 `62f42db2a388`｜`tsc --noEmit`、M3 77/77 通过、`agy plugin validate --strict`、无头 Chromium 5 场景实机交互与截图验收、两轮 `/code-review`（`NO_ISSUES`）及同步安装读回核对通过。
- 版本 31｜2026-12-02 11:29 +08:00｜完成方案 C 第一阶段与双汇报闭环本地开发、真实 `zerogrokd` 集成验证及本机插件目录同步安装（`fallbackBotIds` 一级自动热替换、`peer_wait`/`peer_call` `supersededByRunId` 链式追踪、`get_bot_runs` `waitForRunTree` 树事件提前唤醒与 `recentEvents`/`lastEventId` 增量游标、`DeliverableReady` `handoff` 回填，以及前端按钮更名「替换重新跑」）；本轮保持 `server.ts` 23 工具目录不变，已通过 `install.mjs --no-build --target ~/.gemini/config/plugins/zerogrok` 同步安装并保留 `plugin_data`（`settings.json`/`bots.json`/`runs.json`）完好｜后端构建 `a18ad43e776a`、UI 构建 `0dc14d1e0128`｜`tsc --noEmit`、5 套件 73/73 定向单测、`agy plugin validate --strict`、Solo 差异复审及同步安装读回核对通过。
- 版本 32｜2026-12-02 12:26 +08:00｜完成「当前运行情况」顶部统计概览栏单行化与末项仅保留总 Token 数改造（`src/ui/{app,i18n}.ts`、`src/ui/styles.css`、`tests/unit/m3/ui-manager.test.ts`），并保持 `server.ts` 23 工具目录与 `settings.json`（`pluginEnabled: false`）不变同步安装至 `~/.gemini/config/plugins/zerogrok`｜后端构建 `a18ad43e776a`、UI 构建 `37fdbd7a7899`｜`tsc --noEmit`、`ui-manager.test.ts` 43/43、`agy plugin validate --strict`、无头 Chrome 4 场景实机截图与坐标测量及同步安装读回核对通过。
- 版本 33｜2026-12-02 14:22 +08:00｜隐藏左侧「执行遥测」卡片头部三枚状态徽章（`.tc-instance-badge` / `.tc-epoch-badge` / `.tc-lock-badge`），并打通 Antigravity 左侧对话列表与右侧 ZeroGrok「当前运行情况」面板的实时自动跳转联动（`src/overview/{overview-widget,cdp-bridge}.ts`、`src/mcp/runtime.ts`、`src/ui/{app,styles.css}`，含无换 UI 包 `handleReload()` 序号重置与中止防重排保护）；保持 `server.ts` 23 工具目录与 `settings.json`（`pluginEnabled: false`）不变同步安装至 `~/.gemini/config/plugins/zerogrok`（已打开面板可通过「重新加载」原地更新，无需重启会话）｜后端构建 `16b507cd4623`、UI 构建 `2a751656bd25`｜`tsc --noEmit`、5 套件 74/74 定向单测、`agy plugin validate --strict`、无头 Chrome 4 场景截图与联动验证及同步安装读回核对通过。
- 版本 34｜2026-12-02 19:48 +08:00｜结合 `/poteto-mode` 完成插件提示词层（`src/mcp/{handoff,router}.ts`、`rules/AGENTS.md`，含 `slotSwapMeta` 终态后热替换上下文保留与 `requireMcpHandoff` 跨引擎防冲突）、`pi` `cursor/*` `contextWindow` 预检豁免（`src/shared/types.ts`、`src/ui/app.ts`）与本机 `plugin_data/zerogrok/bots.json` 12 个 Bot 角色提示词重构及 6 个原 `pi` Gemini Bot 向 `antigravity` 模型迁移，保持 `server.ts` 23 工具目录与 `settings.json`（`pluginEnabled: false`）不变并经 `scripts/install.mjs --no-build --target ~/.gemini/config/plugins/zerogrok` 同步安装｜后端构建 `7d88e8e794dc`、UI 构建 `235932073228`｜`tsc --noEmit`、7 套件定向单测、`agy plugin validate --strict`、实测 `agy:plan` `search_web` 放行、两轮独立 `/code-review` 及安装读回核对通过。
- 接口见 docs/api.md，数据见 docs/database.md，回归见 docs/features-and-regressions.md。本文件说明运行和交付边界。
- Antigravity 通过 stdio 接入插件，pre-invocation hook 注入名单。本地 CLI 适配器负责执行。运行生成的本地回环桥接只允许令牌持有者调用获授权的工具。
- 构建入口为 scripts/build.mjs，安装入口为 scripts/install.mjs。热重载首次演练使用临时目标与 dry-run。多项目面板的本机安装记录见下节。

## 热重载与验证范围

- `dist/mcp/server.mjs` 持有唯一 stdio 连接。候选 `dist/mcp/runtime.mjs` 通过内容哈希定位同进程模块缓存，运行时保存两份 HTML 快照。至少保留现有工具与资源契约，候选校验通过才允许中止旧任务并换代。
- 候选 ESM 导入失败会更新该构建的导入修订号，允许同一 stdio 进程重试相同构建。旧运行时在候选验证失败时继续服务。
- 桥接关闭会等待正在启动的回环监听结束并释放连接，关闭后的对象拒绝新注册。POSIX 子进程取消时，若直接子进程先退出，命令执行器补发进程组 SIGKILL，覆盖仍在运行的同组后代。
- `npm run build` 写入运行时、两份带版本标记的 HTML 与 `dist/build-manifest.json`。重载从运行目录读取产物，按最后发布的构建清单核对完整版本。它不会调用构建脚本。安装脚本校验暂存产物，临时目标逐文件替换并保留同目录自有文件。
- 热重载暂存包演练见版本 1。宿主驻留进程按现有生命周期切换。

- 面板提示仍连接升级前的旧版 MCP，或宿主全局侧栏视图缓存了尚不具备原地热替换能力的早期 HTML 时，可通过宿主 Language Server 接口 `RefreshMcpServers`（`{"serverName": "zerogrok_bots"}`）重启该 MCP 进程，或在 Antigravity 的「插件 → ZeroGrok」关闭再开启一次并重开面板；加载含 `bots_read_ui_chunk` 热替换的新面板后，面板内点击「重新加载」可直接原地同步更新服务端运行时与前端界面。

## 多项目面板与本机安装

- 管理面板在 frame 内维护选中项目和当前树，`Live` 统计栏、`.flow-stage`（含 `.flow-scroll` 流程图节点/连线与防裁切 `.flow-node-popover` 节点详情浮层）以及底部 3 行 `.flow-terminal` 均按稳定键原位增量更新，避免 4 秒轮询与开关浮层重挂 DOM 打断动画；宽屏 `>= 1020px`（且非 `inline` 宿主模式）提供展开卡片态/紧凑胶囊态一键切换；深浅色主题切换不在 `.btn`、`.card`、`.panel`、`.flow-stat`、`.flow-node-card`、`.flow-node-popover` 上设置背景色过渡以消除切换灰闪。sessionStorage 恢复项目，以及从全部项目点开的树。旧固定字段和普通自动跟随的根 ID 不参与恢复。手动切换后通过请求序号丢弃晚到回包。
- 通过 `npm run build` 构建后，用 `node scripts/install.mjs --no-build --target <插件目录>` 同步安装目录。新面板兼容仍驻留的旧运行时。完整树和文件锁规则由新运行时执行，已打开的宿主进程须在任务结束后按现有重载流程切换。
- 本机浏览器验收用隔离 `AGENT_BOTS_PLUGIN_DATA` 跑安装后的 stdio MCP 和实际 UI 资源。验收证据和版本见 历史验收记录。
- 本机 `pi` 安装了 `context-mode` 扩展（默认拦截 `> 4096B` 工具回包），须在 `~/.pi/agent/settings.json` 的 `contextMode.excludeTools` 同时保留 `mcp__zerogrok__peer_call`、`mcp__zerogrok__peer_batch`、`mcp__zerogrok__peer_dispatch`、`mcp__zerogrok__peer_wait`、`mcp__zerogrok__peer_read` 五项，避免多节点 `peer_wait`（上限 8 KB）回包被折叠替换。`scripts/install.mjs` 会同步 `rules/AGENTS.md`，修改 `rules/` 后须重新执行 `--target` 同步。

## 运行准入与交接优化

- 可用正整数环境变量 `ZEROGROK_MAX_CONCURRENT_RUNS`、`ZEROGROK_MAX_CONCURRENT_RUNS_PER_ENGINE` 覆盖默认 6/4；无效值回默认。共享同一数据目录的 MCP / CLI 进程应使用一致设置。父任务计入额度，默认容纳同引擎一父三子。分配不到资源直接返回 `busy`。同步等待中的祖先可豁免同 cwd 的写锁；未等待的祖先及同目录活跃兄弟仍会冲突，需串行或传入独立 cwd。活跃判断与现有 PID 探测一致，不额外追踪 PID 复用。
- 本轮只构建仓库内 `dist/`，作用范围不含运行中的宿主插件、既有用户配置和宿主浏览器。验证使用独立数据目录及受控 CLI 输出。安装/重载需要后续明确授权，排在独立审查与当前宿主任务结束后。

## Codex 交接后的运行时边界

- 只延长提交后等待本轮遥测的窗口。现有墙钟、idle、显式取消和活跃子任务保护仍生效。目标目录的 manifest 一致只证明文件已同步，不代表驻留宿主已加载。
- Codex 的 plan/chat 将失败项输出和 stderr 作为拒绝信号，不把回答正文里的诊断词单独当成拒绝。最后一次失败之后有正常回答且无明确拒绝时，可将命令项拒绝当作已恢复的噪声。失败的文件变更、轮次或进程级错误、显式 declined 以及 ask 原有审批判定不按噪声处理。该修复仅改变结果分类，Codex 沙箱及审批启动参数不变。

## 概览面板当前对话运行态注入边界

- ZeroGrok 独立通过 `OverviewCdpBridge`（`src/overview/cdp-bridge.ts`）读取 Antigravity `DevToolsActivePort` 并向原生窗口注入 `src/overview/overview-widget.ts`（构建时内联至 `dist/mcp/runtime.mjs`），严禁修改 `agy-powertools`。
- `src/mcp/server.ts` 仅在配置数据目录位于 `~/.gemini/antigravity/plugin_data/` 下（或显式设置 `ZEROGROK_ENABLE_OVERVIEW_BRIDGE=1` 且未设置 `ZEROGROK_DISABLE_OVERVIEW_BRIDGE=1`）时启用该桥接，避免测试隔离进程误连宿主窗口；`reload()` 与 `protocol.onclose` 均通过 `runtime.dispose()` 清理所有 CDP 连接与注入 DOM。
- 为避免触发 `agy-powertools` `renderRoot` 的 `nextSibling` 顺序校验冲突，挂载容器 `[data-zerogrok-overview-root]` 在 DOM 上插在 `[data-agy-powertools-root="progress"]` 之前，并通过 CSS Flex `order`（`overview-panel` 为 `flex-direction: column`）在视觉上置于「任务进度」下方与「当前额度」上方。

## 适配器隔离、流式尾缓冲与运行时诊断边界

- `defaultCommandRunner` 使用 4 MiB 有界 `StreamTailBuffer` 保留流尾完整 JSONL 事件，并在非 `peerCliEnabled` 子进程通过 `unsetEnv` 剥离父进程遗留的 `ZEROGROK_CALLER_BOT_ID`/`CALL_DEPTH`/`CALL_CHAIN`/`BRIDGE_*` 等调用链与桥接环境变量。
- `agy` CLI 经 `--help` 核实暂不提供单次动态 `--mcp-config`/`--plugin-dir` 参数，因此 `antigravity` 适配器不设置 `mcpBridgeModes` 而沿用 `$ZEROGROK_PEER_CLI` 回退通道。
- 修改 `src/mcp/server.ts`（如 `REQUIRED_TOOLS` 或信号停机等待 `disposePromise`）或全局静态壳层后，`bots_reload` 仅能重载 `runtime.mjs` 与 UI 资源；可通过 `bots_diagnose` 检测 `serverRestartNeeded` 并重启会话或调用 `RefreshMcpServers` 更新常驻 MCP 进程。
- 受限 Pi 运行通过 `pi-ask-guard` 在扩展加载与 `tool_call` 时读取并立即从 `process.env` 清除 `PI_BOT_PERMISSION_MODE` 与 `PI_BOT_ALLOWED_BRIDGE_TOOLS`，除 `chat`/`plan`/`ask` 外所有值（含空串与 `full`）均 fail-closed 拦截（`[UNKNOWN_MODE_BLOCKED]`），`resolvePiGuardPath()` 在全部候选文件缺失时直接抛错。
