//! Table-scoped repository for `bot_runs` and active-tree retention eviction.

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use zerogrok_proto::{HandoffEnvelope, IsolationMode, MergeStatus, RunStatus, RunTelemetry};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewRunRecord {
    pub run_id: String,
    pub bot_id: String,
    pub bot_name: String,
    pub agent: String,
    pub permission_mode: String,
    pub cwd: String,
    pub canonical_cwd: Option<String>,
    pub cwd_identity: Option<String>,
    pub sandbox_dir: Option<String>,
    pub isolation_mode: IsolationMode,
    pub task: String,
    pub parent_run_id: Option<String>,
    pub sync_peer_call: bool,
    pub root_run_id: String,
    pub slot_id: Option<String>,
    pub epoch: Option<u32>,
    pub now_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotRunRow {
    pub run_id: String,
    pub bot_id: String,
    pub bot_name: String,
    pub agent: String,
    pub permission_mode: String,
    pub cwd: String,
    pub sandbox_dir: Option<String>,
    pub isolation_mode: String,
    pub merge_status: Option<String>,
    pub task: String,
    pub status: String,
    pub exit_code: Option<i32>,
    pub output_preview: String,
    pub error: Option<String>,
    pub native_session_id: Option<String>,
    pub session_file_path: Option<String>,
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    pub duration_ms: Option<i64>,
    pub last_activity_at_ms: i64,
    pub last_progress: Option<String>,
    pub pid: Option<i64>,
    pub parent_run_id: Option<String>,
    pub root_run_id: String,
    pub slot_id: Option<String>,
    pub epoch: Option<u32>,
    pub superseded_by_run_id: Option<String>,
    pub handoff: Option<HandoffEnvelope>,
    pub telemetry: Option<RunTelemetry>,
}

pub fn status_str(status: RunStatus) -> &'static str {
    match status {
        RunStatus::Running => "running",
        RunStatus::WaitingOnSlots => "waiting_on_slots",
        RunStatus::Completed => "completed",
        RunStatus::Failed => "failed",
        RunStatus::Denied => "denied",
        RunStatus::Timeout => "timeout",
        RunStatus::Cancelled => "cancelled",
    }
}

pub fn isolation_str(mode: IsolationMode) -> &'static str {
    match mode {
        IsolationMode::Cow => "cow",
        IsolationMode::Shared => "shared",
        IsolationMode::Readonly => "readonly",
    }
}

pub fn merge_status_str(status: MergeStatus) -> &'static str {
    match status {
        MergeStatus::Pending => "pending",
        MergeStatus::Queued => "queued",
        MergeStatus::Merged => "merged",
        MergeStatus::Conflict => "conflict",
        MergeStatus::GateFailed => "gate_failed",
        MergeStatus::Skipped => "skipped",
    }
}

pub fn insert_run_tx(tx: &Transaction<'_>, rec: &NewRunRecord) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO bot_runs (
          run_id, bot_id, bot_name, agent, permission_mode, cwd, canonical_cwd, cwd_identity,
          sandbox_dir, isolation_mode, merge_status, task, status, output_preview,
          started_at_ms, last_activity_at_ms, semantic_activity_ms,
          parent_run_id, sync_peer_call, root_run_id, slot_id, epoch, updated_at_ms
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'running', '', ?13, ?13, ?13, ?14, ?15, ?16, ?17, ?18, ?13)",
        params![
            rec.run_id,
            rec.bot_id,
            rec.bot_name,
            rec.agent,
            rec.permission_mode,
            rec.cwd,
            rec.canonical_cwd,
            rec.cwd_identity,
            rec.sandbox_dir,
            isolation_str(rec.isolation_mode),
            if rec.isolation_mode == IsolationMode::Cow { Some("pending") } else { None::<&str> },
            rec.task,
            rec.now_ms,
            rec.parent_run_id,
            if rec.sync_peer_call { 1i64 } else { 0i64 },
            rec.root_run_id,
            rec.slot_id,
            rec.epoch.map(|e| e as i64),
        ],
    )?;
    Ok(())
}

pub fn set_run_sandbox_dir(
    conn: &Connection,
    run_id: &str,
    sandbox_dir: &str,
    now_ms: i64,
) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE bot_runs SET sandbox_dir = ?2, updated_at_ms = ?3 WHERE run_id = ?1",
        params![run_id, sandbox_dir, now_ms],
    )?;
    Ok(())
}

pub fn update_run_pid_and_session(
    conn: &Connection,
    run_id: &str,
    pid: Option<i64>,
    native_session_id: Option<&str>,
    session_file_path: Option<&str>,
    now_ms: i64,
) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE bot_runs
         SET pid = COALESCE(?2, pid),
             native_session_id = COALESCE(?3, native_session_id),
             session_file_path = COALESCE(?4, session_file_path),
             last_activity_at_ms = ?5,
             updated_at_ms = ?5
         WHERE run_id = ?1",
        params![run_id, pid, native_session_id, session_file_path, now_ms],
    )?;
    Ok(())
}

pub fn touch_run_activity(
    conn: &Connection,
    run_id: &str,
    last_progress: Option<&str>,
    now_ms: i64,
) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE bot_runs
         SET last_activity_at_ms = ?3,
             semantic_activity_ms = ?3,
             last_progress = COALESCE(?2, last_progress),
             updated_at_ms = ?3
         WHERE run_id = ?1 AND status = 'running'",
        params![run_id, last_progress, now_ms],
    )?;
    Ok(())
}

pub fn update_run_telemetry_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    telemetry: &RunTelemetry,
    last_progress: Option<&str>,
    now_ms: i64,
) -> rusqlite::Result<()> {
    let tel_json = serde_json::to_string(telemetry).unwrap_or_else(|_| "{}".to_string());
    tx.execute(
        "UPDATE bot_runs
         SET telemetry_json = ?2,
             last_progress = COALESCE(?3, last_progress),
             last_activity_at_ms = ?4,
             updated_at_ms = ?4
         WHERE run_id = ?1",
        params![run_id, tel_json, last_progress, now_ms],
    )?;
    Ok(())
}

pub fn is_run_waiting_on_slots(conn: &Connection, run_id: &str) -> rusqlite::Result<bool> {
    let status: Option<String> = conn
        .query_row(
            "SELECT status FROM bot_runs WHERE run_id = ?1",
            params![run_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(status.as_deref() == Some("waiting_on_slots"))
}

pub fn mark_run_waiting_on_slots_tx(tx: &Transaction<'_>, run_id: &str, now_ms: i64) -> rusqlite::Result<usize> {
    tx.execute(
        "UPDATE bot_runs SET status = 'waiting_on_slots', updated_at_ms = ?2 WHERE run_id = ?1 AND status = 'running'",
        params![run_id, now_ms],
    )
}

pub fn cancel_run_tx(tx: &Transaction<'_>, run_id: &str, reason: &str, now_ms: i64) -> rusqlite::Result<usize> {
    tx.execute(
        "UPDATE bot_runs
         SET status = 'cancelled',
             error = ?2,
             finished_at_ms = COALESCE(finished_at_ms, ?3),
             duration_ms = MAX(0, ?3 - started_at_ms),
             updated_at_ms = ?3
         WHERE run_id = ?1 AND status IN ('running','waiting_on_slots')",
        params![run_id, reason, now_ms],
    )
}

pub fn finalize_run_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    status: RunStatus,
    exit_code: Option<i32>,
    output_preview: &str,
    error: Option<&str>,
    handoff: Option<&HandoffEnvelope>,
    telemetry: Option<&RunTelemetry>,
    merge_status: Option<MergeStatus>,
    now_ms: i64,
) -> rusqlite::Result<usize> {
    let handoff_json = handoff.and_then(|h| serde_json::to_string(h).ok());
    let tel_json = telemetry.and_then(|t| serde_json::to_string(t).ok());
    let m_status = merge_status.map(merge_status_str);
    let allow_from_waiting = matches!(
        status,
        RunStatus::Failed | RunStatus::Denied | RunStatus::Timeout | RunStatus::Cancelled
    );
    let sql = if allow_from_waiting {
        "UPDATE bot_runs
         SET status = ?2,
             exit_code = COALESCE(?3, exit_code),
             output_preview = CASE WHEN ?4 != '' THEN ?4 ELSE output_preview END,
             error = COALESCE(?5, error),
             handoff_json = COALESCE(?6, handoff_json),
             telemetry_json = COALESCE(?7, telemetry_json),
             merge_status = COALESCE(?8, merge_status),
             finished_at_ms = CASE WHEN ?2 IN ('completed','failed','denied','timeout','cancelled') THEN ?9 ELSE finished_at_ms END,
             duration_ms = CASE WHEN ?2 IN ('completed','failed','denied','timeout','cancelled') THEN MAX(0, ?9 - started_at_ms) ELSE duration_ms END,
             updated_at_ms = ?9
         WHERE run_id = ?1 AND status IN ('running','waiting_on_slots')"
    } else {
        "UPDATE bot_runs
         SET status = ?2,
             exit_code = COALESCE(?3, exit_code),
             output_preview = CASE WHEN ?4 != '' THEN ?4 ELSE output_preview END,
             error = COALESCE(?5, error),
             handoff_json = COALESCE(?6, handoff_json),
             telemetry_json = COALESCE(?7, telemetry_json),
             merge_status = COALESCE(?8, merge_status),
             finished_at_ms = CASE WHEN ?2 IN ('completed','failed','denied','timeout','cancelled') THEN ?9 ELSE finished_at_ms END,
             duration_ms = CASE WHEN ?2 IN ('completed','failed','denied','timeout','cancelled') THEN MAX(0, ?9 - started_at_ms) ELSE duration_ms END,
             updated_at_ms = ?9
         WHERE run_id = ?1 AND status = 'running'"
    };
    tx.execute(
        sql,
        params![
            run_id,
            status_str(status),
            exit_code,
            output_preview,
            error,
            handoff_json,
            tel_json,
            m_status,
            now_ms,
        ],
    )
}

pub fn get_run(conn: &Connection, run_id: &str) -> rusqlite::Result<Option<BotRunRow>> {
    conn.query_row(
        "SELECT run_id, bot_id, bot_name, agent, permission_mode, cwd, sandbox_dir, isolation_mode,
                merge_status, task, status, exit_code, output_preview, error, native_session_id,
                session_file_path, started_at_ms, finished_at_ms, duration_ms, pid, parent_run_id,
                root_run_id, slot_id, epoch, superseded_by_run_id, handoff_json, telemetry_json,
                last_activity_at_ms, last_progress
         FROM bot_runs WHERE run_id = ?1",
        params![run_id],
        map_run_row,
    )
    .optional()
}

pub fn list_runs_by_root(conn: &Connection, root_run_id: &str) -> rusqlite::Result<Vec<BotRunRow>> {
    let mut stmt = conn.prepare(
        "SELECT run_id, bot_id, bot_name, agent, permission_mode, cwd, sandbox_dir, isolation_mode,
                merge_status, task, status, exit_code, output_preview, error, native_session_id,
                session_file_path, started_at_ms, finished_at_ms, duration_ms, pid, parent_run_id,
                root_run_id, slot_id, epoch, superseded_by_run_id, handoff_json, telemetry_json,
                last_activity_at_ms, last_progress
         FROM bot_runs WHERE root_run_id = ?1 ORDER BY started_at_ms ASC",
    )?;
    let rows = stmt.query_map(params![root_run_id], map_run_row)?;
    rows.collect()
}

fn map_run_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BotRunRow> {
    let handoff_json: Option<String> = row.get(25)?;
    let tel_json: Option<String> = row.get(26)?;
    let epoch_i64: Option<i64> = row.get(23)?;
    Ok(BotRunRow {
        run_id: row.get(0)?,
        bot_id: row.get(1)?,
        bot_name: row.get(2)?,
        agent: row.get(3)?,
        permission_mode: row.get(4)?,
        cwd: row.get(5)?,
        sandbox_dir: row.get(6)?,
        isolation_mode: row.get(7)?,
        merge_status: row.get(8)?,
        task: row.get(9)?,
        status: row.get(10)?,
        exit_code: row.get(11)?,
        output_preview: row.get(12)?,
        error: row.get(13)?,
        native_session_id: row.get(14)?,
        session_file_path: row.get(15)?,
        started_at_ms: row.get(16)?,
        finished_at_ms: row.get(17)?,
        duration_ms: row.get(18)?,
        last_activity_at_ms: row.get(27)?,
        last_progress: row.get(28)?,
        pid: row.get(19)?,
        parent_run_id: row.get(20)?,
        root_run_id: row.get(21)?,
        slot_id: row.get(22)?,
        epoch: epoch_i64.map(|v| v as u32),
        superseded_by_run_id: row.get(24)?,
        handoff: handoff_json.and_then(|s| serde_json::from_str(&s).ok()),
        telemetry: tel_json.and_then(|s| serde_json::from_str(&s).ok()),
    })
}

#[derive(Debug, Clone, Default)]
pub struct RetentionOutcome {
    pub evicted_roots: Vec<String>,
    pub evicted_runs: Vec<String>,
    pub evicted_slots: Vec<String>,
}

/// Converges stale non-terminal runs/slots left behind by an unclean crash or daemon shutdown.
pub fn recover_inflight_records_tx(
    tx: &Transaction<'_>,
    run_target_status: RunStatus,
    reason: &str,
    now_ms: i64,
) -> rusqlite::Result<(usize, usize)> {
    let updated_runs = tx.execute(
        "UPDATE bot_runs
         SET status = ?1,
             error = COALESCE(error, ?2),
             finished_at_ms = COALESCE(finished_at_ms, ?3),
             duration_ms = COALESCE(duration_ms, MAX(0, ?3 - started_at_ms)),
             updated_at_ms = ?3
         WHERE status IN ('running','waiting_on_slots')",
        params![status_str(run_target_status), reason, now_ms],
    )?;
    let updated_slots = tx.execute(
        "UPDATE task_slots
         SET state = CASE WHEN current_epoch >= max_epochs THEN 'failed_terminal' ELSE 'failed_recoverable' END,
             updated_at_ms = ?1
         WHERE state IN ('pending','running','hot_swapping')",
        params![now_ms],
    )?;
    tx.execute(
        "UPDATE dependency_mailbox SET status = 'superseded' WHERE status = 'pending'",
        [],
    )?;
    Ok((updated_runs, updated_slots))
}

/// Evicts oldest completely-terminal root trees once total runs exceed `max_runs` (default 500),
/// never deleting any tree that still contains active runs or non-terminal `task_slots`,
/// nor deleting `exclude_root_run_id` when settling its completion transaction.
pub fn enforce_tree_retention_with_slots_tx(
    tx: &Transaction<'_>,
    max_runs: usize,
    exclude_root_run_id: Option<&str>,
) -> rusqlite::Result<RetentionOutcome> {
    let total: i64 = tx.query_row("SELECT COUNT(1) FROM bot_runs", [], |r| r.get(0))?;
    if (total as usize) <= max_runs {
        return Ok(RetentionOutcome::default());
    }

    struct TreeMeta {
        runs: Vec<String>,
        slots: Vec<String>,
        has_active: bool,
        latest_ts: i64,
    }

    let mut trees: BTreeMap<String, TreeMeta> = BTreeMap::new();
    {
        let mut stmt = tx.prepare(
            "SELECT run_id, root_run_id, status, COALESCE(finished_at_ms, last_activity_at_ms, started_at_ms)
             FROM bot_runs",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let run_id: String = r.get(0)?;
            let root_id: String = r.get(1)?;
            let status: String = r.get(2)?;
            let ts: i64 = r.get(3)?;
            let entry = trees.entry(root_id.clone()).or_insert_with(|| TreeMeta {
                runs: Vec::new(),
                slots: Vec::new(),
                has_active: exclude_root_run_id == Some(root_id.as_str()),
                latest_ts: i64::MIN,
            });
            entry.runs.push(run_id);
            if status == "running" || status == "waiting_on_slots" {
                entry.has_active = true;
            }
            if ts > entry.latest_ts {
                entry.latest_ts = ts;
            }
        }
    }
    {
        let mut s_stmt = tx.prepare("SELECT slot_id, root_run_id, state FROM task_slots")?;
        let mut s_rows = s_stmt.query([])?;
        while let Some(r) = s_rows.next()? {
            let slot_id: String = r.get(0)?;
            let root_id: String = r.get(1)?;
            let state: String = r.get(2)?;
            if let Some(entry) = trees.get_mut(&root_id) {
                entry.slots.push(slot_id);
                if matches!(state.as_str(), "pending" | "running" | "hot_swapping") {
                    entry.has_active = true;
                }
            }
        }
    }

    let mut evictable: Vec<(String, i64, Vec<String>, Vec<String>)> = trees
        .into_iter()
        .filter(|(_, meta)| !meta.has_active)
        .map(|(root_id, meta)| (root_id, meta.latest_ts, meta.runs, meta.slots))
        .collect();
    evictable.sort_by_key(|(_, ts, _, _)| *ts);

    let mut remaining = total as usize;
    let mut evicted_roots = Vec::new();
    let mut evicted_runs: HashSet<String> = HashSet::new();
    let mut evicted_slots: HashSet<String> = HashSet::new();

    for (root_id, _, run_ids, slot_ids) in evictable {
        if remaining <= max_runs {
            break;
        }
        remaining = remaining.saturating_sub(run_ids.len());
        evicted_roots.push(root_id);
        evicted_runs.extend(run_ids);
        evicted_slots.extend(slot_ids);
    }

    if evicted_roots.is_empty() {
        return Ok(RetentionOutcome::default());
    }

    // Application-level ordered cleanup (no FOREIGN KEY cascades).
    for root_id in &evicted_roots {
        tx.execute("DELETE FROM run_events WHERE root_run_id = ?1", params![root_id])?;
        tx.execute(
            "DELETE FROM dependency_mailbox
             WHERE source_slot_id IN (SELECT slot_id FROM task_slots WHERE root_run_id = ?1)
                OR target_run_id IN (SELECT run_id FROM bot_runs WHERE root_run_id = ?1)",
            params![root_id],
        )?;
        tx.execute(
            "DELETE FROM task_contracts WHERE slot_id IN (SELECT slot_id FROM task_slots WHERE root_run_id = ?1)",
            params![root_id],
        )?;
        tx.execute(
            "DELETE FROM kv_state WHERE key IN (SELECT 'slot_spec:' || slot_id FROM task_slots WHERE root_run_id = ?1)",
            params![root_id],
        )?;
        tx.execute("DELETE FROM task_slots WHERE root_run_id = ?1", params![root_id])?;
        tx.execute("DELETE FROM bot_runs WHERE root_run_id = ?1", params![root_id])?;
    }

    Ok(RetentionOutcome {
        evicted_roots,
        evicted_runs: evicted_runs.into_iter().collect(),
        evicted_slots: evicted_slots.into_iter().collect(),
    })
}

pub fn enforce_tree_retention_tx(tx: &Transaction<'_>, max_runs: usize) -> rusqlite::Result<Vec<String>> {
    Ok(enforce_tree_retention_with_slots_tx(tx, max_runs, None)?.evicted_runs)
}

pub fn upsert_kv_state_tx(
    tx: &Transaction<'_>,
    key: &str,
    value_json: &str,
    now_ms: i64,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO kv_state (key, value_json, updated_at_ms) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms",
        params![key, value_json, now_ms],
    )?;
    Ok(())
}

pub fn load_kv_state_prefix(conn: &Connection, prefix: &str) -> rusqlite::Result<Vec<(String, String)>> {
    let like_pat = format!("{prefix}%");
    let mut stmt = conn.prepare("SELECT key, value_json FROM kv_state WHERE key LIKE ?1 ORDER BY key ASC")?;
    let rows = stmt.query_map(params![like_pat], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

pub fn delete_kv_state_tx(tx: &Transaction<'_>, key: &str) -> rusqlite::Result<usize> {
    tx.execute("DELETE FROM kv_state WHERE key = ?1", params![key])
}
