---
name: zerogrok-playbook
description: Detailed ZeroGrok orchestration playbook for multi-bot peer collaboration (`peer_dispatch`, `peer_wait`, `$ZEROGROK_PEER_CLI`), writable multi-model `.patch` reconciliation, `hot_swap_slot` failure-category recovery, and concurrency isolation rules. Load on demand when coordinating multi-stage or failed ZeroGrok runs.
---

# ZeroGrok Orchestration Playbook

Reference details extracted from global rules to keep always-on context within budget.

## 1. Multi-Model Fan-Out & `.patch` Reconciliation
- Writable `multiModel` / `models` runs execute in isolated `zerogrokd` CoW sandboxes with `skipMerge: true` and do **not** auto-merge into `cwd`.
- Inspect each candidate's `diffPatchPath`, `changedFiles`, and `handoff` summary, then apply or reconcile the selected changes intentionally.
- Never launch concurrent instances of the same bot with different models for different subtasks (admission rejects with `multi_model_task_mismatch`).

## 2. Multi-Stage Workflows & Peer Mesh Channels
- Prefer delegating multi-stage pipelines (e.g., lead dev -> reviewer/tester -> verifier) to a lead bot that has an active peer channel (`mcp` bridge or `$ZEROGROK_PEER_CLI`).
- Permitted bots (`agent`/`full`, and `plan`/`ask` bots with configured `allowedPeerIds`) receive the local ZeroGrok HTTP MCP bridge (`submit_handoff`, `peer_list`, `peer_call`, `peer_batch`, `peer_dispatch`, `peer_wait`, `peer_read`, `peer_hot_swap`) or `$ZEROGROK_PEER_CLI` (`list`, `call`, `dispatch`, `wait`, `batch`, `hot-swap`, `read`, `status`).
- For read-only `antigravity:plan` bots in `-p` mode (`allowedPeerIds: []`, no dynamic MCP flag), either enable `useAcp: true` / `acp` adapter or orchestrate upstream/downstream hops from the coordinator and pass summaries via `context`.
- Bots must collect all `peer_dispatch` runs via `peer_wait` before calling `submit_handoff({ status: "done", ... })`.
- Peer and multi-model summaries are capped at `8,192` bytes; full outputs are persisted on disk (`run-outputs/<runId>.txt`) and read on demand via `peer_read` or `get_bot_runs({ runId, includeFullOutput: true })`.

## 3. Recovery & `hot_swap_slot` Matrix
- The engine performs up to 1 silent same-bot `epoch+1` auto-retry (`[Prior Attempt Recovery Context]`) for recoverable epoch-1 failures when no `fallbackBotIds` apply.
- When a run still settles as `failed` or `timeout`, inspect `failureReport` (`category`, `stepsCompleted`, `touchedFiles`, `recentActions`, `reason`, `recommendedAction`) and pass a concise `progressSummary`:
  - **Recoverable** (`semantic_stall`, `transport_timeout`, `wall_timeout`, `thrash_detected`, `contract_gate_failed`, `worker_crash`): call `hot_swap_slot` (default `inheritPriorSandbox: true` preserves CoW edits and relinks downstream `parentRunId` children).
  - **Policy/pattern** (`scope_violation`, `forbidden_pattern`): revise `revisedTask` to fix boundaries and call `hot_swap_slot` (prior sandbox is not inherited by default).
  - **Quota/Auth** (`quota_or_rate_limit`, `auth_error`): `hot_swap_slot` to an equivalent bot/engine if available; otherwise report `failureReport`, achieved progress, and `enforcementNote` to the user without substituting work.
- For child peers inside a lead bot run, use `peer_hot_swap` / `$ZEROGROK_PEER_CLI hot-swap` with `progressSummary`.
