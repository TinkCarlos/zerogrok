//! `TaskSlot` + `DependencyMailbox` orchestration engine supporting:
//! - Bypass leaf hot-swap (`hot_swap_slot`) without touching upstream parent
//! - Model A (in-flight `slot.wait` at 0 tokens) + Model B (session-resume proactive wakeup)
//! - `RestForOne` sibling verification reset & `SideEffectClass` Saga compensation / irreversible guard.

use crate::contract::{run_isolated_command_with_timeout, verify_commit_contract_with_manifest};
use crate::guardrail::{
    probe_agy_conversation_sig, probe_workspace_write_sig, spawn_scope_sentinel,
    DualLivenessWatchdog, PidTreeTracker, ThrashDetector,
};
use crate::line_scanner::{
    is_agy_permission_denial, AgyExitSignals, ByteLineScanner, TelemetryAccumulator,
};
use crate::merge_queue::{MergeOutcome, SerialMergeQueue};
use crate::sandbox::{
    build_seatbelt_sbpl, capture_manifest_fixed, capture_manifest_t0, cleanup_sandbox_async,
    clone_directory, create_cow_sandbox_from_seed, create_cow_sandbox_with_dir_name,
    diff_manifest_paths, resolve_cwd_identity, resolve_safe_rel_path, seatbelt_available,
    sweep_trash_dir_async, FileSnapshotMeta, SandboxHandle,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{broadcast, watch};
use uuid::Uuid;
use zerogrok_proto::{
    CoordinatorEvent, FencingToken, GuardrailTrip, HandoffEnvelope, IsolationMode, MergeStatus,
    ObjectiveGate, RunStatus, RunTelemetry, SeatbeltProfile, SideEffectClass, SlotStatus,
    SupervisionStrategy, TaskContract, WorkerExecSpec,
};
use zerogrok_store::events_repo::{append_coordinator_event_tx, query_coordinator_events};
use zerogrok_store::runs_repo::{
    enforce_tree_retention_with_slots_tx, finalize_run_tx, get_run, insert_run_tx,
    is_run_waiting_on_slots, list_runs_by_root, load_kv_state_prefix, mark_run_waiting_on_slots_tx,
    recover_inflight_records_tx, set_run_sandbox_dir, touch_run_activity,
    update_run_pid_and_session, update_run_telemetry_tx, upsert_kv_state_tx, BotRunRow,
    NewRunRecord, RetentionOutcome,
};
use zerogrok_store::slots_repo::{
    append_escalation_mailbox_tx, bind_slot_active_run_tx, cancel_run_and_slot_tx,
    count_active_child_slots, force_slot_failed_terminal_tx, get_contract, get_slot,
    has_any_children_or_pending_mailbox, hot_swap_slot_cas_tx, insert_contract_and_slot_tx,
    list_slots_by_root, mark_slot_failed_terminal_tx, mark_slot_running_tx,
    resolve_slot_with_fencing_tx, resume_waiting_parent_tx, MailboxMessage, StoreGuardError,
    TaskSlotRow,
};
use zerogrok_store::{current_time_ms, DbResult, Store};

const DEFAULT_MAX_RUNS_RETAINED: usize = 500;
const MAX_WORKER_OUTPUT_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSlotRequest {
    pub slot_id: Option<String>,
    pub root_run_id: String,
    pub parent_run_id: Option<String>,
    pub parent_slot_id: Option<String>,
    pub bot_id: String,
    pub bot_name: String,
    pub agent: String,
    pub permission_mode: String,
    pub cwd: PathBuf,
    pub isolation: IsolationMode,
    pub sync_peer_call: bool,
    pub contract: TaskContract,
    #[serde(default)]
    pub depends_on_slots: Vec<String>,
    #[serde(default)]
    pub supervision: SupervisionStrategy,
    #[serde(default = "default_max_epochs")]
    pub max_epochs: u32,
    #[serde(default = "default_transport_timeout_ms")]
    pub transport_timeout_ms: u64,
    #[serde(default = "default_semantic_timeout_ms")]
    pub semantic_timeout_ms: u64,
    #[serde(default)]
    pub skip_merge: bool,
    #[serde(default)]
    pub seatbelt_profile: SeatbeltProfile,
    pub worker: WorkerExecSpec,
}

fn is_sensitive_env_entry(key: &str, value: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "ZEROGROK_ACP_CONFIG" | "OPENCODE_CONFIG_CONTENT"
    ) {
        return true;
    }
    if upper.contains("KEY")
        || upper.contains("TOKEN")
        || upper.contains("SECRET")
        || upper.contains("PASSWORD")
        || upper.contains("CREDENTIAL")
        || upper.contains("AUTH")
        || upper.contains("BEARER")
        || upper.contains("COOKIE")
        || upper.contains("PRIVATE")
    {
        return true;
    }
    let val_lower = value.to_ascii_lowercase();
    val_lower.contains("bearer ")
        || val_lower.contains("basic ")
        || (val_lower.contains("://") && val_lower.contains('@'))
}

/// Strips credential/token/inline-config env vars before persisting runtime slot specs to SQLite `kv_state`.
pub fn redact_slot_spec_for_storage(spec: &CreateSlotRequest) -> CreateSlotRequest {
    let mut redacted = spec.clone();
    redacted
        .worker
        .env
        .retain(|k, v| !is_sensitive_env_entry(k, v));
    redacted
}

fn slot_spec_kv_key(slot_id: &str) -> String {
    format!("slot_spec:{slot_id}")
}

fn default_max_epochs() -> u32 {
    3
}
fn default_transport_timeout_ms() -> u64 {
    90_000
}
fn default_semantic_timeout_ms() -> u64 {
    300_000
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotSwapRequest {
    pub slot_id: String,
    #[serde(default)]
    pub new_bot_id: Option<String>,
    #[serde(default)]
    pub new_bot_name: Option<String>,
    #[serde(default)]
    pub new_agent: Option<String>,
    #[serde(default)]
    pub new_permission_mode: Option<String>,
    #[serde(default)]
    pub revised_task: Option<String>,
    #[serde(default)]
    pub expected_epoch: Option<u32>,
    #[serde(default)]
    pub inherit_prior_sandbox: Option<bool>,
    #[serde(default)]
    pub seatbelt_profile: Option<SeatbeltProfile>,
    pub worker: WorkerExecSpec,
    #[serde(default = "default_reason")]
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotSwapOutcome {
    pub new_run_id: String,
    pub fencing: FencingToken,
    pub old_run_id: Option<String>,
    pub inherited_prior_sandbox: bool,
    pub inherited_changed_files: Vec<String>,
    pub relinked_child_run_ids: Vec<String>,
}

#[derive(Debug, Clone)]
struct PreservedSandboxCheckpoint {
    sandbox_dir: PathBuf,
    base_copy_dir: PathBuf,
    base_manifest: BTreeMap<PathBuf, FileSnapshotMeta>,
    skipped_cachedir_targets: BTreeSet<PathBuf>,
    changed_files: Vec<String>,
}

fn default_reason() -> String {
    "coordinator_hot_swap".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotResolution {
    pub slot_id: String,
    pub state: SlotStatus,
    pub epoch: u32,
    pub run_id: String,
    pub handoff: Option<HandoffEnvelope>,
    pub merge_outcome: Option<MergeOutcome>,
}

struct ActiveRunRuntime {
    pid_tracker: Option<PidTreeTracker>,
    trip_tx: watch::Sender<Option<GuardrailTrip>>,
    #[allow(dead_code)]
    spec: CreateSlotRequest,
}

#[derive(Clone)]
pub struct SlotOrchestrator {
    pub store: Store,
    pub sandbox_root: PathBuf,
    pub merge_queue: SerialMergeQueue,
    pub socket_path: Option<PathBuf>,
    active_runs: Arc<Mutex<HashMap<String, ActiveRunRuntime>>>,
    slot_specs: Arc<Mutex<HashMap<String, CreateSlotRequest>>>,
    slot_waiters: Arc<Mutex<HashMap<String, watch::Sender<Option<SlotResolution>>>>>,
    slot_task_locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    slot_sandbox_locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    preserved_sandboxes: Arc<Mutex<HashMap<String, PreservedSandboxCheckpoint>>>,
    event_tx: broadcast::Sender<CoordinatorEvent>,
}

impl SlotOrchestrator {
    pub fn new(store: Store, sandbox_root: impl Into<PathBuf>) -> Self {
        let sroot = sandbox_root.into();
        let _ = std::fs::create_dir_all(&sroot);
        sweep_trash_dir_async(&sroot.join(".trash"));
        // Converge any stale non-terminal records left over from an unclean daemon crash before serving.
        let now_ms = current_time_ms();
        let _ = store.with_immediate_tx(|tx| -> DbResult<()> {
            let _ = recover_inflight_records_tx(tx, RunStatus::Failed, "daemon_startup_recovery", now_ms)?;
            Ok(())
        });

        let mut hydrated_specs: HashMap<String, CreateSlotRequest> = HashMap::new();
        let mut hydrated_waiters: HashMap<String, watch::Sender<Option<SlotResolution>>> = HashMap::new();
        if let Ok(rows) = store.with_conn(|c| load_kv_state_prefix(c, "slot_spec:")) {
            for (key, value_json) in rows {
                if let Some(sid) = key.strip_prefix("slot_spec:") {
                    if let Ok(spec) = serde_json::from_str::<CreateSlotRequest>(&value_json) {
                        hydrated_specs.insert(sid.to_string(), spec);
                        hydrated_waiters.insert(sid.to_string(), watch::channel(None).0);
                    }
                }
            }
        }

        let (event_tx, _) = broadcast::channel(512);
        Self {
            store,
            merge_queue: SerialMergeQueue::new(&sroot),
            sandbox_root: sroot,
            socket_path: None,
            active_runs: Arc::new(Mutex::new(HashMap::new())),
            slot_specs: Arc::new(Mutex::new(hydrated_specs)),
            slot_waiters: Arc::new(Mutex::new(hydrated_waiters)),
            slot_task_locks: Arc::new(Mutex::new(HashMap::new())),
            slot_sandbox_locks: Arc::new(Mutex::new(HashMap::new())),
            preserved_sandboxes: Arc::new(Mutex::new(HashMap::new())),
            event_tx,
        }
    }

    fn trash_root(&self) -> PathBuf {
        self.sandbox_root.join(".trash")
    }

    fn cleanup_preserved_sandbox(&self, slot_id: &str) {
        let removed = {
            let mut map = self
                .preserved_sandboxes
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.remove(slot_id)
        };
        if let Some(cp) = removed {
            let trash_root = self.trash_root();
            cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
            cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
        }
    }

    fn cleanup_all_preserved_sandboxes(&self) {
        let entries: Vec<PreservedSandboxCheckpoint> = {
            let mut map = self
                .preserved_sandboxes
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, v)| v).collect()
        };
        let trash_root = self.trash_root();
        for cp in entries {
            cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
            cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
        }
    }

    fn slot_lifecycle_lock(&self, slot_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self
            .slot_task_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.entry(slot_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn slot_sandbox_lock(&self, slot_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self
            .slot_sandbox_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.entry(slot_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn apply_retention_cleanup(&self, ret: &RetentionOutcome) {
        if ret.evicted_slots.is_empty() && ret.evicted_runs.is_empty() {
            return;
        }
        {
            let mut specs = self.slot_specs.lock().unwrap_or_else(|e| e.into_inner());
            for sid in &ret.evicted_slots {
                specs.remove(sid);
            }
        }
        {
            let mut waiters = self.slot_waiters.lock().unwrap_or_else(|e| e.into_inner());
            for sid in &ret.evicted_slots {
                waiters.remove(sid);
            }
        }
        {
            let mut locks = self
                .slot_task_locks
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for sid in &ret.evicted_slots {
                if let Some(lk) = locks.get(sid) {
                    if Arc::strong_count(lk) <= 1 {
                        locks.remove(sid);
                    }
                }
            }
        }
        {
            let mut sb_locks = self
                .slot_sandbox_locks
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for sid in &ret.evicted_slots {
                if let Some(lk) = sb_locks.get(sid) {
                    if Arc::strong_count(lk) <= 1 {
                        sb_locks.remove(sid);
                    }
                }
            }
        }
        for sid in &ret.evicted_slots {
            self.cleanup_preserved_sandbox(sid);
        }
        self.merge_queue
            .prune_idle_queues_and_patches(&ret.evicted_runs);
    }

    pub fn set_socket_path(&mut self, path: PathBuf) {
        self.socket_path = Some(path);
    }

    pub fn active_run_count(&self) -> usize {
        self.active_runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<CoordinatorEvent> {
        self.event_tx.subscribe()
    }

    /// Creates a `TaskSlot` (validating DAG dependencies & parent invariants) and spawns the epoch 1 attempt.
    pub async fn create_and_run_slot(
        &self,
        req: CreateSlotRequest,
    ) -> Result<(String, String, FencingToken), String> {
        let slot_id = req
            .slot_id
            .clone()
            .unwrap_or_else(|| format!("slot-{}", Uuid::new_v4()));
        let run_id = format!("run-{}", Uuid::new_v4());
        let now_ms = current_time_ms();

        let mut normalized_req = req;
        normalized_req.slot_id = Some(slot_id.clone());

        let (canonical_cwd, cwd_identity) = resolve_cwd_identity(&normalized_req.cwd)
            .map_err(|e| format!("invalid cwd: {e}"))?;

        let req_db = normalized_req.clone();
        let sid_db = slot_id.clone();
        let rid_db = run_id.clone();
        let fencing = self
            .store
            .with_immediate_tx_blocking(move |tx| -> Result<FencingToken, StoreGuardError> {
                let f = insert_contract_and_slot_tx(
                    tx,
                    &sid_db,
                    &req_db.root_run_id,
                    req_db.parent_run_id.as_deref(),
                    req_db.parent_slot_id.as_deref(),
                    &req_db.bot_id,
                    &req_db.contract.goal_spec,
                    &req_db.contract,
                    &req_db.depends_on_slots,
                    req_db.supervision,
                    req_db.max_epochs,
                    now_ms,
                )?;
                insert_run_tx(
                    tx,
                    &NewRunRecord {
                        run_id: rid_db.clone(),
                        bot_id: req_db.bot_id.clone(),
                        bot_name: req_db.bot_name.clone(),
                        agent: req_db.agent.clone(),
                        permission_mode: req_db.permission_mode.clone(),
                        cwd: canonical_cwd.to_string_lossy().to_string(),
                        canonical_cwd: Some(canonical_cwd.to_string_lossy().to_string()),
                        cwd_identity: Some(cwd_identity),
                        sandbox_dir: None,
                        isolation_mode: req_db.isolation,
                        task: req_db.contract.goal_spec.clone(),
                        parent_run_id: req_db.parent_run_id.clone(),
                        sync_peer_call: req_db.sync_peer_call,
                        root_run_id: req_db.root_run_id.clone(),
                        slot_id: Some(sid_db.clone()),
                        epoch: Some(1),
                        now_ms,
                    },
                )?;
                bind_slot_active_run_tx(tx, &sid_db, f, &rid_db, now_ms)?;
                if let Ok(spec_json) = serde_json::to_string(&redact_slot_spec_for_storage(&req_db)) {
                    upsert_kv_state_tx(tx, &slot_spec_kv_key(&sid_db), &spec_json, now_ms)?;
                }
                Ok(f)
            })
            .await
            .map_err(|e| e.to_string())?;

        self.slot_specs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(slot_id.clone(), normalized_req.clone());
        {
            // Always reset waiter to None on creation so evicted & reused slot_ids never serve stale resolutions!
            let mut waiters = self.slot_waiters.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = waiters.get(&slot_id) {
                let _ = tx.send(None);
            } else {
                waiters.insert(slot_id.clone(), watch::channel(None).0);
            }
        }

        self.spawn_attempt(slot_id.clone(), run_id.clone(), fencing, normalized_req, None);
        Ok((slot_id, run_id, fencing))
    }

    /// Model A: Blocks caller (0 LLM tokens!) until the logical `slot_id` reaches terminal completion
    /// or `FailedTerminal` — transparently surviving mid-flight `epoch 1 -> epoch 2` hot-swaps.
    pub async fn wait_for_slot(&self, slot_id: &str) -> Result<SlotResolution, String> {
        // Subscribe BEFORE querying SQLite so terminal transitions occurring concurrently are never missed,
        // and reject nonexistent `slot_id` immediately instead of hanging forever!
        let mut rx = {
            let mut waiters = self.slot_waiters.lock().unwrap_or_else(|e| e.into_inner());
            let tx = waiters
                .entry(slot_id.to_string())
                .or_insert_with(|| watch::channel(None).0);
            tx.subscribe()
        };

        let sid_lookup = slot_id.to_string();
        let slot_opt = self
            .store
            .with_conn_blocking(move |c| get_slot(c, &sid_lookup))
            .await
            .map_err(|e| e.to_string())?;

        let Some(slot) = slot_opt else {
            let mut waiters = self.slot_waiters.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = waiters.get(slot_id) {
                if tx.receiver_count() <= 1 {
                    waiters.remove(slot_id);
                }
            }
            return Err(format!("slot `{slot_id}` not found"));
        };

        if matches!(
            slot.state,
            SlotStatus::Completed | SlotStatus::FailedRecoverable | SlotStatus::FailedTerminal
        ) {
            let cached_opt = { rx.borrow().clone() };
            if let Some(cached) = cached_opt {
                if cached.epoch == slot.current_epoch && cached.state == slot.state {
                    return Ok(cached);
                }
            }
            return Ok(SlotResolution {
                slot_id: slot.slot_id,
                state: slot.state,
                epoch: slot.current_epoch,
                run_id: slot.active_run_id.unwrap_or_default(),
                handoff: slot.resolved_handoff,
                merge_outcome: None,
            });
        }

        loop {
            let res_opt = { rx.borrow().clone() };
            if let Some(res) = res_opt {
                if res.state == SlotStatus::Completed || res.state == SlotStatus::FailedTerminal {
                    let sid_chk = slot_id.to_string();
                    let is_current = self
                        .store
                        .with_conn_blocking(move |c| get_slot(c, &sid_chk))
                        .await
                        .ok()
                        .flatten()
                        .map(|cur| {
                            res.epoch >= cur.current_epoch && cur.state != SlotStatus::HotSwapping
                        })
                        .unwrap_or(true);
                    if is_current {
                        return Ok(res);
                    }
                }
            }
            if rx.changed().await.is_err() {
                return Err(format!("wait channel closed for slot {slot_id}"));
            }
        }
    }

    /// Model B: Transitions an active upstream parent run into `waiting_on_slots` (verifying `resume_cmd` exists)
    /// so it can exit without killing its child slots; once target slots settle, `maybe_resume_waiting_parent` wakes it.
    pub fn mark_run_waiting_on_slots(&self, run_id: &str) -> Result<(), String> {
        let run = self
            .store
            .with_conn(|c| get_run(c, run_id))
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("run `{run_id}` not found"))?;
        let slot_id = run
            .slot_id
            .as_deref()
            .ok_or_else(|| format!("run `{run_id}` is not bound to a TaskSlot"))?;
        let has_resume = {
            let specs = self.slot_specs.lock().unwrap_or_else(|e| e.into_inner());
            specs
                .get(slot_id)
                .map(|s| s.worker.resume_cmd.is_some())
                .unwrap_or(false)
        };
        if !has_resume {
            return Err(format!(
                "slot `{slot_id}` has no resumeCmd configured; refusing waiting_on_slots"
            ));
        }

        let now_ms = current_time_ms();
        let updated = self
            .store
            .with_immediate_tx(|tx| mark_run_waiting_on_slots_tx(tx, run_id, now_ms))
            .map_err(|e| e.to_string())?;
        if updated == 0 {
            return Err(format!("run `{run_id}` not found or not in running state"));
        }
        Ok(())
    }

    /// Computes deduplicated topological order of all downstream `RestForOne` slots transitively depending on `upstream_slot_id`.
    fn collect_rest_for_one_closure(
        all_slots: &[TaskSlotRow],
        upstream_slot_id: &str,
    ) -> Vec<TaskSlotRow> {
        let mut out = Vec::new();
        let mut visited: HashSet<String> = HashSet::new();
        visited.insert(upstream_slot_id.to_string());
        let mut frontier: VecDeque<String> = VecDeque::new();
        frontier.push_back(upstream_slot_id.to_string());

        while let Some(cur) = frontier.pop_front() {
            for s in all_slots {
                if s.supervision == SupervisionStrategy::RestForOne
                    && s.depends_on_slots.iter().any(|d| d == &cur)
                    && visited.insert(s.slot_id.clone())
                {
                    frontier.push_back(s.slot_id.clone());
                    out.push(s.clone());
                }
            }
        }
        out
    }

    /// Bypasses upstream parent and hot-swaps a failing/misaligned `TaskSlot` to `epoch + 1`.
    pub async fn hot_swap_slot(
        &self,
        req: HotSwapRequest,
    ) -> Result<HotSwapOutcome, String> {
        let slot_lock = self.slot_lifecycle_lock(&req.slot_id);
        let slot_guard = slot_lock.lock().await;

        let sid_q = req.slot_id.clone();
        let (current_slot, contract, all_root_slots, closure_contracts) = self
            .store
            .with_conn_blocking(
                move |c| -> DbResult<(
                    Option<TaskSlotRow>,
                    Option<TaskContract>,
                    Vec<TaskSlotRow>,
                    HashMap<String, TaskContract>,
                )> {
                    let Some(slot) = get_slot(c, &sid_q)? else {
                        return Ok((None, None, Vec::new(), HashMap::new()));
                    };
                    let ctr = get_contract(c, &sid_q, slot.contract_version)?;
                    let siblings = list_slots_by_root(c, &slot.root_run_id)?;
                    let mut c_map = HashMap::new();
                    for s in &siblings {
                        if let Some(sc) = get_contract(c, &s.slot_id, s.contract_version)? {
                            c_map.insert(s.slot_id.clone(), sc);
                        }
                    }
                    Ok((Some(slot), ctr, siblings, c_map))
                },
            )
            .await
            .map_err(|e| e.to_string())?;

        let current_slot = current_slot.ok_or_else(|| format!("slot `{}` not found", req.slot_id))?;
        let contract =
            contract.ok_or_else(|| format!("contract missing for slot `{}`", req.slot_id))?;

        let mut base_spec = {
            let specs = self.slot_specs.lock().unwrap_or_else(|e| e.into_inner());
            specs
                .get(&req.slot_id)
                .cloned()
                .ok_or_else(|| format!("missing runtime spec for slot `{}`", req.slot_id))?
        };

        // Run side-effect-free terminal / CAS / maxEpochs guards BEFORE emitting any Irreversible escalation writes (`R2-STD-01`).
        if current_slot.state == SlotStatus::FailedTerminal {
            return Err(format!(
                "slot `{}` is already in failed_terminal state and cannot be hot-swapped",
                req.slot_id
            ));
        }
        if let Some(exp) = req.expected_epoch {
            if current_slot.current_epoch != exp {
                return Err(format!(
                    "STALE_FENCING_TOKEN: slot `{}` is at epoch {}, expected {}",
                    req.slot_id, current_slot.current_epoch, exp
                ));
            }
        }
        if current_slot.current_epoch >= current_slot.max_epochs {
            return Err(format!(
                "slot {} exhausted maxEpochs ({})",
                req.slot_id, current_slot.max_epochs
            ));
        }

        // Pre-check BOTH target slot AND transitive `RestForOne` closure for `Irreversible` BEFORE killing any process!
        let rfo_closure = Self::collect_rest_for_one_closure(&all_root_slots, &req.slot_id);
        let mut irrev_blocker: Option<&TaskSlotRow> = None;
        if contract.side_effect_class == SideEffectClass::Irreversible {
            irrev_blocker = Some(&current_slot);
        } else {
            for dep_slot in &rfo_closure {
                if let Some(dc) = closure_contracts.get(&dep_slot.slot_id) {
                    if dc.side_effect_class == SideEffectClass::Irreversible {
                        irrev_blocker = Some(dep_slot);
                        break;
                    }
                }
            }
        }
        if let Some(blocked_slot) = irrev_blocker {
            let esc_sid = blocked_slot.slot_id.clone();
            let esc_reason = req.reason.clone();
            let _ = self
                .store
                .with_immediate_tx_blocking(move |tx| {
                    append_escalation_mailbox_tx(tx, &esc_sid, &esc_reason, current_time_ms())
                })
                .await;
            let b_name = self.lookup_slot_bot_name(&blocked_slot.slot_id, &blocked_slot.bot_id);
            self.emit_coordinator_event(
                "EscalationRequired",
                &blocked_slot.root_run_id,
                blocked_slot.active_run_id.as_deref().unwrap_or(""),
                Some(&blocked_slot.slot_id),
                &blocked_slot.bot_id,
                &b_name,
                "Irreversible side-effect slot cannot be auto hot-swapped; awaiting operator confirmation",
                Some(json!({ "slotId": blocked_slot.slot_id, "requestedSlotId": req.slot_id, "reason": req.reason })),
                true,
            )
            .await;
            return Err("IRREVERSIBLE_SIDE_EFFECT: manual confirmation required".to_string());
        }

        let next_run_id = format!("run-{}", Uuid::new_v4());
        let now_ms = current_time_ms();
        let (canonical_cwd, cwd_identity) = resolve_cwd_identity(&base_spec.cwd)
            .map_err(|e| format!("invalid cwd: {e}"))?;

        // 1. Kill old active run BEFORE Saga compensation and DB swap.
        if let Some(ref old_rid) = current_slot.active_run_id {
            self.abort_active_run_async(
                old_rid,
                GuardrailTrip::CoordinatorKill {
                    reason: req.reason.clone(),
                },
            )
            .await;
        }

        // 2. Run Saga compensation hook under `cwd_lock` (isolated process group + PidTreeTracker + worker env).
        if contract.side_effect_class == SideEffectClass::Compensatable {
            if let Some(ref comp) = contract.compensation_cmd {
                let cwd_lk = self.merge_queue.cwd_lock(&cwd_identity);
                let _cwd_guard = cwd_lk.lock().await;
                let comp_cmd = comp.cmd.clone();
                let comp_args = comp.args.clone();
                let cwd_c = canonical_cwd.clone();
                let timeout_ms = comp.timeout_ms;
                let mut saga_env: BTreeMap<String, String> = base_spec.worker.env.clone();
                saga_env.insert("ZEROGROK_CHILD_RUN".into(), "1".into());
                saga_env.insert("ZEROGROK_SLOT_ID".into(), req.slot_id.clone());
                saga_env.insert("ZEROGROK_ROOT_RUN_ID".into(), current_slot.root_run_id.clone());
                saga_env.insert("ZEROGROK_EPOCH".into(), current_slot.current_epoch.to_string());
                if let Some(ref old_rid) = current_slot.active_run_id {
                    saga_env.insert("ZEROGROK_RUN_ID".into(), old_rid.clone());
                }

                let saga_res = tokio::task::spawn_blocking(move || {
                    run_isolated_command_with_timeout(
                        &cwd_c,
                        &comp_cmd,
                        &comp_args,
                        Some(&saga_env),
                        timeout_ms,
                    )
                })
                .await
                .map_err(|e| format!("Saga task join error: {e}"))?;

                let saga_ok = matches!(saga_res, Ok(0));
                if !saga_ok {
                    let err_msg = format!(
                        "Saga compensation hook failed or timed out before hot-swap: {saga_res:?}"
                    );
                    self.force_slot_failed_terminal(
                        &req.slot_id,
                        current_slot.active_run_id.as_deref().unwrap_or(""),
                        &err_msg,
                    )
                    .await;
                    self.emit_coordinator_event(
                        "EscalationRequired",
                        &current_slot.root_run_id,
                        current_slot.active_run_id.as_deref().unwrap_or(""),
                        Some(&req.slot_id),
                        &base_spec.bot_id,
                        &base_spec.bot_name,
                        &err_msg,
                        Some(json!({ "slotId": req.slot_id, "epoch": current_slot.current_epoch })),
                        true,
                    )
                    .await;
                    return Err(err_msg);
                }
            }
        }

        // 3. Atomically commit epoch + 1 with CAS on `current_slot.current_epoch` and supersede older run/mailbox records.
        let eff_bot = req
            .new_bot_id
            .clone()
            .unwrap_or_else(|| base_spec.bot_id.clone());
        let eff_name = req
            .new_bot_name
            .clone()
            .unwrap_or_else(|| base_spec.bot_name.clone());
        let eff_agent = req
            .new_agent
            .clone()
            .unwrap_or_else(|| base_spec.agent.clone());
        let eff_perm = req
            .new_permission_mode
            .clone()
            .unwrap_or_else(|| base_spec.permission_mode.clone());
        let eff_task = req
            .revised_task
            .clone()
            .unwrap_or_else(|| base_spec.contract.goal_spec.clone());

        let sid_tx = req.slot_id.clone();
        let exp_ep = current_slot.current_epoch;
        let nb_tx = req.new_bot_id.clone();
        let rt_tx = req.revised_task.clone();
        let next_rid_tx = next_run_id.clone();
        let rec_tx = NewRunRecord {
            run_id: next_run_id.clone(),
            bot_id: eff_bot.clone(),
            bot_name: eff_name.clone(),
            agent: eff_agent.clone(),
            permission_mode: eff_perm.clone(),
            cwd: canonical_cwd.to_string_lossy().to_string(),
            canonical_cwd: Some(canonical_cwd.to_string_lossy().to_string()),
            cwd_identity: Some(cwd_identity),
            sandbox_dir: None,
            isolation_mode: base_spec.isolation,
            task: eff_task.clone(),
            parent_run_id: base_spec.parent_run_id.clone(),
            sync_peer_call: base_spec.sync_peer_call,
            root_run_id: base_spec.root_run_id.clone(),
            slot_id: Some(req.slot_id.clone()),
            epoch: Some(exp_ep + 1),
            now_ms,
        };
        let cas_out = self
            .store
            .with_immediate_tx_blocking(move |tx| -> Result<_, StoreGuardError> {
                let out = hot_swap_slot_cas_tx(
                    tx,
                    &sid_tx,
                    Some(exp_ep),
                    nb_tx.as_deref(),
                    rt_tx.as_deref(),
                    &next_rid_tx,
                    now_ms,
                )?;
                insert_run_tx(tx, &rec_tx)?;
                Ok(out)
            })
            .await
            .map_err(|e| e.to_string())?;
        let new_fencing = cas_out.fencing;
        let old_run_id = cas_out.old_run_id;
        let relinked_child_run_ids = cas_out.relinked_child_run_ids;

        let taken_checkpoint = {
            let mut map = self
                .preserved_sandboxes
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.remove(&req.slot_id)
        };
        let mut inherited_prior_sandbox = false;
        let mut inherited_changed_files = Vec::new();
        let seed_checkpoint = match taken_checkpoint {
            Some(cp) => {
                let should_inherit =
                    req.inherit_prior_sandbox != Some(false) && base_spec.isolation == IsolationMode::Cow;
                if should_inherit {
                    inherited_prior_sandbox = true;
                    inherited_changed_files = cp.changed_files.clone();
                    Some(cp)
                } else {
                    let trash_root = self.trash_root();
                    cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
                    cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
                    None
                }
            }
            None => None,
        };

        // Reset waiter AFTER DB commit so late epoch N completions can never overwrite None!
        {
            let waiters = self.slot_waiters.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = waiters.get(&req.slot_id) {
                let _ = tx.send(None);
            }
        }

        // Update runtime spec & re-link direct child slot_specs BEFORE cascading to downstream RestForOne dependents.
        base_spec.bot_id = eff_bot;
        base_spec.bot_name = eff_name;
        base_spec.agent = eff_agent;
        base_spec.permission_mode = eff_perm;
        base_spec.contract.goal_spec = eff_task;
        if let Some(sb) = req.seatbelt_profile {
            base_spec.seatbelt_profile = sb;
        }
        base_spec.worker = req.worker;
        let mut updated_specs_to_persist: Vec<(String, String)> = Vec::new();
        {
            let mut specs = self.slot_specs.lock().unwrap_or_else(|e| e.into_inner());
            specs.insert(req.slot_id.clone(), base_spec.clone());
            if let Ok(j) = serde_json::to_string(&redact_slot_spec_for_storage(&base_spec)) {
                updated_specs_to_persist.push((slot_spec_kv_key(&req.slot_id), j));
            }
            if let Some(ref old_rid) = old_run_id {
                for (child_sid, spec) in specs.iter_mut() {
                    if spec.parent_run_id.as_deref() == Some(old_rid.as_str()) {
                        spec.parent_run_id = Some(next_run_id.clone());
                        if let Ok(j) = serde_json::to_string(&redact_slot_spec_for_storage(spec)) {
                            updated_specs_to_persist.push((slot_spec_kv_key(child_sid), j));
                        }
                    }
                }
            }
        }
        if !updated_specs_to_persist.is_empty() {
            let _ = self
                .store
                .with_immediate_tx_blocking(move |tx| -> DbResult<()> {
                    let ts = current_time_ms();
                    for (k, v) in updated_specs_to_persist {
                        upsert_kv_state_tx(tx, &k, &v, ts)?;
                    }
                    Ok(())
                })
                .await;
        }
        {
            let mut waiters = self.slot_waiters.lock().unwrap_or_else(|e| e.into_inner());
            waiters.entry(req.slot_id.clone()).or_insert_with(|| watch::channel(None).0);
        }
        drop(slot_guard);

        // 4. RestForOne cascade: reset direct dependents (each recursive hot_swap handles its own downstream;
        //    actually to avoid diamond double-swaps, we reset the deduplicated topological closure non-recursively!).
        self.reset_rest_for_one_closure(&rfo_closure, &req.slot_id)
            .await;

        self.emit_coordinator_event(
            "SlotHotSwapped",
            &current_slot.root_run_id,
            &next_run_id,
            Some(&req.slot_id),
            &base_spec.bot_id,
            &base_spec.bot_name,
            &format!(
                "Bypassed parent and hot-swapped slot `{}` -> epoch {} ({})",
                req.slot_id, new_fencing.epoch, req.reason
            ),
            Some(json!({
                "oldRunId": old_run_id,
                "newRunId": next_run_id,
                "epoch": new_fencing.epoch,
                "inheritedPriorSandbox": inherited_prior_sandbox,
                "inheritedChangedFiles": inherited_changed_files,
                "relinkedChildRunIds": relinked_child_run_ids,
            })),
            false,
        )
        .await;

        self.spawn_attempt(
            req.slot_id,
            next_run_id.clone(),
            new_fencing,
            base_spec,
            seed_checkpoint,
        );
        Ok(HotSwapOutcome {
            new_run_id: next_run_id,
            fencing: new_fencing,
            old_run_id,
            inherited_prior_sandbox,
            inherited_changed_files,
            relinked_child_run_ids,
        })
    }

    /// Resets each dependent slot in `rfo_closure` AT MOST ONCE (preventing diamond double-epoch consumption)
    /// and converging any exhausted/unrecoverable dependent to `FailedTerminal` instead of leaving stale `Completed`.
    async fn reset_rest_for_one_closure(&self, rfo_closure: &[TaskSlotRow], upstream_slot_id: &str) {
        for sib in rfo_closure {
            let sib_spec_opt = {
                let specs = self.slot_specs.lock().unwrap_or_else(|e| e.into_inner());
                specs.get(&sib.slot_id).cloned()
            };
            let Some(sib_spec) = sib_spec_opt else {
                self.force_slot_failed_terminal(
                    &sib.slot_id,
                    sib.active_run_id.as_deref().unwrap_or(""),
                    &format!("RestForOne reset failed: missing runtime spec after `{upstream_slot_id}` swap"),
                )
                .await;
                continue;
            };

            let swap_res = self
                .hot_swap_single_dependent_no_cascade(&sib.slot_id, sib_spec.worker, upstream_slot_id)
                .await;
            if let Err(err) = swap_res {
                self.force_slot_failed_terminal(
                    &sib.slot_id,
                    sib.active_run_id.as_deref().unwrap_or(""),
                    &format!("RestForOne reset failed after `{upstream_slot_id}` swap: {err}"),
                )
                .await;
            }
        }
    }

    async fn hot_swap_single_dependent_no_cascade(
        &self,
        slot_id: &str,
        worker: WorkerExecSpec,
        upstream_slot_id: &str,
    ) -> Result<(), String> {
        let slot_lock = self.slot_lifecycle_lock(slot_id);
        let _guard = slot_lock.lock().await;

        let sid_q = slot_id.to_string();
        let (slot_opt, ctr_opt) = self
            .store
            .with_conn_blocking(move |c| -> DbResult<(Option<TaskSlotRow>, Option<TaskContract>)> {
                let Some(s) = get_slot(c, &sid_q)? else {
                    return Ok((None, None));
                };
                let ctr = get_contract(c, &sid_q, s.contract_version)?;
                Ok((Some(s), ctr))
            })
            .await
            .map_err(|e| e.to_string())?;
        let cur = slot_opt.ok_or_else(|| format!("slot `{slot_id}` not found"))?;
        let ctr = ctr_opt.ok_or_else(|| format!("contract missing for `{slot_id}`"))?;
        if cur.state == SlotStatus::FailedTerminal {
            return Err(format!("slot `{slot_id}` is already failed_terminal"));
        }
        if ctr.side_effect_class == SideEffectClass::Irreversible {
            return Err("IRREVERSIBLE_SIDE_EFFECT".into());
        }
        if cur.current_epoch >= cur.max_epochs {
            return Err(format!("slot `{slot_id}` exhausted maxEpochs ({})", cur.max_epochs));
        }

        let mut base_spec = {
            let specs = self.slot_specs.lock().unwrap_or_else(|e| e.into_inner());
            specs
                .get(slot_id)
                .cloned()
                .ok_or_else(|| format!("missing runtime spec for `{slot_id}`"))?
        };
        if let Some(ref old_rid) = cur.active_run_id {
            self.abort_active_run_async(
                old_rid,
                GuardrailTrip::CoordinatorKill {
                    reason: format!("RestForOne reset from `{upstream_slot_id}`"),
                },
            )
            .await;
        }
        let (canonical_cwd, cwd_identity) =
            resolve_cwd_identity(&base_spec.cwd).map_err(|e| format!("invalid cwd: {e}"))?;
        if ctr.side_effect_class == SideEffectClass::Compensatable {
            if let Some(ref comp) = ctr.compensation_cmd {
                let cwd_lk = self.merge_queue.cwd_lock(&cwd_identity);
                let _cwd_guard = cwd_lk.lock().await;
                let comp_cmd = comp.cmd.clone();
                let comp_args = comp.args.clone();
                let cwd_c = canonical_cwd.clone();
                let timeout_ms = comp.timeout_ms;
                let mut saga_env = base_spec.worker.env.clone();
                saga_env.insert("ZEROGROK_CHILD_RUN".into(), "1".into());
                saga_env.insert("ZEROGROK_SLOT_ID".into(), slot_id.to_string());
                saga_env.insert("ZEROGROK_ROOT_RUN_ID".into(), cur.root_run_id.clone());
                saga_env.insert("ZEROGROK_EPOCH".into(), cur.current_epoch.to_string());
                if let Some(ref old_rid) = cur.active_run_id {
                    saga_env.insert("ZEROGROK_RUN_ID".into(), old_rid.clone());
                }
                let ok = tokio::task::spawn_blocking(move || {
                    run_isolated_command_with_timeout(
                        &cwd_c,
                        &comp_cmd,
                        &comp_args,
                        Some(&saga_env),
                        timeout_ms,
                    )
                })
                .await
                .map(|r| matches!(r, Ok(0)))
                .unwrap_or(false);
                if !ok {
                    return Err("dependent Saga compensation failed".into());
                }
            }
        }

        let next_run_id = format!("run-{}", Uuid::new_v4());
        let now_ms = current_time_ms();
        let sid_tx = slot_id.to_string();
        let exp_ep = cur.current_epoch;
        let rec = NewRunRecord {
            run_id: next_run_id.clone(),
            bot_id: base_spec.bot_id.clone(),
            bot_name: base_spec.bot_name.clone(),
            agent: base_spec.agent.clone(),
            permission_mode: base_spec.permission_mode.clone(),
            cwd: canonical_cwd.to_string_lossy().to_string(),
            canonical_cwd: Some(canonical_cwd.to_string_lossy().to_string()),
            cwd_identity: Some(cwd_identity),
            sandbox_dir: None,
            isolation_mode: base_spec.isolation,
            task: base_spec.contract.goal_spec.clone(),
            parent_run_id: base_spec.parent_run_id.clone(),
            sync_peer_call: base_spec.sync_peer_call,
            root_run_id: base_spec.root_run_id.clone(),
            slot_id: Some(slot_id.to_string()),
            epoch: Some(exp_ep + 1),
            now_ms,
        };
        let next_rid_tx = next_run_id.clone();
        let cas_out = self
            .store
            .with_immediate_tx_blocking(move |tx| -> Result<_, StoreGuardError> {
                let out = hot_swap_slot_cas_tx(tx, &sid_tx, Some(exp_ep), None, None, &next_rid_tx, now_ms)?;
                insert_run_tx(tx, &rec)?;
                Ok(out)
            })
            .await
            .map_err(|e| e.to_string())?;
        let new_fencing = cas_out.fencing;
        let old_dep_run_id = cas_out.old_run_id;
        self.cleanup_preserved_sandbox(slot_id);

        {
            let waiters = self.slot_waiters.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = waiters.get(slot_id) {
                let _ = tx.send(None);
            }
        }
        base_spec.worker = worker;
        let mut updated_specs_to_persist: Vec<(String, String)> = Vec::new();
        {
            let mut specs = self.slot_specs.lock().unwrap_or_else(|e| e.into_inner());
            specs.insert(slot_id.to_string(), base_spec.clone());
            if let Ok(j) = serde_json::to_string(&redact_slot_spec_for_storage(&base_spec)) {
                updated_specs_to_persist.push((slot_spec_kv_key(slot_id), j));
            }
            if let Some(ref old_rid) = old_dep_run_id {
                for (child_sid, spec) in specs.iter_mut() {
                    if spec.parent_run_id.as_deref() == Some(old_rid.as_str()) {
                        spec.parent_run_id = Some(next_run_id.clone());
                        if let Ok(j) = serde_json::to_string(&redact_slot_spec_for_storage(spec)) {
                            updated_specs_to_persist.push((slot_spec_kv_key(child_sid), j));
                        }
                    }
                }
            }
        }
        if !updated_specs_to_persist.is_empty() {
            let _ = self
                .store
                .with_immediate_tx_blocking(move |tx| -> DbResult<()> {
                    let ts = current_time_ms();
                    for (k, v) in updated_specs_to_persist {
                        upsert_kv_state_tx(tx, &k, &v, ts)?;
                    }
                    Ok(())
                })
                .await;
        }
        drop(_guard);

        self.spawn_attempt(slot_id.to_string(), next_run_id, new_fencing, base_spec, None);
        Ok(())
    }

    /// Forces a slot (even if previously `Completed` before an upstream `RestForOne` invalidation or Saga failure)
    /// into `FailedTerminal`, clearing stale handoffs and waking waiters/parents.
    async fn force_slot_failed_terminal(&self, slot_id: &str, run_id: &str, reason: &str) {
        if !run_id.is_empty() {
            self.abort_active_run_async(
                run_id,
                GuardrailTrip::CoordinatorKill {
                    reason: reason.to_string(),
                },
            )
            .await;
        }
        let sid_tx = slot_id.to_string();
        let rid_tx = run_id.to_string();
        let reason_tx = reason.to_string();
        let now_ms = current_time_ms();
        let out = self
            .store
            .with_immediate_tx_blocking(
                move |tx| -> Result<Option<(TaskSlotRow, Option<MailboxMessage>, RetentionOutcome)>, StoreGuardError> {
                    let Some((slot, mbx)) =
                        force_slot_failed_terminal_tx(tx, &sid_tx, &rid_tx, &reason_tx, now_ms)?
                    else {
                        return Ok(None);
                    };
                    let ret = enforce_tree_retention_with_slots_tx(
                        tx,
                        DEFAULT_MAX_RUNS_RETAINED,
                        Some(&slot.root_run_id),
                    )?;
                    Ok(Some((slot, mbx, ret)))
                },
            )
            .await;

        if let Ok(Some((slot, mbx_opt, ret))) = out {
            self.cleanup_preserved_sandbox(slot_id);
            self.notify_waiter(
                slot_id,
                SlotResolution {
                    slot_id: slot_id.to_string(),
                    state: SlotStatus::FailedTerminal,
                    epoch: slot.current_epoch,
                    run_id: run_id.to_string(),
                    handoff: None,
                    merge_outcome: None,
                },
            );
            let b_name = self.lookup_slot_bot_name(slot_id, &slot.bot_id);
            self.emit_coordinator_event(
                "SlotAttemptFailed",
                &slot.root_run_id,
                run_id,
                Some(slot_id),
                &slot.bot_id,
                &b_name,
                reason,
                Some(json!({ "epoch": slot.current_epoch, "maxEpochs": slot.max_epochs, "forcedTerminal": true })),
                true,
            )
            .await;
            self.apply_retention_cleanup(&ret);
            if let Some(mbx) = mbx_opt {
                self.maybe_resume_waiting_parent(&mbx.target_run_id).await;
            }
        }
    }

    pub async fn cancel_run(&self, run_id: &str, cascade: bool, reason: &str) -> Vec<String> {
        let mut cancelled = Vec::new();
        let rid_q = run_id.to_string();
        let targets: Vec<BotRunRow> = self
            .store
            .with_conn_blocking(move |c| {
                let Some(run) = get_run(c, &rid_q)? else {
                    return Ok(Vec::new());
                };
                if cascade {
                    list_runs_by_root(c, &run.root_run_id)
                } else {
                    Ok(vec![run])
                }
            })
            .await
            .unwrap_or_default();

        let mut parent_wakeups = Vec::new();
        for r in targets {
            let run_live = r.status == "running" || r.status == "waiting_on_slots";
            if !run_live && r.slot_id.is_none() {
                continue;
            }
            if let Some(ref sid) = r.slot_id {
                let slot_lk = self.slot_lifecycle_lock(sid);
                let _guard = slot_lk.lock().await;
                // Commit DB cancellation & terminal slot state FIRST (even if `r.status` already failed an earlier epoch < max_epochs!).
                let rid_tx = r.run_id.clone();
                let rsn_tx = reason.to_string();
                let root_tx = r.root_run_id.clone();
                let tx_res = self
                    .store
                    .with_immediate_tx_blocking(move |tx| -> Result<_, StoreGuardError> {
                        let (did_cancel, slot_term) =
                            cancel_run_and_slot_tx(tx, &rid_tx, &rsn_tx, current_time_ms())?;
                        let ret = enforce_tree_retention_with_slots_tx(
                            tx,
                            DEFAULT_MAX_RUNS_RETAINED,
                            Some(&root_tx),
                        )?;
                        Ok((did_cancel, slot_term, ret))
                    })
                    .await;
                if run_live {
                    self.abort_active_run_async(
                        &r.run_id,
                        GuardrailTrip::CoordinatorKill {
                            reason: reason.to_string(),
                        },
                    )
                    .await;
                }
                if let Ok((did_cancel, slot_term, ret)) = tx_res {
                    if did_cancel || slot_term.is_some() {
                        cancelled.push(r.run_id.clone());
                    }
                    if let Some((sid_done, ep_done, mbx_opt)) = slot_term {
                        self.cleanup_preserved_sandbox(&sid_done);
                        self.notify_waiter(
                            &sid_done,
                            SlotResolution {
                                slot_id: sid_done.clone(),
                                state: SlotStatus::FailedTerminal,
                                epoch: ep_done,
                                run_id: r.run_id.clone(),
                                handoff: None,
                                merge_outcome: None,
                            },
                        );
                        if !cascade {
                            if let Some(mbx) = mbx_opt {
                                parent_wakeups.push(mbx.target_run_id);
                            }
                        }
                    }
                    self.apply_retention_cleanup(&ret);
                }
            } else {
                let rid_tx = r.run_id.clone();
                let rsn_tx = reason.to_string();
                let tx_res = self
                    .store
                    .with_immediate_tx_blocking(move |tx| -> Result<_, StoreGuardError> {
                        let (did_cancel, slot_term) =
                            cancel_run_and_slot_tx(tx, &rid_tx, &rsn_tx, current_time_ms())?;
                        let ret = enforce_tree_retention_with_slots_tx(
                            tx,
                            DEFAULT_MAX_RUNS_RETAINED,
                            None,
                        )?;
                        Ok((did_cancel, slot_term, ret))
                    })
                    .await;
                self.abort_active_run_async(
                    &r.run_id,
                    GuardrailTrip::CoordinatorKill {
                        reason: reason.to_string(),
                    },
                )
                .await;
                if let Ok((true, _, ret)) = tx_res {
                    cancelled.push(r.run_id);
                    self.apply_retention_cleanup(&ret);
                }
            }
        }
        for p_rid in parent_wakeups {
            self.maybe_resume_waiting_parent(&p_rid).await;
        }
        cancelled
    }

    pub async fn cancel_all_active(&self) {
        let active_ids: Vec<String> = {
            let map = self.active_runs.lock().unwrap_or_else(|e| e.into_inner());
            map.keys().cloned().collect()
        };
        for rid in active_ids {
            self.abort_active_run_async(
                &rid,
                GuardrailTrip::CoordinatorKill {
                    reason: "daemon_shutdown".into(),
                },
            )
            .await;
        }
        // Converge all DB `running` / `waiting_on_slots` runs and active `task_slots` BEFORE draining merge queue
        // so any in-flight merge job sees `fencing_valid() == false` and aborts cleanly, then wait for drain!
        let _ = self
            .store
            .with_immediate_tx_blocking(|tx| -> DbResult<()> {
                let _ = recover_inflight_records_tx(
                    tx,
                    RunStatus::Cancelled,
                    "daemon_shutdown",
                    current_time_ms(),
                )?;
                Ok(())
            })
            .await;
        self.merge_queue.drain_all().await;
        self.cleanup_all_preserved_sandboxes();
    }

    /// Cursor-based zero-polling coordinator wakeup (`< 50ms` event push).
    pub async fn wait_for_events(
        &self,
        after_event_id: i64,
        root_run_id: Option<&str>,
        wait_ms: u64,
    ) -> Vec<CoordinatorEvent> {
        // Subscribe BEFORE querying SQLite so events emitted during query are never missed.
        let mut rx = self.subscribe_events();
        let root_owned = root_run_id.map(str::to_string);
        let r1 = root_owned.clone();
        let existing = self
            .store
            .with_conn_blocking(move |c| query_coordinator_events(c, after_event_id, r1.as_deref(), 64))
            .await
            .unwrap_or_default();
        if !existing.is_empty() || wait_ms == 0 {
            return existing;
        }
        let deadline = tokio::time::sleep(std::time::Duration::from_millis(wait_ms));
        tokio::pin!(deadline);

        loop {
            tokio::select! {
                _ = &mut deadline => {
                    let r_end = root_owned.clone();
                    return self
                        .store
                        .with_conn_blocking(move |c| query_coordinator_events(c, after_event_id, r_end.as_deref(), 64))
                        .await
                        .unwrap_or_default();
                }
                ev = rx.recv() => {
                    match ev {
                        Ok(item) => {
                            if item.event_id > after_event_id
                                && root_owned.as_deref().is_none_or(|r| r == item.root_run_id)
                            {
                                // 15ms micro-coalesce for concurrent deliveries
                                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                                let r_hit = root_owned.clone();
                                return self
                                    .store
                                    .with_conn_blocking(move |c| query_coordinator_events(c, after_event_id, r_hit.as_deref(), 64))
                                    .await
                                    .unwrap_or_else(|_| vec![item]);
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            let r_lag = root_owned.clone();
                            let found = self
                                .store
                                .with_conn_blocking(move |c| query_coordinator_events(c, after_event_id, r_lag.as_deref(), 64))
                                .await
                                .unwrap_or_default();
                            if !found.is_empty() {
                                return found;
                            }
                            // Cross-tree burst lagged broadcast for an unrelated root_run_id; keep waiting until deadline!
                        }
                        Err(broadcast::error::RecvError::Closed) => return Vec::new(),
                    }
                }
            }
        }
    }

    pub fn inspect_dag(&self, root_run_id: &str) -> Result<Value, String> {
        self.store
            .with_conn(|c| {
                let runs = list_runs_by_root(c, root_run_id)?;
                let slots = list_slots_by_root(c, root_run_id)?;
                let mut total_tokens = 0u64;
                let mut total_tools = 0u64;
                let mut total_steps = 0u64;
                for r in &runs {
                    if let Some(ref t) = r.telemetry {
                        if let Some(ref u) = t.usage {
                            total_tokens += u.total_tokens;
                        }
                        total_tools += t.total_tool_calls;
                        total_steps += t.steps;
                    }
                }
                Ok(json!({
                    "rootRunId": root_run_id,
                    "telemetrySummary": {
                        "totalTokens": total_tokens,
                        "totalToolCalls": total_tools,
                        "totalSteps": total_steps,
                    },
                    "slots": slots,
                    "runs": runs,
                }))
            })
            .map_err(|e| e.to_string())
    }

    async fn abort_active_run_async(&self, run_id: &str, trip: GuardrailTrip) {
        let rt_opt = {
            let map = self.active_runs.lock().unwrap_or_else(|e| e.into_inner());
            map.get(run_id)
                .map(|rt| (rt.trip_tx.clone(), rt.pid_tracker.clone()))
        };
        if let Some((trip_tx, tracker_opt)) = rt_opt {
            let _ = trip_tx.send(Some(trip));
            if let Some(tracker) = tracker_opt {
                let _ = tokio::task::spawn_blocking(move || tracker.kill_process_tree(300)).await;
            }
        }
    }

    fn spawn_attempt(
        &self,
        slot_id: String,
        run_id: String,
        fencing: FencingToken,
        req: CreateSlotRequest,
        seed_checkpoint: Option<PreservedSandboxCheckpoint>,
    ) {
        let (trip_tx, trip_rx) = watch::channel(None::<GuardrailTrip>);
        // Register in `active_runs` SYNCHRONOUSLY before `tokio::spawn` so fast child completions or
        // immediate cancels never observe a pre-poll registration gap (`R2-SPEC-01`).
        {
            self.active_runs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(
                    run_id.clone(),
                    ActiveRunRuntime {
                        pid_tracker: None,
                        trip_tx: trip_tx.clone(),
                        spec: req.clone(),
                    },
                );
        }
        let orch = self.clone();
        tokio::spawn(async move {
            orch.run_attempt_loop(
                slot_id,
                run_id,
                fencing,
                req,
                seed_checkpoint,
                trip_tx,
                trip_rx,
            )
            .await;
        });
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_attempt_loop(
        &self,
        slot_id: String,
        run_id: String,
        fencing: FencingToken,
        req: CreateSlotRequest,
        seed_checkpoint: Option<PreservedSandboxCheckpoint>,
        trip_tx: watch::Sender<Option<GuardrailTrip>>,
        mut trip_rx: watch::Receiver<Option<GuardrailTrip>>,
    ) {

        // Wait for upstream `depends_on_slots` before starting this worker (interruptible by abort/hot-swap/cancel).
        for dep in &req.depends_on_slots {
            tokio::select! {
                _ = trip_rx.changed() => {
                    let tripped_opt = { trip_rx.borrow().clone() };
                    if let Some(trip) = tripped_opt {
                        if let Some(cp) = seed_checkpoint {
                            let trash_root = self.trash_root();
                            cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
                            cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
                        }
                        self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
                        self.fail_attempt(
                            &slot_id,
                            &run_id,
                            fencing,
                            &req,
                            format!("interrupted while waiting on `{dep}`: {trip:?}"),
                            None,
                            Vec::new(),
                        )
                        .await;
                        return;
                    }
                }
                wait_res = self.wait_for_slot(dep) => {
                    let dep_failed_reason = match wait_res {
                        Ok(res) if res.state != SlotStatus::Completed => {
                            Some(format!("upstream dependency `{dep}` did not complete (state={:?})", res.state))
                        }
                        Ok(_) => None,
                        Err(e) => Some(format!("upstream dependency `{dep}` wait error: {e}")),
                    };
                    if let Some(err_reason) = dep_failed_reason {
                        if let Some(cp) = seed_checkpoint {
                            let trash_root = self.trash_root();
                            cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
                            cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
                        }
                        self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
                        self.force_slot_failed_terminal(&slot_id, &run_id, &err_reason).await;
                        return;
                    }
                }
            }
        }

        if !self.is_fencing_and_run_spawnable_async(&slot_id, &run_id, fencing).await {
            if let Some(cp) = seed_checkpoint {
                let trash_root = self.trash_root();
                cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
                cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
            }
            self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
            return;
        }

        // Fail-closed BEFORE spawning worker if `IsolationMode::Readonly` is paired with a writable contract
        // or non-empty globs/forbidden_patterns (never launch a writable process on an un-baselined live dir!).
        if req.isolation == IsolationMode::Readonly
            && (req.contract.side_effect_class != SideEffectClass::ReadOnly
                || !req.contract.write_scope_globs.is_empty()
                || !req.contract.forbidden_patterns.is_empty())
        {
            if let Some(cp) = seed_checkpoint {
                let trash_root = self.trash_root();
                cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
                cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
            }
            self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
            let detail = "OBJECTIVE_GATE_FAILED: IsolationMode::Readonly forbids writable SideEffectClass or scope globs".to_string();
            self.emit_coordinator_event(
                "ContractGateFailed",
                &req.root_run_id,
                &run_id,
                Some(&slot_id),
                &req.bot_id,
                &req.bot_name,
                &detail,
                None,
                true,
            )
            .await;
            self.fail_attempt(&slot_id, &run_id, fencing, &req, detail, None, Vec::new())
                .await;
            return;
        }

        // Fail-closed BEFORE spawning worker if `skip_merge: true` is paired with non-CoW isolation.
        if req.skip_merge && req.isolation != IsolationMode::Cow {
            if let Some(cp) = seed_checkpoint {
                let trash_root = self.trash_root();
                cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
                cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
            }
            self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
            let detail = "OBJECTIVE_GATE_FAILED: skip_merge=true requires IsolationMode::Cow".to_string();
            self.emit_coordinator_event(
                "ContractGateFailed",
                &req.root_run_id,
                &run_id,
                Some(&slot_id),
                &req.bot_id,
                &req.bot_name,
                &detail,
                None,
                true,
            )
            .await;
            self.fail_attempt(&slot_id, &run_id, fencing, &req, detail, None, Vec::new())
                .await;
            return;
        }

        let use_shared_slot_dir =
            req.worker.resume_cmd.is_some() || run_id.starts_with("run-resume-");
        let slot_dir_lock = if use_shared_slot_dir {
            // Use dedicated `slot_sandbox_lock` (NOT `slot_lifecycle_lock`) so preemptive `slot.cancel` / `slot.hot_swap`
            // never block waiting for a running Model B child process to exit!
            Some(self.slot_sandbox_lock(&slot_id))
        } else {
            None
        };
        let shared_dir_guard = match slot_dir_lock {
            Some(ref lk) => Some(lk.lock().await),
            None => None,
        };

        if !self.is_fencing_and_run_spawnable_async(&slot_id, &run_id, fencing).await {
            if let Some(cp) = seed_checkpoint {
                let trash_root = self.trash_root();
                cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
                cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
            }
            self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
            return;
        }

        // Serialize writable `IsolationMode::Shared` slots per `cwd_identity` with `SerialMergeQueue` (`STD-07`).
        let shared_cwd_lock = if req.isolation == IsolationMode::Shared
            && req.contract.side_effect_class != SideEffectClass::ReadOnly
        {
            resolve_cwd_identity(&req.cwd)
                .ok()
                .map(|(_, cid)| self.merge_queue.cwd_lock(&cid))
        } else {
            None
        };
        let shared_cwd_guard = match shared_cwd_lock {
            Some(ref lk) => Some(lk.lock().await),
            None => None,
        };

        let (sandbox_opt, base_copy_dir, shared_base_manifest, shared_skipped_targets, exec_cwd) =
            if req.isolation == IsolationMode::Cow {
                let safe_slot_dir = format!("slot-{:016x}", zerogrok_proto::fnv1a_64(&slot_id));
                let dir_name = if use_shared_slot_dir {
                    safe_slot_dir.clone()
                } else {
                    run_id.clone()
                };
                let cwd_c = req.cwd.clone();
                let sb_root_c = self.sandbox_root.clone();
                let rid_c = run_id.clone();
                let cow_res = tokio::task::spawn_blocking(move || -> std::io::Result<_> {
                    let base_snap = sb_root_c.join("bases").join(&rid_c);
                    if let Some(p) = base_snap.parent() {
                        std::fs::create_dir_all(p)?;
                    }
                    if base_snap.exists() {
                        let _ = std::fs::remove_dir_all(&base_snap);
                    }
                    if let Some(cp) = seed_checkpoint {
                        let sb_res = create_cow_sandbox_from_seed(
                            &cwd_c,
                            &sb_root_c,
                            &rid_c,
                            &dir_name,
                            &cp.sandbox_dir,
                            cp.base_manifest,
                            cp.skipped_cachedir_targets,
                        );
                        let base_res = sb_res
                            .as_ref()
                            .ok()
                            .map(|_| clone_directory(&cp.base_copy_dir, &base_snap));
                        let reused_in_place = sb_res
                            .as_ref()
                            .is_ok_and(|sb| sb.sandbox_dir == cp.sandbox_dir);
                        let trash_root = sb_root_c.join(".trash");
                        if !reused_in_place {
                            cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
                        }
                        cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
                        let sb = sb_res?;
                        if let Some(res) = base_res {
                            res?;
                        }
                        Ok((sb, base_snap))
                    } else {
                        let sb = create_cow_sandbox_with_dir_name(&cwd_c, &sb_root_c, &rid_c, &dir_name)?;
                        // Clone `base_snap` from `sb.sandbox_dir` (NOT live `real_cwd`) so T1->T2 is 100% atomic!
                        clone_directory(&sb.sandbox_dir, &base_snap)?;
                        Ok((sb, base_snap))
                    }
                })
                .await;

                match cow_res {
                    Ok(Ok((sb, base_snap))) => {
                        let dir = sb.sandbox_dir.clone();
                        let rid_sb = run_id.clone();
                        let dir_str = dir.to_string_lossy().to_string();
                        let _ = self
                            .store
                            .with_conn_blocking(move |c| {
                                set_run_sandbox_dir(c, &rid_sb, &dir_str, current_time_ms())
                            })
                            .await;
                        (Some(sb), Some(base_snap), None, None, dir)
                    }
                    Ok(Err(e)) => {
                        self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
                        self.fail_attempt(
                            &slot_id,
                            &run_id,
                            fencing,
                            &req,
                            format!("failed to create CoW sandbox: {e}"),
                            None,
                            Vec::new(),
                        )
                        .await;
                        return;
                    }
                    Err(e) => {
                        self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
                        self.fail_attempt(
                            &slot_id,
                            &run_id,
                            fencing,
                            &req,
                            format!("CoW sandbox task panicked: {e}"),
                            None,
                            Vec::new(),
                        )
                        .await;
                        return;
                    }
                }
            } else if req.isolation == IsolationMode::Shared
                && req.contract.side_effect_class != SideEffectClass::ReadOnly
            {
                if let Some(cp) = seed_checkpoint {
                    let trash_root = self.trash_root();
                    cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
                    cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
                }
                let cwd_snap = req.cwd.clone();
                match tokio::task::spawn_blocking(move || capture_manifest_t0(&cwd_snap)).await {
                    Ok(Ok((base, skipped))) => (None, None, Some(base), Some(skipped), req.cwd.clone()),
                    Ok(Err(e)) => {
                        self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
                        self.fail_attempt(
                            &slot_id,
                            &run_id,
                            fencing,
                            &req,
                            format!("failed to capture shared baseline manifest: {e}"),
                            None,
                            Vec::new(),
                        )
                        .await;
                        return;
                    }
                    Err(e) => {
                        self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
                        self.fail_attempt(
                            &slot_id,
                            &run_id,
                            fencing,
                            &req,
                            format!("baseline manifest task failed: {e}"),
                            None,
                            Vec::new(),
                        )
                        .await;
                        return;
                    }
                }
            } else {
                if let Some(cp) = seed_checkpoint {
                    let trash_root = self.trash_root();
                    cleanup_sandbox_async(&cp.sandbox_dir, &trash_root);
                    cleanup_sandbox_async(&cp.base_copy_dir, &trash_root);
                }
                (None, None, None, None, req.cwd.clone())
            };

        let sandbox_write_sig = if sandbox_opt.is_some() {
            Some(Arc::new(AtomicU64::new(0)))
        } else {
            None
        };
        let sentinel_handle = if let Some(ref sb) = sandbox_opt {
            Some(spawn_scope_sentinel(
                sb.sandbox_dir.clone(),
                sb.base_manifest.clone(),
                req.contract.clone(),
                trip_tx.clone(),
                sandbox_write_sig.clone(),
                sb.skipped_cachedir_targets.clone(),
            ))
        } else {
            None
        };

        // Transition slot state from `hot_swapping`/`pending` -> `running` on active spawn.
        let sid_run = slot_id.clone();
        let rid_run = run_id.clone();
        if self
            .store
            .with_immediate_tx_blocking(move |tx| {
                mark_slot_running_tx(tx, &sid_run, fencing, &rid_run, current_time_ms())
            })
            .await
            .is_err()
        {
            if let Some(h) = sentinel_handle {
                h.abort();
            }
            let trash_root = self.trash_root();
            if let Some(ref sb) = sandbox_opt {
                cleanup_sandbox_async(&sb.sandbox_dir, &trash_root);
            }
            if let Some(ref bs) = base_copy_dir {
                cleanup_sandbox_async(bs, &trash_root);
            }
            self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
            return;
        }

        // Resolve native Codex binary directly (preferring `worker.env["PATH"]` when provided).
        let custom_path = req.worker.env.get("PATH").map(OsStr::new);
        let resolved_cmd = if req.agent == "codex" || req.worker.cmd == "codex" {
            crate::native_bin::find_and_resolve_codex_with_path(&req.worker.cmd, custom_path)
        } else {
            PathBuf::from(&req.worker.cmd)
        };
        let self_bin = std::env::current_exe().ok();
        let isolated_handoff_rel = format!(".zerogrok-handoff-{run_id}.json");

        let worker_tmp_dirs: Vec<PathBuf> = req
            .worker
            .env
            .get("TMPDIR")
            .filter(|v| !v.is_empty())
            .map(|v| vec![PathBuf::from(v)])
            .unwrap_or_default();
        // Codex uses internal `sandbox_apply` in non-`full` modes, which fails with exit 71 if nested in outer Seatbelt.
        let use_outer_seatbelt = req.seatbelt_profile != SeatbeltProfile::Off
            && seatbelt_available()
            && !(req.agent == "codex" && req.permission_mode != "full");
        let sbpl_opt = if use_outer_seatbelt {
            build_seatbelt_sbpl(req.seatbelt_profile, &exec_cwd, &worker_tmp_dirs)
        } else {
            None
        };
        let mut cmd = if let Some(ref sbpl) = sbpl_opt {
            let mut c = Command::new("/usr/bin/sandbox-exec");
            c.arg("-p").arg(sbpl).arg("--").arg(&resolved_cmd).args(&req.worker.args);
            c
        } else {
            let mut c = Command::new(&resolved_cmd);
            c.args(&req.worker.args);
            c
        };
        cmd.current_dir(&exec_cwd);
        for key in &req.worker.unset_env {
            cmd.env_remove(key);
        }
        cmd.envs(&req.worker.env)
            .env("ZEROGROK_CHILD_RUN", "1")
            .env("ZEROGROK_RUN_ID", &run_id)
            .env("ZEROGROK_ROOT_RUN_ID", &req.root_run_id)
            .env("ZEROGROK_SLOT_ID", &slot_id)
            .env("ZEROGROK_EPOCH", fencing.epoch.to_string())
            .env("ZEROGROK_HANDOFF_PATH", exec_cwd.join(&isolated_handoff_rel));
        if let Some(ref exe) = self_bin {
            cmd.env("ZEROGROK_BIN", exe);
        }
        if let Some(ref sock) = self.socket_path {
            cmd.env("ZEROGROK_SOCKET", sock);
        }
        cmd.stdin(if req.worker.stdin_prompt.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        unsafe {
            cmd.pre_exec(|| {
                libc::setpgid(0, 0);
                Ok(())
            });
        }

        let pre_spawn_trip = trip_rx.borrow().clone();
        if let Some(trip) = pre_spawn_trip {
            if let Some(h) = sentinel_handle {
                h.abort();
            }
            let trash_root = self.trash_root();
            if let Some(ref sb) = sandbox_opt {
                cleanup_sandbox_async(&sb.sandbox_dir, &trash_root);
            }
            if let Some(ref bs) = base_copy_dir {
                cleanup_sandbox_async(bs, &trash_root);
            }
            self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
            if matches!(trip, GuardrailTrip::CoordinatorKill { .. }) {
                return;
            }
            self.fail_attempt(
                &slot_id,
                &run_id,
                fencing,
                &req,
                format!("tripped before spawn: {trip:?}"),
                None,
                Vec::new(),
            )
            .await;
            return;
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                if let Some(h) = sentinel_handle {
                    h.abort();
                }
                let trash_root = self.trash_root();
                if let Some(ref sb) = sandbox_opt {
                    cleanup_sandbox_async(&sb.sandbox_dir, &trash_root);
                }
                if let Some(ref bs) = base_copy_dir {
                    cleanup_sandbox_async(bs, &trash_root);
                }
                self.active_runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
                self.fail_attempt(
                    &slot_id,
                    &run_id,
                    fencing,
                    &req,
                    format!("spawn failed `{}`: {e}", req.worker.cmd),
                    None,
                    Vec::new(),
                )
                .await;
                return;
            }
        };

        let child_pid = child.id().map(|id| id as i32);
        let pid_tracker = child_pid.map(PidTreeTracker::attach_pgid);
        if let Some(ref tracker) = pid_tracker {
            let mut map = self.active_runs.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(rt) = map.get_mut(&run_id) {
                rt.pid_tracker = Some(tracker.clone());
            }
        }
        let rid_pid = run_id.clone();
        let _ = self
            .store
            .with_conn_blocking(move |c| {
                update_run_pid_and_session(
                    c,
                    &rid_pid,
                    child_pid.map(|p| p as i64),
                    None,
                    None,
                    current_time_ms(),
                )
            })
            .await;

        // Write stdin asynchronously so large prompts (> pipe buffer) cannot block DualLivenessWatchdog or stdout/stderr draining.
        let stdin_task = if let Some(ref prompt) = req.worker.stdin_prompt {
            child.stdin.take().map(|mut stdin| {
                let bytes = prompt.as_bytes().to_vec();
                tokio::spawn(async move {
                    let _ = stdin.write_all(&bytes).await;
                    let _ = stdin.shutdown().await;
                })
            })
        } else {
            None
        };

        let mut stdout = child.stdout.take();
        let mut stderr = child.stderr.take();

        let mut scanner = ByteLineScanner::default();
        let mut telemetry_acc = TelemetryAccumulator::default();
        let mut thrash = ThrashDetector::default();
        let mut watchdog =
            DualLivenessWatchdog::new(req.transport_timeout_ms, req.semantic_timeout_ms);

        let mut out_buf = [0u8; 8192];
        let mut err_buf = [0u8; 4096];
        let mut plain_output = String::new();
        let mut stderr_output = Vec::new();
        let mut parsed_handoff: Option<HandoffEnvelope> = None;
        let mut tripped: Option<GuardrailTrip> = None;
        let mut exit_code: Option<i32> = None;
        let mut persisted_session_id = false;
        let worker_home = req
            .worker
            .env
            .get("HOME")
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(PathBuf::from));
        let mut last_agy_db_sig: Option<u64> = None;
        let mut last_sandbox_sig: u64 = 0;
        let mut last_shared_ws_sig: Option<u64> = None;
        let mut liveness_tick_counter: u32 = 0;
        let mut last_db_touch_at = std::time::Instant::now() - std::time::Duration::from_secs(10);
        let mut last_telemetry_flush_at = std::time::Instant::now() - std::time::Duration::from_secs(10);
        let mut last_flushed_tel_sig: (u64, u64, u64) = (0, 0, 0);
        let mut warned_token_budget = false;
        let mut wd_tick = tokio::time::interval(std::time::Duration::from_millis(200));
        wd_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            tokio::select! {
                _ = wd_tick.tick() => {
                    let tripped_now = { trip_rx.borrow().clone() };
                    if let Some(t) = tripped_now {
                        tripped = Some(t);
                        break;
                    }
                    liveness_tick_counter = liveness_tick_counter.wrapping_add(1);
                    let mut touched_progress: Option<&'static str> = None;

                    if let Some(ref sb_sig) = sandbox_write_sig {
                        let cur_sb = sb_sig.load(Ordering::Relaxed);
                        if cur_sb != 0 && cur_sb != last_sandbox_sig {
                            last_sandbox_sig = cur_sb;
                            watchdog.touch_semantic();
                            touched_progress = Some("editing workspace...");
                        }
                    }

                    if req.agent == "antigravity" && liveness_tick_counter % 2 == 0 {
                        if let (Some(cid), Some(home)) =
                            (&telemetry_acc.native_session_id, &worker_home)
                        {
                            let home_c = home.clone();
                            let cid_c = cid.clone();
                            let probed = tokio::task::spawn_blocking(move || {
                                probe_agy_conversation_sig(&home_c, &cid_c)
                            })
                            .await
                            .ok()
                            .flatten();
                            if let Some(sig) = probed {
                                if last_agy_db_sig.is_some() && last_agy_db_sig != Some(sig) {
                                    watchdog.touch_semantic();
                                    if touched_progress.is_none() {
                                        touched_progress = Some("thinking...");
                                    }
                                }
                                last_agy_db_sig = Some(sig);
                            }
                        }
                    }

                    if req.isolation == IsolationMode::Shared
                        && liveness_tick_counter % 10 == 0
                        && watchdog.last_transport.elapsed() >= std::time::Duration::from_secs(2)
                    {
                        let cwd_c = exec_cwd.clone();
                        if let Ok(ws_sig) = tokio::task::spawn_blocking(move || {
                            probe_workspace_write_sig(&cwd_c, 1_000)
                        })
                        .await
                        {
                            if last_shared_ws_sig.is_some() && last_shared_ws_sig != Some(ws_sig) {
                                watchdog.touch_semantic();
                                if touched_progress.is_none() {
                                    touched_progress = Some("editing workspace...");
                                }
                            }
                            last_shared_ws_sig = Some(ws_sig);
                        }
                    }

                    if let Some(progress_lbl) = touched_progress {
                        if last_db_touch_at.elapsed() >= std::time::Duration::from_secs(3) {
                            last_db_touch_at = std::time::Instant::now();
                            let rid_touch = run_id.clone();
                            let _ = self
                                .store
                                .with_conn_blocking(move |c| {
                                    touch_run_activity(
                                        c,
                                        &rid_touch,
                                        Some(progress_lbl),
                                        current_time_ms(),
                                    )
                                })
                                .await;
                        }
                    }

                    let child_hold = self.has_active_child_slots_async(&run_id).await;
                    if let Some(t) = watchdog.check(child_hold) {
                        tripped = Some(t);
                        break;
                    }
                }
                res = async {
                    match stdout.as_mut() {
                        Some(s) => s.read(&mut out_buf).await,
                        None => std::future::pending().await,
                    }
                } => {
                    match res {
                        Ok(0) => { stdout = None; }
                        Ok(n) => {
                            watchdog.touch_transport();
                            scanner.push(&out_buf[..n], |line| {
                                handle_stream_line(
                                    line,
                                    &mut telemetry_acc,
                                    &mut watchdog,
                                    &mut thrash,
                                    &trip_tx,
                                    &mut parsed_handoff,
                                    &mut plain_output,
                                );
                            });
                            if !persisted_session_id {
                                if let Some(sid) = telemetry_acc.native_session_id.clone() {
                                    persisted_session_id = true;
                                    let rid_s = run_id.clone();
                                    let _ = self.store.with_conn_blocking(move |c| {
                                        update_run_pid_and_session(
                                            c,
                                            &rid_s,
                                            None,
                                            Some(&sid),
                                            None,
                                            current_time_ms(),
                                        )
                                    }).await;
                                }
                            }
                            let cur_tokens = telemetry_acc.telemetry.usage.as_ref().map(|u| u.total_tokens).unwrap_or(0);
                            if !warned_token_budget {
                                if let Some(warn_at) = req.contract.token_warning_threshold {
                                    if warn_at > 0 && cur_tokens >= warn_at {
                                        warned_token_budget = true;
                                        self.emit_coordinator_event(
                                            "TokenBudgetWarning",
                                            &req.root_run_id,
                                            &run_id,
                                            Some(&slot_id),
                                            &req.bot_id,
                                            &req.bot_name,
                                            &format!("Token usage ({cur_tokens}) reached warning threshold ({warn_at})"),
                                            Some(json!({ "usedTokens": cur_tokens, "warningThreshold": warn_at })),
                                            false,
                                        ).await;
                                    }
                                }
                            }
                            if let Some(max_tokens) = req.contract.max_total_tokens {
                                if max_tokens > 0 && cur_tokens > max_tokens {
                                    tripped = Some(GuardrailTrip::TokenBudgetExceeded {
                                        used_tokens: cur_tokens,
                                        max_tokens,
                                    });
                                    break;
                                }
                            }
                            let cur_sig = (
                                cur_tokens,
                                telemetry_acc.telemetry.steps,
                                telemetry_acc.telemetry.total_tool_calls,
                            );
                            if cur_sig != last_flushed_tel_sig
                                && last_telemetry_flush_at.elapsed() >= std::time::Duration::from_secs(2)
                            {
                                last_flushed_tel_sig = cur_sig;
                                last_telemetry_flush_at = std::time::Instant::now();
                                let rid_live = run_id.clone();
                                let tel_live = telemetry_acc.telemetry.clone();
                                let _ = self.store.with_immediate_tx_blocking(move |tx| {
                                    update_run_telemetry_tx(tx, &rid_live, &tel_live, None, current_time_ms())
                                }).await;
                            }
                            let tripped_now = { trip_rx.borrow().clone() };
                            if let Some(t) = tripped_now {
                                tripped = Some(t);
                                break;
                            }
                        }
                        Err(_) => { stdout = None; }
                    }
                }
                res = async {
                    match stderr.as_mut() {
                        Some(s) => s.read(&mut err_buf).await,
                        None => std::future::pending().await,
                    }
                } => {
                    match res {
                        Ok(0) => { stderr = None; }
                        Ok(n) => {
                            watchdog.touch_transport();
                            let remaining = MAX_WORKER_OUTPUT_BYTES - stderr_output.len();
                            stderr_output.extend_from_slice(&err_buf[..n.min(remaining)]);
                        }
                        Err(_) => { stderr = None; }
                    }
                }
                status_res = child.wait() => {
                    exit_code = status_res.ok().and_then(|s| s.code());
                    if let Some(mut s) = stdout.take() {
                        while let Ok(n) = s.read(&mut out_buf).await {
                            if n == 0 { break; }
                            scanner.push(&out_buf[..n], |line| {
                                handle_stream_line(
                                    line,
                                    &mut telemetry_acc,
                                    &mut watchdog,
                                    &mut thrash,
                                    &trip_tx,
                                    &mut parsed_handoff,
                                    &mut plain_output,
                                );
                            });
                            if !persisted_session_id {
                                if let Some(sid) = telemetry_acc.native_session_id.clone() {
                                    persisted_session_id = true;
                                    let rid_s = run_id.clone();
                                    let _ = self.store.with_conn_blocking(move |c| {
                                        update_run_pid_and_session(
                                            c,
                                            &rid_s,
                                            None,
                                            Some(&sid),
                                            None,
                                            current_time_ms(),
                                        )
                                    }).await;
                                }
                            }
                        }
                    }
                    if let Some(mut se) = stderr.take() {
                        while let Ok(n) = se.read(&mut err_buf).await {
                            if n == 0 { break; }
                            let remaining = MAX_WORKER_OUTPUT_BYTES - stderr_output.len();
                            stderr_output.extend_from_slice(&err_buf[..n.min(remaining)]);
                        }
                    }
                    let tripped_now = { trip_rx.borrow().clone() };
                    if let Some(t) = tripped_now {
                        tripped = Some(t);
                    }
                    break;
                }
            }
        }

        scanner.flush(|line| {
            handle_stream_line(
                line,
                &mut telemetry_acc,
                &mut watchdog,
                &mut thrash,
                &trip_tx,
                &mut parsed_handoff,
                &mut plain_output,
            );
        });

        let final_tokens = telemetry_acc.telemetry.usage.as_ref().map(|u| u.total_tokens).unwrap_or(0);
        if !warned_token_budget {
            if let Some(warn_at) = req.contract.token_warning_threshold {
                if warn_at > 0 && final_tokens >= warn_at {
                    self.emit_coordinator_event(
                        "TokenBudgetWarning",
                        &req.root_run_id,
                        &run_id,
                        Some(&slot_id),
                        &req.bot_id,
                        &req.bot_name,
                        &format!("Token usage ({final_tokens}) reached warning threshold ({warn_at})"),
                        Some(json!({ "usedTokens": final_tokens, "warningThreshold": warn_at })),
                        false,
                    )
                    .await;
                }
            }
        }
        if tripped.is_none() {
            if let Some(max_tokens) = req.contract.max_total_tokens {
                if max_tokens > 0 && final_tokens > max_tokens {
                    tripped = Some(GuardrailTrip::TokenBudgetExceeded {
                        used_tokens: final_tokens,
                        max_tokens,
                    });
                }
            }
        }

        if let Some(h) = stdin_task {
            h.abort();
        }
        if let Some(h) = sentinel_handle {
            h.abort();
        }
        // Reap descendant PID tree (using start-timestamp verification so reused PIDs are untouched)
        // BEFORE awaiting `child.wait()` on tripped exits.
        if let Some(tracker) = pid_tracker {
            let _ = tokio::task::spawn_blocking(move || tracker.kill_process_tree(250)).await;
        }
        if tripped.is_some() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        {
            let mut map = self.active_runs.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(rt) = map.get_mut(&run_id) {
                rt.pid_tracker = None;
            }
        }

        let sid_persist = telemetry_acc.native_session_id.clone();
        let tel_persist = telemetry_acc.telemetry.clone();
        let rid_tel = run_id.clone();
        let _ = self
            .store
            .with_immediate_tx_blocking(move |tx| -> DbResult<()> {
                let now_ms = current_time_ms();
                if let Some(ref sid) = sid_persist {
                    update_run_pid_and_session(tx, &rid_tel, None, Some(sid), None, now_ms)?;
                }
                update_run_telemetry_tx(tx, &rid_tel, &tel_persist, None, now_ms)?;
                Ok(())
            })
            .await;

        // CRITICAL Model B check: If upstream parent voluntarily entered `waiting_on_slots` and exited
        // cleanly without guardrail trips, verify at least one child slot or pending mailbox exists, else fail fast!
        let rid_wait = run_id.clone();
        let (is_waiting, has_wait_targets) = self
            .store
            .with_conn_blocking(move |c| {
                let w = is_run_waiting_on_slots(c, &rid_wait)?;
                let targets = if w {
                    has_any_children_or_pending_mailbox(c, &rid_wait)?
                } else {
                    false
                };
                Ok((w, targets))
            })
            .await
            .unwrap_or((false, false));
        if is_waiting && tripped.is_none() {
            let trash_root = self.trash_root();
            if let Some(ref sb) = sandbox_opt {
                cleanup_sandbox_async(&sb.sandbox_dir, &trash_root);
            }
            if let Some(ref bs) = base_copy_dir {
                cleanup_sandbox_async(bs, &trash_root);
            }
            drop(shared_cwd_guard);
            drop(shared_dir_guard);
            self.active_runs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&run_id);
            if !has_wait_targets {
                self.force_slot_failed_terminal(
                    &slot_id,
                    &run_id,
                    "Model B parent exited in waiting_on_slots with zero child slots and empty mailbox",
                )
                .await;
                return;
            }
            self.maybe_resume_waiting_parent(&run_id).await;
            return;
        }

        if !self.is_fencing_and_run_spawnable_async(&slot_id, &run_id, fencing).await {
            let trash_root = self.trash_root();
            if let Some(ref sb) = sandbox_opt {
                cleanup_sandbox_async(&sb.sandbox_dir, &trash_root);
            }
            if let Some(ref bs) = base_copy_dir {
                cleanup_sandbox_async(bs, &trash_root);
            }
            drop(shared_cwd_guard);
            drop(shared_dir_guard);
            self.active_runs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&run_id);
            return;
        }

        if let Some(trip) = tripped {
            let is_dirty_guardrail = matches!(
                trip,
                GuardrailTrip::ScopeViolation { .. } | GuardrailTrip::CoordinatorKill { .. }
            );
            let preserved_files = self
                .maybe_preserve_failed_sandbox(
                    &slot_id,
                    &run_id,
                    fencing,
                    &req,
                    sandbox_opt,
                    base_copy_dir,
                    is_dirty_guardrail,
                )
                .await;
            drop(shared_cwd_guard);
            drop(shared_dir_guard);
            self.active_runs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&run_id);
            self.emit_coordinator_event(
                match &trip {
                    GuardrailTrip::ScopeViolation { .. } => "ScopeViolation",
                    GuardrailTrip::ThrashDetected { .. } => "ThrashDetected",
                    GuardrailTrip::TokenBudgetExceeded { .. } => "TokenBudgetExceeded",
                    _ => "RunIntercepted",
                },
                &req.root_run_id,
                &run_id,
                Some(&slot_id),
                &req.bot_id,
                &req.bot_name,
                &format!("0-Token Guardrail intercepted run: {trip:?}"),
                serde_json::to_value(&trip).ok(),
                true,
            )
            .await;
            self.fail_attempt(
                &slot_id,
                &run_id,
                fencing,
                &req,
                format!("guardrail tripped: {trip:?}"),
                Some(telemetry_acc.telemetry),
                preserved_files,
            )
            .await;
            return;
        }

        // Read symlink-safe handoff file (per-run isolated path first; shared `.zerogrok-handoff.json` only in isolated CoW sandbox).
        let file_handoff = read_and_remove_safe_handoff(
            &exec_cwd,
            &isolated_handoff_rel,
            req.isolation == IsolationMode::Cow,
        );
        let candidate_handoff = file_handoff.or(parsed_handoff);

        let stderr_text = clean_worker_diagnostic(&String::from_utf8_lossy(&stderr_output));
        let plain_text = clean_worker_diagnostic(&plain_output);
        let preview = diagnostic_excerpt(if stderr_text.is_empty() {
            &plain_text
        } else {
            &stderr_text
        });
        let failure = match (&candidate_handoff, exit_code) {
            (Some(h), _) if h.status != "done" => Some((
                RunStatus::Failed,
                format!("worker reported status `{}`: {}", h.status, h.summary),
            )),
            (None, Some(0)) => {
                implicit_worker_failure(&req, &telemetry_acc.agy_exit, &stderr_text, &plain_text)
            }
            (Some(_), Some(0)) => None,
            _ => {
                let mut reason = format!("worker exited {:?} without passing done handoff", exit_code);
                if !preview.is_empty() {
                    reason.push_str(": ");
                    reason.push_str(&preview);
                }
                Some((RunStatus::Failed, reason))
            }
        };
        if let Some((run_status, reason)) = failure {
            let preserved_files = self
                .maybe_preserve_failed_sandbox(
                    &slot_id,
                    &run_id,
                    fencing,
                    &req,
                    sandbox_opt,
                    base_copy_dir,
                    false,
                )
                .await;
            drop(shared_cwd_guard);
            drop(shared_dir_guard);
            self.active_runs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&run_id);
            self.fail_attempt_with_detail(
                &slot_id,
                &run_id,
                fencing,
                &req,
                reason,
                Some(telemetry_acc.telemetry),
                preserved_files,
                run_status,
                exit_code,
                &preview,
            )
            .await;
            return;
        }

        let mut final_handoff = candidate_handoff.unwrap_or_else(|| HandoffEnvelope {
            status: "done".into(),
            summary: plain_output.chars().take(600).collect(),
            artifacts: vec![],
            evidence: vec![],
            open_issues: vec![],
            structured_output: None,
            gate_report: None,
            source: "fallback_excerpt".into(),
        });

        let base_manifest_opt = sandbox_opt
            .as_ref()
            .map(|s| s.base_manifest.clone())
            .or(shared_base_manifest);
        let skipped_targets_opt = sandbox_opt
            .as_ref()
            .map(|s| s.skipped_cachedir_targets.clone())
            .or(shared_skipped_targets);
        let ctr_clone = req.contract.clone();
        let cwd_clone = exec_cwd.clone();
        let handoff_clone = final_handoff.clone();
        let (report, verified_manifest) = match tokio::task::spawn_blocking(move || {
            verify_commit_contract_with_manifest(
                &ctr_clone,
                fencing.epoch,
                &cwd_clone,
                base_manifest_opt.as_ref(),
                &handoff_clone,
                skipped_targets_opt.as_ref(),
            )
        })
        .await
        {
            Ok(r) => r,
            Err(e) => {
                let trash_root = self.trash_root();
                if let Some(ref sb) = sandbox_opt {
                    cleanup_sandbox_async(&sb.sandbox_dir, &trash_root);
                }
                if let Some(ref bs) = base_copy_dir {
                    cleanup_sandbox_async(bs, &trash_root);
                }
                drop(shared_cwd_guard);
                drop(shared_dir_guard);
                self.active_runs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&run_id);
                self.fail_attempt(
                    &slot_id,
                    &run_id,
                    fencing,
                    &req,
                    format!("contract verifier panicked: {e}"),
                    Some(telemetry_acc.telemetry),
                    Vec::new(),
                )
                .await;
                return;
            }
        };
        drop(shared_cwd_guard);

        if !report.passed {
            let is_dirty = report.results.iter().any(|r| {
                !r.ok
                    && (r.id == "write_scope"
                        || r.id == "forbidden_path"
                        || r.id == "readonly_scope"
                        || r.id.contains("forbidden"))
            });
            let preserved_files = self
                .maybe_preserve_failed_sandbox(
                    &slot_id,
                    &run_id,
                    fencing,
                    &req,
                    sandbox_opt,
                    base_copy_dir,
                    is_dirty,
                )
                .await;
            drop(shared_dir_guard);
            self.active_runs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&run_id);
            let detail = format!("OBJECTIVE_GATE_FAILED: {:?}", report.results);
            self.emit_coordinator_event(
                "ContractGateFailed",
                &req.root_run_id,
                &run_id,
                Some(&slot_id),
                &req.bot_id,
                &req.bot_name,
                &detail,
                serde_json::to_value(&report).ok(),
                true,
            )
            .await;
            self.fail_attempt(
                &slot_id,
                &run_id,
                fencing,
                &req,
                detail,
                Some(telemetry_acc.telemetry),
                preserved_files,
            )
            .await;
            return;
        }
        final_handoff.gate_report = Some(report);

        // Hold per-slot lifecycle lock across `[enqueue_merge -> DB resolve]` so `hot_swap_slot` and `cancel_run`
        // can NEVER interleave between merge writeback and DB terminal commit (`STD-02` & `STD-03`)!
        let commit_slot_lock = self.slot_lifecycle_lock(&slot_id);
        let commit_guard = commit_slot_lock.lock().await;

        if !self.is_fencing_and_run_active_async(&slot_id, &run_id, fencing).await {
            let trash_root = self.trash_root();
            if let Some(ref sb) = sandbox_opt {
                cleanup_sandbox_async(&sb.sandbox_dir, &trash_root);
            }
            if let Some(ref bs) = base_copy_dir {
                cleanup_sandbox_async(bs, &trash_root);
            }
            drop(shared_dir_guard);
            drop(commit_guard);
            self.active_runs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&run_id);
            return;
        }

        let merge_outcome = if let (Some(sb), Some(bs)) = (sandbox_opt, base_copy_dir) {
            let outcome = if req.skip_merge {
                self.merge_queue
                    .export_sandbox_diff_without_merge_with_manifest(sb, bs.clone(), verified_manifest)
                    .await
            } else {
                let post_gates: Vec<ObjectiveGate> = req
                    .contract
                    .objective_gates
                    .iter()
                    .filter(|g| {
                        matches!(
                            g,
                            ObjectiveGate::ShellCommand { .. }
                                | ObjectiveGate::FileExists { .. }
                                | ObjectiveGate::FileContainsRegex { .. }
                                | ObjectiveGate::NoForbiddenChanges { .. }
                        )
                    })
                    .cloned()
                    .collect();
                let orch_check = self.clone();
                let sid_check = slot_id.clone();
                let rid_check = run_id.clone();
                self.merge_queue
                    .enqueue_merge_with_manifest(
                        sb,
                        bs.clone(),
                        post_gates,
                        req.contract.forbidden_patterns.clone(),
                        verified_manifest,
                        move || orch_check.is_fencing_and_run_active_sync(&sid_check, &rid_check, fencing),
                    )
                    .await
            };
            cleanup_sandbox_async(&bs, &self.trash_root());
            drop(shared_dir_guard);
            if outcome.status == MergeStatus::Conflict || outcome.status == MergeStatus::GateFailed {
                drop(commit_guard);
                self.active_runs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&run_id);
                self.fail_attempt(
                    &slot_id,
                    &run_id,
                    fencing,
                    &req,
                    format!("merge failed ({:?}): {}", outcome.status, outcome.detail),
                    Some(telemetry_acc.telemetry),
                    Vec::new(),
                )
                .await;
                return;
            }
            if outcome.detail.contains("STALE_FENCING_TOKEN") {
                drop(commit_guard);
                self.active_runs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&run_id);
                return;
            }
            Some(outcome)
        } else {
            drop(shared_dir_guard);
            None
        };

        let merge_status = merge_outcome.as_ref().map(|m| m.status);
        let sid_res = slot_id.clone();
        let rid_res = run_id.clone();
        let root_res = req.root_run_id.clone();
        let handoff_res = final_handoff.clone();
        let tel_res = telemetry_acc.telemetry.clone();
        let resolve_res = self
            .store
            .with_immediate_tx_blocking(
                move |tx| -> Result<(Option<MailboxMessage>, RetentionOutcome), StoreGuardError> {
                    let now_ms = current_time_ms();
                    let updated = finalize_run_tx(
                        tx,
                        &rid_res,
                        RunStatus::Completed,
                        exit_code,
                        &handoff_res.summary,
                        None,
                        Some(&handoff_res),
                        Some(&tel_res),
                        merge_status,
                        now_ms,
                    )?;
                    if updated == 0 {
                        return Err(StoreGuardError::Invariant(format!(
                            "run `{rid_res}` was already cancelled or finalized"
                        )));
                    }
                    let mbx = resolve_slot_with_fencing_tx(
                        tx,
                        &sid_res,
                        fencing,
                        &rid_res,
                        &handoff_res,
                        now_ms,
                    )?;
                    let ret = enforce_tree_retention_with_slots_tx(
                        tx,
                        DEFAULT_MAX_RUNS_RETAINED,
                        Some(&root_res),
                    )?;
                    Ok((mbx, ret))
                },
            )
            .await;

        drop(commit_guard);
        self.active_runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&run_id);

        match resolve_res {
            Err(StoreGuardError::StaleFencingToken { .. }) | Err(StoreGuardError::Invariant(_)) => {}
            Err(e) => {
                eprintln!("resolve_slot failed: {e}");
            }
            Ok((mbx_opt, ret)) => {
                self.cleanup_preserved_sandbox(&slot_id);
                self.emit_coordinator_event(
                    "DeliverableReady",
                    &req.root_run_id,
                    &run_id,
                    Some(&slot_id),
                    &req.bot_id,
                    &req.bot_name,
                    &format!("Slot `{slot_id}` epoch {} verified & delivered", fencing.epoch),
                    Some(json!({ "slotId": slot_id, "epoch": fencing.epoch, "handoff": final_handoff })),
                    false,
                )
                .await;
                self.notify_waiter(
                    &slot_id,
                    SlotResolution {
                        slot_id: slot_id.clone(),
                        state: SlotStatus::Completed,
                        epoch: fencing.epoch,
                        run_id: run_id.clone(),
                        handoff: Some(final_handoff.clone()),
                        merge_outcome,
                    },
                );
                self.apply_retention_cleanup(&ret);

                if let Some(mbx) = mbx_opt {
                    self.maybe_resume_waiting_parent(&mbx.target_run_id).await;
                }
            }
        }
    }

    async fn maybe_resume_waiting_parent(&self, parent_run_id: &str) {
        // Defer wakeup while parent Turn 1 is still actively running/exiting (`active_runs`);
        // once Turn 1 flushes `native_session_id`, checks guardrails, and removes itself from `active_runs`,
        // its own exit path invokes `maybe_resume_waiting_parent` cleanly (`R2-SPEC-01`).
        let parent_still_in_flight = {
            self.active_runs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(parent_run_id)
        };
        if parent_still_in_flight {
            return;
        }

        let prid_q = parent_run_id.to_string();
        let parent_row = match self
            .store
            .with_conn_blocking(move |c| get_run(c, &prid_q))
            .await
        {
            Ok(Some(r)) => r,
            _ => return,
        };
        if parent_row.status != "waiting_on_slots" {
            return;
        }
        let Some(parent_slot_id) = parent_row.slot_id.clone() else {
            return;
        };
        let Some(mut parent_spec) = ({
            let specs = self.slot_specs.lock().unwrap_or_else(|e| e.into_inner());
            specs.get(&parent_slot_id).cloned()
        }) else {
            return;
        };

        let resume_run_id = format!("run-resume-{}", Uuid::new_v4());
        let now_ms = current_time_ms();
        let fencing = FencingToken {
            slot_id_hash: zerogrok_proto::fnv1a_64(&parent_slot_id),
            contract_version: parent_spec.contract.contract_version,
            epoch: parent_row.epoch.unwrap_or(1) + 1,
        };
        let cwd_identity = resolve_cwd_identity(Path::new(&parent_row.cwd))
            .ok()
            .map(|(_, id)| id);
        let parent_rec = NewRunRecord {
            run_id: resume_run_id.clone(),
            bot_id: parent_spec.bot_id.clone(),
            bot_name: parent_spec.bot_name.clone(),
            agent: parent_spec.agent.clone(),
            permission_mode: parent_spec.permission_mode.clone(),
            cwd: parent_row.cwd.clone(),
            canonical_cwd: Some(parent_row.cwd.clone()),
            cwd_identity,
            sandbox_dir: None,
            isolation_mode: parent_spec.isolation,
            task: format!("[Resumed with DependencyMailbox] {}", parent_row.task),
            parent_run_id: parent_row.parent_run_id.clone(),
            sync_peer_call: false,
            root_run_id: parent_row.root_run_id.clone(),
            slot_id: Some(parent_slot_id.clone()),
            epoch: Some(fencing.epoch),
            now_ms,
        };

        let prid_tx = parent_run_id.to_string();
        let psid_tx = parent_slot_id.clone();
        let rrid_tx = resume_run_id.clone();
        // Single atomic transaction: verifies waiting_on_slots, non-terminal parent slot, AND active_children == 0!
        let claimed = self
            .store
            .with_immediate_tx_blocking(move |tx| {
                resume_waiting_parent_tx(
                    tx,
                    &prid_tx,
                    &psid_tx,
                    fencing.epoch,
                    &rrid_tx,
                    &parent_rec,
                    now_ms,
                )
            })
            .await
            .unwrap_or_default();
        if claimed.is_empty() {
            return;
        }

        let mailbox_json = serde_json::to_string(&claimed).unwrap_or_else(|_| "[]".into());
        let session_id = parent_row
            .native_session_id
            .clone()
            .unwrap_or_else(|| parent_run_id.to_string());

        if let Some(ref r_cmd) = parent_spec.worker.resume_cmd.clone() {
            parent_spec.worker.cmd = r_cmd.clone();
            parent_spec.worker.args = parent_spec
                .worker
                .resume_args
                .iter()
                .map(|a| {
                    a.replace("{session_id}", &session_id)
                        .replace("{mailbox_json}", &mailbox_json)
                })
                .collect();
            parent_spec.worker.stdin_prompt = parent_spec
                .worker
                .resume_stdin_prompt
                .as_ref()
                .map(|r_stdin| {
                    r_stdin
                        .replace("{session_id}", &session_id)
                        .replace("{mailbox_json}", &mailbox_json)
                });
            parent_spec.worker.resume_cmd = None;
            parent_spec.worker.resume_stdin_prompt = None;
            parent_spec
                .worker
                .env
                .insert("ZEROGROK_MAILBOX_JSON".into(), mailbox_json);
            parent_spec
                .worker
                .env
                .insert("ZEROGROK_RESUMED_SESSION_ID".into(), session_id);
        }

        self.emit_coordinator_event(
            "UpstreamResumed",
            &parent_row.root_run_id,
            &resume_run_id,
            Some(&parent_slot_id),
            &parent_spec.bot_id,
            &parent_spec.bot_name,
            &format!(
                "Proactively woke waiting upstream `{}` with {} mailbox event(s)",
                parent_spec.bot_id,
                claimed.len()
            ),
            Some(json!({ "parentRunId": parent_run_id, "resumeRunId": resume_run_id, "mailbox": claimed })),
            false,
        )
        .await;

        self.spawn_attempt(parent_slot_id, resume_run_id, fencing, parent_spec, None);
    }

    fn is_fencing_and_run_active_sync(&self, slot_id: &str, run_id: &str, fencing: FencingToken) -> bool {
        self.store
            .with_conn(|c| {
                let Some(slot) = get_slot(c, slot_id)? else {
                    return Ok(false);
                };
                if slot.fencing_token() != fencing
                    || matches!(slot.state, SlotStatus::Completed | SlotStatus::FailedTerminal)
                {
                    return Ok(false);
                }
                let Some(run) = get_run(c, run_id)? else {
                    return Ok(false);
                };
                Ok(run.status == "running")
            })
            .unwrap_or(false)
    }

    async fn is_fencing_and_run_spawnable_async(
        &self,
        slot_id: &str,
        run_id: &str,
        fencing: FencingToken,
    ) -> bool {
        let sid = slot_id.to_string();
        let rid = run_id.to_string();
        self.store
            .with_conn_blocking(move |c| {
                let Some(slot) = get_slot(c, &sid)? else {
                    return Ok(false);
                };
                if slot.fencing_token() != fencing
                    || matches!(slot.state, SlotStatus::Completed | SlotStatus::FailedTerminal)
                {
                    return Ok(false);
                }
                let Some(run) = get_run(c, &rid)? else {
                    return Ok(false);
                };
                Ok(run.status == "running" || run.status == "waiting_on_slots")
            })
            .await
            .unwrap_or(false)
    }

    async fn is_fencing_and_run_active_async(
        &self,
        slot_id: &str,
        run_id: &str,
        fencing: FencingToken,
    ) -> bool {
        let sid = slot_id.to_string();
        let rid = run_id.to_string();
        self.store
            .with_conn_blocking(move |c| {
                let Some(slot) = get_slot(c, &sid)? else {
                    return Ok(false);
                };
                if slot.fencing_token() != fencing
                    || matches!(slot.state, SlotStatus::Completed | SlotStatus::FailedTerminal)
                {
                    return Ok(false);
                }
                let Some(run) = get_run(c, &rid)? else {
                    return Ok(false);
                };
                Ok(run.status == "running")
            })
            .await
            .unwrap_or(false)
    }

    async fn has_active_child_slots_async(&self, parent_run_id: &str) -> bool {
        let prid = parent_run_id.to_string();
        self.store
            .with_conn_blocking(move |c| Ok(count_active_child_slots(c, &prid)? > 0))
            .await
            .unwrap_or(false)
    }

    fn lookup_slot_bot_name(&self, slot_id: &str, fallback_bot_id: &str) -> String {
        let specs = self.slot_specs.lock().unwrap_or_else(|e| e.into_inner());
        specs
            .get(slot_id)
            .map(|s| s.bot_name.clone())
            .unwrap_or_else(|| fallback_bot_id.to_string())
    }

    #[allow(clippy::too_many_arguments)]
    async fn maybe_preserve_failed_sandbox(
        &self,
        slot_id: &str,
        run_id: &str,
        fencing: FencingToken,
        req: &CreateSlotRequest,
        sandbox_opt: Option<SandboxHandle>,
        base_copy_dir: Option<PathBuf>,
        is_dirty_guardrail: bool,
    ) -> Vec<String> {
        let should_consider = req.isolation == IsolationMode::Cow
            && fencing.epoch < req.max_epochs
            && !is_dirty_guardrail;
        let trash_root = self.trash_root();
        if !should_consider {
            if let Some(ref sb) = sandbox_opt {
                cleanup_sandbox_async(&sb.sandbox_dir, &trash_root);
            }
            if let Some(ref bs) = base_copy_dir {
                cleanup_sandbox_async(bs, &trash_root);
            }
            return Vec::new();
        }
        let (Some(sb), Some(bs)) = (sandbox_opt, base_copy_dir) else {
            return Vec::new();
        };

        let sb_dir_scan = sb.sandbox_dir.clone();
        let base_manifest_scan = sb.base_manifest.clone();
        let skipped_scan = sb.skipped_cachedir_targets.clone();
        let changed_files = tokio::task::spawn_blocking(move || {
            capture_manifest_fixed(&sb_dir_scan, &skipped_scan)
                .map(|cur| diff_manifest_paths(&base_manifest_scan, &cur, 50))
                .unwrap_or_default()
        })
        .await
        .unwrap_or_default();

        if changed_files.is_empty() {
            cleanup_sandbox_async(&sb.sandbox_dir, &trash_root);
            cleanup_sandbox_async(&bs, &trash_root);
            return Vec::new();
        }

        // Serialize checkpoint insertion against concurrent `cancel_run` / `hot_swap_slot` so stale runs never leak.
        let slot_lk = self.slot_lifecycle_lock(slot_id);
        let _guard = slot_lk.lock().await;
        if !self.is_fencing_and_run_active_async(slot_id, run_id, fencing).await {
            cleanup_sandbox_async(&sb.sandbox_dir, &trash_root);
            cleanup_sandbox_async(&bs, &trash_root);
            return Vec::new();
        }

        let replaced = {
            let mut map = self
                .preserved_sandboxes
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.insert(
                slot_id.to_string(),
                PreservedSandboxCheckpoint {
                    sandbox_dir: sb.sandbox_dir,
                    base_copy_dir: bs,
                    base_manifest: sb.base_manifest,
                    skipped_cachedir_targets: sb.skipped_cachedir_targets,
                    changed_files: changed_files.clone(),
                },
            )
        };
        if let Some(old_cp) = replaced {
            cleanup_sandbox_async(&old_cp.sandbox_dir, &trash_root);
            cleanup_sandbox_async(&old_cp.base_copy_dir, &trash_root);
        }
        changed_files
    }

    #[allow(clippy::too_many_arguments)]
    async fn fail_attempt(
        &self,
        slot_id: &str,
        run_id: &str,
        fencing: FencingToken,
        req: &CreateSlotRequest,
        reason: String,
        telemetry: Option<RunTelemetry>,
        preserved_changed_files: Vec<String>,
    ) {
        self.fail_attempt_with_detail(
            slot_id,
            run_id,
            fencing,
            req,
            reason,
            telemetry,
            preserved_changed_files,
            RunStatus::Failed,
            None,
            "",
        )
        .await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn fail_attempt_with_detail(
        &self,
        slot_id: &str,
        run_id: &str,
        fencing: FencingToken,
        req: &CreateSlotRequest,
        reason: String,
        telemetry: Option<RunTelemetry>,
        preserved_changed_files: Vec<String>,
        run_status: RunStatus,
        exit_code: Option<i32>,
        output_preview: &str,
    ) {
        let sid_tx = slot_id.to_string();
        let rid_tx = run_id.to_string();
        let root_tx = req.root_run_id.clone();
        let rsn_tx = reason.clone();
        let preview_tx = output_preview.to_string();
        let tx_res = self
            .store
            .with_immediate_tx_blocking(
                move |tx| -> Result<(bool, bool, Option<MailboxMessage>, Option<TaskSlotRow>, RetentionOutcome), StoreGuardError> {
                    let now_ms = current_time_ms();
                    let slot_opt = get_slot(tx, &sid_tx)?;
                    if let Some(ref slot) = slot_opt {
                        if slot.fencing_token() != fencing
                            || matches!(slot.state, SlotStatus::Completed | SlotStatus::FailedTerminal)
                        {
                            return Ok((true, false, None, None, RetentionOutcome::default()));
                        }
                    }
                    finalize_run_tx(
                        tx,
                        &rid_tx,
                        run_status,
                        exit_code,
                        &preview_tx,
                        Some(&rsn_tx),
                        None,
                        telemetry.as_ref(),
                        None,
                        now_ms,
                    )?;
                    let mut reached_terminal = false;
                    let mut exhausted_mbx = None;
                    if let Some(ref slot) = slot_opt {
                        if slot.current_epoch >= slot.max_epochs {
                            exhausted_mbx = mark_slot_failed_terminal_tx(tx, &sid_tx, fencing, now_ms)?;
                            reached_terminal = true;
                        }
                    }
                    let ret = if reached_terminal {
                        enforce_tree_retention_with_slots_tx(
                            tx,
                            DEFAULT_MAX_RUNS_RETAINED,
                            Some(&root_tx),
                        )?
                    } else {
                        RetentionOutcome::default()
                    };
                    Ok((false, reached_terminal, exhausted_mbx, slot_opt, ret))
                },
            )
            .await;

        let Ok((stale, reached_terminal, exhausted_mbx, slot_opt, ret)) = tx_res else {
            return;
        };
        if stale {
            return;
        }
        if reached_terminal {
            self.cleanup_preserved_sandbox(slot_id);
            self.notify_waiter(
                slot_id,
                SlotResolution {
                    slot_id: slot_id.to_string(),
                    state: SlotStatus::FailedTerminal,
                    epoch: fencing.epoch,
                    run_id: run_id.to_string(),
                    handoff: None,
                    merge_outcome: None,
                },
            );
            self.apply_retention_cleanup(&ret);
        }
        if let Some(mbx) = exhausted_mbx {
            self.maybe_resume_waiting_parent(&mbx.target_run_id).await;
        }
        if let Some(slot) = slot_opt {
            let sandbox_preserved = !reached_terminal && !preserved_changed_files.is_empty();
            self.emit_coordinator_event(
                "SlotAttemptFailed",
                &slot.root_run_id,
                run_id,
                Some(slot_id),
                &slot.bot_id,
                &req.bot_name,
                &reason,
                Some(json!({
                    "epoch": fencing.epoch,
                    "maxEpochs": slot.max_epochs,
                    "sandboxPreserved": sandbox_preserved,
                    "changedFiles": if sandbox_preserved { preserved_changed_files } else { Vec::new() },
                })),
                true,
            )
            .await;
        }
    }

    fn notify_waiter(&self, slot_id: &str, res: SlotResolution) {
        let map = self.slot_waiters.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = map.get(slot_id) {
            let _ = tx.send(Some(res));
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn emit_coordinator_event(
        &self,
        event_type: &str,
        root_run_id: &str,
        run_id: &str,
        slot_id: Option<&str>,
        bot_id: &str,
        bot_name: &str,
        summary: &str,
        payload: Option<Value>,
        is_error: bool,
    ) {
        let now_ms = current_time_ms();
        let et = event_type.to_string();
        let root = root_run_id.to_string();
        let rid = run_id.to_string();
        let sid = slot_id.map(str::to_string);
        let bid = bot_id.to_string();
        let bname = bot_name.to_string();
        let sum = summary.to_string();
        if let Ok(ev) = self
            .store
            .with_immediate_tx_blocking(move |tx| {
                append_coordinator_event_tx(
                    tx,
                    &et,
                    &root,
                    &rid,
                    sid.as_deref(),
                    &bid,
                    &bname,
                    &sum,
                    payload.as_ref(),
                    is_error,
                    now_ms,
                )
            })
            .await
        {
            let _ = self.event_tx.send(ev);
        }
    }
}

fn clean_worker_diagnostic(text: &str) -> String {
    static ANSI: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])")
            .expect("valid ANSI escape pattern")
    });
    ANSI.replace_all(text, "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn diagnostic_excerpt(text: &str) -> String {
    text.char_indices()
        .rev()
        .nth(299)
        .map_or(text, |(start, _)| &text[start..])
        .trim_start()
        .to_owned()
}

fn is_headless_denial(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "jetski: no output produced",
        "headless mode cannot prompt",
        "was auto-denied",
        "permission check failed",
        "user denied permission",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

fn implicit_worker_failure(
    req: &CreateSlotRequest,
    agy: &AgyExitSignals,
    stderr: &str,
    plain: &str,
) -> Option<(RunStatus, String)> {
    if req.agent != "antigravity" {
        return None;
    }
    if !agy.denied_actions.is_empty() {
        let actions = diagnostic_excerpt(&clean_worker_diagnostic(&agy.denied_actions.join(", ")));
        let mut reason = format!("Denied actions: {actions}");
        let excerpt = if stderr.is_empty() && is_headless_denial(plain) {
            plain
        } else {
            stderr
        };
        if !excerpt.is_empty() {
            reason.push_str(": ");
            reason.push_str(&diagnostic_excerpt(excerpt));
        }
        return Some((RunStatus::Denied, reason));
    }
    let denied = |text: &str| (RunStatus::Denied, format!("Worker permission denied: {}", diagnostic_excerpt(text)));
    if is_headless_denial(stderr) {
        return Some(denied(stderr));
    }
    if !agy.has_result_response && is_headless_denial(plain) {
        return Some(denied(plain));
    }
    let errors = agy.top_errors.iter().chain(agy.result_error.iter());
    if let Some(first) = errors.clone().next() {
        if let Some(denial) = errors
            .map(|s| clean_worker_diagnostic(s))
            .find(|s| is_headless_denial(s) || is_agy_permission_denial(s))
        {
            return Some(denied(&denial));
        }
        return Some((
            RunStatus::Failed,
            diagnostic_excerpt(&clean_worker_diagnostic(first)),
        ));
    }
    let mode = req.permission_mode.as_str();
    if matches!(mode, "plan" | "chat" | "ask") || !agy.has_result_response {
        let denial = agy.non_brain_tool_denials.first().or_else(|| {
            agy.brain_tool_denials
                .first()
                .filter(|_| !(matches!(mode, "plan" | "chat") && agy.has_result_response))
        });
        if let Some(denial) = denial {
            return Some(denied(&clean_worker_diagnostic(denial)));
        }
    }
    None
}

fn read_and_remove_safe_handoff(
    exec_cwd: &Path,
    isolated_rel: &str,
    allow_legacy_filename: bool,
) -> Option<HandoffEnvelope> {
    let mut candidates = vec![isolated_rel];
    if allow_legacy_filename {
        candidates.push(".zerogrok-handoff.json");
    }
    for rel in candidates {
        if let Ok(safe_path) = resolve_safe_rel_path(exec_cwd, Path::new(rel)) {
            if let Ok(meta) = std::fs::symlink_metadata(&safe_path) {
                if meta.is_file() && !meta.file_type().is_symlink() {
                    let parsed = std::fs::read_to_string(&safe_path)
                        .ok()
                        .and_then(|s| serde_json::from_str::<HandoffEnvelope>(&s).ok());
                    let _ = std::fs::remove_file(&safe_path);
                    if parsed.is_some() {
                        return parsed;
                    }
                }
            }
        }
    }
    None
}

fn handle_stream_line(
    line: &str,
    telemetry_acc: &mut TelemetryAccumulator,
    watchdog: &mut DualLivenessWatchdog,
    thrash: &mut ThrashDetector,
    trip_tx: &watch::Sender<Option<GuardrailTrip>>,
    parsed_handoff: &mut Option<HandoffEnvelope>,
    plain_output: &mut String,
) {
    let outcome = telemetry_acc.ingest_line(line);
    if outcome.semantic_progress {
        watchdog.touch_semantic();
    }
    if let Some(ev) = outcome.tool_event {
        if let Some(t) = thrash.observe(&ev) {
            let _ = trip_tx.send(Some(t));
        }
    } else if let Some(h) = try_parse_handoff_line(line) {
        *parsed_handoff = Some(h);
        watchdog.touch_semantic();
    } else if !line.trim_start().starts_with('{') && plain_output.len() < MAX_WORKER_OUTPUT_BYTES {
        let remaining = MAX_WORKER_OUTPUT_BYTES - plain_output.len();
        plain_output.push_str(&line[..line.floor_char_boundary(remaining - 1)]);
        plain_output.push('\n');
    }
}

fn try_parse_handoff_line(line: &str) -> Option<HandoffEnvelope> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        if let Some(inner) = val.get("handoff") {
            if let Ok(h) = serde_json::from_value::<HandoffEnvelope>(inner.clone()) {
                return Some(h);
            }
        }
        if val.get("status").is_some() && val.get("summary").is_some() {
            if let Ok(h) = serde_json::from_value::<HandoffEnvelope>(val) {
                return Some(h);
            }
        }
    }
    None
}
