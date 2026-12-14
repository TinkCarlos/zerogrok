//! `zerogrok-core`: APFS CoW sandbox, 3-way serial merge queue, 0-token guardrails,
//! Stage-3 contract gatekeeper, 16 MiB streaming telemetry, native binary resolver, and `TaskSlot` engine.

pub mod contract;
pub mod guardrail;
pub mod line_scanner;
pub mod merge_queue;
pub mod native_bin;
pub mod sandbox;
pub mod slot_engine;

#[cfg(test)]
mod tests {
    use crate::guardrail::{is_pid_alive, PidTreeTracker, ThrashDetector};
    use crate::line_scanner::{ByteLineScanner, ParsedToolEvent, TelemetryAccumulator};
    use crate::merge_queue::SerialMergeQueue;
    use crate::native_bin::{build_codex_resume_args, resolve_codex_native_binary};
    use crate::sandbox::{create_cow_sandbox, SandboxBackend};
    use crate::slot_engine::{CreateSlotRequest, HotSwapRequest, SlotOrchestrator};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::process::Command;
    use zerogrok_proto::{
        IsolationMode, MergeStatus, ObjectiveGate, SideEffectClass, SlotStatus,
        SupervisionStrategy, TaskContract, WorkerExecSpec,
    };
    use zerogrok_store::Store;

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn streams_large_jsonl_line_over_64kib_without_dropping_telemetry() {
        let mut scanner = ByteLineScanner::default();
        let mut acc = TelemetryAccumulator::default();
        let big_payload = "x".repeat(120 * 1024); // 120 KiB > old 64 KiB limit
        let line1 = format!(
            "{{\"type\":\"thread.started\",\"thread_id\":\"th-123\"}}\n\
             {{\"type\":\"item.completed\",\"item\":{{\"id\":\"t1\",\"type\":\"mcp_tool_call\",\"server\":\"zg\",\"tool\":\"apply_edits\",\"aggregated_output\":\"{big_payload}\"}}}}\n\
             {{\"type\":\"turn.completed\",\"usage\":{{\"input_tokens\":1200,\"output_tokens\":340}}}}\n"
        );
        for chunk in line1.as_bytes().chunks(4096) {
            scanner.push(chunk, |l| {
                acc.ingest_line(l);
            });
        }
        scanner.flush(|l| {
            acc.ingest_line(l);
        });
        assert_eq!(acc.native_session_id.as_deref(), Some("th-123"));
        assert_eq!(acc.telemetry.total_tool_calls, 1);
        assert_eq!(acc.telemetry.steps, 1);
        assert_eq!(acc.telemetry.usage.unwrap().total_tokens, 1540);
        assert_eq!(acc.telemetry.dropped_oversized_lines, 0);
    }

    #[test]
    fn pi_jsonl_telemetry_filters_non_assistant_and_counts_tools_once() {
        let mut acc = TelemetryAccumulator::default();
        let lines = [
            r#"{"type":"session","version":3,"id":"pi-sess-99","cwd":"/tmp"}"#,
            r#"{"type":"message_end","message":{"role":"system","content":""}}"#,
            r#"{"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}"#,
            r#"{"type":"tool_execution_start","toolCallId":"call_1","toolName":"read","args":{"path":"a.rs"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"call_1","toolName":"read","isError":false}"#,
            r#"{"type":"message_end","message":{"role":"toolResult","role2":"x"}}"#,
            r#"{"type":"message_end","message":{"role":"assistant","model":"gemini-hydrogen","usage":{"input":1352,"output":3,"cacheWrite":10,"totalTokens":1365}}}"#,
        ];
        for l in lines {
            acc.ingest_line(l);
        }
        assert_eq!(acc.native_session_id.as_deref(), Some("pi-sess-99"));
        assert_eq!(acc.telemetry.model.as_deref(), Some("gemini-hydrogen"));
        assert_eq!(acc.telemetry.steps, 1, "only assistant message_end increments steps");
        assert_eq!(acc.telemetry.total_tool_calls, 1, "start+end with same toolCallId counts once");
        let usage = acc.telemetry.usage.unwrap();
        assert_eq!(usage.total_tokens, 1365);
        assert_eq!(usage.cache_write_tokens, Some(10));
    }

    #[test]
    fn sandbox_rejects_traversal_and_absolute_dir_names() {
        let tmp = make_temp_dir("zg-sb-safe");
        let work = tmp.join("work");
        let sb_root = tmp.join("sbs");
        fs::create_dir_all(&work).unwrap();
        for bad in ["", ".", "..", "../escape", "a/b", "/tmp/abs"] {
            let err = crate::sandbox::create_cow_sandbox_with_dir_name(&work, &sb_root, "r1", bad)
                .unwrap_err();
            assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput, "must reject `{bad}`");
        }
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn codex_resume_args_avoid_unsupported_flags() {
        let args = build_codex_resume_args("th-999", "agent", Some("gpt-5")).unwrap();
        assert_eq!(args[0], "exec");
        assert_eq!(args[1], "resume");
        assert!(!args.contains(&"-s".to_string()));
        assert!(!args.contains(&"-C".to_string()));
        assert!(!args.contains(&"--approve-for-me".to_string()));
        assert!(args.iter().any(|a| a.contains("approvals_reviewer")));

        // Verify native binary bypass on fake npm layout
        let tmp = make_temp_dir("zg-codex-shim");
        let shim = tmp.join("node_modules/@openai/codex/bin/codex.js");
        let native = tmp.join(
            "node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex",
        );
        fs::create_dir_all(shim.parent().unwrap()).unwrap();
        fs::create_dir_all(native.parent().unwrap()).unwrap();
        fs::write(&shim, "#!/usr/bin/env node\n").unwrap();
        fs::write(&native, "#!/bin/sh\necho ok\n").unwrap();
        fs::set_permissions(&native, fs::Permissions::from_mode(0o755)).unwrap();
        let resolved = resolve_codex_native_binary(&shim);
        if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            assert_eq!(resolved, fs::canonicalize(&native).unwrap());
        }
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn thrash_detector_trips_on_three_identical_failures() {
        let mut td = ThrashDetector::default();
        let ev = ParsedToolEvent {
            tool_name: "bash".into(),
            args_canonical: "{\"cmd\":\"pytest\"}".into(),
            is_error: true,
            error_sig: "AssertionError: 1 != 2".into(),
        };
        assert!(td.observe(&ev).is_none());
        assert!(td.observe(&ev).is_none());
        assert!(td.observe(&ev).is_some());
    }

    #[test]
    fn kqueue_pid_tracker_reaps_grandchild_with_zero_orphans() {
        let tmp = make_temp_dir("zg-pid-reap");
        let grandchild_pid_file = tmp.join("gc.pid");
        let script = format!(
            "sleep 30 & echo $! > {}; sleep 30",
            grandchild_pid_file.display()
        );
        let mut child = Command::new("/bin/sh")
            .args(["-c", &script])
            .spawn()
            .expect("spawn sh");
        let root_pid = child.id() as i32;
        let tracker = PidTreeTracker::attach(root_pid);

        // Wait until grandchild PID file is written
        let mut gc_pid = 0i32;
        for _ in 0..40 {
            if let Ok(s) = fs::read_to_string(&grandchild_pid_file) {
                if let Ok(p) = s.trim().parse::<i32>() {
                    gc_pid = p;
                    break;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert!(gc_pid > 1, "grandchild PID must be captured");
        assert!(is_pid_alive(gc_pid));

        tracker.kill_process_tree(200);
        let _ = child.wait();
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(!is_pid_alive(root_pid));
        assert!(!is_pid_alive(gc_pid), "grandchild must NOT survive as orphan");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn cow_sandbox_and_parallel_merge_queue_preserve_real_cwd_on_conflict() {
        let tmp = make_temp_dir("zg-cow-merge");
        let real_cwd = tmp.join("repo");
        let sb_root = tmp.join("sandboxes");
        fs::create_dir_all(&real_cwd).unwrap();
        fs::write(real_cwd.join("shared.txt"), "line1\nline2\n").unwrap();
        fs::write(real_cwd.join("a.txt"), "orig_a\n").unwrap();

        let sb1 = create_cow_sandbox(&real_cwd, &sb_root, "r1").unwrap();
        let sb2 = create_cow_sandbox(&real_cwd, &sb_root, "r2").unwrap();
        #[cfg(target_os = "macos")]
        assert_eq!(sb1.backend, SandboxBackend::ApfsClonefile);

        let base1 = sb_root.join("base1");
        let base2 = sb_root.join("base2");
        crate::sandbox::clone_directory(&real_cwd, &base1).unwrap();
        crate::sandbox::clone_directory(&real_cwd, &base2).unwrap();

        // Disjoint file + conflicting edit
        fs::write(sb1.sandbox_dir.join("a.txt"), "from_r1\n").unwrap();
        fs::write(sb1.sandbox_dir.join("shared.txt"), "line1_r1\nline2\n").unwrap();
        fs::write(sb2.sandbox_dir.join("shared.txt"), "line1_r2\nline2\n").unwrap();
        fs::write(sb2.sandbox_dir.join("b.txt"), "from_r2\n").unwrap();

        let mq = SerialMergeQueue::new(&sb_root);
        let out1 = mq.enqueue_merge(sb1, base1, vec![], || true).await;
        assert_eq!(out1.status, MergeStatus::Merged);
        assert_eq!(fs::read_to_string(real_cwd.join("a.txt")).unwrap(), "from_r1\n");

        let out2 = mq.enqueue_merge(sb2, base2, vec![], || true).await;
        assert_eq!(out2.status, MergeStatus::Conflict);
        assert!(out2.conflict_patch_path.unwrap().exists());
        // real_cwd must NOT be corrupted by conflict markers or partial write of b.txt!
        assert_eq!(
            fs::read_to_string(real_cwd.join("shared.txt")).unwrap(),
            "line1_r1\nline2\n"
        );
        assert!(!real_cwd.join("b.txt").exists());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn bypass_hotswap_and_model_a_b_proactive_upstream_wakeup() {
        let tmp = make_temp_dir("zg-hotswap");
        let work = tmp.join("workspace");
        let sb_root = tmp.join("sandboxes");
        fs::create_dir_all(work.join("ui")).unwrap();
        fs::create_dir_all(work.join("backend")).unwrap();

        let store = Store::open(tmp.join("test.db")).unwrap();
        let orch = SlotOrchestrator::new(store.clone(), &sb_root);

        // 1. Model A: parent waits on slot_ui while attempt #1 violates scope and gets hot-swapped to #2.
        let root_id = "root-model-a".to_string();
        let (_s_parent, parent_run_id, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-parent-a".into()),
                root_run_id: root_id.clone(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "backend".into(),
                bot_name: "后端开发".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "parent coord".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 3".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        // Spawn leaf #1 that writes out of scope (`backend/evil.txt` instead of `ui/**`)
        let (slot_ui, _r_ui1, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-ui-a".into()),
                root_run_id: root_id.clone(),
                parent_run_id: Some(parent_run_id.clone()),
                parent_slot_id: Some("slot-parent-a".into()),
                bot_id: "ui-expert".into(),
                bot_name: "电脑操作专家".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: true,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "write ui/ok.txt".into(),
                    write_scope_globs: vec!["ui/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![ObjectiveGate::FileExists {
                        id: "ui-file".into(),
                        path: "ui/ok.txt".into(),
                        min_bytes: 2,
                    }],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo bad > backend/evil.txt; sleep 5".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        // Coordinator receives ScopeViolation via zero-polling `wait_for_events`
        let events = orch.wait_for_events(0, Some(&root_id), 3000).await;
        assert!(
            events.iter().any(|e| e.event_type == "ScopeViolation"),
            "expected ScopeViolation event, got {events:?}"
        );
        assert!(
            !work.join("backend/evil.txt").exists(),
            "scope-violating write must never touch real_cwd"
        );

        // Start Model A waiter concurrently, then coordinator hot-swaps slot-ui-a -> #2 directly!
        let orch_wait = orch.clone();
        let slot_for_wait = slot_ui.clone();
        let wait_task = tokio::spawn(async move { orch_wait.wait_for_slot(&slot_for_wait).await });

        let swap_out = orch
            .hot_swap_slot(HotSwapRequest {
                slot_id: slot_ui.clone(),
                new_bot_id: Some("ui-expert-v2".into()),
                new_bot_name: Some("电脑操作专家#2".into()),
                new_agent: Some("codex".into()),
                new_permission_mode: Some("agent".into()),
                revised_task: Some("write ui/ok.txt cleanly".into()),
                expected_epoch: Some(1),
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo 'ok' > ui/ok.txt".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                reason: "bypass parent after scope violation".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        let f2 = swap_out.fencing;
        assert_eq!(f2.epoch, 2);

        let resolution = tokio::time::timeout(std::time::Duration::from_secs(5), wait_task)
            .await
            .expect("Model A wait_for_slot timed out")
            .unwrap()
            .unwrap();
        assert_eq!(resolution.state, SlotStatus::Completed);
        assert_eq!(resolution.epoch, 2);
        assert_eq!(fs::read_to_string(work.join("ui/ok.txt")).unwrap(), "ok\n");

        // 2. Model B: parent marks itself waiting_on_slots & exits; hot-swapped leaf resolves & resumes parent!
        let root_b = "root-model-b".to_string();
        let (_sb_p, p_run_b, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-parent-b".into()),
                root_run_id: root_b.clone(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "backend".into(),
                bot_name: "后端开发".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "wait & resume".into(),
                    write_scope_globs: vec!["backend/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![ObjectiveGate::FileExists {
                        id: "backend-final".into(),
                        path: "backend/integrated.txt".into(),
                        min_bytes: 2,
                    }],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 0.08; echo 'parent_exiting_now'".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: Some("/bin/sh".into()),
                    resume_args: vec![
                        "-c".into(),
                        "printf '%s' \"$ZEROGROK_MAILBOX_JSON\" > backend/integrated.txt".into(),
                    ],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        orch.mark_run_waiting_on_slots(&p_run_b).unwrap();
        let (_s_leaf_b, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-ui-b".into()),
                root_run_id: root_b.clone(),
                parent_run_id: Some(p_run_b.clone()),
                parent_slot_id: Some("slot-parent-b".into()),
                bot_id: "ui-expert".into(),
                bot_name: "电脑操作专家".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "produce ui/b.txt".into(),
                    write_scope_globs: vec!["ui/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    // Child sleeps 220ms so parent (`sleep 0.08`) has ALREADY exited cleanly while child is running!
                    args: vec!["-c".into(), "sleep 0.22 && echo 'b_ready' > ui/b.txt".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let parent_res = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            orch.wait_for_slot("slot-parent-b"),
        )
        .await
        .expect("Model B wait_for_slot timed out")
        .unwrap();
        assert_eq!(parent_res.state, SlotStatus::Completed);
        let integrated = fs::read_to_string(work.join("backend/integrated.txt")).unwrap();
        assert!(
            integrated.contains("slot-ui-b"),
            "resumed parent must receive mailbox payload, got: {integrated}"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn rest_for_one_sibling_reset_and_irreversible_escalation_guard() {
        let tmp = make_temp_dir("zg-rest-for-one");
        let work = tmp.join("workspace");
        let sb_root = tmp.join("sandboxes");
        fs::create_dir_all(work.join("ui")).unwrap();

        let store = Store::open(tmp.join("test.db")).unwrap();
        let orch = SlotOrchestrator::new(store.clone(), &sb_root);

        // RestForOne scenario: slot-ui-r runs slow/wrong, slot-verify depends on slot-ui-r with RestForOne.
        let root = "root-rest-for-one".to_string();
        let (_s1, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-ui-r".into()),
                root_run_id: root.clone(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "ui-expert".into(),
                bot_name: "电脑操作专家".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "produce ui/v.txt".into(),
                    write_scope_globs: vec!["ui/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![ObjectiveGate::FileExists {
                        id: "v-file".into(),
                        path: "ui/v.txt".into(),
                        min_bytes: 2,
                    }],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo 'dirty_v1' > ui/v.txt".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let (_s2, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-verify-r".into()),
                root_run_id: root.clone(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "verifier".into(),
                bot_name: "对抗式验真".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "verify ui/v.txt".into(),
                    write_scope_globs: vec!["ui/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![ObjectiveGate::FileContainsRegex {
                        id: "verify-clean".into(),
                        path: "ui/v.txt".into(),
                        pattern: "clean_v2".into(),
                    }],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec!["slot-ui-r".into()],
                supervision: SupervisionStrategy::RestForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "cat ui/v.txt".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        // Wait until slot-verify-r fails on dirty_v1, then hot-swap upstream slot-ui-r to clean_v2 -> verify resets!
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            orch.wait_for_slot("slot-ui-r"),
        )
        .await
        .expect("RestForOne upstream wait_for_slot timed out")
        .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        orch.hot_swap_slot(HotSwapRequest {
            slot_id: "slot-ui-r".into(),
            worker: WorkerExecSpec {
                cmd: "/bin/sh".into(),
                args: vec!["-c".into(), "echo 'clean_v2' > ui/v.txt".into()],
                env: Default::default(),
                stdin_prompt: None,
                resume_cmd: None,
                resume_args: vec![],
                resume_stdin_prompt: None,
                ..Default::default()
            },
            reason: "upstream dirty -> clean_v2 triggers RestForOne sibling reset".into(),
            ..Default::default()
        })
        .await
        .unwrap();

        let v_res = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            orch.wait_for_slot("slot-verify-r"),
        )
        .await
        .expect("RestForOne verifier wait_for_slot timed out")
        .unwrap();
        assert_eq!(v_res.state, SlotStatus::Completed);
        assert_eq!(v_res.epoch, 2, "RestForOne must advance dependent verifier to epoch 2");

        // Irreversible guard check
        let (_s3, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-irrev".into()),
                root_run_id: "root-irrev".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "pay-ui".into(),
                bot_name: "外部支付操作".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "irreversible submit".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Irreversible,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "exit 1".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let err = orch
            .hot_swap_slot(HotSwapRequest {
                slot_id: "slot-irrev".into(),
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo retry".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                reason: "must refuse irreversible".into(),
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert!(err.contains("IRREVERSIBLE_SIDE_EFFECT"));

        let _ = fs::remove_dir_all(&tmp);
    }

    async fn run_worker_exit_case(
        agent: &str,
        permission_mode: &str,
        script: &str,
    ) -> (
        zerogrok_store::runs_repo::BotRunRow,
        SlotStatus,
        Vec<zerogrok_proto::CoordinatorEvent>,
        u32,
    ) {
        let tmp = make_temp_dir("zg-worker-exit");
        let work = tmp.join("workspace");
        fs::create_dir(&work).unwrap();
        let store = Store::open(tmp.join("test.db")).unwrap();
        let orch = SlotOrchestrator::new(store.clone(), &tmp.join("sandboxes"));
        let request = |agent: &str, permission_mode: &str, script: &str| CreateSlotRequest {
            root_run_id: "worker-exit-root".into(),
            bot_id: agent.into(),
            bot_name: agent.into(),
            agent: agent.into(),
            permission_mode: permission_mode.into(),
            cwd: work.clone(),
            isolation: IsolationMode::Readonly,
            contract: TaskContract {
                contract_version: 1,
                goal_spec: "Read-only review".into(),
                side_effect_class: SideEffectClass::ReadOnly,
                ..Default::default()
            },
            max_epochs: 2,
            transport_timeout_ms: 10_000,
            semantic_timeout_ms: 10_000,
            worker: WorkerExecSpec {
                cmd: "/bin/sh".into(),
                args: vec!["-c".into(), script.into()],
                ..Default::default()
            },
            ..Default::default()
        };
        let (parent_slot, parent_run, _) = orch
            .create_and_run_slot(request("shell", "plan", "sleep 10"))
            .await
            .unwrap();
        let mut events = orch.subscribe_events();
        let (slot_id, run_id, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                parent_run_id: Some(parent_run),
                parent_slot_id: Some(parent_slot),
                sync_peer_call: true,
                ..request(agent, permission_mode, script)
            })
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let event = events.recv().await.unwrap();
                if event.run_id == run_id
                    && matches!(event.event_type.as_str(), "SlotAttemptFailed" | "DeliverableReady")
                {
                    break;
                }
            }
        })
        .await
        .expect("worker must emit its outcome");
        let outcome = store.with_conn(|conn| {
            let run = zerogrok_store::runs_repo::get_run(conn, &run_id)?.unwrap();
            let slot = zerogrok_store::slots_repo::get_slot(conn, &slot_id)?.unwrap();
            let events = zerogrok_store::events_repo::query_coordinator_events(
                conn, 0, Some(&slot.root_run_id), 64,
            )?;
            let completed_mailbox_count = conn.query_row(
                "SELECT COUNT(*) FROM dependency_mailbox WHERE source_run_id = ?1 AND msg_kind = 'SlotCompleted'",
                [&run_id],
                |r| r.get(0),
            )?;
            Ok((run, slot.state, events.into_iter().filter(|ev| ev.run_id == run_id).collect(), completed_mailbox_count))
        }).unwrap();
        orch.cancel_all_active().await;
        fs::remove_dir_all(tmp).unwrap();
        outcome
    }

    #[tokio::test]
    async fn worker_exit_zero_records_antigravity_denial_without_deliverable() {
        let (run, state, events, completed_mailbox_count) = run_worker_exit_case("antigravity", "plan", r#"
            printf '%s\n' '{"event":"result","result":{"denied_actions":[{"action":"mcp(agy-fast_fast/batch_search)"}]}}'
            printf '%s\n' 'jetski: no output produced — a tool required the "mcp" permission that headless mode cannot prompt for, so it was auto-denied' >&2
        "#).await;
        assert_eq!(run.status, "denied", "persisted worker error: {:?}", run.error);
        assert_eq!(run.exit_code, Some(0));
        assert_ne!(state, SlotStatus::Completed);
        assert!(!events.iter().any(|ev| ev.event_type == "DeliverableReady"));
        let failure = events.iter().find(|ev| ev.event_type == "SlotAttemptFailed").unwrap();
        assert!(failure.summary.contains("Denied actions: mcp(agy-fast_fast/batch_search)"));
        assert!(failure.summary.contains("jetski: no output produced"));
        assert_eq!(completed_mailbox_count, 0);
    }

    #[tokio::test]
    async fn worker_exit_zero_accepts_antigravity_review_after_brain_artifact_denial() {
        let (run, _, events, _) = run_worker_exit_case("antigravity", "plan", r#"
            printf '%s\n' '{"event":"step_update","step_update":{"step_index":1,"step_type":"tool","state":"ERROR","tool_name":"write_file","tool_info":{"error":{"message":"Permission check failed: write_file(/home/worker/.gemini/antigravity-cli/brain/id/implementation_plan.md)"}}}}'
            printf '%s\n' 'Mentioning permission check failed and jetski: no output produced in review prose'
            printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"Mentioning permission check failed and jetski: no output produced in review prose","denied_actions":[]}}'
        "#).await;
        assert_eq!(run.status, "completed", "persisted worker error: {:?}", run.error);
        assert!(events.iter().any(|ev| ev.event_type == "DeliverableReady"));
    }

    #[tokio::test]
    async fn worker_exit_zero_denies_antigravity_brain_artifact_without_response() {
        let (run, _, events, completed_mailbox_count) = run_worker_exit_case("antigravity", "plan", r#"
            printf '%s\n' '{"event":"step_update","step_update":{"step_type":"tool","state":"ERROR","tool_name":"write_file","tool_info":{"error":{"message":"Permission check failed: write_file(/home/worker/.gemini/antigravity-cli/brain/id/implementation_plan.md)"}}}}'
            printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":" "}}'
        "#).await;
        assert_eq!(run.status, "denied", "persisted worker error: {:?}", run.error);
        assert_eq!(run.exit_code, Some(0));
        assert!(!events.iter().any(|ev| ev.event_type == "DeliverableReady"));
        assert!(events.iter().any(|ev| ev.event_type == "SlotAttemptFailed"));
        assert_eq!(completed_mailbox_count, 0);
    }

    #[tokio::test]
    async fn worker_exit_zero_denies_antigravity_agent_without_response_after_tool_denial() {
        let (run, state, events, _) = run_worker_exit_case("antigravity", "agent", r#"
            printf '%s\n' '{"event":"step_update","step_update":{"step_type":"tool","state":"ERROR","tool_name":"write_file","tool_info":{"error":{"message":"permission check failed for write_file"}}}}'
            printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":""}}'
            exit 0
        "#).await;
        assert_eq!(run.status, "denied", "persisted worker error: {:?}", run.error);
        assert_eq!(run.exit_code, Some(0));
        assert_ne!(state, SlotStatus::Completed);
        assert!(!events.iter().any(|ev| ev.event_type == "DeliverableReady"));
    }

    #[tokio::test]
    async fn worker_exit_zero_ignores_empty_antigravity_result_status() {
        let (run, _, events, _) = run_worker_exit_case("antigravity", "plan", r#"
            printf '%s\n' '{"event":"result","result":{"status":"","response":"ok"}}'
        "#).await;
        assert_eq!(run.status, "completed", "persisted worker error: {:?}", run.error);
        assert!(events.iter().any(|ev| ev.event_type == "DeliverableReady"));
    }

    #[tokio::test]
    async fn worker_exit_zero_does_not_apply_antigravity_denials_to_pi() {
        let (run, _, events, _) = run_worker_exit_case("pi", "plan", r#"
            printf '%s\n' 'permission check failed: user denied permission' >&2
            printf '%s\n' 'Review complete.'
        "#).await;
        assert_eq!(run.status, "completed", "persisted worker error: {:?}", run.error);
        assert_eq!(run.exit_code, Some(0));
        assert!(events.iter().any(|ev| ev.event_type == "DeliverableReady"));
        assert!(!events.iter().any(|ev| ev.event_type == "SlotAttemptFailed"));
    }

    #[tokio::test]
    async fn worker_exit_nonzero_preserves_model_diagnostic() {
        let (run, _, events, _) = run_worker_exit_case("pi", "plan", r#"
            for i in 1 2 3 4 5 6 7 8 9 10; do
                printf '%s\n' 'Startup warning: waiting for plugins to load' >&2
            done
            printf '\033[31m%s\n  %s\033[0m\n' 'Error: Model "cursor/grok-4.7" not found.' 'Use --list-models to see available models.' >&2
            exit 1
        "#).await;
        let expected = r#"Error: Model "cursor/grok-4.7" not found. Use --list-models to see available models."#;
        assert_eq!(run.status, "failed");
        assert_eq!(run.exit_code, Some(1));
        assert!(run.output_preview.ends_with(expected), "preview: {}", run.output_preview);
        assert!(run.output_preview.chars().count() <= 300);
        assert!(run.error.as_deref().unwrap_or_default().ends_with(expected));
        let failure = events.iter().find(|ev| ev.event_type == "SlotAttemptFailed").unwrap();
        assert!(failure.summary.contains(expected));
    }

    #[tokio::test]
    async fn contract_blocks_fake_exit_zero_and_accepts_scoped_handoff_file() {
        let tmp = make_temp_dir("zg-contract-gate");
        let work = tmp.join("workspace");
        let sb_root = tmp.join("sandboxes");
        fs::create_dir_all(work.join("ui")).unwrap();

        let store = Store::open(tmp.join("test.db")).unwrap();
        let orch = SlotOrchestrator::new(store.clone(), &sb_root);

        // Worker exits 0 without writing `.zerogrok-handoff.json` or required artifact -> MUST fail with ContractGateFailed!
        let (slot_g, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-gate-strict".into()),
                root_run_id: "root-gate".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "ui-expert".into(),
                bot_name: "电脑操作专家".into(),
                agent: "codex".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "strict handoff".into(),
                    write_scope_globs: vec!["ui/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![ObjectiveGate::FileExists {
                        id: "ui-out".into(),
                        path: "ui/out.txt".into(),
                        min_bytes: 2,
                    }],
                    required_output_fields: vec!["verifiedUrl".into()],
                    require_mcp_handoff: true,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo fake_exit_0".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let evs = orch.wait_for_events(0, Some("root-gate"), 3000).await;
        assert!(
            evs.iter().any(|e| e.event_type == "ContractGateFailed"),
            "exit 0 without handoff/gates must emit ContractGateFailed, got {evs:?}"
        );

        // Now hot-swap to a compliant worker writing BOTH ui/out.txt AND .zerogrok-handoff.json
        orch.hot_swap_slot(HotSwapRequest {
            slot_id: slot_g.clone(),
            worker: WorkerExecSpec {
                cmd: "/bin/sh".into(),
                args: vec![
                    "-c".into(),
                    "echo ok > ui/out.txt && printf '{\"status\":\"done\",\"summary\":\"ok\",\"structuredOutput\":{\"verifiedUrl\":\"https://local\"},\"source\":\"mcp_tool\"}' > .zerogrok-handoff.json".into(),
                ],
                env: Default::default(),
                stdin_prompt: None,
                resume_cmd: None,
                resume_args: vec![],
                resume_stdin_prompt: None,
                ..Default::default()
            },
            reason: "retry with valid handoff and artifact".into(),
            ..Default::default()
        })
        .await
        .unwrap();

        let res = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            orch.wait_for_slot(&slot_g),
        )
        .await
        .expect("strict gate wait timed out")
        .unwrap();
        assert_eq!(res.state, SlotStatus::Completed);
        assert_eq!(res.epoch, 2);
        assert!(work.join("ui/out.txt").exists());
        assert!(!work.join(".zerogrok-handoff.json").exists(), "handoff control file must not pollute real_cwd");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn readonly_on_nonempty_repo_with_concurrent_writes_and_codegraph_succeeds() {
        let tmp = make_temp_dir("zg-ro-nonempty");
        let work = tmp.join("workspace");
        let sb_root = tmp.join("sandboxes");
        fs::create_dir_all(work.join(".claude-plugin")).unwrap();
        fs::create_dir_all(work.join(".codegraph")).unwrap();
        fs::create_dir_all(work.join("src")).unwrap();
        fs::write(work.join(".claude-plugin/marketplace.json"), "{}\n").unwrap();
        fs::write(work.join(".dockerignore"), "target\n").unwrap();
        fs::write(work.join(".codegraph/codegraph.db-wal"), "wal-seed").unwrap();
        fs::write(work.join("src/lib.rs"), "pub fn ok() {}\n").unwrap();

        let store = Store::open(tmp.join("test.db")).unwrap();
        let orch = SlotOrchestrator::new(store.clone(), &sb_root);

        let concurrent_src = work.join("src/concurrent_merge.rs");
        let concurrent_cg = work.join(".codegraph/daemon.log");
        let cmd = format!(
            "echo concurrent_ok > {} && echo cg_tick >> {} && cat .dockerignore >/dev/null",
            concurrent_src.display(),
            concurrent_cg.display()
        );
        let (slot_id, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-ro-nonempty".into()),
                root_run_id: "root-ro-nonempty".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "bot-d02da751".into(),
                bot_name: "测试用例编写专家".into(),
                agent: "pi".into(),
                permission_mode: "plan".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "readonly plan inspection".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), cmd],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let res = tokio::time::timeout(std::time::Duration::from_secs(5), orch.wait_for_slot(&slot_id))
            .await
            .expect("readonly wait timed out")
            .unwrap();
        assert_eq!(res.state, SlotStatus::Completed);
        let evs = orch.wait_for_events(0, Some("root-ro-nonempty"), 100).await;
        assert!(
            !evs.iter().any(|e| e.event_type == "ContractGateFailed"),
            "Readonly on non-empty repo must not fail ContractGateFailed, got {evs:?}"
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn cow_readonly_contract_still_blocks_worker_writes_and_ignores_codegraph() {
        let tmp = make_temp_dir("zg-cow-ro");
        let work = tmp.join("workspace");
        let sb_root = tmp.join("sandboxes");
        fs::create_dir_all(work.join(".codegraph")).unwrap();
        fs::create_dir_all(work.join("src")).unwrap();
        fs::write(work.join(".codegraph/codegraph.db-wal"), "seed").unwrap();
        fs::write(work.join("src/main.rs"), "fn main() {}\n").unwrap();

        let store = Store::open(tmp.join("test.db")).unwrap();
        let orch = SlotOrchestrator::new(store.clone(), &sb_root);

        // Subcase A: CoW + ReadOnly writing only under `.codegraph/` must succeed.
        let (slot_cg, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-cow-cg".into()),
                root_run_id: "root-cow-ro".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "ro-cow-a".into(),
                bot_name: "只读沙箱A".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "ignore codegraph daemon writes".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo cg >> .codegraph/daemon.log".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let res_cg = tokio::time::timeout(std::time::Duration::from_secs(5), orch.wait_for_slot(&slot_cg))
            .await
            .expect("cow cg wait timed out")
            .unwrap();
        assert_eq!(res_cg.state, SlotStatus::Completed);

        // Subcase B: CoW + ReadOnly writing `src/illegal.txt` MUST be blocked and real_cwd untouched.
        let (slot_bad, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-cow-bad".into()),
                root_run_id: "root-cow-ro".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "ro-cow-b".into(),
                bot_name: "只读沙箱B".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "must block src write".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo bad > src/illegal.txt && sleep 0.2".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let res_bad = tokio::time::timeout(std::time::Duration::from_secs(5), orch.wait_for_slot(&slot_bad))
            .await
            .expect("cow bad wait timed out")
            .unwrap();
        assert_eq!(res_bad.state, SlotStatus::FailedTerminal);
        assert!(!work.join("src/illegal.txt").exists(), "real_cwd must never receive illegal write");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn shared_mode_captures_real_baseline_and_enforces_write_scope() {
        let tmp = make_temp_dir("zg-shared-scope");
        let work = tmp.join("workspace");
        let sb_root = tmp.join("sandboxes");
        fs::create_dir_all(work.join("allowed")).unwrap();
        fs::write(work.join(".dockerignore"), "target\n").unwrap();

        let store = Store::open(tmp.join("test.db")).unwrap();
        let orch = SlotOrchestrator::new(store.clone(), &sb_root);

        // 1. Shared + Idempotent writing inside `allowed/**` succeeds without blaming existing `.dockerignore`.
        let (slot_ok, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-shared-ok".into()),
                root_run_id: "root-shared-scope".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "shared-a".into(),
                bot_name: "共享写A".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Shared,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "write inside allowed".into(),
                    write_scope_globs: vec!["allowed/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo ok > allowed/ok.txt".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let res_ok = tokio::time::timeout(std::time::Duration::from_secs(5), orch.wait_for_slot(&slot_ok))
            .await
            .expect("shared ok timed out")
            .unwrap();
        assert_eq!(res_ok.state, SlotStatus::Completed);

        // 2. Shared + Idempotent writing `forbidden.txt` outside `allowed/**` MUST fail `write_scope`.
        let (slot_oob, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-shared-oob".into()),
                root_run_id: "root-shared-scope".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "shared-b".into(),
                bot_name: "共享写B".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Shared,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "write outside allowed".into(),
                    write_scope_globs: vec!["allowed/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo oob > forbidden.txt".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let res_oob = tokio::time::timeout(std::time::Duration::from_secs(5), orch.wait_for_slot(&slot_oob))
            .await
            .expect("shared oob timed out")
            .unwrap();
        assert_eq!(res_oob.state, SlotStatus::FailedTerminal);

        // 3. Readonly isolation + scoped writable contract MUST fail closed (no silent bypass).
        let (slot_ro_scoped, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-ro-scoped".into()),
                root_run_id: "root-ro-scoped".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "ro-scoped".into(),
                bot_name: "越权声明".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "readonly isolation with write globs".into(),
                    write_scope_globs: vec!["allowed/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo hi".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let res_ro_scoped = tokio::time::timeout(std::time::Duration::from_secs(5), orch.wait_for_slot(&slot_ro_scoped))
            .await
            .expect("ro scoped timed out")
            .unwrap();
        assert_eq!(res_ro_scoped.state, SlotStatus::FailedTerminal);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn scanner_pi_thrash_and_oversized_and_codex_steps_regressions() {
        // 1. STD-01: 3 distinct Pi bash errors must NOT false-trip ThrashDetector; 3 identical ones MUST trip with non-empty error_sig.
        let mut acc = TelemetryAccumulator::default();
        let mut td = ThrashDetector::default();
        for (i, cmd_str) in ["rg missing_a", "diff x y", "cargo test nope"].iter().enumerate() {
            let start = format!(
                r#"{{"type":"tool_execution_start","toolCallId":"c{i}","toolName":"bash","args":{{"command":"{cmd_str}"}}}}"#
            );
            let end = format!(
                r#"{{"type":"tool_execution_end","toolCallId":"c{i}","toolName":"bash","result":{{"exitCode":1,"output":"err_{i}"}},"isError":true}}"#
            );
            acc.ingest_line(&start);
            let out = acc.ingest_line(&end);
            let trip = td.observe(&out.tool_event.expect("tool event"));
            assert!(trip.is_none(), "STD-01: distinct Pi tool failures must NOT trip ThrashDetector on call {i}");
        }
        for k in 0..3 {
            let s = format!(r#"{{"type":"tool_execution_start","toolCallId":"same_{k}","toolName":"bash","args":{{"command":"pytest"}}}}"#);
            let e = format!(r#"{{"type":"tool_execution_end","toolCallId":"same_{k}","toolName":"bash","result":"identical_boom","isError":true}}"#);
            acc.ingest_line(&s);
            let out = acc.ingest_line(&e);
            let trip = td.observe(&out.tool_event.unwrap());
            if k < 2 {
                assert!(trip.is_none());
            } else {
                match trip {
                    Some(zerogrok_proto::GuardrailTrip::ThrashDetected { error_sig, .. }) => {
                        assert!(error_sig.contains("identical_boom"), "error_sig must capture result");
                    }
                    other => panic!("expected ThrashDetected, got {other:?}"),
                }
            }
        }

        // 2. STD-14: Oversized chunked line must cap sample at OVERSIZED_SAMPLE_BYTES (8 KiB), not dump whole buffer.
        let mut small_cap_scanner = ByteLineScanner::new(32 * 1024);
        let mut emitted = Vec::new();
        let chunk_4k = vec![b'a'; 4096];
        for _ in 0..9 {
            small_cap_scanner.push(&chunk_4k, |l| emitted.push(l.to_string()));
        }
        assert_eq!(emitted.len(), 1);
        assert!(
            emitted[0].len() < 10_000,
            "STD-14: oversized marker must slice <= 8KiB sample, got {} bytes",
            emitted[0].len()
        );

        // 3. STD-14: Codex steps (no double +1 on agent_message + turn.completed, reasoning separates waves, thread.started locks first ID).
        let mut c_acc = TelemetryAccumulator::default();
        for l in [
            r#"{"type":"thread.started","thread_id":"th-first"}"#,
            r#"{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"hello"}}"#,
            r#"{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}"#,
            r#"{"type":"thread.started","thread_id":"th-hijack"}"#,
        ] {
            c_acc.ingest_line(l);
        }
        assert_eq!(c_acc.native_session_id.as_deref(), Some("th-first"), "thread.started must not overwrite first session_id");
        assert_eq!(c_acc.telemetry.steps, 1, "agent_message + turn.completed in 1 turn must count 1 step, not 2");

        // 4. STD-15 / R6: build_codex_resume_args unknown mode fails safe to read-only, uses `--`, and rejects `-`-prefixed/empty IDs.
        let r_args = build_codex_resume_args("th-safe", "mystery_mode", None).unwrap();
        assert!(
            r_args.iter().any(|a| a.contains("read-only")),
            "unknown permission_mode must default to read-only"
        );
        assert!(r_args.contains(&"--".to_string()), "must separate positional thread_id with `--`");
        assert!(build_codex_resume_args("-flag-inject", "plan", None).is_err());
        assert!(build_codex_resume_args("---", "plan", None).is_err());
        assert!(build_codex_resume_args("", "plan", None).is_err());
    }

    #[tokio::test]
    async fn sandbox_symlink_escape_and_merge_rollback_regressions() {
        let tmp = make_temp_dir("zg-symlink-merge");
        let outside = tmp.join("outside_secret.txt");
        fs::write(&outside, "ORIGINAL_SECRET").unwrap();

        let real_cwd = tmp.join("repo");
        let sb_root = tmp.join("sandboxes");
        fs::create_dir_all(real_cwd.join("crates/demo/src/target")).unwrap();
        fs::write(real_cwd.join("crates/demo/src/target/nested.rs"), "pub const X: i32 = 1;\n").unwrap();
        fs::create_dir_all(real_cwd.join("engine/target/debug")).unwrap();
        fs::write(
            real_cwd.join("engine/target/CACHEDIR.TAG"),
            "Signature: 8a477f597d28d172789f06886806bc55\n# Cargo build cache\n",
        )
        .unwrap();
        fs::write(real_cwd.join("engine/target/debug/huge.bin"), "artifact").unwrap();
        std::os::unix::fs::symlink(&outside, real_cwd.join("config.yaml")).unwrap();

        // STD-10: Reverse containment (`real_cwd` inside `sandbox_dir`) must be rejected without deleting `real_cwd`.
        let fake_inside_cwd = sb_root.join("danger");
        fs::create_dir_all(&fake_inside_cwd).unwrap();
        fs::write(fake_inside_cwd.join("precious.txt"), "keep").unwrap();
        let rev_err = crate::sandbox::create_cow_sandbox_with_dir_name(&fake_inside_cwd, &sb_root, "r0", "danger");
        assert!(rev_err.is_err(), "STD-10: must reject real_cwd residing inside sandbox_dir");
        assert!(fake_inside_cwd.join("precious.txt").exists(), "must not wipe real_cwd");

        // STD-10: Deep `crates/demo/src/target/nested.rs` must NOT be skipped, while Cargo `engine/target` (with CACHEDIR.TAG) IS skipped.
        let sb1 = create_cow_sandbox(&real_cwd, &sb_root, "r-sym").unwrap();
        assert!(
            sb1.base_manifest.contains_key(&PathBuf::from("crates/demo/src/target/nested.rs")),
            "STD-10: nested src/target directory must be tracked in manifest"
        );
        assert!(
            !sb1.base_manifest.contains_key(&PathBuf::from("engine/target/debug/huge.bin")),
            "nested Cargo target/ with CACHEDIR.TAG must be skipped from manifest"
        );

        // STD-06: Replacing a symlink in sandbox with a regular file must NEVER overwrite the external symlink target!
        fs::remove_file(sb1.sandbox_dir.join("config.yaml")).unwrap();
        fs::write(sb1.sandbox_dir.join("config.yaml"), "HACKED_OUTSIDE").unwrap();
        let base1 = sb_root.join("base-sym");
        crate::sandbox::clone_directory(&real_cwd, &base1).unwrap();
        let mq = SerialMergeQueue::new(&sb_root);
        let _ = mq
            .enqueue_merge(
                sb1,
                base1,
                vec![ObjectiveGate::FileExists {
                    id: "fail-gate".into(),
                    path: "nonexistent.txt".into(),
                    min_bytes: 1,
                }],
                || true,
            )
            .await;
        assert_eq!(
            fs::read_to_string(&outside).unwrap(),
            "ORIGINAL_SECRET",
            "STD-06: staging merge must never follow symlink to overwrite external host file"
        );

        // STD-06 & SPEC-02: Symlink spoofing & path traversal in ObjectiveGate / ReadOnly contract must fail!
        let sb_ro = create_cow_sandbox(&real_cwd, &sb_root, "r-ro-sym").unwrap();
        fs::create_dir_all(sb_ro.sandbox_dir.join("ui")).unwrap();
        std::os::unix::fs::symlink(&outside, sb_ro.sandbox_dir.join("ui/spoof.txt")).unwrap();
        let ro_ctr = TaskContract {
            contract_version: 1,
            goal_spec: "ro".into(),
            write_scope_globs: vec![],
            forbidden_patterns: vec!["secret/**".into()],
            side_effect_class: SideEffectClass::ReadOnly,
            compensation_cmd: None,
            objective_gates: vec![ObjectiveGate::FileExists {
                id: "spoof".into(),
                path: "ui/spoof.txt".into(),
                min_bytes: 1,
            }],
            required_output_fields: vec![],
            require_mcp_handoff: false,
                ..Default::default()
        };
        let dummy_handoff = zerogrok_proto::HandoffEnvelope {
            status: "done".into(),
            summary: "ok".into(),
            artifacts: vec![],
            evidence: vec![],
            open_issues: vec![],
            structured_output: None,
            gate_report: None,
            source: "fallback_excerpt".into(),
        };
        let rep = crate::contract::verify_commit_contract(
            &ro_ctr,
            1,
            &sb_ro.sandbox_dir,
            Some(&sb_ro.base_manifest),
            &dummy_handoff,
        );
        assert!(!rep.passed, "STD-06: symlink creation & symlink gate target must fail ReadOnly contract");

        let rep_missing_base = crate::contract::verify_commit_contract(
            &ro_ctr,
            1,
            &real_cwd,
            None,
            &dummy_handoff,
        );
        assert!(!rep_missing_base.passed, "SPEC-02: non-empty forbidden_patterns without baseline must fail closed");

        // STD-11: File -> Directory refactor (`a` file replaced by `a/item.txt`) must merge cleanly!
        let refactor_cwd = tmp.join("refactor_repo");
        fs::create_dir_all(&refactor_cwd).unwrap();
        fs::write(refactor_cwd.join("mod_a"), "old_file").unwrap();
        let sb_ref = create_cow_sandbox(&refactor_cwd, &sb_root, "r-ref").unwrap();
        let base_ref = sb_root.join("base-ref");
        crate::sandbox::clone_directory(&refactor_cwd, &base_ref).unwrap();
        fs::remove_file(sb_ref.sandbox_dir.join("mod_a")).unwrap();
        fs::create_dir_all(sb_ref.sandbox_dir.join("mod_a")).unwrap();
        fs::write(sb_ref.sandbox_dir.join("mod_a/sub.txt"), "new_dir_child").unwrap();
        let out_ref = mq.enqueue_merge(sb_ref, base_ref, vec![], || true).await;
        assert_eq!(out_ref.status, MergeStatus::Merged, "STD-11: file->dir refactor must merge cleanly: {}", out_ref.detail);
        assert_eq!(fs::read_to_string(refactor_cwd.join("mod_a/sub.txt")).unwrap(), "new_dir_child");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn guardrail_shell_gate_reaps_grandchild_and_clamps_max_timeout() {
        let tmp = make_temp_dir("zg-shell-gate-reap");
        let gc_file = tmp.join("gate_gc.pid");
        let script = format!("sleep 30 & echo $! > {}; sleep 30", gc_file.display());
        let rep = crate::contract::evaluate_objective_gates(
            &tmp,
            &[
                ObjectiveGate::ShellCommand {
                    id: "timeout-reap".into(),
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), script],
                    expect_exit_code: 0,
                    timeout_ms: 200,
                },
                ObjectiveGate::ShellCommand {
                    id: "overflow-safe".into(),
                    cmd: "/usr/bin/true".into(),
                    args: vec![],
                    expect_exit_code: 0,
                    timeout_ms: u64::MAX,
                },
            ],
            None,
            &[],
        );
        assert!(!rep.passed);
        let gc_pid: i32 = fs::read_to_string(&gc_file)
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
        assert!(gc_pid > 1, "gate grandchild PID should have started");
        std::thread::sleep(std::time::Duration::from_millis(60));
        assert!(
            !is_pid_alive(gc_pid),
            "STD-09: timed-out ShellCommand gate must reap grandchild process tree"
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn slot_cancel_and_missing_wait_and_model_b_guards_regressions() {
        let tmp = make_temp_dir("zg-cancel-guards");
        let work = tmp.join("work");
        let sb_root = tmp.join("sbs");
        fs::create_dir_all(&work).unwrap();
        let store = Store::open(tmp.join("test.db")).unwrap();
        let orch = SlotOrchestrator::new(store, &sb_root);

        // 1. STD-05: wait_for_slot on nonexistent slot must return Err immediately (never hang).
        let missing_wait = tokio::time::timeout(
            std::time::Duration::from_millis(200),
            orch.wait_for_slot("slot-does-not-exist"),
        )
        .await
        .expect("STD-05: wait_for_slot on missing slot hung instead of returning Err");
        assert!(missing_wait.is_err());

        // 2. STD-04: mark_run_waiting_on_slots without resume_cmd must fail fast.
        let (slot_c, run_c, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-cancel-me".into()),
                root_run_id: "root-cancel".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "w".into(),
                bot_name: "工作者".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "long sleep".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 10".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        assert!(
            orch.mark_run_waiting_on_slots(&run_c).is_err(),
            "STD-04: slot without resume_cmd must reject mark_run_waiting_on_slots"
        );

        // 3. STD-02: cancelling epoch 1 (< max_epochs=3) must converge slot to FailedTerminal and unblock wait_for_slot!
        let orch_w = orch.clone();
        let sid_w = slot_c.clone();
        let waiter = tokio::spawn(async move { orch_w.wait_for_slot(&sid_w).await });
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        let cancelled = orch.cancel_run(&run_c, false, "test_cancel").await;
        assert_eq!(cancelled, vec![run_c]);
        let wait_out = tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
            .await
            .expect("STD-02: wait_for_slot hung after slot.cancel")
            .unwrap()
            .unwrap();
        assert_eq!(wait_out.state, SlotStatus::FailedTerminal);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn rest_for_one_irreversible_precheck_and_exhausted_epochs_and_shared_mutex_regressions() {
        let tmp = make_temp_dir("zg-rfo-shared");
        let work = tmp.join("work");
        let sb_root = tmp.join("sbs");
        fs::create_dir_all(work.join("frontend")).unwrap();
        fs::create_dir_all(work.join("backend")).unwrap();
        let store = Store::open(tmp.join("test.db")).unwrap();
        let orch = SlotOrchestrator::new(store.clone(), &sb_root);

        // 1. STD-03(a): RestForOne downstream Irreversible slot must block upstream hot_swap BEFORE killing downstream!
        let _ = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-up-irrev".into()),
                root_run_id: "root-rfo-irrev".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "up".into(),
                bot_name: "上游".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "up".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/usr/bin/true".into(),
                    args: vec![],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let (_, irrev_run_id, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-down-irrev".into()),
                root_run_id: "root-rfo-irrev".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "down".into(),
                bot_name: "不可逆下游".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "down irrev".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Irreversible,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec!["slot-up-irrev".into()],
                supervision: SupervisionStrategy::RestForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 2".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            orch.wait_for_slot("slot-up-irrev"),
        )
        .await
        .expect("slot-up-irrev wait timed out")
        .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;

        let swap_err = orch
            .hot_swap_slot(HotSwapRequest {
                slot_id: "slot-up-irrev".into(),
                worker: WorkerExecSpec {
                    cmd: "/usr/bin/true".into(),
                    args: vec![],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                reason: "must refuse because dependent RestForOne sibling is Irreversible".into(),
                ..Default::default()
            })
            .await;
        assert!(swap_err.is_err(), "STD-03: upstream hot_swap must fail when RestForOne dependent is Irreversible");
        let down_run = store.with_conn(|c| zerogrok_store::runs_repo::get_run(c, &irrev_run_id)).unwrap().unwrap();
        assert_eq!(down_run.status, "running", "STD-03: Irreversible sibling must NOT be killed before precheck");
        let _ = orch.cancel_run(&irrev_run_id, true, "cleanup").await;

        // 2. STD-03(b): RestForOne dependent that exhausted maxEpochs must NOT keep stale Completed state!
        let _ = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-u-cap".into()),
                root_run_id: "root-rfo-cap".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "u".into(),
                bot_name: "U".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "u".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/usr/bin/true".into(),
                    args: vec![],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let _ = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-v-cap".into()),
                root_run_id: "root-rfo-cap".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "v".into(),
                bot_name: "V".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "v".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec!["slot-u-cap".into()],
                supervision: SupervisionStrategy::RestForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/usr/bin/true".into(),
                    args: vec![],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(2), orch.wait_for_slot("slot-v-cap"))
                .await
                .unwrap()
                .unwrap()
                .state,
            SlotStatus::Completed
        );
        let _ = orch
            .hot_swap_slot(HotSwapRequest {
                slot_id: "slot-u-cap".into(),
                worker: WorkerExecSpec {
                    cmd: "/usr/bin/true".into(),
                    args: vec![],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                reason: "swap u".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        let v_after = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            orch.wait_for_slot("slot-v-cap"),
        )
        .await
        .expect("slot-v-cap wait timed out")
        .unwrap();
        assert_eq!(
            v_after.state,
            SlotStatus::FailedTerminal,
            "STD-03: exhausted RestForOne verifier must become FailedTerminal, never keep stale Completed"
        );

        // 3. STD-07: Two concurrent writable IsolationMode::Shared slots on same cwd must serialize cleanly without false ScopeViolation!
        let (s_sh1, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-sh-1".into()),
                root_run_id: "root-sh-conc".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "fe".into(),
                bot_name: "前端".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Shared,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "fe".into(),
                    write_scope_globs: vec!["frontend/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 0.15 && echo fe > frontend/app.js".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let (s_sh2, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-sh-2".into()),
                root_run_id: "root-sh-conc".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "be".into(),
                bot_name: "后端".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Shared,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "be".into(),
                    write_scope_globs: vec!["backend/**".into()],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo be > backend/api.rs".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(3), orch.wait_for_slot(&s_sh1))
                .await
                .expect("s_sh1 timed out")
                .unwrap()
                .state,
            SlotStatus::Completed
        );
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(3), orch.wait_for_slot(&s_sh2))
                .await
                .expect("s_sh2 timed out")
                .unwrap()
                .state,
            SlotStatus::Completed
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn round1_review_fixes_regressions() {
        let tmp = make_temp_dir("zg-r1-fixes");
        let work = tmp.join("work");
        let sb_root = tmp.join("sbs");
        fs::create_dir_all(&work).unwrap();

        // 1. R1-6: Root process exiting 0 immediately after backgrounding a grandchild must STILL reap the grandchild!
        let gc_early = tmp.join("early_gc.pid");
        let rep = crate::contract::evaluate_objective_gates(
            &work,
            &[ObjectiveGate::ShellCommand {
                id: "bg-leak".into(),
                cmd: "/bin/sh".into(),
                args: vec![
                    "-c".into(),
                    format!("sleep 30 >/dev/null 2>&1 </dev/null & echo $! > {}; exit 0", gc_early.display()),
                ],
                expect_exit_code: 0,
                timeout_ms: 2_000,
            }],
            None,
            &[],
        );
        assert!(rep.passed);
        let early_pid: i32 = fs::read_to_string(&gc_early).unwrap().trim().parse().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(
            !is_pid_alive(early_pid),
            "R1-6: backgrounded grandchild must be reaped even when root shell exits 0 immediately"
        );

        // 2. R1-7: 3-way merge on executable 0o755 script must preserve executable permission bits!
        let exec_repo = tmp.join("exec_repo");
        fs::create_dir_all(&exec_repo).unwrap();
        let script_path = exec_repo.join("deploy.sh");
        fs::write(&script_path, "#!/bin/sh\necho line1\necho line2\necho line3\n").unwrap();
        fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755)).unwrap();
        let sb_e1 = create_cow_sandbox(&exec_repo, &sb_root, "re1").unwrap();
        let sb_e2 = create_cow_sandbox(&exec_repo, &sb_root, "re2").unwrap();
        let b_e1 = sb_root.join("be1");
        let b_e2 = sb_root.join("be2");
        crate::sandbox::clone_directory(&exec_repo, &b_e1).unwrap();
        crate::sandbox::clone_directory(&exec_repo, &b_e2).unwrap();
        fs::write(sb_e1.sandbox_dir.join("deploy.sh"), "#!/bin/sh\necho line1_a\necho line2\necho line3\n").unwrap();
        fs::write(sb_e2.sandbox_dir.join("deploy.sh"), "#!/bin/sh\necho line1\necho line2\necho line3_b\n").unwrap();
        let mq = SerialMergeQueue::new(&sb_root);
        assert_eq!(mq.enqueue_merge(sb_e1, b_e1, vec![], || true).await.status, MergeStatus::Merged);
        assert_eq!(mq.enqueue_merge(sb_e2, b_e2, vec![], || true).await.status, MergeStatus::Merged);
        let final_mode = fs::metadata(&script_path).unwrap().permissions().mode() & 0o111;
        assert_ne!(final_mode, 0, "R1-7: 3-way merged 0o755 script must retain executable bits");

        let store = Store::open(tmp.join("r1.db")).unwrap();
        let orch = SlotOrchestrator::new(store, &sb_root);

        // 3. R1-1: Preemptive cancel on a running Model B (`resume_cmd = Some`) slot must NOT deadlock on sandbox lock!
        let (s_mb, r_mb, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-mb-cancel".into()),
                root_run_id: "root-mb-cancel".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "lead".into(),
                bot_name: "总控".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "mb".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 15".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: Some("/usr/bin/true".into()),
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let cancel_mb = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            orch.cancel_run(&r_mb, true, "preempt_mb"),
        )
        .await
        .expect("R1-1: cancel_run deadlocked on running resume_cmd slot");
        assert_eq!(cancel_mb, vec![r_mb]);
        assert_eq!(orch.wait_for_slot(&s_mb).await.unwrap().state, SlotStatus::FailedTerminal);

        // 4. R1-2 & R1-3: Cancelling a slot after Epoch 1 failed (`epoch 1 < max_epochs 3`) must converge to FailedTerminal
        //    and reject subsequent hot_swap!
        let (s_f1, r_f1, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-fail1-cancel".into()),
                root_run_id: "root-fail1-cancel".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "w".into(),
                bot_name: "W".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "f1".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/usr/bin/false".into(),
                    args: vec![],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let _ = orch.cancel_run(&r_f1, false, "abandon_after_epoch1_fail").await;
        let f1_res = tokio::time::timeout(
            std::time::Duration::from_millis(300),
            orch.wait_for_slot(&s_f1),
        )
        .await
        .expect("R1-2: wait_for_slot hung when cancelling slot after Epoch 1 failure")
        .unwrap();
        assert_eq!(f1_res.state, SlotStatus::FailedTerminal);
        assert!(
            orch.hot_swap_slot(HotSwapRequest {
                slot_id: s_f1,
                worker: WorkerExecSpec {
                    cmd: "/usr/bin/true".into(),
                    ..Default::default()
                },
                reason: "must reject terminal".into(),
                ..Default::default()
            })
            .await
            .is_err(),
            "R1-3: hot_swap_slot must reject FailedTerminal slot"
        );

        // 5. R1-5: Model B parent exiting in waiting_on_slots with 0 children & 0 mailbox must fail fast instead of hanging!
        let (s_mb_zero, r_mb_zero, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-mb-zero-children".into()),
                root_run_id: "root-mb-zero".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "p".into(),
                bot_name: "P".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "p".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 2,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 0.1".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: Some("/usr/bin/true".into()),
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        orch.mark_run_waiting_on_slots(&r_mb_zero).unwrap();
        let zero_res = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            orch.wait_for_slot(&s_mb_zero),
        )
        .await
        .expect("R1-5: waiting_on_slots parent with 0 children hung forever")
        .unwrap();
        assert_eq!(zero_res.state, SlotStatus::FailedTerminal);

        // 6. R2-SPEC-01 & R2-STD-01: Fast child finishing BEFORE Model B parent Turn 1 exits must NOT wake Turn 2 prematurely
        //    (Turn 2 must see parent's late-flushed `th-late-flush` session ID), and FailedTerminal precedes Irreversible escalation!
        let sid_out = work.join("resumed_sid.txt");
        let (s_fast_mb, r_fast_mb, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-mb-fast-child".into()),
                root_run_id: "root-mb-fast-child".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "pfast".into(),
                bot_name: "P".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Shared,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "pfast".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec![
                        "-c".into(),
                        "sleep 0.25; printf '{\"type\":\"thread.started\",\"thread_id\":\"th-late-flush\"}\\n'".into(),
                    ],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: Some("/bin/sh".into()),
                    resume_args: vec![
                        "-c".into(),
                        format!("printf '%s' \"$ZEROGROK_RESUMED_SESSION_ID\" > {}", sid_out.display()),
                    ],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        orch.mark_run_waiting_on_slots(&r_fast_mb).unwrap();
        let _ = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-child-instant".into()),
                root_run_id: "root-mb-fast-child".into(),
                parent_run_id: Some(r_fast_mb.clone()),
                parent_slot_id: Some("slot-mb-fast-child".into()),
                bot_id: "cfast".into(),
                bot_name: "C".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "cfast".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/usr/bin/true".into(),
                    args: vec![],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let fast_res = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            orch.wait_for_slot(&s_fast_mb),
        )
        .await
        .expect("slot-mb-fast-child wait timed out")
        .unwrap();
        assert_eq!(fast_res.state, SlotStatus::Completed);
        assert_eq!(
            fs::read_to_string(&sid_out).unwrap_or_default(),
            "th-late-flush",
            "R2-SPEC-01: fast child must wait for parent Turn 1 to exit & flush session_id before resuming Turn 2"
        );

        // 7. R3-SPEC-01: Model B parent in `waiting_on_slots` that trips a 0-Token guardrail (e.g. TransportTimeout)
        //    MUST reach `fail_attempt` -> `FailedTerminal` instead of returning early at pre-commit active check!
        let (s_wt_trip, r_wt_trip, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-mb-trip".into()),
                root_run_id: "root-mb-trip".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "ptrip".into(),
                bot_name: "P".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "ptrip".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 250,
                semantic_timeout_ms: 250,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 5".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: Some("/bin/sh".into()),
                    resume_args: vec!["-c".into(), format!("echo ZOMBIE_RESUMED > {}", work.join("zombie.txt").display())],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        orch.mark_run_waiting_on_slots(&r_wt_trip).unwrap();
        let _ = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-child-trip".into()),
                root_run_id: "root-mb-trip".into(),
                parent_run_id: Some(r_wt_trip.clone()),
                parent_slot_id: Some("slot-mb-trip".into()),
                bot_id: "ctrip".into(),
                bot_name: "C".into(),
                agent: "shell".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "ctrip".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/usr/bin/true".into(),
                    args: vec![],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let trip_res = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            orch.wait_for_slot(&s_wt_trip),
        )
        .await
        .expect("R3-SPEC-01: waiting_on_slots parent hung forever after guardrail trip")
        .unwrap();
        assert_eq!(trip_res.state, SlotStatus::FailedTerminal);
        assert!(!work.join("zombie.txt").exists(), "must never resume tripped parent");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn cow_failure_sandbox_carryover_merges_both_epochs_and_relinks_children() {
        let tmp = std::env::temp_dir().join(format!("zg-carryover-{}", uuid::Uuid::new_v4()));
        let work = tmp.join("work");
        let sroot = tmp.join("sandboxes");
        fs::create_dir_all(&work).unwrap();
        fs::write(work.join("host_other.txt"), "initial\n").unwrap();

        let store = Store::open(tmp.join("test.db")).unwrap();
        let orch = SlotOrchestrator::new(store.clone(), &sroot);
        let root_id = format!("root-{}", uuid::Uuid::new_v4());
        store
            .with_immediate_tx(|tx| -> zerogrok_store::DbResult<()> {
                zerogrok_store::runs_repo::insert_run_tx(
                    tx,
                    &zerogrok_store::runs_repo::NewRunRecord {
                        run_id: root_id.clone(),
                        bot_id: "coordinator".into(),
                        bot_name: "Coordinator".into(),
                        agent: "antigravity".into(),
                        permission_mode: "full".into(),
                        cwd: work.to_string_lossy().to_string(),
                        canonical_cwd: Some(fs::canonicalize(&work).unwrap().to_string_lossy().to_string()),
                        cwd_identity: None,
                        sandbox_dir: None,
                        isolation_mode: IsolationMode::Shared,
                        task: "root".into(),
                        parent_run_id: None,
                        sync_peer_call: false,
                        root_run_id: root_id.clone(),
                        slot_id: None,
                        epoch: None,
                        now_ms: 1,
                    },
                )?;
                Ok(())
            })
            .unwrap();

        // 1. Epoch 1 writes `part1.txt` and exits 1 (recoverable failure -> sandbox preserved).
        let (slot_be, run_be1, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-backend".into()),
                root_run_id: root_id.clone(),
                parent_run_id: Some(root_id.clone()),
                parent_slot_id: None,
                bot_id: "bot-680f2e1e".into(),
                bot_name: "后端开发".into(),
                agent: "antigravity".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "build part1 and part2".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo 'from_epoch1' > part1.txt; exit 1".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        // Spawn a child `测试` slot linked to epoch 1 while epoch 1 or root is active.
        let (slot_test, run_test, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-test".into()),
                root_run_id: root_id.clone(),
                parent_run_id: Some(run_be1.clone()),
                parent_slot_id: Some(slot_be.clone()),
                bot_id: "bot-d02da751".into(),
                bot_name: "测试".into(),
                agent: "pi".into(),
                permission_mode: "plan".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "test".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::ReadOnly,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 2,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 0.2; exit 0".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let _ = run_test;

        // Wait until epoch 1 settles to `failed` and emits `SlotAttemptFailed` with `sandboxPreserved`.
        for _ in 0..50 {
            let row = store.with_conn(|c| zerogrok_store::runs_repo::get_run(c, &run_be1)).unwrap().unwrap();
            if row.status == "failed" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        }
        let r1 = store.with_conn(|c| zerogrok_store::runs_repo::get_run(c, &run_be1)).unwrap().unwrap();
        assert_eq!(r1.status, "failed");
        assert!(!work.join("part1.txt").exists(), "failed epoch 1 must not merge to real_cwd");

        // Concurrent host edit on `host_other.txt` must survive 3-way merge when epoch 2 finishes.
        fs::write(work.join("host_other.txt"), "concurrent_host_edit\n").unwrap();

        // 2. Hot-swap backend slot (default inherit_prior_sandbox): epoch 2 reads part1.txt and writes part2.txt.
        let swap_out = orch
            .hot_swap_slot(HotSwapRequest {
                slot_id: slot_be.clone(),
                expected_epoch: Some(1),
                inherit_prior_sandbox: None,
                seatbelt_profile: None,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec![
                        "-c".into(),
                        "test -f part1.txt && cp part1.txt part2.txt && echo 'from_epoch2' >> part2.txt".into(),
                    ],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                reason: "resume failed backend with sandbox carryover".into(),
                ..Default::default()
            })
            .await
            .unwrap();

        assert!(swap_out.inherited_prior_sandbox, "epoch 2 should inherit epoch 1 sandbox");
        assert!(
            swap_out.inherited_changed_files.iter().any(|f| f.contains("part1.txt")),
            "changed_files={:?}",
            swap_out.inherited_changed_files
        );
        assert_eq!(swap_out.relinked_child_run_ids, vec![run_test.clone()]);

        let res = orch.wait_for_slot(&slot_be).await.unwrap();
        assert_eq!(res.state, SlotStatus::Completed);
        assert_eq!(fs::read_to_string(work.join("part1.txt")).unwrap(), "from_epoch1\n");
        assert_eq!(fs::read_to_string(work.join("part2.txt")).unwrap(), "from_epoch1\nfrom_epoch2\n");
        assert_eq!(fs::read_to_string(work.join("host_other.txt")).unwrap(), "concurrent_host_edit\n");

        let relinked_test = store.with_conn(|c| zerogrok_store::runs_repo::get_run(c, &run_test)).unwrap().unwrap();
        assert_eq!(relinked_test.parent_run_id.as_deref(), Some(swap_out.new_run_id.as_str()));
        let _ = orch.wait_for_slot(&slot_test).await;

        // Preserved sandbox dirs must be cleaned up on completion.
        assert!(!sroot.join(&run_be1).exists());

        // 3. Verify `inherit_prior_sandbox = Some(false)` discards prior changes, and `cancel_run` cleans up checkpoints.
        let (slot_discard, run_d1, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-discard".into()),
                root_run_id: root_id.clone(),
                parent_run_id: Some(root_id.clone()),
                parent_slot_id: None,
                bot_id: "bot-680f2e1e".into(),
                bot_name: "后端开发".into(),
                agent: "antigravity".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "discard test".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo 'stale' > stale_only.txt; exit 1".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        for _ in 0..50 {
            let row = store.with_conn(|c| zerogrok_store::runs_repo::get_run(c, &run_d1)).unwrap().unwrap();
            if row.status == "failed" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        }
        let discard_out = orch
            .hot_swap_slot(HotSwapRequest {
                slot_id: slot_discard.clone(),
                expected_epoch: Some(1),
                inherit_prior_sandbox: Some(false),
                seatbelt_profile: None,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec![
                        "-c".into(),
                        "test ! -f stale_only.txt && echo 'clean' > clean_epoch2.txt".into(),
                    ],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                reason: "explicit clean restart".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(!discard_out.inherited_prior_sandbox);
        let d_res = orch.wait_for_slot(&slot_discard).await.unwrap();
        assert_eq!(d_res.state, SlotStatus::Completed);
        assert!(!work.join("stale_only.txt").exists());
        assert!(work.join("clean_epoch2.txt").exists());

        // Cancel cleanup test
        let (slot_can, run_can, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-cancel-cp".into()),
                root_run_id: root_id.clone(),
                parent_run_id: Some(root_id.clone()),
                parent_slot_id: None,
                bot_id: "bot-680f2e1e".into(),
                bot_name: "后端开发".into(),
                agent: "antigravity".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "cancel cleanup".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: false,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo 'temp' > temp_can.txt; exit 1".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        for _ in 0..50 {
            let row = store.with_conn(|c| zerogrok_store::runs_repo::get_run(c, &run_can)).unwrap().unwrap();
            if row.status == "failed" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        }
        assert!(sroot.join(&run_can).exists(), "failed recoverable epoch should keep sandbox");
        orch.cancel_run(&run_can, false, "test_cancel").await;
        assert!(!sroot.join(&run_can).exists(), "cancel_run must clean up preserved sandbox");
        let _ = slot_can;

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn cow_skip_merge_exports_diff_patch_without_mutating_real_cwd() {
        let tmp = make_temp_dir("zg-skip-merge");
        let work = tmp.join("work");
        let sroot = tmp.join("sandboxes");
        let db = tmp.join("zg.db");
        fs::create_dir_all(&work).unwrap();
        fs::write(work.join("review.ts"), "export const v = 1;\n\nexport const tail = true;\n").unwrap();
        fs::write(work.join("obsolete.txt"), "to be deleted\n").unwrap();

        let store = Store::open(&db).unwrap();
        let orch = SlotOrchestrator::new(store, &sroot);
        let root_id = "root-skip-merge".to_string();
        let (slot_id, run_id, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-skip-merge-1".into()),
                root_run_id: root_id,
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "bot-680f2e1e".into(),
                bot_name: "后端开发".into(),
                agent: "antigravity".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "skip merge test".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 2,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: true,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec![
                        "-c".into(),
                        "printf 'export const v = 2;\\n\\nexport const tail = true;\\n' > review.ts && echo 'extra' > added.txt && rm -f obsolete.txt && echo '{\"status\":\"done\",\"summary\":\"ok\",\"artifacts\":[],\"evidence\":[\"patched\"]}'"
                            .into(),
                    ],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let res = orch.wait_for_slot(&slot_id).await.unwrap();
        assert_eq!(res.state, SlotStatus::Completed);
        let mo = res.merge_outcome.expect("merge_outcome expected");
        assert_eq!(mo.status, MergeStatus::Skipped);
        assert!(mo.write_set.modified.contains(&PathBuf::from("review.ts")));
        assert!(mo.write_set.added.contains(&PathBuf::from("added.txt")));
        assert!(mo.write_set.deleted.contains(&PathBuf::from("obsolete.txt")));
        let patch_path = mo.conflict_patch_path.expect("diff patch path expected");
        let patch_text = fs::read_to_string(&patch_path).unwrap();
        assert!(patch_text.ends_with('\n'));
        assert!(patch_text.contains("export const v = 2;"));
        assert!(patch_text.contains("extra"));
        // real_cwd must stay completely untouched!
        assert_eq!(
            fs::read_to_string(work.join("review.ts")).unwrap(),
            "export const v = 1;\n\nexport const tail = true;\n"
        );
        assert!(!work.join("added.txt").exists());
        assert!(work.join("obsolete.txt").exists());
        assert!(!sroot.join(&run_id).exists(), "sandbox should be cleaned up");

        // Verify the exported patch passes `git apply --check` and applies cleanly on a copy of `work`.
        let apply_dir = tmp.join("apply-verify");
        fs::create_dir_all(&apply_dir).unwrap();
        fs::write(apply_dir.join("review.ts"), "export const v = 1;\n\nexport const tail = true;\n").unwrap();
        fs::write(apply_dir.join("obsolete.txt"), "to be deleted\n").unwrap();
        let init_out = std::process::Command::new("git")
            .arg("init")
            .current_dir(&apply_dir)
            .output()
            .unwrap();
        assert!(init_out.status.success(), "git init failed");
        let check_out = std::process::Command::new("git")
            .args(["apply", "--check", patch_path.to_str().unwrap()])
            .current_dir(&apply_dir)
            .output()
            .unwrap();
        assert!(
            check_out.status.success(),
            "git apply --check failed: {}",
            String::from_utf8_lossy(&check_out.stderr)
        );
        let apply_out = std::process::Command::new("git")
            .args(["apply", patch_path.to_str().unwrap()])
            .current_dir(&apply_dir)
            .output()
            .unwrap();
        assert!(
            apply_out.status.success(),
            "git apply failed: {}",
            String::from_utf8_lossy(&apply_out.stderr)
        );
        assert_eq!(
            fs::read_to_string(apply_dir.join("review.ts")).unwrap(),
            "export const v = 2;\n\nexport const tail = true;\n"
        );
        assert_eq!(fs::read_to_string(apply_dir.join("added.txt")).unwrap(), "extra\n");
        assert!(!apply_dir.join("obsolete.txt").exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn skip_merge_rejects_non_cow_isolation_fail_closed() {
        let tmp = make_temp_dir("zg-skip-merge-non-cow");
        let work = tmp.join("work");
        let sroot = tmp.join("sandboxes");
        let db = tmp.join("zg.db");
        fs::create_dir_all(&work).unwrap();
        fs::write(work.join("marker.txt"), "original\n").unwrap();

        let store = Store::open(&db).unwrap();
        let orch = SlotOrchestrator::new(store, &sroot);
        let (slot_id, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-skip-merge-shared".into()),
                root_run_id: "root-skip-merge-shared".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "bot-shared".into(),
                bot_name: "SharedBot".into(),
                agent: "antigravity".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Shared,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "must fail before spawn".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: true,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "echo mutated > marker.txt".into()],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let res = orch.wait_for_slot(&slot_id).await.unwrap();
        assert_eq!(res.state, SlotStatus::FailedTerminal);
        assert_eq!(fs::read_to_string(work.join("marker.txt")).unwrap(), "original\n");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn skip_merge_fails_when_patch_export_cannot_write() {
        let tmp = make_temp_dir("zg-skip-merge-write-fail");
        let work = tmp.join("work");
        let sroot = tmp.join("sandboxes");
        let db = tmp.join("zg.db");
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(&sroot).unwrap();
        // Block conflicts directory creation by placing a regular file at `sroot/conflicts`.
        fs::write(sroot.join("conflicts"), "not-a-dir\n").unwrap();
        fs::write(work.join("app.ts"), "export const a = 1;\n").unwrap();

        let store = Store::open(&db).unwrap();
        let orch = SlotOrchestrator::new(store, &sroot);
        let (slot_id, run_id, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-skip-merge-write-fail".into()),
                root_run_id: "root-skip-merge-write-fail".into(),
                parent_run_id: None,
                parent_slot_id: None,
                bot_id: "bot-cow".into(),
                bot_name: "CowBot".into(),
                agent: "antigravity".into(),
                permission_mode: "full".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Cow,
                sync_peer_call: false,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "write fail".into(),
                    write_scope_globs: vec![],
                    forbidden_patterns: vec![],
                    side_effect_class: SideEffectClass::Idempotent,
                    compensation_cmd: None,
                    objective_gates: vec![],
                    required_output_fields: vec![],
                    require_mcp_handoff: false,
                ..Default::default()
                },
                depends_on_slots: vec![],
                supervision: SupervisionStrategy::OneForOne,
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                skip_merge: true,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec![
                        "-c".into(),
                        "echo 'export const a = 2;' > app.ts && echo '{\"status\":\"done\",\"summary\":\"ok\",\"artifacts\":[],\"evidence\":[\"x\"]}'".into(),
                    ],
                    env: Default::default(),
                    stdin_prompt: None,
                    resume_cmd: None,
                    resume_args: vec![],
                    resume_stdin_prompt: None,
                ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let res = orch.wait_for_slot(&slot_id).await.unwrap();
        assert_eq!(res.state, SlotStatus::FailedTerminal);
        assert!(sroot.join(&run_id).exists(), "sandbox must be preserved when patch write fails");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn worker_unset_env_strips_inherited_keys() {
        let tmp = make_temp_dir("zg-unset-env");
        let work = tmp.join("work");
        let sroot = tmp.join("sandboxes");
        let db = tmp.join("zg.db");
        fs::create_dir_all(&work).unwrap();

        let env_key = "ZEROGROK_TEST_INHERITED_SECRET";
        unsafe { std::env::set_var(env_key, "should-be-stripped"); }

        let store = Store::open(&db).unwrap();
        let orch = SlotOrchestrator::new(store, &sroot);
        let (slot_id, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-unset-env".into()),
                root_run_id: "root-unset-env".into(),
                bot_id: "bot-unset".into(),
                bot_name: "UnsetBot".into(),
                agent: "antigravity".into(),
                permission_mode: "readonly".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                contract: TaskContract {
                    goal_spec: "verify unset_env".into(),
                    side_effect_class: SideEffectClass::ReadOnly,
                    require_mcp_handoff: false,
                    ..Default::default()
                },
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec![
                        "-c".into(),
                        format!(
                            "if [ -n \"${{{env_key}:-}}\" ]; then echo LEAKED; exit 2; else echo STRIPPED; fi"
                        ),
                    ],
                    unset_env: vec![env_key.to_string()],
                    ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let res = orch.wait_for_slot(&slot_id).await.unwrap();
        unsafe { std::env::remove_var(env_key); }
        assert_eq!(res.state, SlotStatus::Completed);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn token_budget_exceeded_trips_guardrail_and_flushes_telemetry() {
        let tmp = make_temp_dir("zg-token-budget");
        let work = tmp.join("work");
        let sroot = tmp.join("sandboxes");
        let db = tmp.join("zg.db");
        fs::create_dir_all(&work).unwrap();

        let store = Store::open(&db).unwrap();
        let orch = SlotOrchestrator::new(store.clone(), &sroot);
        let (slot_id, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-budget-1".into()),
                root_run_id: "root-budget-1".into(),
                bot_id: "bot-budget".into(),
                bot_name: "BudgetBot".into(),
                agent: "acp".into(),
                permission_mode: "plan".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                contract: TaskContract {
                    goal_spec: "enforce max_total_tokens".into(),
                    side_effect_class: SideEffectClass::ReadOnly,
                    require_mcp_handoff: false,
                    token_warning_threshold: Some(50),
                    max_total_tokens: Some(100),
                    ..Default::default()
                },
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec![
                        "-c".into(),
                        "printf '{\"type\":\"acp_usage\",\"usage\":{\"inputTokens\":40,\"outputTokens\":20,\"totalTokens\":60}}\\n'; sleep 0.05; printf '{\"type\":\"acp_usage\",\"usage\":{\"inputTokens\":80,\"outputTokens\":40,\"totalTokens\":120}}\\n'; sleep 5".into(),
                    ],
                    ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let res = orch.wait_for_slot(&slot_id).await.unwrap();
        assert_eq!(res.state, SlotStatus::FailedTerminal);
        let evs = store
            .with_conn(|c| zerogrok_store::events_repo::query_coordinator_events(c, 0, Some("root-budget-1"), 50))
            .unwrap();
        assert!(evs.iter().any(|e| e.event_type == "TokenBudgetWarning"));
        assert!(evs.iter().any(|e| e.event_type == "TokenBudgetExceeded"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn slot_spec_persists_redacted_across_restart_and_allows_post_restart_hotswap() {
        let tmp = make_temp_dir("zg-persist-spec");
        let work = tmp.join("work");
        let sroot = tmp.join("sandboxes");
        let db = tmp.join("zg.db");
        fs::create_dir_all(&work).unwrap();

        let store1 = Store::open(&db).unwrap();
        let orch1 = SlotOrchestrator::new(store1.clone(), &sroot);
        let mut env = std::collections::BTreeMap::new();
        env.insert("ZEROGROK_BRIDGE_TOKEN".into(), "super-secret-token".into());
        env.insert("OPENAI_API_KEY".into(), "sk-secret-key".into());
        env.insert(
            "OPENCODE_CONFIG_CONTENT".into(),
            "{\"mcp\":{\"zerogrok\":{\"headers\":{\"Authorization\":\"Bearer bridge-tok\"}}}}".into(),
        );
        env.insert("ZEROGROK_SAFE_FLAG".into(), "keep-me".into());

        let (slot_id, _, _) = orch1
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-restart-1".into()),
                root_run_id: "root-restart-1".into(),
                bot_id: "bot-r".into(),
                bot_name: "RestartBot".into(),
                agent: "antigravity".into(),
                permission_mode: "plan".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                contract: TaskContract {
                    goal_spec: "survive restart".into(),
                    side_effect_class: SideEffectClass::ReadOnly,
                    require_mcp_handoff: false,
                    ..Default::default()
                },
                max_epochs: 3,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 10".into()],
                    env,
                    ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        // Wait briefly so child is running in DB, then simulate daemon restart by dropping orch1 without finalizing.
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        drop(orch1);
        drop(store1);

        let store2 = Store::open(&db).unwrap();
        let rows = store2
            .with_conn(|c| zerogrok_store::runs_repo::load_kv_state_prefix(c, "slot_spec:"))
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].1.contains("super-secret-token"), "bridge token must be redacted");
        assert!(!rows[0].1.contains("sk-secret-key"), "API key must be redacted");
        assert!(!rows[0].1.contains("OPENCODE_CONFIG_CONTENT"), "OPENCODE_CONFIG_CONTENT must be redacted");
        assert!(rows[0].1.contains("keep-me"), "non-secret env should be preserved");

        let orch2 = SlotOrchestrator::new(store2.clone(), &sroot);
        let slot_after = store2
            .with_conn(|c| zerogrok_store::slots_repo::get_slot(c, &slot_id))
            .unwrap()
            .unwrap();
        assert_eq!(slot_after.state, SlotStatus::FailedRecoverable);

        let swap = orch2
            .hot_swap_slot(HotSwapRequest {
                slot_id: slot_id.clone(),
                expected_epoch: Some(1),
                new_bot_id: None,
                new_bot_name: None,
                new_agent: None,
                new_permission_mode: None,
                revised_task: Some("resumed after restart".into()),
                inherit_prior_sandbox: Some(false),
                seatbelt_profile: None,
                reason: "post_restart_recovery".into(),
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec![
                        "-c".into(),
                        "echo '{\"status\":\"done\",\"summary\":\"recovered\",\"artifacts\":[],\"evidence\":[\"ok\"]}'".into(),
                    ],
                    ..Default::default()
                },
                    ..Default::default()
            })
            .await
            .expect("hot_swap_slot must succeed after daemon restart");
        assert_eq!(swap.fencing.epoch, 2);

        let res = orch2.wait_for_slot(&slot_id).await.unwrap();
        assert_eq!(res.state, SlotStatus::Completed);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_seatbelt_readonly_and_workspace_write_enforce_boundaries() {
        let tmp = make_temp_dir("zg-seatbelt");
        let work = tmp.join("work");
        let outside = PathBuf::from(format!("/private/var/tmp/zg-sb-outside-{}", uuid::Uuid::new_v4()));
        let sroot = tmp.join("sandboxes");
        let db = tmp.join("zg.db");
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let store = Store::open(&db).unwrap();
        let orch = SlotOrchestrator::new(store, &sroot);

        // 1. ReadOnly Seatbelt blocks workspace writes.
        let ro_target = work.join("escape-ro.txt");
        let (s_ro, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-sb-ro".into()),
                root_run_id: "root-sb-ro".into(),
                bot_id: "bot-sb".into(),
                bot_name: "SbBot".into(),
                agent: "antigravity".into(),
                permission_mode: "plan".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Readonly,
                contract: TaskContract {
                    goal_spec: "seatbelt ro".into(),
                    side_effect_class: SideEffectClass::ReadOnly,
                    require_mcp_handoff: false,
                    ..Default::default()
                },
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                seatbelt_profile: zerogrok_proto::SeatbeltProfile::ReadOnly,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), format!("echo hacked > '{}'", ro_target.display())],
                    ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let ro_res = orch.wait_for_slot(&s_ro).await.unwrap();
        assert_eq!(ro_res.state, SlotStatus::FailedTerminal);
        assert!(!ro_target.exists(), "ReadOnly Seatbelt must prevent workspace write");

        // 2. WorkspaceWrite Seatbelt allows writing inside `work` and blocks writing to `outside`.
        let inside_target = work.join("allowed.txt");
        let outside_target = outside.join("blocked.txt");
        let (s_ww, _, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-sb-ww".into()),
                root_run_id: "root-sb-ww".into(),
                bot_id: "bot-sb".into(),
                bot_name: "SbBot".into(),
                agent: "pi".into(),
                permission_mode: "agent".into(),
                cwd: work.clone(),
                isolation: IsolationMode::Shared,
                contract: TaskContract {
                    goal_spec: "seatbelt workspace write".into(),
                    side_effect_class: SideEffectClass::Idempotent,
                    require_mcp_handoff: false,
                    ..Default::default()
                },
                max_epochs: 1,
                transport_timeout_ms: 10_000,
                semantic_timeout_ms: 10_000,
                seatbelt_profile: zerogrok_proto::SeatbeltProfile::WorkspaceWrite,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec![
                        "-c".into(),
                        format!(
                            "echo inside > '{}' && (echo out > '{}' 2>/dev/null && exit 9 || echo '{{\"status\":\"done\",\"summary\":\"ok\",\"artifacts\":[],\"evidence\":[\"seatbelt\"]}}')",
                            inside_target.display(),
                            outside_target.display()
                        ),
                    ],
                    ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();
        let ww_res = orch.wait_for_slot(&s_ww).await.unwrap();
        assert_eq!(ww_res.state, SlotStatus::Completed);
        assert!(inside_target.exists(), "WorkspaceWrite Seatbelt must allow inside write");
        assert!(!outside_target.exists(), "WorkspaceWrite Seatbelt must block outside write");

        let _ = fs::remove_dir_all(&outside);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn cachedir_tag_t0_fixed_and_authoritative_full_hash_regressions() {
        let tmp = make_temp_dir("zg-t0-cachedir-hash");
        let real_cwd = tmp.join("repo");
        let sb_root = tmp.join("sandboxes");
        fs::create_dir_all(real_cwd.join("crates/demo/src/target")).unwrap();
        fs::write(real_cwd.join("crates/demo/src/target/tracked.rs"), "pub const A: i32 = 1;\n").unwrap();
        fs::write(real_cwd.join("same_len.txt"), "AAAA").unwrap();
        fs::create_dir_all(real_cwd.join("engine/target/debug")).unwrap();
        fs::write(
            real_cwd.join("engine/target/CACHEDIR.TAG"),
            "Signature: 8a477f597d28d172789f06886806bc55\n",
        )
        .unwrap();
        fs::write(real_cwd.join("engine/target/debug/bin.o"), "obj").unwrap();

        let sb = create_cow_sandbox(&real_cwd, &sb_root, "r-t0").unwrap();
        assert!(sb.skipped_cachedir_targets.contains(&PathBuf::from("engine/target")));
        assert!(!sb.skipped_cachedir_targets.contains(&PathBuf::from("crates/demo/src/target")));

        // 1. Removing engine/target/CACHEDIR.TAG in sandbox must NOT expose pre-existing build artifacts as added!
        let _ = fs::remove_file(sb.sandbox_dir.join("engine/target/CACHEDIR.TAG"));
        // 2. Forging CACHEDIR.TAG inside tracked crates/demo/src/target must NOT hide edits or mark tracked.rs deleted!
        fs::write(
            sb.sandbox_dir.join("crates/demo/src/target/CACHEDIR.TAG"),
            "Signature: 8a477f597d28d172789f06886806bc55\n",
        )
        .unwrap();
        fs::write(sb.sandbox_dir.join("crates/demo/src/target/tracked.rs"), "pub const A: i32 = 2;\n").unwrap();

        // 3. Equal-size, same-mode, preserved-mtime mutation in sandbox must be caught by authoritative full hashing.
        let orig_meta = fs::metadata(sb.sandbox_dir.join("same_len.txt")).unwrap();
        fs::write(sb.sandbox_dir.join("same_len.txt"), "BBBB").unwrap();
        let file = fs::OpenOptions::new()
            .write(true)
            .open(sb.sandbox_dir.join("same_len.txt"))
            .unwrap();
        let mtime = orig_meta.modified().unwrap();
        let _ = file.set_modified(mtime);

        let ctr = TaskContract {
            contract_version: 1,
            goal_spec: "test".into(),
            write_scope_globs: vec!["crates/demo/**".into()],
            forbidden_patterns: vec![],
            side_effect_class: SideEffectClass::Idempotent,
            compensation_cmd: None,
            objective_gates: vec![ObjectiveGate::DiffNonEmpty {
                id: "diff-same-len".into(),
                path_globs: vec!["same_len.txt".into()],
            }],
            required_output_fields: vec![],
            require_mcp_handoff: false,
            ..Default::default()
        };
        let handoff = zerogrok_proto::HandoffEnvelope {
            status: "done".into(),
            summary: "ok".into(),
            artifacts: vec![],
            evidence: vec![],
            open_issues: vec![],
            structured_output: None,
            gate_report: None,
            source: "mcp_tool".into(),
        };
        let rep = crate::contract::verify_commit_contract_with_excluded(
            &ctr,
            1,
            &sb.sandbox_dir,
            Some(&sb.base_manifest),
            &handoff,
            Some(&sb.skipped_cachedir_targets),
        );
        // Must detect same_len.txt (so diff-same-len passes AND scope check catches same_len.txt outside crates/demo/**)
        // AND must detect forged CACHEDIR.TAG without reporting engine/target/* artifacts!
        let diff_gate = rep.results.iter().find(|r| r.id == "diff-same-len").unwrap();
        assert!(diff_gate.ok, "authoritative full hash must detect equal-size preserved-mtime mutation");
        assert!(
            rep.results
                .iter()
                .any(|r| r.id == "write_scope" && !r.ok && r.detail.as_deref().unwrap_or("").contains("same_len.txt")),
            "scope gate must catch same_len.txt mutation: {:?}",
            rep.results
        );
        assert!(
            !rep.results.iter().any(|r| r.detail.as_deref().unwrap_or("").contains("engine/target")),
            "T0-skipped engine/target must stay skipped even if CACHEDIR.TAG is removed: {:?}",
            rep.results
        );
        assert!(
            !rep.results.iter().any(|r| r.detail.as_deref().unwrap_or("").contains("tracked.rs")),
            "tracked.rs in forged CACHEDIR.TAG dir was modified within scope, not deleted: {:?}",
            rep.results
        );

        // 4. Verify CopyFallback preserves skipped_cachedir_targets so post-merge NoForbiddenChanges does NOT trip on missing engine/target.
        let copy_sb_dir = sb_root.join("copy-fallback-sb");
        let copy_skipped = crate::sandbox::copy_dir_fallback_collecting(&real_cwd, &copy_sb_dir).unwrap();
        assert!(copy_skipped.contains(&PathBuf::from("engine/target")));
        assert!(!copy_sb_dir.join("engine/target").exists(), "CopyFallback omits tagged target/");
        let (copy_base_manifest, _) = crate::sandbox::capture_manifest_t0(&copy_sb_dir).unwrap();
        fs::write(copy_sb_dir.join("new_note.txt"), "ok").unwrap();
        let copy_base_dir = sb_root.join("copy-fallback-base");
        let _ = crate::sandbox::copy_dir_fallback_collecting(&copy_sb_dir, &copy_base_dir).unwrap();
        let copy_handle = crate::sandbox::SandboxHandle {
            run_id: "r-copy-fb".into(),
            real_cwd: fs::canonicalize(&real_cwd).unwrap(),
            cwd_identity: crate::sandbox::resolve_cwd_identity(&real_cwd).unwrap().1,
            sandbox_dir: copy_sb_dir,
            backend: crate::sandbox::SandboxBackend::CopyFallback,
            base_manifest: copy_base_manifest,
            skipped_cachedir_targets: copy_skipped,
        };
        let mq = SerialMergeQueue::new(&sb_root);
        let outcome = mq
            .enqueue_merge(
                copy_handle,
                copy_base_dir,
                vec![ObjectiveGate::NoForbiddenChanges {
                    id: "no-forbid-target".into(),
                }],
                || true,
            )
            .await;
        assert_eq!(outcome.status, MergeStatus::Merged, "CopyFallback merge must succeed without false target/ deletion: {}", outcome.detail);

        // 5. Verify CopyFallback integration clone (`clone_directory_with_excluded`) stays fixed to T0 exclusions
        // even if a new CACHEDIR.TAG appears later inside a tracked `*/target` directory on real_cwd.
        fs::write(
            real_cwd.join("crates/demo/src/target/CACHEDIR.TAG"),
            "Signature: 8a477f597d28d172789f06886806bc55\n",
        )
        .unwrap();
        let fixed_copy_dir = sb_root.join("copy-fixed-excluded");
        let fixed_set = std::collections::BTreeSet::from([PathBuf::from("engine/target")]);
        let _ = crate::sandbox::clone_directory_with_excluded(&real_cwd, &fixed_copy_dir, &fixed_set).unwrap();
        assert!(
            fixed_copy_dir.join("crates/demo/src/target/tracked.rs").exists(),
            "clone_directory_with_excluded must retain T0-tracked */target even if CACHEDIR.TAG was added later"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn large_stdin_prompt_does_not_block_transport_watchdog() {
        let tmp = make_temp_dir("zg-large-stdin-wd");
        let work = tmp.join("work");
        fs::create_dir_all(&work).unwrap();
        let store = Store::open_in_memory().unwrap();
        let orch = SlotOrchestrator::new(store, tmp.join("sandboxes"));

        // 256 KiB exceeds OS pipe buffer (~64 KiB); child ignores stdin and sleeps, so watchdog must trip cleanly.
        let huge_prompt = "X".repeat(256 * 1024);
        let (sid, _rid, _) = orch
            .create_and_run_slot(CreateSlotRequest {
                slot_id: Some("slot-big-stdin".into()),
                root_run_id: "root-big-stdin".into(),
                bot_id: "stdin-bot".into(),
                bot_name: "Stdin Bot".into(),
                agent: "codex".into(),
                permission_mode: "full".into(),
                cwd: work,
                isolation: IsolationMode::Readonly,
                contract: TaskContract {
                    contract_version: 1,
                    goal_spec: "stdin".into(),
                    side_effect_class: SideEffectClass::ReadOnly,
                    ..Default::default()
                },
                max_epochs: 1,
                transport_timeout_ms: 150,
                semantic_timeout_ms: 5_000,
                seatbelt_profile: zerogrok_proto::SeatbeltProfile::Off,
                worker: WorkerExecSpec {
                    cmd: "/bin/sh".into(),
                    args: vec!["-c".into(), "sleep 10".into()],
                    stdin_prompt: Some(huge_prompt),
                    ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap();

        let res = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            orch.wait_for_slot(&sid),
        )
        .await
        .expect("watchdog must trip promptly instead of blocking in stdin.write_all")
        .unwrap();
        assert_eq!(res.state, SlotStatus::FailedTerminal);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cleanup_sandbox_async_renames_immediately_and_sweep_cleans_trash() {
        let tmp = make_temp_dir("zg-async-trash");
        let sb_dir = tmp.join("sandbox-a");
        let trash_root = tmp.join(".trash");
        fs::create_dir_all(sb_dir.join("nested")).unwrap();
        fs::write(sb_dir.join("nested/data.txt"), "hello").unwrap();

        crate::sandbox::cleanup_sandbox_async(&sb_dir, &trash_root);
        assert!(!sb_dir.exists(), "sandbox_dir must disappear immediately in O(1)");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            let empty = fs::read_dir(&trash_root)
                .map(|mut rd| rd.next().is_none())
                .unwrap_or(true);
            if empty {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(
            fs::read_dir(&trash_root).map(|mut rd| rd.next().is_none()).unwrap_or(true),
            "background reaper must delete trashed directory"
        );

        let orphan = trash_root.join("orphan-entry");
        fs::create_dir_all(orphan.join("sub")).unwrap();
        fs::write(orphan.join("sub/leftover.txt"), "stale").unwrap();
        crate::sandbox::sweep_trash_dir_async(&trash_root);

        let deadline2 = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while orphan.exists() && std::time::Instant::now() < deadline2 {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(!orphan.exists(), "sweep_trash_dir_async must remove pre-existing trash entries");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn verify_commit_contract_with_manifest_skips_reuse_when_shell_gate_present() {
        let tmp = make_temp_dir("zg-contract-manifest");
        let work = tmp.join("work");
        fs::create_dir_all(&work).unwrap();
        fs::write(work.join("app.ts"), "export const v = 1;\n").unwrap();
        let base_manifest = crate::sandbox::capture_manifest(&work).unwrap();
        fs::write(work.join("app.ts"), "export const v = 2;\n").unwrap();

        let handoff = zerogrok_proto::HandoffEnvelope {
            status: "done".into(),
            summary: "ok".into(),
            artifacts: vec![],
            evidence: vec![],
            open_issues: vec![],
            structured_output: None,
            gate_report: None,
            source: "mcp_tool".into(),
        };

        let no_shell_contract = TaskContract {
            contract_version: 1,
            goal_spec: "no shell".into(),
            side_effect_class: SideEffectClass::Idempotent,
            write_scope_globs: vec!["app.ts".into()],
            objective_gates: vec![ObjectiveGate::FileExists {
                id: "exists".into(),
                path: "app.ts".into(),
                min_bytes: 1,
            }],
            ..Default::default()
        };
        let (rep_no_shell, man_no_shell) = crate::contract::verify_commit_contract_with_manifest(
            &no_shell_contract,
            1,
            &work,
            Some(&base_manifest),
            &handoff,
            None,
        );
        assert!(rep_no_shell.passed);
        assert!(
            man_no_shell.is_some(),
            "passed contract without ShellCommand gate must return reusable authoritative manifest"
        );

        let with_shell_contract = TaskContract {
            objective_gates: vec![ObjectiveGate::ShellCommand {
                id: "sh".into(),
                cmd: "/bin/sh".into(),
                args: vec!["-c".into(), "true".into()],
                expect_exit_code: 0,
                timeout_ms: 2_000,
            }],
            ..no_shell_contract
        };
        let (rep_with_shell, man_with_shell) = crate::contract::verify_commit_contract_with_manifest(
            &with_shell_contract,
            1,
            &work,
            Some(&base_manifest),
            &handoff,
            None,
        );
        assert!(rep_with_shell.passed);
        assert!(
            man_with_shell.is_none(),
            "contract with ShellCommand gate must NOT return cached manifest"
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
