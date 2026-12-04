//! SQLite WAL schema initialization (strictly zero FOREIGN KEY constraints).

use rusqlite::Connection;

pub const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS kv_state (
  key           TEXT PRIMARY KEY,
  value_json    TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS bots (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  name_lower            TEXT NOT NULL,
  agent                 TEXT NOT NULL CHECK (agent IN ('pi','codex','cursor','opencode','antigravity','shell')),
  model                 TEXT,
  routing_prompt        TEXT NOT NULL DEFAULT '',
  permission_mode       TEXT NOT NULL CHECK (permission_mode IN ('chat','plan','ask','agent','full')),
  allowed_peer_ids_json TEXT,
  isolation_mode        TEXT NOT NULL DEFAULT 'cow' CHECK (isolation_mode IN ('cow','shared','readonly')),
  enabled               INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at_ms         INTEGER NOT NULL,
  updated_at_ms         INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bots_name_lower ON bots(name_lower);

CREATE TABLE IF NOT EXISTS bot_runs (
  run_id                 TEXT PRIMARY KEY,
  bot_id                 TEXT NOT NULL,
  bot_name               TEXT NOT NULL,
  agent                  TEXT NOT NULL,
  permission_mode        TEXT NOT NULL,
  cwd                    TEXT NOT NULL DEFAULT '',
  canonical_cwd          TEXT,
  cwd_identity           TEXT,
  sandbox_dir            TEXT,
  isolation_mode         TEXT NOT NULL DEFAULT 'cow',
  merge_status           TEXT CHECK (merge_status IS NULL OR merge_status IN ('pending','queued','merged','conflict','gate_failed','skipped')),
  task                   TEXT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN ('running','waiting_on_slots','completed','failed','denied','timeout','cancelled')),
  exit_code              INTEGER,
  output_preview         TEXT NOT NULL DEFAULT '',
  error                  TEXT,
  native_session_id      TEXT,
  session_file_path      TEXT,
  started_at_ms          INTEGER NOT NULL,
  finished_at_ms         INTEGER,
  duration_ms            INTEGER,
  pid                    INTEGER,
  last_activity_at_ms    INTEGER NOT NULL,
  semantic_activity_ms   INTEGER NOT NULL,
  last_progress          TEXT,
  parent_run_id          TEXT,
  sync_peer_call         INTEGER NOT NULL DEFAULT 0 CHECK (sync_peer_call IN (0,1)),
  root_run_id            TEXT NOT NULL,
  slot_id                TEXT,
  epoch                  INTEGER,
  superseded_by_run_id   TEXT,
  handoff_json           TEXT,
  telemetry_json         TEXT,
  guardrail_json         TEXT,
  updated_at_ms          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_root_started  ON bot_runs(root_run_id, started_at_ms ASC);
CREATE INDEX IF NOT EXISTS idx_runs_parent        ON bot_runs(parent_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_slot_epoch    ON bot_runs(slot_id, epoch);
CREATE INDEX IF NOT EXISTS idx_runs_cwd_active    ON bot_runs(canonical_cwd, status) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS task_contracts (
  contract_id            TEXT PRIMARY KEY,
  slot_id                TEXT NOT NULL,
  contract_version       INTEGER NOT NULL DEFAULT 1,
  goal_spec              TEXT NOT NULL,
  write_scope_globs_json TEXT NOT NULL DEFAULT '[]',
  forbidden_globs_json   TEXT NOT NULL DEFAULT '[]',
  side_effect_class      TEXT NOT NULL CHECK (side_effect_class IN ('ReadOnly','Idempotent','Compensatable','Irreversible')),
  compensation_spec_json TEXT,
  objective_gates_json   TEXT NOT NULL DEFAULT '[]',
  required_fields_json   TEXT NOT NULL DEFAULT '[]',
  require_mcp_handoff    INTEGER NOT NULL DEFAULT 1 CHECK (require_mcp_handoff IN (0,1)),
  created_at_ms          INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_contracts_slot_ver ON task_contracts(slot_id, contract_version);

CREATE TABLE IF NOT EXISTS task_slots (
  slot_id                TEXT PRIMARY KEY,
  root_run_id            TEXT NOT NULL,
  parent_run_id          TEXT,
  parent_slot_id         TEXT,
  bot_id                 TEXT NOT NULL,
  task_prompt            TEXT NOT NULL,
  contract_version       INTEGER NOT NULL DEFAULT 1,
  current_epoch          INTEGER NOT NULL DEFAULT 1,
  max_epochs             INTEGER NOT NULL DEFAULT 3,
  depends_on_slots_json  TEXT NOT NULL DEFAULT '[]',
  supervision_strategy   TEXT NOT NULL DEFAULT 'one_for_one' CHECK (supervision_strategy IN ('one_for_one','rest_for_one')),
  state                  TEXT NOT NULL CHECK (state IN ('pending','running','hot_swapping','completed','failed_recoverable','failed_terminal')),
  active_run_id          TEXT,
  resolved_handoff_json  TEXT,
  created_at_ms          INTEGER NOT NULL,
  updated_at_ms          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slots_root   ON task_slots(root_run_id);
CREATE INDEX IF NOT EXISTS idx_slots_parent ON task_slots(parent_run_id);

CREATE TABLE IF NOT EXISTS dependency_mailbox (
  event_id               TEXT PRIMARY KEY,
  target_run_id          TEXT NOT NULL,
  target_slot_id         TEXT,
  source_slot_id         TEXT NOT NULL,
  contract_version       INTEGER NOT NULL,
  epoch                  INTEGER NOT NULL,
  source_run_id          TEXT NOT NULL,
  msg_kind               TEXT NOT NULL CHECK (msg_kind IN ('SlotCompleted','SlotFailedTerminal','ContractEscalation')),
  payload_json           TEXT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN ('pending','delivered','superseded')),
  created_at_ms          INTEGER NOT NULL,
  delivered_at_ms        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mailbox_target_pending ON dependency_mailbox(target_run_id, status);
CREATE INDEX IF NOT EXISTS idx_mailbox_source_slot    ON dependency_mailbox(source_slot_id, epoch);

CREATE TABLE IF NOT EXISTS run_events (
  event_id               INTEGER PRIMARY KEY AUTOINCREMENT,
  event_category         TEXT NOT NULL CHECK (event_category IN ('stream','coordinator')),
  event_type             TEXT NOT NULL,
  root_run_id            TEXT NOT NULL,
  run_id                 TEXT NOT NULL,
  slot_id                TEXT,
  bot_id                 TEXT NOT NULL,
  bot_name               TEXT NOT NULL,
  run_seq                INTEGER,
  text                   TEXT NOT NULL DEFAULT '',
  payload_json           TEXT,
  step                   INTEGER,
  tool_name              TEXT,
  is_error               INTEGER NOT NULL DEFAULT 0,
  message_id             TEXT,
  delta_tokens           INTEGER,
  at_ms                  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_run_seq      ON run_events(run_id, run_seq);
CREATE INDEX IF NOT EXISTS idx_events_root         ON run_events(root_run_id);
CREATE INDEX IF NOT EXISTS idx_events_coord_cursor ON run_events(event_id, event_category, root_run_id) WHERE event_category = 'coordinator';
"#;

pub fn initialize_connection(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA temp_store = MEMORY;
         PRAGMA foreign_keys = OFF;",
    )?;
    conn.execute_batch(SCHEMA_SQL)?;
    ensure_contract_handoff_column(conn)?;
    ensure_task_slots_recoverable_state(conn)?;
    Ok(())
}

fn ensure_task_slots_recoverable_state(conn: &Connection) -> rusqlite::Result<()> {
    let sql_opt: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_slots'",
            [],
            |r| r.get(0),
        )
        .ok();
    if let Some(sql) = sql_opt {
        if !sql.contains("failed_recoverable") {
            conn.execute_batch(
                "BEGIN IMMEDIATE;
                 CREATE TABLE task_slots_v2 (
                   slot_id                TEXT PRIMARY KEY,
                   root_run_id            TEXT NOT NULL,
                   parent_run_id          TEXT,
                   parent_slot_id         TEXT,
                   bot_id                 TEXT NOT NULL,
                   task_prompt            TEXT NOT NULL,
                   contract_version       INTEGER NOT NULL DEFAULT 1,
                   current_epoch          INTEGER NOT NULL DEFAULT 1,
                   max_epochs             INTEGER NOT NULL DEFAULT 3,
                   depends_on_slots_json  TEXT NOT NULL DEFAULT '[]',
                   supervision_strategy   TEXT NOT NULL DEFAULT 'one_for_one' CHECK (supervision_strategy IN ('one_for_one','rest_for_one')),
                   state                  TEXT NOT NULL CHECK (state IN ('pending','running','hot_swapping','completed','failed_recoverable','failed_terminal')),
                   active_run_id          TEXT,
                   resolved_handoff_json  TEXT,
                   created_at_ms          INTEGER NOT NULL,
                   updated_at_ms          INTEGER NOT NULL
                 );
                 INSERT INTO task_slots_v2 SELECT * FROM task_slots;
                 DROP TABLE task_slots;
                 ALTER TABLE task_slots_v2 RENAME TO task_slots;
                 CREATE INDEX IF NOT EXISTS idx_slots_root   ON task_slots(root_run_id);
                 CREATE INDEX IF NOT EXISTS idx_slots_parent ON task_slots(parent_run_id);
                 COMMIT;",
            )?;
        }
    }
    Ok(())
}

fn ensure_contract_handoff_column(conn: &Connection) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare("PRAGMA table_info(\"task_contracts\")")?;
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if !cols.iter().any(|c| c == "require_mcp_handoff") {
        conn.execute_batch(
            "ALTER TABLE task_contracts ADD COLUMN require_mcp_handoff INTEGER NOT NULL DEFAULT 1 CHECK (require_mcp_handoff IN (0,1));",
        )?;
    }
    Ok(())
}
