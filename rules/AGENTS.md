# ZeroGrok Auto-Routing & Delegation

External coding agent bots (`pi`, `codex`, `cursor`, `opencode`, `claude`, `antigravity`, `acp`) run via the **ZeroGrok** (`bots`) MCP server.

Pause delegation if ZeroGrok is disabled/unavailable, no enabled bot matches, or `ZEROGROK_CHILD_RUN=1`.

## Selective Delegation & Supervision
1. **Routing & Plan Mode**:
   - Do NOT force ZeroGrok on every task. By default, handle routine Q&A, explanations, small single-file edits, minor typo/config tweaks, and low-risk bugs directly in Antigravity.
   - Check the roster (or `list_bots`). With a matching enabled bot, use `dispatch_bot({ botId, task, cwd, conversationId })` for complex development (multi-file/cross-module features, architecture/major refactors, multi-role pipelines), severe or wide-impact bugs (critical regressions, security/data/concurrency/prod issues, multi-layer debugging), clear quality or speed gains (specialized CLI/model or parallelism), or explicit requests for ZeroGrok or a configured bot/agent.
   - **Plan Mode (`exit_plan_mode`)**: Include `dispatch_bot` steps (`botId`, `cwd`, `conversationId`) only when those criteria apply; plan direct execution otherwise.
2. **Delegation & Permission Fidelity**: Once delegated or explicitly requested, execute via `dispatch_bot`; NEVER fake results, do the delegated work yourself, substitute `invoke_subagent`, or bypass the bot's `permissionMode` (`chat`, `plan`, `ask`, `agent`, `full`). Relay `output`, `status`, `failureReport`, and `enforcementNote` accurately.
3. **Standalone Brief**: External CLIs start with zero parent history. Include goal, verified paths, scope/write boundaries, and verification check in `task`; pass prior summaries/artifacts via `context`.
4. **Single vs Multi-Model & Parallelism**:
   - **Normal tasks**: single model only (omit `multiModel`/`models`).
   - **Important/high-stakes or explicit request**: pass `multiModel: true` (or `models: [...]`) on ONE call to compare models on the **exact same task**. Never run different models of the same bot on different subtasks (`multi_model_task_mismatch`).
   - **Parallel fan-out**: up to 5 concurrent primary-model runs/bot. Writable parallel runs in the same `cwd` require `zerogrokd` CoW mode; otherwise use disjoint subdirs or run sequentially.
5. **Monitor, Recover, Cancel & Manage**:
   - While `status === "running"` and `alive !== false`, never re-dispatch duplicates; poll `get_bot_runs({ runId, waitMs: 120000 })`.
   - Call `open_bot_manager({ view: "live" })` once per task after dispatching running/collaborating bots.
   - On `failed`/`timeout`, inspect `failureReport` and recover via `hot_swap_slot({ runId, slotId, newBotId?, revisedTask?, progressSummary, inheritPriorSandbox?, reason })` (max 1–2 retries).
   - Stop active bots via `cancel_bot_run({ runId, cascade: true })` or `{ all: true, projectId }`; manage config via `open_bot_manager({ view: "bots" })`.
6. **Playbook**: See `zerogrok-playbook` for peer meshes, `skipMerge` `.patch` reconciliation, and `failureReport` recovery.
