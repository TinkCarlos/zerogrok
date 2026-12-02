//! Table-scoped repository for `run_events` (stream telemetry & coordinator `wait_for_events` cursor).

use rusqlite::{params, Connection, Transaction};
use serde_json::Value;
use zerogrok_proto::CoordinatorEvent;

pub fn append_coordinator_event_tx(
    tx: &Transaction<'_>,
    event_type: &str,
    root_run_id: &str,
    run_id: &str,
    slot_id: Option<&str>,
    bot_id: &str,
    bot_name: &str,
    summary: &str,
    payload: Option<&Value>,
    is_error: bool,
    at_ms: i64,
) -> rusqlite::Result<CoordinatorEvent> {
    let payload_str = payload.map(|v| v.to_string());
    let next_seq: i64 = tx.query_row(
        "SELECT COALESCE(MAX(run_seq), 0) + 1 FROM run_events WHERE run_id = ?1",
        params![run_id],
        |r| r.get(0),
    )?;
    tx.execute(
        "INSERT INTO run_events (
          event_category, event_type, root_run_id, run_id, slot_id, bot_id, bot_name,
          run_seq, text, payload_json, is_error, at_ms
        ) VALUES ('coordinator', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            event_type,
            root_run_id,
            run_id,
            slot_id,
            bot_id,
            bot_name,
            next_seq,
            summary,
            payload_str,
            if is_error { 1i64 } else { 0i64 },
            at_ms,
        ],
    )?;
    let event_id = tx.last_insert_rowid();
    Ok(CoordinatorEvent {
        event_id,
        event_type: event_type.to_string(),
        root_run_id: root_run_id.to_string(),
        run_id: run_id.to_string(),
        slot_id: slot_id.map(str::to_string),
        bot_id: bot_id.to_string(),
        summary: summary.to_string(),
        payload: payload.cloned(),
        at_ms,
    })
}

pub fn query_coordinator_events(
    conn: &Connection,
    after_event_id: i64,
    root_run_id: Option<&str>,
    limit: usize,
) -> rusqlite::Result<Vec<CoordinatorEvent>> {
    let limit_i64 = limit.max(1) as i64;
    if let Some(root) = root_run_id {
        let mut stmt = conn.prepare(
            "SELECT event_id, event_type, root_run_id, run_id, slot_id, bot_id, text, payload_json, at_ms
             FROM run_events
             WHERE event_category = 'coordinator' AND event_id > ?1 AND root_run_id = ?2
             ORDER BY event_id ASC
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![after_event_id, root, limit_i64], map_coord_row)?;
        rows.collect()
    } else {
        let mut stmt = conn.prepare(
            "SELECT event_id, event_type, root_run_id, run_id, slot_id, bot_id, text, payload_json, at_ms
             FROM run_events
             WHERE event_category = 'coordinator' AND event_id > ?1
             ORDER BY event_id ASC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![after_event_id, limit_i64], map_coord_row)?;
        rows.collect()
    }
}

fn map_coord_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<CoordinatorEvent> {
    let payload_str: Option<String> = r.get(7)?;
    Ok(CoordinatorEvent {
        event_id: r.get(0)?,
        event_type: r.get(1)?,
        root_run_id: r.get(2)?,
        run_id: r.get(3)?,
        slot_id: r.get(4)?,
        bot_id: r.get(5)?,
        summary: r.get(6)?,
        payload: payload_str.and_then(|s| serde_json::from_str(&s).ok()),
        at_ms: r.get(8)?,
    })
}
