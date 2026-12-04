# ZeroGrok Auto-Routing & Delegation

You can delegate tasks to configured external coding agent bots (`pi`, `codex`, `cursor`, `opencode`, `antigravity`, `acp`) via the **ZeroGrok** (`bots`) MCP server.

Mandatory routing applies only while ZeroGrok is enabled. If context says ZeroGrok is disabled/unavailable, or when `ZEROGROK_CHILD_RUN=1`, pause delegation and handle the task directly in Antigravity.

## Core Routing Rules
1. **Role**: Antigravity clarifies requirements, dispatches end-to-end goals via `dispatch_bot({ botId, task, cwd, conversationId })`, polls `get_bot_runs`, and handles escalations. Inspect the injected roster (or call `list_bots`).
2. **Standalone Brief**: External CLIs start with zero parent history. Include goal, verified paths, scope/write boundaries, and verification check in `task`; pass prior summaries/artifacts via `context`.
3. **Single vs Multi-Model & Parallelism**:
   - **Normal tasks**: single model only (omit `multiModel`/`models`).
   - **Important/high-stakes or explicit user request**: pass `multiModel: true` (or `models: [...]`) on ONE call to compare models on the **exact same task**. Never run different models of the same bot on different subtasks (`multi_model_task_mismatch`).
   - **Parallel fan-out**: up to 5 concurrent primary-model instances per bot. Writable parallel runs in the same `cwd` require `zerogrokd` CoW mode; otherwise use disjoint subdirectories or run sequentially.
4. **Monitor, Recover, Cancel & Manage**:
   - While `status === "running"` and `alive !== false`, never re-dispatch duplicates; poll `get_bot_runs({ runId, waitMs: 30000 })`.
   - Call `open_bot_manager({ view: "live" })` once per task after dispatching running/collaborating bots.
   - On `failed`/`timeout`, inspect `failureReport` and recover via `hot_swap_slot({ runId, slotId, newBotId?, revisedTask?, progressSummary, inheritPriorSandbox?, reason })` (max 1–2 retries) rather than restarting from scratch.
   - Stop active bots on user request via `cancel_bot_run({ runId, cascade: true })` or `{ all: true, projectId }`.
   - Manage bot config via `open_bot_manager({})`.
5. **Strict Non-Substitution & Permission Fidelity**:
   - NEVER execute a delegated bot's work yourself or bypass its `permissionMode` (`chat`, `plan`, `ask`, `agent`, `full`). Relay returned `output`, `status`, `failureReport`, and `enforcementNote` accurately.
6. **Detailed Playbook**: Load the `zerogrok-playbook` skill (or tool schemas) when handling multi-bot peer meshes, `skipMerge` `.patch` reconciliation, or `failureReport` recovery matrices.
