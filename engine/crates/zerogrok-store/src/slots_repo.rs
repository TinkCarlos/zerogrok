//! Table-scoped repository for `task_contracts`, `task_slots`, and `dependency_mailbox`
//! with `FencingToken` epoch enforcement in `BEGIN IMMEDIATE` transactions.

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zerogrok_proto::{
    fnv1a_64, CompensationSpec, FencingToken, HandoffEnvelope, ObjectiveGate, SideEffectClass,
    SlotStatus, SupervisionStrategy, TaskContract,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSlotRow {
    pub slot_id: String,
    pub root_run_id: String,
    pub parent_run_id: Option<String>,
    pub parent_slot_id: Option<String>,
    pub bot_id: String,
    pub task_prompt: String,
    pub contract_version: u32,
    pub current_epoch: u32,
    pub max_epochs: u32,
    pub depends_on_slots: Vec<String>,
    pub supervision: SupervisionStrategy,
    pub state: SlotStatus,
    pub active_run_id: Option<String>,
    pub resolved_handoff: Option<HandoffEnvelope>,
}

impl TaskSlotRow {
    pub fn fencing_token(&self) -> FencingToken {
        FencingToken {
            slot_id_hash: fnv1a_64(&self.slot_id),
            contract_version: self.contract_version,
            epoch: self.current_epoch,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxMessage {
    pub event_id: String,
    pub target_run_id: String,
    pub target_slot_id: Option<String>,
    pub source_slot_id: String,
    pub contract_version: u32,
    pub epoch: u32,
    pub source_run_id: String,
    pub msg_kind: String,
    pub payload: serde_json::Value,
    pub status: String,
}

fn parse_slot_status(s: &str) -> SlotStatus {
    match s {
        "pending" => SlotStatus::Pending,
        "running" => SlotStatus::Running,
        "hot_swapping" => SlotStatus::HotSwapping,
        "completed" => SlotStatus::Completed,
        "failed_recoverable" => SlotStatus::FailedRecoverable,
        _ => SlotStatus::FailedTerminal,
    }
}

fn side_effect_str(c: SideEffectClass) -> &'static str {
    match c {
        SideEffectClass::ReadOnly => "ReadOnly",
        SideEffectClass::Idempotent => "Idempotent",
        SideEffectClass::Compensatable => "Compensatable",
        SideEffectClass::Irreversible => "Irreversible",
    }
}

fn parse_side_effect(s: &str) -> SideEffectClass {
    match s {
        "ReadOnly" => SideEffectClass::ReadOnly,
        "Compensatable" => SideEffectClass::Compensatable,
        "Irreversible" => SideEffectClass::Irreversible,
        _ => SideEffectClass::Idempotent,
    }
}

fn sup_str(s: SupervisionStrategy) -> &'static str {
    match s {
        SupervisionStrategy::OneForOne => "one_for_one",
        SupervisionStrategy::RestForOne => "rest_for_one",
    }
}

#[derive(Debug)]
pub enum StoreGuardError {
    StaleFencingToken { expected: FencingToken, got: FencingToken },
    NotFound(String),
    Invariant(String),
    Sqlite(rusqlite::Error),
}

impl From<rusqlite::Error> for StoreGuardError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Sqlite(value)
    }
}

impl std::fmt::Display for StoreGuardError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::StaleFencingToken { expected, got } => {
                write!(f, "STALE_FENCING_TOKEN: expected {:?}, got {:?}", expected, got)
            }
            Self::NotFound(msg) | Self::Invariant(msg) => write!(f, "{msg}"),
            Self::Sqlite(e) => write!(f, "sqlite error: {e}"),
        }
    }
}

pub fn insert_contract_and_slot_tx(
    tx: &Transaction<'_>,
    slot_id: &str,
    root_run_id: &str,
    parent_run_id: Option<&str>,
    parent_slot_id: Option<&str>,
    bot_id: &str,
    task_prompt: &str,
    contract: &TaskContract,
    depends_on_slots: &[String],
    supervision: SupervisionStrategy,
    max_epochs: u32,
    now_ms: i64,
) -> Result<FencingToken, StoreGuardError> {
    if contract.side_effect_class == SideEffectClass::ReadOnly && !contract.write_scope_globs.is_empty() {
        return Err(StoreGuardError::Invariant(
            "ReadOnly contract cannot specify writeScopeGlobs".to_string(),
        ));
    }
    if contract.side_effect_class == SideEffectClass::Compensatable && contract.compensation_cmd.is_none() {
        return Err(StoreGuardError::Invariant(
            "Compensatable contract requires compensationCmd".to_string(),
        ));
    }
    if let Some(p_run) = parent_run_id {
        let p_meta: Option<(String, String, Option<String>)> = tx
            .query_row(
                "SELECT status, root_run_id, slot_id FROM bot_runs WHERE run_id = ?1",
                params![p_run],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        match p_meta {
            Some((status, p_root, p_slot)) => {
                if status != "running" && status != "waiting_on_slots" {
                    return Err(StoreGuardError::Invariant(format!(
                        "parent run {p_run} is in terminal state {status}"
                    )));
                }
                if p_root != root_run_id {
                    return Err(StoreGuardError::Invariant(format!(
                        "parent run {p_run} belongs to root `{p_root}`, not `{root_run_id}`"
                    )));
                }
                if let (Some(given_ps), Some(actual_ps)) = (parent_slot_id, p_slot.as_deref()) {
                    if given_ps != actual_ps {
                        return Err(StoreGuardError::Invariant(format!(
                            "parentSlotId `{given_ps}` mismatches parent run slot `{actual_ps}`"
                        )));
                    }
                }
            }
            None => {
                return Err(StoreGuardError::NotFound(format!("parent run {p_run} not found")));
            }
        }
    }

    if !depends_on_slots.is_empty() {
        validate_slot_dependencies_tx(tx, root_run_id, slot_id, depends_on_slots)?;
    }

    let contract_id = format!("ctr-{}", Uuid::new_v4());
    tx.execute(
        "INSERT INTO task_contracts (
          contract_id, slot_id, contract_version, goal_spec, write_scope_globs_json,
          forbidden_globs_json, side_effect_class, compensation_spec_json,
          objective_gates_json, required_fields_json, require_mcp_handoff, created_at_ms
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            contract_id,
            slot_id,
            contract.contract_version as i64,
            contract.goal_spec,
            serde_json::to_string(&contract.write_scope_globs).unwrap_or_else(|_| "[]".to_string()),
            serde_json::to_string(&contract.forbidden_patterns).unwrap_or_else(|_| "[]".to_string()),
            side_effect_str(contract.side_effect_class),
            contract
                .compensation_cmd
                .as_ref()
                .and_then(|c| serde_json::to_string(c).ok()),
            serde_json::to_string(&contract.objective_gates).unwrap_or_else(|_| "[]".to_string()),
            serde_json::to_string(&contract.required_output_fields).unwrap_or_else(|_| "[]".to_string()),
            if contract.require_mcp_handoff { 1i64 } else { 0i64 },
            now_ms,
        ],
    )?;

    tx.execute(
        "INSERT INTO task_slots (
          slot_id, root_run_id, parent_run_id, parent_slot_id, bot_id, task_prompt,
          contract_version, current_epoch, max_epochs, depends_on_slots_json,
          supervision_strategy, state, created_at_ms, updated_at_ms
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9, ?10, 'pending', ?11, ?11)",
        params![
            slot_id,
            root_run_id,
            parent_run_id,
            parent_slot_id,
            bot_id,
            task_prompt,
            contract.contract_version as i64,
            max_epochs as i64,
            serde_json::to_string(depends_on_slots).unwrap_or_else(|_| "[]".to_string()),
            sup_str(supervision),
            now_ms,
        ],
    )?;

    Ok(FencingToken {
        slot_id_hash: fnv1a_64(slot_id),
        contract_version: contract.contract_version,
        epoch: 1,
    })
}

pub fn bind_slot_active_run_tx(
    tx: &Transaction<'_>,
    slot_id: &str,
    fencing: FencingToken,
    run_id: &str,
    now_ms: i64,
) -> Result<(), StoreGuardError> {
    let slot = get_slot_tx(tx, slot_id)?
        .ok_or_else(|| StoreGuardError::NotFound(format!("slot {slot_id} not found")))?;
    let expected = slot.fencing_token();
    if expected != fencing {
        return Err(StoreGuardError::StaleFencingToken {
            expected,
            got: fencing,
        });
    }
    tx.execute(
        "UPDATE task_slots SET state = 'running', active_run_id = ?2, updated_at_ms = ?3 WHERE slot_id = ?1",
        params![slot_id, run_id, now_ms],
    )?;
    Ok(())
}

/// Atomically increments epoch, supersedes older run and mailbox entries, and binds the hot-swapped target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HotSwapCasOutcome {
    pub fencing: FencingToken,
    pub old_run_id: Option<String>,
    pub relinked_child_run_ids: Vec<String>,
}

pub fn hot_swap_slot_tx(
    tx: &Transaction<'_>,
    slot_id: &str,
    new_bot_id: Option<&str>,
    new_task_prompt: Option<&str>,
    next_run_id: &str,
    now_ms: i64,
) -> Result<HotSwapCasOutcome, StoreGuardError> {
    hot_swap_slot_cas_tx(tx, slot_id, None, new_bot_id, new_task_prompt, next_run_id, now_ms)
}

/// CAS-protected hot-swap verifying `expected_epoch` (when provided) before advancing `current_epoch`,
/// and atomically re-linking direct child runs/slots/mailboxes from `old_run_id` to `next_run_id`.
pub fn hot_swap_slot_cas_tx(
    tx: &Transaction<'_>,
    slot_id: &str,
    expected_epoch: Option<u32>,
    new_bot_id: Option<&str>,
    new_task_prompt: Option<&str>,
    next_run_id: &str,
    now_ms: i64,
) -> Result<HotSwapCasOutcome, StoreGuardError> {
    let slot = get_slot_tx(tx, slot_id)?
        .ok_or_else(|| StoreGuardError::NotFound(format!("slot {slot_id} not found")))?;
    if slot.state == SlotStatus::FailedTerminal {
        return Err(StoreGuardError::Invariant(format!(
            "cannot hot-swap failed_terminal slot {slot_id}"
        )));
    }
    if let Some(exp) = expected_epoch {
        if slot.current_epoch != exp {
            let expected_tok = slot.fencing_token();
            return Err(StoreGuardError::StaleFencingToken {
                expected: expected_tok,
                got: FencingToken {
                    slot_id_hash: expected_tok.slot_id_hash,
                    contract_version: expected_tok.contract_version,
                    epoch: exp,
                },
            });
        }
    }
    if slot.current_epoch >= slot.max_epochs {
        return Err(StoreGuardError::Invariant(format!(
            "slot {slot_id} exhausted maxEpochs ({})",
            slot.max_epochs
        )));
    }
    let old_run_id = slot.active_run_id.clone();
    let new_epoch = slot.current_epoch + 1;
    let bot = new_bot_id.unwrap_or(&slot.bot_id);
    let task = new_task_prompt.unwrap_or(&slot.task_prompt);
    let mut relinked_child_run_ids = Vec::new();

    if let Some(ref old_rid) = old_run_id {
        {
            let mut stmt = tx.prepare(
                "SELECT run_id FROM bot_runs WHERE parent_run_id = ?1 ORDER BY started_at_ms ASC",
            )?;
            let rows = stmt.query_map(params![old_rid], |row| row.get::<_, String>(0))?;
            for row in rows {
                relinked_child_run_ids.push(row?);
            }
        }
        tx.execute(
            "UPDATE bot_runs
             SET superseded_by_run_id = ?2,
                 status = CASE WHEN status IN ('running','waiting_on_slots') THEN 'cancelled' ELSE status END,
                 finished_at_ms = COALESCE(finished_at_ms, ?3),
                 updated_at_ms = ?3
             WHERE run_id = ?1",
            params![old_rid, next_run_id, now_ms],
        )?;
        tx.execute(
            "UPDATE bot_runs SET parent_run_id = ?2, updated_at_ms = ?3 WHERE parent_run_id = ?1",
            params![old_rid, next_run_id, now_ms],
        )?;
        tx.execute(
            "UPDATE task_slots SET parent_run_id = ?2, updated_at_ms = ?3 WHERE parent_run_id = ?1",
            params![old_rid, next_run_id, now_ms],
        )?;
        tx.execute(
            "UPDATE dependency_mailbox SET target_run_id = ?2 WHERE target_run_id = ?1 AND status = 'pending'",
            params![old_rid, next_run_id],
        )?;
    }
    tx.execute(
        "UPDATE dependency_mailbox SET status = 'superseded' WHERE source_slot_id = ?1 AND epoch < ?2 AND status = 'pending'",
        params![slot_id, new_epoch as i64],
    )?;
    tx.execute(
        "UPDATE task_slots
         SET bot_id = ?2,
             task_prompt = ?3,
             current_epoch = ?4,
             state = 'hot_swapping',
             active_run_id = ?5,
             resolved_handoff_json = NULL,
             updated_at_ms = ?6
         WHERE slot_id = ?1",
        params![slot_id, bot, task, new_epoch as i64, next_run_id, now_ms],
    )?;

    Ok(HotSwapCasOutcome {
        fencing: FencingToken {
            slot_id_hash: fnv1a_64(slot_id),
            contract_version: slot.contract_version,
            epoch: new_epoch,
        },
        old_run_id,
        relinked_child_run_ids,
    })
}

/// Resolves a slot and writes a `DependencyMailbox` message ONLY if `fencing` matches current non-terminal slot state.
pub fn resolve_slot_with_fencing_tx(
    tx: &Transaction<'_>,
    slot_id: &str,
    fencing: FencingToken,
    source_run_id: &str,
    handoff: &HandoffEnvelope,
    now_ms: i64,
) -> Result<Option<MailboxMessage>, StoreGuardError> {
    let slot = get_slot_tx(tx, slot_id)?
        .ok_or_else(|| StoreGuardError::NotFound(format!("slot {slot_id} not found")))?;
    let expected = slot.fencing_token();
    if expected != fencing {
        return Err(StoreGuardError::StaleFencingToken {
            expected,
            got: fencing,
        });
    }
    if matches!(slot.state, SlotStatus::Completed | SlotStatus::FailedTerminal) {
        return Err(StoreGuardError::Invariant(format!(
            "slot {slot_id} already in terminal state {:?}",
            slot.state
        )));
    }
    if let Some(ref act) = slot.active_run_id {
        if act != source_run_id {
            return Err(StoreGuardError::Invariant(format!(
                "slot {slot_id} active_run_id `{act}` mismatches `{source_run_id}`"
            )));
        }
    }
    let handoff_json = serde_json::to_string(handoff).unwrap_or_else(|_| "{}".to_string());
    tx.execute(
        "UPDATE task_slots SET state = 'completed', resolved_handoff_json = ?2, updated_at_ms = ?3 WHERE slot_id = ?1",
        params![slot_id, handoff_json, now_ms],
    )?;

    if let Some(target_run_id) = slot.parent_run_id.clone() {
        let msg_id = format!("mbx-{}", Uuid::new_v4());
        let payload = serde_json::to_value(handoff).unwrap_or(serde_json::Value::Null);
        let payload_str = payload.to_string();
        tx.execute(
            "INSERT INTO dependency_mailbox (
              event_id, target_run_id, target_slot_id, source_slot_id, contract_version,
              epoch, source_run_id, msg_kind, payload_json, status, created_at_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'SlotCompleted', ?8, 'pending', ?9)",
            params![
                msg_id,
                target_run_id,
                slot.parent_slot_id,
                slot_id,
                fencing.contract_version as i64,
                fencing.epoch as i64,
                source_run_id,
                payload_str,
                now_ms,
            ],
        )?;
        return Ok(Some(MailboxMessage {
            event_id: msg_id,
            target_run_id,
            target_slot_id: slot.parent_slot_id,
            source_slot_id: slot_id.to_string(),
            contract_version: fencing.contract_version,
            epoch: fencing.epoch,
            source_run_id: source_run_id.to_string(),
            msg_kind: "SlotCompleted".to_string(),
            payload,
            status: "pending".to_string(),
        }));
    }
    Ok(None)
}

pub fn mark_slot_failed_terminal_tx(
    tx: &Transaction<'_>,
    slot_id: &str,
    fencing: FencingToken,
    now_ms: i64,
) -> Result<Option<MailboxMessage>, StoreGuardError> {
    let slot = get_slot_tx(tx, slot_id)?
        .ok_or_else(|| StoreGuardError::NotFound(format!("slot {slot_id} not found")))?;
    let expected = slot.fencing_token();
    if expected != fencing {
        return Err(StoreGuardError::StaleFencingToken {
            expected,
            got: fencing,
        });
    }
    if matches!(slot.state, SlotStatus::Completed | SlotStatus::FailedTerminal) {
        return Err(StoreGuardError::Invariant(format!(
            "slot {slot_id} already in terminal state {:?}",
            slot.state
        )));
    }
    tx.execute(
        "UPDATE task_slots SET state = 'failed_terminal', updated_at_ms = ?2 WHERE slot_id = ?1",
        params![slot_id, now_ms],
    )?;
    if let Some(target_run_id) = slot.parent_run_id.clone() {
        let msg_id = format!("mbx-{}", Uuid::new_v4());
        let payload = serde_json::json!({ "slotId": slot_id, "epoch": fencing.epoch, "status": "failed_terminal" });
        let payload_str = payload.to_string();
        tx.execute(
            "INSERT INTO dependency_mailbox (
              event_id, target_run_id, target_slot_id, source_slot_id, contract_version,
              epoch, source_run_id, msg_kind, payload_json, status, created_at_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'SlotFailedTerminal', ?8, 'pending', ?9)",
            params![
                msg_id,
                target_run_id,
                slot.parent_slot_id,
                slot_id,
                fencing.contract_version as i64,
                fencing.epoch as i64,
                slot.active_run_id.clone().unwrap_or_default(),
                payload_str,
                now_ms,
            ],
        )?;
        return Ok(Some(MailboxMessage {
            event_id: msg_id,
            target_run_id,
            target_slot_id: slot.parent_slot_id,
            source_slot_id: slot_id.to_string(),
            contract_version: fencing.contract_version,
            epoch: fencing.epoch,
            source_run_id: slot.active_run_id.unwrap_or_default(),
            msg_kind: "SlotFailedTerminal".to_string(),
            payload,
            status: "pending".to_string(),
        }));
    }
    Ok(None)
}

/// Delivers an idempotent `ContractEscalation` mailbox message to the upstream parent run when `Irreversible` blocks auto-swap.
pub fn append_escalation_mailbox_tx(
    tx: &Transaction<'_>,
    slot_id: &str,
    reason: &str,
    now_ms: i64,
) -> Result<Option<MailboxMessage>, StoreGuardError> {
    let slot = get_slot_tx(tx, slot_id)?
        .ok_or_else(|| StoreGuardError::NotFound(format!("slot {slot_id} not found")))?;
    let Some(target_run_id) = slot.parent_run_id.clone() else {
        return Ok(None);
    };
    let existing: i64 = tx.query_row(
        "SELECT COUNT(1) FROM dependency_mailbox
         WHERE source_slot_id = ?1 AND epoch = ?2 AND msg_kind = 'ContractEscalation'",
        params![slot_id, slot.current_epoch as i64],
        |r| r.get(0),
    )?;
    if existing > 0 {
        return Ok(None);
    }
    let msg_id = format!("mbx-{}", Uuid::new_v4());
    let payload = serde_json::json!({
        "slotId": slot_id,
        "epoch": slot.current_epoch,
        "reason": reason,
        "sideEffectClass": "Irreversible"
    });
    let payload_str = payload.to_string();
    tx.execute(
        "INSERT INTO dependency_mailbox (
          event_id, target_run_id, target_slot_id, source_slot_id, contract_version,
          epoch, source_run_id, msg_kind, payload_json, status, created_at_ms
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'ContractEscalation', ?8, 'pending', ?9)",
        params![
            msg_id,
            target_run_id,
            slot.parent_slot_id,
            slot_id,
            slot.contract_version as i64,
            slot.current_epoch as i64,
            slot.active_run_id.clone().unwrap_or_default(),
            payload_str,
            now_ms,
        ],
    )?;
    Ok(Some(MailboxMessage {
        event_id: msg_id,
        target_run_id,
        target_slot_id: slot.parent_slot_id,
        source_slot_id: slot_id.to_string(),
        contract_version: slot.contract_version,
        epoch: slot.current_epoch,
        source_run_id: slot.active_run_id.unwrap_or_default(),
        msg_kind: "ContractEscalation".to_string(),
        payload,
        status: "pending".to_string(),
    }))
}

/// Atomically cancels `run_id` (if active/waiting) AND converges its owning `task_slot` to `failed_terminal`
/// even when the run already failed an earlier attempt (`epoch < max_epochs`) and was awaiting coordinator decision.
pub fn cancel_run_and_slot_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    reason: &str,
    now_ms: i64,
) -> Result<(bool, Option<(String, u32, Option<MailboxMessage>)>), StoreGuardError> {
    let changed = crate::runs_repo::cancel_run_tx(tx, run_id, reason, now_ms)?;
    let slot_id_opt: Option<String> = tx
        .query_row("SELECT slot_id FROM bot_runs WHERE run_id = ?1", params![run_id], |r| r.get(0))
        .optional()?
        .flatten();
    if let Some(slot_id) = slot_id_opt {
        if let Some(slot) = get_slot_tx(tx, &slot_id)? {
            if slot.active_run_id.as_deref() == Some(run_id)
                && !matches!(slot.state, SlotStatus::Completed | SlotStatus::FailedTerminal)
            {
                let fencing = slot.fencing_token();
                let mbx = mark_slot_failed_terminal_tx(tx, &slot_id, fencing, now_ms)?;
                return Ok((changed > 0, Some((slot_id, fencing.epoch, mbx))));
            }
        }
    }
    Ok((changed > 0, None))
}

pub fn has_any_children_or_pending_mailbox(
    conn: &Connection,
    parent_run_id: &str,
) -> rusqlite::Result<bool> {
    let exists: i64 = conn.query_row(
        "SELECT CASE
           WHEN EXISTS(SELECT 1 FROM task_slots WHERE parent_run_id = ?1)
             OR EXISTS(SELECT 1 FROM dependency_mailbox WHERE target_run_id = ?1 AND status = 'pending')
           THEN 1 ELSE 0 END",
        params![parent_run_id],
        |r| r.get(0),
    )?;
    Ok(exists != 0)
}

/// Unconditionally transitions `slot_id` (even if previously `Completed` before an upstream `RestForOne` invalidation
/// or failed Saga) into `failed_terminal`, clearing stale handoffs, superseding older mailbox entries, and posting `SlotFailedTerminal`.
pub fn force_slot_failed_terminal_tx(
    tx: &Transaction<'_>,
    slot_id: &str,
    run_id: &str,
    reason: &str,
    now_ms: i64,
) -> Result<Option<(TaskSlotRow, Option<MailboxMessage>)>, StoreGuardError> {
    let Some(slot) = get_slot_tx(tx, slot_id)? else {
        return Ok(None);
    };
    if !run_id.is_empty() {
        let _ = crate::runs_repo::finalize_run_tx(
            tx,
            run_id,
            zerogrok_proto::RunStatus::Failed,
            None,
            "",
            Some(reason),
            None,
            None,
            None,
            now_ms,
        )?;
    }
    if slot.state == SlotStatus::FailedTerminal {
        return Ok(Some((slot, None)));
    }
    tx.execute(
        "UPDATE task_slots SET state = 'failed_terminal', resolved_handoff_json = NULL, updated_at_ms = ?2 WHERE slot_id = ?1",
        params![slot_id, now_ms],
    )?;
    tx.execute(
        "UPDATE dependency_mailbox SET status = 'superseded' WHERE source_slot_id = ?1 AND status = 'pending'",
        params![slot_id],
    )?;
    let mbx = if let Some(ref target_run_id) = slot.parent_run_id {
        let msg_id = format!("mbx-{}", Uuid::new_v4());
        let payload = serde_json::json!({
            "slotId": slot_id,
            "epoch": slot.current_epoch,
            "status": "failed_terminal",
            "reason": reason
        });
        let payload_str = payload.to_string();
        tx.execute(
            "INSERT INTO dependency_mailbox (
              event_id, target_run_id, target_slot_id, source_slot_id, contract_version,
              epoch, source_run_id, msg_kind, payload_json, status, created_at_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'SlotFailedTerminal', ?8, 'pending', ?9)",
            params![
                msg_id,
                target_run_id,
                slot.parent_slot_id,
                slot_id,
                slot.contract_version as i64,
                slot.current_epoch as i64,
                run_id,
                payload_str,
                now_ms,
            ],
        )?;
        Some(MailboxMessage {
            event_id: msg_id,
            target_run_id: target_run_id.clone(),
            target_slot_id: slot.parent_slot_id.clone(),
            source_slot_id: slot_id.to_string(),
            contract_version: slot.contract_version,
            epoch: slot.current_epoch,
            source_run_id: run_id.to_string(),
            msg_kind: "SlotFailedTerminal".into(),
            payload,
            status: "pending".into(),
        })
    } else {
        None
    };
    Ok(Some((slot, mbx)))
}

pub fn get_slot(conn: &Connection, slot_id: &str) -> rusqlite::Result<Option<TaskSlotRow>> {
    conn.query_row(
        "SELECT slot_id, root_run_id, parent_run_id, parent_slot_id, bot_id, task_prompt,
                contract_version, current_epoch, max_epochs, depends_on_slots_json,
                supervision_strategy, state, active_run_id, resolved_handoff_json
         FROM task_slots WHERE slot_id = ?1",
        params![slot_id],
        map_slot_row,
    )
    .optional()
}

pub fn get_slot_tx(tx: &Transaction<'_>, slot_id: &str) -> rusqlite::Result<Option<TaskSlotRow>> {
    tx.query_row(
        "SELECT slot_id, root_run_id, parent_run_id, parent_slot_id, bot_id, task_prompt,
                contract_version, current_epoch, max_epochs, depends_on_slots_json,
                supervision_strategy, state, active_run_id, resolved_handoff_json
         FROM task_slots WHERE slot_id = ?1",
        params![slot_id],
        map_slot_row,
    )
    .optional()
}

pub fn list_slots_by_root(conn: &Connection, root_run_id: &str) -> rusqlite::Result<Vec<TaskSlotRow>> {
    let mut stmt = conn.prepare(
        "SELECT slot_id, root_run_id, parent_run_id, parent_slot_id, bot_id, task_prompt,
                contract_version, current_epoch, max_epochs, depends_on_slots_json,
                supervision_strategy, state, active_run_id, resolved_handoff_json
         FROM task_slots WHERE root_run_id = ?1 ORDER BY created_at_ms ASC",
    )?;
    let rows = stmt.query_map(params![root_run_id], map_slot_row)?;
    rows.collect()
}

pub fn get_contract(
    conn: &Connection,
    slot_id: &str,
    contract_version: u32,
) -> rusqlite::Result<Option<TaskContract>> {
    conn.query_row(
        "SELECT contract_version, goal_spec, write_scope_globs_json, forbidden_globs_json,
                side_effect_class, compensation_spec_json, objective_gates_json, required_fields_json,
                require_mcp_handoff
         FROM task_contracts WHERE slot_id = ?1 AND contract_version = ?2",
        params![slot_id, contract_version as i64],
        |row| {
            let ver: i64 = row.get(0)?;
            let goal_spec: String = row.get(1)?;
            let write_json: String = row.get(2)?;
            let forbid_json: String = row.get(3)?;
            let se_str: String = row.get(4)?;
            let comp_json: Option<String> = row.get(5)?;
            let gates_json: String = row.get(6)?;
            let req_json: String = row.get(7)?;
            let req_mcp: i64 = row.get(8)?;
            Ok(TaskContract {
                contract_version: ver as u32,
                goal_spec,
                write_scope_globs: serde_json::from_str(&write_json).unwrap_or_default(),
                forbidden_patterns: serde_json::from_str(&forbid_json).unwrap_or_default(),
                side_effect_class: parse_side_effect(&se_str),
                compensation_cmd: comp_json
                    .and_then(|s| serde_json::from_str::<CompensationSpec>(&s).ok()),
                objective_gates: serde_json::from_str::<Vec<ObjectiveGate>>(&gates_json)
                    .unwrap_or_default(),
                required_output_fields: serde_json::from_str(&req_json).unwrap_or_default(),
                require_mcp_handoff: req_mcp != 0,
                ..Default::default()
            })
        },
    )
    .optional()
}

pub fn claim_pending_mailbox_tx(
    tx: &Transaction<'_>,
    target_run_id: &str,
    now_ms: i64,
) -> rusqlite::Result<Vec<MailboxMessage>> {
    let mut stmt = tx.prepare(
        "SELECT event_id, target_run_id, target_slot_id, source_slot_id, contract_version,
                epoch, source_run_id, msg_kind, payload_json, status
         FROM dependency_mailbox
         WHERE target_run_id = ?1 AND status = 'pending'
         ORDER BY created_at_ms ASC",
    )?;
    let msgs: Vec<MailboxMessage> = stmt
        .query_map(params![target_run_id], |r| {
            let ver: i64 = r.get(4)?;
            let epoch: i64 = r.get(5)?;
            let payload_str: String = r.get(8)?;
            Ok(MailboxMessage {
                event_id: r.get(0)?,
                target_run_id: r.get(1)?,
                target_slot_id: r.get(2)?,
                source_slot_id: r.get(3)?,
                contract_version: ver as u32,
                epoch: epoch as u32,
                source_run_id: r.get(6)?,
                msg_kind: r.get(7)?,
                payload: serde_json::from_str(&payload_str).unwrap_or(serde_json::Value::Null),
                status: r.get(9)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    for msg in &msgs {
        tx.execute(
            "UPDATE dependency_mailbox SET status = 'delivered', delivered_at_ms = ?2 WHERE event_id = ?1",
            params![msg.event_id, now_ms],
        )?;
    }
    Ok(msgs)
}

pub fn mark_slot_running_tx(
    tx: &Transaction<'_>,
    slot_id: &str,
    fencing: FencingToken,
    run_id: &str,
    now_ms: i64,
) -> Result<(), StoreGuardError> {
    let slot = get_slot_tx(tx, slot_id)?
        .ok_or_else(|| StoreGuardError::NotFound(format!("slot {slot_id} not found")))?;
    let expected = slot.fencing_token();
    if expected != fencing {
        return Err(StoreGuardError::StaleFencingToken {
            expected,
            got: fencing,
        });
    }
    if matches!(
        slot.state,
        SlotStatus::Completed | SlotStatus::FailedTerminal | SlotStatus::FailedRecoverable
    ) {
        return Err(StoreGuardError::Invariant(format!(
            "slot {slot_id} is already settled ({:?})",
            slot.state
        )));
    }
    if slot.active_run_id.as_deref() != Some(run_id) {
        return Err(StoreGuardError::Invariant(format!(
            "slot {slot_id} active_run_id {:?} does not match run {run_id}",
            slot.active_run_id
        )));
    }
    let run_status: Option<String> = tx
        .query_row(
            "SELECT status FROM bot_runs WHERE run_id = ?1",
            params![run_id],
            |r| r.get(0),
        )
        .optional()?;
    if !matches!(run_status.as_deref(), Some("running") | Some("waiting_on_slots")) {
        return Err(StoreGuardError::Invariant(format!(
            "run {run_id} is not runnable ({:?})",
            run_status
        )));
    }
    let changed = tx.execute(
        "UPDATE task_slots SET state = 'running', active_run_id = ?2, updated_at_ms = ?3 WHERE slot_id = ?1 AND state IN ('pending', 'running', 'hot_swapping')",
        params![slot_id, run_id, now_ms],
    )?;
    if changed == 0 {
        return Err(StoreGuardError::Invariant(format!(
            "slot {slot_id} transitioned away from runnable state before mark_slot_running_tx"
        )));
    }
    Ok(())
}

/// Atomically settles a `waiting_on_slots` parent run, verifies zero active child slots,
/// claims its pending mailbox messages, and activates the resumed parent run inside one `BEGIN IMMEDIATE` transaction.
pub fn resume_waiting_parent_tx(
    tx: &Transaction<'_>,
    parent_run_id: &str,
    parent_slot_id: &str,
    next_epoch: u32,
    resume_run_id: &str,
    parent_rec: &crate::runs_repo::NewRunRecord,
    now_ms: i64,
) -> Result<Vec<MailboxMessage>, StoreGuardError> {
    let parent_meta: Option<(String, Option<String>)> = tx
        .query_row(
            "SELECT status, native_session_id FROM bot_runs WHERE run_id = ?1",
            params![parent_run_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((parent_status, parent_session_id)) = parent_meta else {
        return Ok(Vec::new());
    };
    if parent_status != "waiting_on_slots" {
        return Ok(Vec::new());
    }

    let parent_slot = get_slot_tx(tx, parent_slot_id)?
        .ok_or_else(|| StoreGuardError::NotFound(format!("parent slot {parent_slot_id} not found")))?;
    if matches!(parent_slot.state, SlotStatus::Completed | SlotStatus::FailedTerminal) {
        return Err(StoreGuardError::Invariant(format!(
            "cannot resume terminal parent slot {parent_slot_id} ({:?})",
            parent_slot.state
        )));
    }

    let active_children: i64 = tx.query_row(
        "SELECT COUNT(1) FROM task_slots WHERE parent_run_id = ?1 AND state IN ('pending','running','hot_swapping')",
        params![parent_run_id],
        |r| r.get(0),
    )?;
    if active_children > 0 {
        return Ok(Vec::new());
    }

    let claimed = claim_pending_mailbox_tx(tx, parent_run_id, now_ms)?;
    if claimed.is_empty() {
        return Ok(Vec::new());
    }

    // Close the old suspended run row so tree retention never leaks it as permanently active.
    tx.execute(
        "UPDATE bot_runs
         SET status = 'completed',
             superseded_by_run_id = ?2,
             finished_at_ms = COALESCE(finished_at_ms, ?3),
             duration_ms = MAX(0, ?3 - started_at_ms),
             updated_at_ms = ?3
         WHERE run_id = ?1 AND status = 'waiting_on_slots'",
        params![parent_run_id, resume_run_id, now_ms],
    )?;

    activate_resumed_slot_tx(tx, parent_slot_id, next_epoch, resume_run_id, now_ms)?;
    crate::runs_repo::insert_run_tx(tx, parent_rec)?;
    if let Some(ref sid) = parent_session_id {
        crate::runs_repo::update_run_pid_and_session(tx, resume_run_id, None, Some(sid), None, now_ms)?;
    }
    Ok(claimed)
}

pub fn activate_resumed_slot_tx(
    tx: &Transaction<'_>,
    slot_id: &str,
    next_epoch: u32,
    resume_run_id: &str,
    now_ms: i64,
) -> Result<(), StoreGuardError> {
    let changed = tx.execute(
        "UPDATE task_slots
         SET current_epoch = ?2, state = 'running', active_run_id = ?3, updated_at_ms = ?4
         WHERE slot_id = ?1 AND state NOT IN ('completed','failed_terminal')",
        params![slot_id, next_epoch as i64, resume_run_id, now_ms],
    )?;
    if changed == 0 {
        return Err(StoreGuardError::Invariant(format!(
            "cannot activate resumed slot {slot_id}: missing or already terminal"
        )));
    }
    Ok(())
}

fn validate_slot_dependencies_tx(
    tx: &Transaction<'_>,
    root_run_id: &str,
    slot_id: &str,
    depends_on_slots: &[String],
) -> Result<(), StoreGuardError> {
    if depends_on_slots.iter().any(|d| d == slot_id) {
        return Err(StoreGuardError::Invariant(format!(
            "slot `{slot_id}` cannot depend on itself"
        )));
    }
    let existing = list_slots_by_root(tx, root_run_id)?;
    let mut graph: std::collections::HashMap<String, Vec<String>> = existing
        .into_iter()
        .map(|s| (s.slot_id, s.depends_on_slots))
        .collect();
    for dep in depends_on_slots {
        if !graph.contains_key(dep) {
            return Err(StoreGuardError::NotFound(format!(
                "dependsOnSlots target `{dep}` not found in root `{root_run_id}`"
            )));
        }
    }
    graph.insert(slot_id.to_string(), depends_on_slots.to_vec());

    // 3-color DFS cycle check (0 = unvisited, 1 = visiting, 2 = done)
    let mut state: std::collections::HashMap<String, u8> = std::collections::HashMap::new();
    fn has_cycle(
        node: &str,
        graph: &std::collections::HashMap<String, Vec<String>>,
        state: &mut std::collections::HashMap<String, u8>,
    ) -> bool {
        match state.get(node).copied().unwrap_or(0) {
            1 => return true,
            2 => return false,
            _ => {}
        }
        state.insert(node.to_string(), 1);
        if let Some(deps) = graph.get(node) {
            for next in deps {
                if has_cycle(next, graph, state) {
                    return true;
                }
            }
        }
        state.insert(node.to_string(), 2);
        false
    }
    for key in graph.keys() {
        if has_cycle(key, &graph, &mut state) {
            return Err(StoreGuardError::Invariant(format!(
                "dependency cycle detected involving slot `{slot_id}`"
            )));
        }
    }
    Ok(())
}

pub fn count_active_child_slots(conn: &Connection, parent_run_id: &str) -> rusqlite::Result<i64> {
    conn.query_row(
        "SELECT COUNT(1) FROM task_slots WHERE parent_run_id = ?1 AND state IN ('pending','running','hot_swapping')",
        params![parent_run_id],
        |r| r.get(0),
    )
}

fn map_slot_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<TaskSlotRow> {
    let ver: i64 = r.get(6)?;
    let epoch: i64 = r.get(7)?;
    let max_epochs: i64 = r.get(8)?;
    let deps_json: String = r.get(9)?;
    let sup_s: String = r.get(10)?;
    let state_s: String = r.get(11)?;
    let handoff_json: Option<String> = r.get(13)?;
    Ok(TaskSlotRow {
        slot_id: r.get(0)?,
        root_run_id: r.get(1)?,
        parent_run_id: r.get(2)?,
        parent_slot_id: r.get(3)?,
        bot_id: r.get(4)?,
        task_prompt: r.get(5)?,
        contract_version: ver as u32,
        current_epoch: epoch as u32,
        max_epochs: max_epochs as u32,
        depends_on_slots: serde_json::from_str(&deps_json).unwrap_or_default(),
        supervision: if sup_s == "rest_for_one" {
            SupervisionStrategy::RestForOne
        } else {
            SupervisionStrategy::OneForOne
        },
        state: parse_slot_status(&state_s),
        active_run_id: r.get(12)?,
        resolved_handoff: handoff_json.and_then(|s| serde_json::from_str(&s).ok()),
    })
}
