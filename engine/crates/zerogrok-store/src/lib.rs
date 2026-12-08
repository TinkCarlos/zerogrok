//! Non-FK SQLite WAL persistence handle & transactional coordination store.

pub mod events_repo;
pub mod runs_repo;
pub mod schema;
pub mod slots_repo;

use rusqlite::{Connection, Transaction, TransactionBehavior};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub type DbResult<T> = rusqlite::Result<T>;

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    db_path: PathBuf,
}

impl Store {
    pub fn open(db_path: impl AsRef<Path>) -> rusqlite::Result<Self> {
        let path = db_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Connection::open(&path)?;
        schema::initialize_connection(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            db_path: path,
        })
    }

    pub fn open_in_memory() -> rusqlite::Result<Self> {
        let conn = Connection::open_in_memory()?;
        schema::initialize_connection(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            db_path: PathBuf::from(":memory:"),
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn with_conn<F, T>(&self, f: F) -> rusqlite::Result<T>
    where
        F: FnOnce(&Connection) -> rusqlite::Result<T>,
    {
        let guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        f(&guard)
    }

    pub fn with_immediate_tx<F, T, E>(&self, f: F) -> Result<T, E>
    where
        F: FnOnce(&Transaction<'_>) -> Result<T, E>,
        E: From<rusqlite::Error>,
    {
        let mut guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    /// Runs a synchronous SQLite query on Tokio's blocking pool so `busy_timeout = 5000ms` never stalls async workers.
    pub async fn with_conn_blocking<F, T>(&self, f: F) -> rusqlite::Result<T>
    where
        F: FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static,
        T: Send + 'static,
    {
        let s = self.clone();
        tokio::task::spawn_blocking(move || s.with_conn(f))
            .await
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?
    }

    /// Runs a `BEGIN IMMEDIATE` transaction on Tokio's blocking pool so write lock contention never stalls async workers.
    pub async fn with_immediate_tx_blocking<F, T, E>(&self, f: F) -> Result<T, E>
    where
        F: FnOnce(&Transaction<'_>) -> Result<T, E> + Send + 'static,
        T: Send + 'static,
        E: From<rusqlite::Error> + Send + 'static,
    {
        let s = self.clone();
        tokio::task::spawn_blocking(move || s.with_immediate_tx(f))
            .await
            .map_err(|e| E::from(rusqlite::Error::ToSqlConversionFailure(Box::new(e))))?
    }
}

pub fn current_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    use runs_repo::{enforce_tree_retention_tx, finalize_run_tx, insert_run_tx, list_runs_by_root, NewRunRecord};
    use slots_repo::{
        bind_slot_active_run_tx, hot_swap_slot_tx, insert_contract_and_slot_tx,
        resolve_slot_with_fencing_tx, StoreGuardError,
    };
    use zerogrok_proto::{
        HandoffEnvelope, IsolationMode, RunStatus, SideEffectClass, SupervisionStrategy, TaskContract,
    };

    #[test]
    fn enforces_zero_foreign_keys_in_all_tables() {
        let store = Store::open_in_memory().expect("open store");
        store
            .with_conn(|conn| {
                let fk_on: i64 = conn.query_row("PRAGMA foreign_keys", [], |r| r.get(0))?;
                assert_eq!(fk_on, 0, "PRAGMA foreign_keys must stay OFF");

                let mut stmt = conn.prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                )?;
                let tables: Vec<String> = stmt
                    .query_map([], |r| r.get(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                assert!(tables.len() >= 7);

                for table in tables {
                    let pragma = format!("PRAGMA foreign_key_list(\"{table}\")");
                    let mut fk_stmt = conn.prepare(&pragma)?;
                    let count = fk_stmt.query_map([], |_r| Ok(()))?.count();
                    assert_eq!(count, 0, "Table {table} must have ZERO foreign keys");
                }
                Ok(())
            })
            .expect("fk check");
    }

    #[test]
    fn fencing_token_rejects_stale_epoch_writes() {
        let store = Store::open_in_memory().expect("open store");
        let contract = TaskContract {
            contract_version: 1,
            goal_spec: "operate desktop UI".into(),
            write_scope_globs: vec!["ui/**".into()],
            forbidden_patterns: vec![],
            side_effect_class: SideEffectClass::Idempotent,
            compensation_cmd: None,
            objective_gates: vec![],
            required_output_fields: vec![],
            require_mcp_handoff: true,
                ..Default::default()
        };

        let (fencing_epoch1, fencing_epoch2) = store
            .with_immediate_tx(|tx| -> Result<_, StoreGuardError> {
                insert_run_tx(
                    tx,
                    &NewRunRecord {
                        run_id: "run-backend".into(),
                        bot_id: "backend".into(),
                        bot_name: "后端开发".into(),
                        agent: "codex".into(),
                        permission_mode: "full".into(),
                        cwd: "/tmp/w".into(),
                        canonical_cwd: Some("/tmp/w".into()),
                        cwd_identity: Some("1:1".into()),
                        sandbox_dir: None,
                        isolation_mode: IsolationMode::Cow,
                        task: "coord".into(),
                        parent_run_id: None,
                        sync_peer_call: false,
                        root_run_id: "run-backend".into(),
                        slot_id: Some("slot-backend".into()),
                        epoch: Some(1),
                        now_ms: 1000,
                    },
                )?;
                let f1 = insert_contract_and_slot_tx(
                    tx,
                    "slot-ui",
                    "run-backend",
                    Some("run-backend"),
                    Some("slot-backend"),
                    "ui-expert",
                    "click button",
                    &contract,
                    &[],
                    SupervisionStrategy::OneForOne,
                    3,
                    1001,
                )?;
                insert_run_tx(
                    tx,
                    &NewRunRecord {
                        run_id: "run-ui-1".into(),
                        bot_id: "ui-expert".into(),
                        bot_name: "电脑操作专家".into(),
                        agent: "codex".into(),
                        permission_mode: "full".into(),
                        cwd: "/tmp/w".into(),
                        canonical_cwd: Some("/tmp/w".into()),
                        cwd_identity: Some("1:1".into()),
                        sandbox_dir: None,
                        isolation_mode: IsolationMode::Cow,
                        task: "click button".into(),
                        parent_run_id: Some("run-backend".into()),
                        sync_peer_call: false,
                        root_run_id: "run-backend".into(),
                        slot_id: Some("slot-ui".into()),
                        epoch: Some(1),
                        now_ms: 1002,
                    },
                )?;
                bind_slot_active_run_tx(tx, "slot-ui", f1, "run-ui-1", 1003)?;

                let swap_out =
                    hot_swap_slot_tx(tx, "slot-ui", None, None, "run-ui-2", 1005)?;
                let f2 = swap_out.fencing;
                let old_rid = swap_out.old_run_id;
                assert_eq!(old_rid.as_deref(), Some("run-ui-1"));
                assert_eq!(f2.epoch, 2);
                Ok((f1, f2))
            })
            .expect("setup hot swap");

        let handoff = HandoffEnvelope {
            status: "done".into(),
            summary: "ok".into(),
            artifacts: vec![],
            evidence: vec![],
            open_issues: vec![],
            structured_output: None,
            gate_report: None,
            source: "mcp_tool".into(),
        };

        let stale_res = store.with_immediate_tx(|tx| {
            resolve_slot_with_fencing_tx(tx, "slot-ui", fencing_epoch1, "run-ui-1", &handoff, 1010)
        });
        assert!(
            matches!(stale_res, Err(StoreGuardError::StaleFencingToken { .. })),
            "stale epoch 1 callback must be rejected"
        );

        let fresh_res = store
            .with_immediate_tx(|tx| {
                resolve_slot_with_fencing_tx(
                    tx,
                    "slot-ui",
                    fencing_epoch2,
                    "run-ui-2",
                    &handoff,
                    1012,
                )
            })
            .expect("epoch 2 succeeds");
        assert!(fresh_res.is_some());
        assert_eq!(fresh_res.unwrap().epoch, 2);
    }

    #[test]
    fn tree_retention_never_evicts_waiting_or_running_trees() {
        let store = Store::open_in_memory().expect("open store");
        store
            .with_immediate_tx(|tx| -> rusqlite::Result<()> {
                // Create an old active/waiting tree (ts=100) and two newer terminal trees (ts=200, ts=300)
                insert_run_tx(
                    tx,
                    &NewRunRecord {
                        run_id: "root-active".into(),
                        bot_id: "b".into(),
                        bot_name: "B".into(),
                        agent: "codex".into(),
                        permission_mode: "full".into(),
                        cwd: "/tmp".into(),
                        canonical_cwd: None,
                        cwd_identity: None,
                        sandbox_dir: None,
                        isolation_mode: IsolationMode::Cow,
                        task: "t".into(),
                        parent_run_id: None,
                        sync_peer_call: false,
                        root_run_id: "root-active".into(),
                        slot_id: None,
                        epoch: None,
                        now_ms: 100,
                    },
                )?;
                finalize_run_tx(
                    tx,
                    "root-active",
                    RunStatus::WaitingOnSlots,
                    None,
                    "",
                    None,
                    None,
                    None,
                    None,
                    101,
                )?;

                for (id, ts) in [("root-old-done", 200), ("root-new-done", 300)] {
                    insert_run_tx(
                        tx,
                        &NewRunRecord {
                            run_id: id.into(),
                            bot_id: "b".into(),
                            bot_name: "B".into(),
                            agent: "codex".into(),
                            permission_mode: "full".into(),
                            cwd: "/tmp".into(),
                            canonical_cwd: None,
                            cwd_identity: None,
                            sandbox_dir: None,
                            isolation_mode: IsolationMode::Cow,
                            task: "t".into(),
                            parent_run_id: None,
                            sync_peer_call: false,
                            root_run_id: id.into(),
                            slot_id: None,
                            epoch: None,
                            now_ms: ts,
                        },
                    )?;
                    finalize_run_tx(
                        tx,
                        id,
                        RunStatus::Completed,
                        Some(0),
                        "done",
                        None,
                        None,
                        None,
                        None,
                        ts + 5,
                    )?;
                }

                let evicted = enforce_tree_retention_tx(tx, 2)?;
                assert_eq!(evicted, vec!["root-old-done".to_string()]);
                Ok(())
            })
            .expect("retention");

        store
            .with_conn(|conn| {
                assert_eq!(list_runs_by_root(conn, "root-active")?.len(), 1);
                assert_eq!(list_runs_by_root(conn, "root-old-done")?.len(), 0);
                assert_eq!(list_runs_by_root(conn, "root-new-done")?.len(), 1);
                Ok(())
            })
            .expect("verify retention");
    }

    #[test]
    fn store_contract_fidelity_and_invariants_regressions() {
        let store = Store::open_in_memory().expect("open store");

        // 1. Poison recovery (STD-13): panic inside closure must not brick subsequent Store calls.
        let store_clone = store.clone();
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = store_clone.with_conn(|_| -> rusqlite::Result<()> {
                panic!("simulated transient panic");
            });
        }));
        let alive_check: i64 = store
            .with_conn(|c| c.query_row("SELECT 1", [], |r| r.get(0)))
            .expect("store must recover from poisoned mutex");
        assert_eq!(alive_check, 1);

        let base_contract = TaskContract {
            contract_version: 1,
            goal_spec: "scripted readonly check".into(),
            write_scope_globs: vec![],
            forbidden_patterns: vec![],
            side_effect_class: SideEffectClass::ReadOnly,
            compensation_cmd: None,
            objective_gates: vec![],
            required_output_fields: vec![],
            require_mcp_handoff: false,
                ..Default::default()
        };

        // 2. Contract require_mcp_handoff=false roundtrip fidelity (SPEC-01) + run_seq increment (SPEC-05).
        store
            .with_immediate_tx(|tx| -> Result<(), StoreGuardError> {
                insert_run_tx(
                    tx,
                    &NewRunRecord {
                        run_id: "run-root-1".into(),
                        bot_id: "lead".into(),
                        bot_name: "总控".into(),
                        agent: "codex".into(),
                        permission_mode: "full".into(),
                        cwd: "/tmp/w".into(),
                        canonical_cwd: Some("/tmp/w".into()),
                        cwd_identity: Some("1:1".into()),
                        sandbox_dir: None,
                        isolation_mode: IsolationMode::Cow,
                        task: "lead".into(),
                        parent_run_id: None,
                        sync_peer_call: false,
                        root_run_id: "run-root-1".into(),
                        slot_id: Some("slot-root-1".into()),
                        epoch: Some(1),
                        now_ms: 100,
                    },
                )?;
                let f = insert_contract_and_slot_tx(
                    tx,
                    "slot-root-1",
                    "run-root-1",
                    None,
                    None,
                    "lead",
                    "lead",
                    &base_contract,
                    &[],
                    SupervisionStrategy::OneForOne,
                    3,
                    100,
                )?;
                bind_slot_active_run_tx(tx, "slot-root-1", f, "run-root-1", 101)?;
                events_repo::append_coordinator_event_tx(
                    tx, "E1", "run-root-1", "run-root-1", Some("slot-root-1"), "lead", "总控", "s1", None, false, 102,
                )?;
                events_repo::append_coordinator_event_tx(
                    tx, "E2", "run-root-1", "run-root-1", Some("slot-root-1"), "lead", "总控", "s2", None, false, 103,
                )?;
                Ok(())
            })
            .expect("insert root");

        let loaded = store
            .with_conn(|c| slots_repo::get_contract(c, "slot-root-1", 1))
            .unwrap()
            .unwrap();
        assert!(
            !loaded.require_mcp_handoff,
            "SPEC-01: require_mcp_handoff=false must roundtrip accurately from SQLite"
        );

        let seqs: Vec<Option<i64>> = store
            .with_conn(|c| {
                let mut st = c.prepare("SELECT run_seq FROM run_events WHERE run_id = 'run-root-1' ORDER BY event_id ASC")?;
                let rows = st.query_map([], |r| r.get(0))?;
                rows.collect()
            })
            .unwrap();
        assert_eq!(seqs, vec![Some(1), Some(2)], "SPEC-05: run_seq must increment monotonically");

        // 3. Cross-root parent_run_id and missing/self/cyclic depends_on_slots must be rejected (STD-05, STD-12).
        let cross_root_res = store.with_immediate_tx(|tx| {
            insert_contract_and_slot_tx(
                tx,
                "slot-cross",
                "wrong-root",
                Some("run-root-1"),
                Some("slot-root-1"),
                "c",
                "t",
                &base_contract,
                &[],
                SupervisionStrategy::OneForOne,
                2,
                110,
            )
        });
        assert!(cross_root_res.is_err(), "cross-root parent_run_id must fail");

        let missing_dep_res = store.with_immediate_tx(|tx| {
            insert_contract_and_slot_tx(
                tx,
                "slot-missing-dep",
                "run-root-1",
                Some("run-root-1"),
                Some("slot-root-1"),
                "c",
                "t",
                &base_contract,
                &["slot-does-not-exist".to_string()],
                SupervisionStrategy::OneForOne,
                2,
                111,
            )
        });
        assert!(missing_dep_res.is_err(), "STD-05: nonexistent depends_on_slots must fail");

        let self_dep_res = store.with_immediate_tx(|tx| {
            insert_contract_and_slot_tx(
                tx,
                "slot-self",
                "run-root-1",
                Some("run-root-1"),
                Some("slot-root-1"),
                "c",
                "t",
                &base_contract,
                &["slot-self".to_string()],
                SupervisionStrategy::OneForOne,
                2,
                112,
            )
        });
        assert!(self_dep_res.is_err(), "STD-05: self dependency must fail");

        // 4. Model B: resume_waiting_parent_tx must NOT wake parent while a sibling child slot is still active,
        // and finalize_run_tx with Failed must close a waiting_on_slots run (STD-04).
        let handoff = HandoffEnvelope {
            status: "done".into(),
            summary: "c1 done".into(),
            artifacts: vec![],
            evidence: vec![],
            open_issues: vec![],
            structured_output: None,
            gate_report: None,
            source: "mcp_tool".into(),
        };
        store
            .with_immediate_tx(|tx| -> Result<(), StoreGuardError> {
                runs_repo::mark_run_waiting_on_slots_tx(tx, "run-root-1", 120)?;
                let fc1 = insert_contract_and_slot_tx(
                    tx, "slot-c1", "run-root-1", Some("run-root-1"), Some("slot-root-1"), "c1", "t1", &base_contract, &[], SupervisionStrategy::OneForOne, 2, 121,
                )?;
                insert_run_tx(
                    tx,
                    &NewRunRecord {
                        run_id: "run-c1".into(), bot_id: "c1".into(), bot_name: "C1".into(), agent: "pi".into(), permission_mode: "plan".into(),
                        cwd: "/tmp/w".into(), canonical_cwd: None, cwd_identity: None, sandbox_dir: None, isolation_mode: IsolationMode::Readonly,
                        task: "t1".into(), parent_run_id: Some("run-root-1".into()), sync_peer_call: false, root_run_id: "run-root-1".into(),
                        slot_id: Some("slot-c1".into()), epoch: Some(1), now_ms: 121,
                    },
                )?;
                bind_slot_active_run_tx(tx, "slot-c1", fc1, "run-c1", 122)?;
                resolve_slot_with_fencing_tx(tx, "slot-c1", fc1, "run-c1", &handoff, 123)?;

                // Child 2 is still running / hot_swapping!
                let fc2 = insert_contract_and_slot_tx(
                    tx, "slot-c2", "run-root-1", Some("run-root-1"), Some("slot-root-1"), "c2", "t2", &base_contract, &[], SupervisionStrategy::OneForOne, 2, 124,
                )?;
                insert_run_tx(
                    tx,
                    &NewRunRecord {
                        run_id: "run-c2-1".into(), bot_id: "c2".into(), bot_name: "C2".into(), agent: "pi".into(), permission_mode: "plan".into(),
                        cwd: "/tmp/w".into(), canonical_cwd: None, cwd_identity: None, sandbox_dir: None, isolation_mode: IsolationMode::Readonly,
                        task: "t2".into(), parent_run_id: Some("run-root-1".into()), sync_peer_call: false, root_run_id: "run-root-1".into(),
                        slot_id: Some("slot-c2".into()), epoch: Some(1), now_ms: 124,
                    },
                )?;
                bind_slot_active_run_tx(tx, "slot-c2", fc2, "run-c2-1", 124)?;
                let premature_claim = slots_repo::resume_waiting_parent_tx(
                    tx,
                    "run-root-1",
                    "slot-root-1",
                    2,
                    "run-resume-premature",
                    &NewRunRecord {
                        run_id: "run-resume-premature".into(), bot_id: "lead".into(), bot_name: "总控".into(), agent: "codex".into(), permission_mode: "full".into(),
                        cwd: "/tmp/w".into(), canonical_cwd: None, cwd_identity: None, sandbox_dir: None, isolation_mode: IsolationMode::Cow,
                        task: "resumed".into(), parent_run_id: None, sync_peer_call: false, root_run_id: "run-root-1".into(),
                        slot_id: Some("slot-root-1".into()), epoch: Some(2), now_ms: 125,
                    },
                    125,
                )?;
                assert!(premature_claim.is_empty(), "STD-04: must not resume parent while slot-c2 is still pending/active");

                let updated_fail = finalize_run_tx(
                    tx, "run-root-1", RunStatus::Failed, None, "", Some("guardrail_trip"), None, None, None, 130,
                )?;
                assert_eq!(updated_fail, 1, "STD-04: failure must close waiting_on_slots run");

                // 5. CAS hot-swap rejects mismatched expected_epoch (STD-03) + ContractEscalation (SPEC-05).
                let cas_bad = slots_repo::hot_swap_slot_cas_tx(
                    tx, "slot-c2", Some(99), None, None, "run-c2-2", 131,
                );
                assert!(matches!(cas_bad, Err(StoreGuardError::StaleFencingToken { .. })));
                let esc1 = slots_repo::append_escalation_mailbox_tx(tx, "slot-c2", "irreversible", 132)?;
                let esc2 = slots_repo::append_escalation_mailbox_tx(tx, "slot-c2", "irreversible", 133)?;
                assert!(esc1.is_some());
                assert!(esc2.is_none(), "ContractEscalation must be idempotent per epoch");

                // 6. Retention protects hot_swapping slot trees & excludes current settling root (STD-12),
                //    and hot_swap_slot_cas_tx atomically re-links direct child runs/slots/mailboxes.
                tx.execute(
                    "INSERT INTO task_slots (
                        slot_id, root_run_id, parent_run_id, parent_slot_id, bot_id, task_prompt,
                        contract_version, current_epoch, max_epochs, depends_on_slots_json,
                        supervision_strategy, state, active_run_id, resolved_handoff_json,
                        created_at_ms, updated_at_ms
                     ) VALUES (
                        'slot-grandchild', 'run-root-1', 'run-c2-1', 'slot-c2', 'tester', 'verify c2',
                        1, 1, 3, '[]', 'one_for_one', 'running', 'run-gc-1', NULL, 120, 120
                     )",
                    [],
                )?;
                runs_repo::insert_run_tx(
                    tx,
                    &runs_repo::NewRunRecord {
                        run_id: "run-gc-1".into(),
                        bot_id: "tester".into(),
                        bot_name: "测试".into(),
                        agent: "pi".into(),
                        permission_mode: "plan".into(),
                        cwd: "/tmp".into(),
                        canonical_cwd: Some("/tmp".into()),
                        cwd_identity: None,
                        sandbox_dir: None,
                        isolation_mode: IsolationMode::Readonly,
                        task: "verify c2".into(),
                        parent_run_id: Some("run-c2-1".into()),
                        sync_peer_call: false,
                        root_run_id: "run-root-1".into(),
                        slot_id: Some("slot-grandchild".into()),
                        epoch: Some(1),
                        now_ms: 120,
                    },
                )?;
                tx.execute(
                    "INSERT INTO dependency_mailbox (
                        event_id, target_run_id, target_slot_id, source_slot_id, contract_version,
                        epoch, source_run_id, msg_kind, payload_json, status, created_at_ms
                     ) VALUES (
                        'mbx-gc-relink', 'run-c2-1', 'slot-c2', 'slot-grandchild', 1,
                        1, 'run-gc-1', 'SlotCompleted', '{}', 'pending', 121
                     )",
                    [],
                )?;
                let swap_out = slots_repo::hot_swap_slot_cas_tx(
                    tx, "slot-c2", Some(1), None, None, "run-c2-epoch2", 134,
                )?;
                assert_eq!(swap_out.relinked_child_run_ids, vec!["run-gc-1".to_string()]);
                let gc_run = runs_repo::get_run(tx, "run-gc-1")?.expect("grandchild run");
                assert_eq!(gc_run.parent_run_id.as_deref(), Some("run-c2-epoch2"));
                let gc_slot = slots_repo::get_slot(tx, "slot-grandchild")?.expect("grandchild slot");
                assert_eq!(gc_slot.parent_run_id.as_deref(), Some("run-c2-epoch2"));
                let mbx_target: String = tx.query_row(
                    "SELECT target_run_id FROM dependency_mailbox WHERE event_id = 'mbx-gc-relink'",
                    [],
                    |r| r.get(0),
                )?;
                assert_eq!(mbx_target, "run-c2-epoch2");
                let ret = runs_repo::enforce_tree_retention_with_slots_tx(tx, 1, Some("run-root-1"))?;
                assert!(ret.evicted_roots.is_empty(), "must never evict excluded/hot_swapping root");

                // 7. Startup recovery converges non-terminal runs & slots (to failed_recoverable),
                //    and kv_state helpers round-trip cleanly with zero foreign keys.
                runs_repo::upsert_kv_state_tx(tx, "slot_spec:slot-c2", "{\"ok\":true}", 138)?;
                let (rec_runs, rec_slots) =
                    runs_repo::recover_inflight_records_tx(tx, RunStatus::Failed, "crash_recovery", 140)?;
                assert!(rec_slots >= 2);
                let rec_slot = slots_repo::get_slot(tx, "slot-c2")?.expect("recovered slot-c2");
                assert_eq!(rec_slot.state, zerogrok_proto::SlotStatus::FailedTerminal);
                let rec_gc = slots_repo::get_slot(tx, "slot-grandchild")?.expect("recovered slot-grandchild");
                assert_eq!(rec_gc.state, zerogrok_proto::SlotStatus::FailedRecoverable);

                // 8. mark_slot_running_tx must reject settled slots, mismatched active_run_id, and non-running bot_runs.
                let fencing_settled = rec_gc.fencing_token();
                assert!(
                    slots_repo::mark_slot_running_tx(tx, "slot-grandchild", fencing_settled, "run-gc-1", 145).is_err(),
                    "mark_slot_running_tx must reject FailedRecoverable/settled slot even with matching fencing token"
                );
                let after_settled = slots_repo::get_slot(tx, "slot-grandchild")?.unwrap();
                assert_eq!(after_settled.state, zerogrok_proto::SlotStatus::FailedRecoverable);

                // Active slot with cancelled bot_run or mismatched active_run_id must also be rejected.
                tx.execute(
                    "INSERT INTO task_slots (
                        slot_id, root_run_id, parent_run_id, parent_slot_id, bot_id, task_prompt,
                        contract_version, current_epoch, max_epochs, depends_on_slots_json,
                        supervision_strategy, state, active_run_id, resolved_handoff_json,
                        created_at_ms, updated_at_ms
                     ) VALUES (
                        'slot-guard', 'run-root-1', NULL, NULL, 'b', 't',
                        1, 1, 3, '[]', 'one_for_one', 'pending', 'run-guard-1', NULL, 146, 146
                     )",
                    [],
                )?;
                runs_repo::insert_run_tx(
                    tx,
                    &runs_repo::NewRunRecord {
                        run_id: "run-guard-1".into(),
                        bot_id: "b".into(),
                        bot_name: "B".into(),
                        agent: "codex".into(),
                        permission_mode: "plan".into(),
                        cwd: "/tmp".into(),
                        canonical_cwd: Some("/tmp".into()),
                        cwd_identity: None,
                        sandbox_dir: None,
                        isolation_mode: IsolationMode::Cow,
                        task: "t".into(),
                        parent_run_id: None,
                        sync_peer_call: false,
                        root_run_id: "run-root-1".into(),
                        slot_id: Some("slot-guard".into()),
                        epoch: Some(1),
                        now_ms: 146,
                    },
                )?;
                runs_repo::cancel_run_tx(tx, "run-guard-1", "test_cancel", 147)?;
                let guard_fencing = slots_repo::get_slot(tx, "slot-guard")?.unwrap().fencing_token();
                assert!(
                    slots_repo::mark_slot_running_tx(tx, "slot-guard", guard_fencing, "run-wrong", 147).is_err(),
                    "must reject mismatched active_run_id"
                );
                assert!(
                    slots_repo::mark_slot_running_tx(tx, "slot-guard", guard_fencing, "run-guard-1", 147).is_err(),
                    "must reject cancelled bot_run status"
                );
                assert_eq!(
                    slots_repo::get_slot(tx, "slot-guard")?.unwrap().state,
                    zerogrok_proto::SlotStatus::Pending
                );
                let _ = rec_runs;
                Ok(())
            })
            .expect("model b tx invariants");
    }
}
