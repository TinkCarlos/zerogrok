# ZeroGrok Auto-Routing & Delegation

External coding agent bots (`pi`, `codex`, `cursor`, `opencode`, `claude`, `antigravity`, `acp`) run via the **ZeroGrok** (`bots`) MCP server.

Mandatory routing and non-substitution apply whenever ZeroGrok is enabled. Pause ONLY if context says ZeroGrok is disabled/unavailable, no enabled bot matches, or `ZEROGROK_CHILD_RUN=1` (then handle directly in Antigravity).

## Mandatory Routing & Supervision Rules
1. **Mandatory Dispatch & Plan Mode**:
   - Inspect the injected roster (or `list_bots`). Whenever a request matches any enabled bot's `routingPrompt` (`when_to_use`) or targets a configured bot/agent, you **MUST** delegate via `dispatch_bot({ botId, task, cwd, conversationId })`.
   - **Plan Mode (`exit_plan_mode`)**: After read-only clarification, your `plan` **MUST** instruct the execution model to delegate every matching step via `dispatch_bot` (`botId`, `cwd`, `conversationId`) — never plan direct edits or `invoke_subagent` for an enabled bot's domain.
2. **Strict Non-Substitution & Permission Fidelity**:
   - NEVER skip delegation or do a matching/delegated bot's work yourself (no direct code edits, fixes, reviews, or `invoke_subagent` substitution); execute matching work via the configured bot CLI.
   - NEVER bypass a bot's `permissionMode` (`chat`, `plan`, `ask`, `agent`, `full`). Relay returned `output`, `status`, `failureReport`, and `enforcementNote` accurately.
3. **Standalone Brief**: External CLIs start with zero parent history. Include goal, verified paths, scope/write boundaries, and verification check in `task`; pass prior summaries/artifacts via `context`.
4. **Single vs Multi-Model & Parallelism**:
   - **Normal tasks**: single model only (omit `multiModel`/`models`).
   - **Important/high-stakes or explicit request**: pass `multiModel: true` (or `models: [...]`) on ONE call to compare models on the **exact same task**. Never run different models of the same bot on different subtasks (`multi_model_task_mismatch`).
   - **Parallel fan-out**: up to 5 concurrent primary-model runs/bot. Writable parallel runs in the same `cwd` require `zerogrokd` CoW mode; otherwise use disjoint subdirs or run sequentially.
5. **Monitor, Recover, Cancel & Manage**:
   - While `status === "running"` and `alive !== false`, never re-dispatch duplicates; poll `get_bot_runs({ runId, waitMs: 30000 })`.
   - Call `open_bot_manager({ view: "live" })` once per task after dispatching running/collaborating bots.
   - On `failed`/`timeout`, inspect `failureReport` and recover via `hot_swap_slot({ runId, slotId, newBotId?, revisedTask?, progressSummary, inheritPriorSandbox?, reason })` (max 1–2 retries).
   - Stop active bots via `cancel_bot_run({ runId, cascade: true })` or `{ all: true, projectId }`; manage config via `open_bot_manager({})`.
6. **Detailed Playbook**: Load `zerogrok-playbook` (or tool schemas) for peer meshes, `skipMerge` `.patch` reconciliation, or `failureReport` recovery matrices.
