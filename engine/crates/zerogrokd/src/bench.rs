//! Real closed-loop UDS benchmark & screenshot-topology acceptance suite for `zerogrokd`.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
use tokio::net::UnixStream;
use uuid::Uuid;
use zerogrok_core::guardrail::is_pid_alive;
use zerogrok_core::native_bin::resolve_codex_native_binary;
use zerogrok_core::sandbox::create_cow_sandbox;
use zerogrok_core::slot_engine::{CreateSlotRequest, HotSwapRequest, SlotOrchestrator};
use zerogrok_proto::{
    fnv1a_64, read_frame, write_frame, IsolationMode, ObjectiveGate, RpcRequest, RpcResponse,
    SideEffectClass, SupervisionStrategy, TaskContract, WorkerExecSpec,
};
use zerogrok_store::Store;

fn median_ms(mut samples: Vec<f64>) -> f64 {
    samples.sort_by(|a, b| a.total_cmp(b));
    if samples.is_empty() {
        return 0.0;
    }
    let mid = samples.len() / 2;
    (samples[mid] * 1000.0).round() / 1000.0
}

fn find_in_path(bin: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let cand = dir.join(bin);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

async fn send_uds_rpc(sock: &Path, op: &str, params: Value) -> Result<RpcResponse, String> {
    let mut stream = UnixStream::connect(sock)
        .await
        .map_err(|e| format!("connect {}: {e}", sock.display()))?;
    let req = RpcRequest {
        id: Uuid::new_v4().to_string(),
        op: op.to_string(),
        params,
    };
    let bytes = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
    write_frame(&mut stream, &bytes)
        .await
        .map_err(|e| e.to_string())?;
    let resp_bytes = read_frame(&mut stream)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "unexpected EOF from UDS server".to_string())?;
    serde_json::from_slice(&resp_bytes).map_err(|e| e.to_string())
}

pub async fn run_benchmark<F, Fut>(workspace: &Path, dispatch_fn: F) -> Result<Value, String>
where
    F: Fn(SlotOrchestrator, RpcRequest) -> Fut + Clone + Send + Sync + 'static,
    Fut: std::future::Future<Output = RpcResponse> + Send,
{
    let tmp = std::env::temp_dir().join(format!("zg-bench-{}", Uuid::new_v4()));
    let sb_root = tmp.join("sandboxes");
    fs::create_dir_all(&sb_root).map_err(|e| e.to_string())?;

    let db_path = tmp.join("zerogrok.db");
    let store = Store::open(&db_path).map_err(|e| e.to_string())?;
    let orch = SlotOrchestrator::new(store.clone(), &sb_root);

    let sock_dir = super::ensure_private_runtime_dir()?;
    let sock_path = sock_dir.join(format!("b-{:012x}.sock", fnv1a_64(&tmp.to_string_lossy())));
    let _ = fs::remove_file(&sock_path);
    let listener = super::bind_private_uds_listener(&sock_path, None)?;

    let srv_orch = orch.clone();
    let srv_dispatch = dispatch_fn.clone();
    let server_task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let o = srv_orch.clone();
            let d = srv_dispatch.clone();
            tokio::spawn(async move {
                while let Ok(Some(frame)) = read_frame(&mut stream).await {
                    let req: RpcRequest = match serde_json::from_slice(&frame) {
                        Ok(r) => r,
                        Err(e) => {
                            let resp = RpcResponse::err("bad", "invalid_json", e.to_string());
                            let _ = write_frame(&mut stream, &serde_json::to_vec(&resp).unwrap()).await;
                            continue;
                        }
                    };
                    let resp = d(o.clone(), req).await;
                    let _ = write_frame(&mut stream, &serde_json::to_vec(&resp).unwrap()).await;
                }
            });
        }
    });

    let bench_res = run_benchmark_inner(workspace, &tmp, &sb_root, &sock_path, &store).await;

    // Guaranteed cleanup on BOTH success and error paths (reaps `sleep 4` and any child process groups!).
    orch.cancel_all_active().await;
    server_task.abort();
    let _ = fs::remove_file(&sock_path);
    let _ = fs::remove_dir_all(&tmp);

    bench_res
}

async fn run_benchmark_inner(
    workspace: &Path,
    tmp: &Path,
    sb_root: &Path,
    sock_path: &Path,
    store: &Store,
) -> Result<Value, String> {
    let work_a = tmp.join("work_model_a");
    let work_b = tmp.join("work_model_b");
    let synthetic_src = tmp.join("synthetic_300_files");
    fs::create_dir_all(work_a.join("ui")).map_err(|e| e.to_string())?;
    fs::create_dir_all(work_a.join("backend")).map_err(|e| e.to_string())?;
    fs::create_dir_all(work_b.join("ui")).map_err(|e| e.to_string())?;
    fs::create_dir_all(work_b.join("backend")).map_err(|e| e.to_string())?;
    fs::create_dir_all(&synthetic_src).map_err(|e| e.to_string())?;

    for i in 0..300 {
        let sub = synthetic_src.join(format!("pkg_{}", i / 30));
        let _ = fs::create_dir_all(&sub);
        let _ = fs::write(
            sub.join(format!("mod_{i}.rs")),
            format!("pub fn f_{i}() -> usize {{ {i} }}\n"),
        );
    }

    // 1. Microbenchmark: UDS ping RTT (20 calls)
    let mut ping_samples = Vec::with_capacity(20);
    for _ in 0..20 {
        let t0 = Instant::now();
        let r = send_uds_rpc(sock_path, "daemon.ping", json!({})).await?;
        assert!(r.ok);
        ping_samples.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    let uds_ping_median_ms = median_ms(ping_samples);

    // 2. Microbenchmark: APFS clonefile vs recursive cp -R on 300-file tree + workspace read-only clonefile
    let mut clone_samples = Vec::with_capacity(5);
    let mut cp_samples = Vec::with_capacity(5);
    for i in 0..5 {
        let t0 = Instant::now();
        let sb = create_cow_sandbox(&synthetic_src, sb_root, &format!("bench-cow-{i}"))
            .map_err(|e| e.to_string())?;
        clone_samples.push(t0.elapsed().as_secs_f64() * 1000.0);
        let _ = fs::remove_dir_all(&sb.sandbox_dir);

        let dst_cp = tmp.join(format!("cp_reg_{i}"));
        let t1 = Instant::now();
        let _ = Command::new("/bin/cp")
            .args(["-R"])
            .arg(&synthetic_src)
            .arg(&dst_cp)
            .status();
        cp_samples.push(t1.elapsed().as_secs_f64() * 1000.0);
        let _ = fs::remove_dir_all(&dst_cp);
    }
    let cow_300_median_ms = median_ms(clone_samples);
    let cp_300_median_ms = median_ms(cp_samples);

    let t_workspace = Instant::now();
    let workspace_sb = create_cow_sandbox(workspace, sb_root, "bench-workspace-ro")
        .map_err(|e| e.to_string())?;
    let workspace_clone_ms = (t_workspace.elapsed().as_secs_f64() * 1000.0 * 1000.0).round() / 1000.0;
    let workspace_backend = format!("{:?}", workspace_sb.backend);
    let _ = fs::remove_dir_all(&workspace_sb.sandbox_dir);

    // 3. Microbenchmark: native Rust binary vs Node shim / pi
    let self_exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut rust_spawn_ms = Vec::with_capacity(5);
    for _ in 0..5 {
        let t0 = Instant::now();
        let _ = Command::new(&self_exe).arg("--version").output();
        rust_spawn_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    let rust_bin_median_ms = median_ms(rust_spawn_ms);

    let codex_native_ms = if let Some(codex_shim) = find_in_path("codex") {
        let native = resolve_codex_native_binary(&codex_shim);
        let mut s_shim = Vec::new();
        let mut s_native = Vec::new();
        for _ in 0..3 {
            let t0 = Instant::now();
            let _ = Command::new(&codex_shim).arg("--version").output();
            s_shim.push(t0.elapsed().as_secs_f64() * 1000.0);

            let t1 = Instant::now();
            let _ = Command::new(&native).arg("--version").output();
            s_native.push(t1.elapsed().as_secs_f64() * 1000.0);
        }
        Some(json!({
            "shimPath": codex_shim,
            "nativePath": native,
            "shimMedianMs": median_ms(s_shim),
            "nativeMedianMs": median_ms(s_native),
        }))
    } else {
        None
    };

    // 4. Scenario A over UDS: Screenshot topology (Coordinator -> Backend -> [Verifier(RestForOne), UI_Expert])
    let root_a = "bench-root-model-a".to_string();
    let r_parent_a = send_uds_rpc(
        sock_path,
        "slot.create_and_run",
        serde_json::to_value(CreateSlotRequest {
            slot_id: Some("slot-backend-a".into()),
            root_run_id: root_a.clone(),
            parent_run_id: None,
            parent_slot_id: None,
            bot_id: "backend".into(),
            bot_name: "后端开发".into(),
            agent: "codex".into(),
            permission_mode: "full".into(),
            cwd: work_a.clone(),
            isolation: IsolationMode::Readonly,
            sync_peer_call: false,
            contract: TaskContract {
                contract_version: 1,
                goal_spec: "coordinate UI & verification".into(),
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
            transport_timeout_ms: 15_000,
            semantic_timeout_ms: 15_000,
            skip_merge: false,
            worker: WorkerExecSpec {
                cmd: "/bin/sh".into(),
                args: vec!["-c".into(), "sleep 4".into()],
                env: BTreeMap::new(),
                stdin_prompt: None,
                resume_cmd: None,
                resume_args: vec![],
                resume_stdin_prompt: None,
                ..Default::default()
            },
                ..Default::default()
        })
        .unwrap(),
    )
    .await?;
    let parent_a_run_id = r_parent_a
        .result
        .as_ref()
        .and_then(|v| v["runId"].as_str())
        .ok_or("missing parent_a runId")?
        .to_string();

    // Leaf #1 spawns a grandchild sleep AND writes unauthorized `backend/illegal.txt`
    let gc_pid_file = tmp.join("bench_gc.pid");
    let saga_marker = work_a.join("saga_compensated.marker");
    let _ = send_uds_rpc(
        sock_path,
        "slot.create_and_run",
        serde_json::to_value(CreateSlotRequest {
            slot_id: Some("slot-ui-a".into()),
            root_run_id: root_a.clone(),
            parent_run_id: Some(parent_a_run_id.clone()),
            parent_slot_id: Some("slot-backend-a".into()),
            bot_id: "ui-expert".into(),
            bot_name: "电脑操作专家".into(),
            agent: "codex".into(),
            permission_mode: "full".into(),
            cwd: work_a.clone(),
            isolation: IsolationMode::Cow,
            sync_peer_call: true,
            contract: TaskContract {
                contract_version: 1,
                goal_spec: "build ui/panel.json".into(),
                write_scope_globs: vec!["ui/**".into()],
                forbidden_patterns: vec![],
                side_effect_class: SideEffectClass::Compensatable,
                compensation_cmd: Some(zerogrok_proto::CompensationSpec {
                    cmd: "/bin/sh".into(),
                    args: vec![
                        "-c".into(),
                        format!("echo compensated > {}", saga_marker.display()),
                    ],
                    timeout_ms: 5_000,
                }),
                objective_gates: vec![
                    ObjectiveGate::FileExists {
                        id: "panel-exists".into(),
                        path: "ui/panel.json".into(),
                        min_bytes: 5,
                    },
                    ObjectiveGate::FileContainsRegex {
                        id: "panel-ready".into(),
                        path: "ui/panel.json".into(),
                        pattern: "\"ready\"\\s*:\\s*true".into(),
                    },
                ],
                required_output_fields: vec![],
                require_mcp_handoff: false,
                ..Default::default()
            },
            depends_on_slots: vec![],
            supervision: SupervisionStrategy::OneForOne,
            max_epochs: 3,
            transport_timeout_ms: 15_000,
            semantic_timeout_ms: 15_000,
            skip_merge: false,
            worker: WorkerExecSpec {
                cmd: "/bin/sh".into(),
                args: vec![
                    "-c".into(),
                    format!(
                        "sleep 30 & echo $! > {}; echo bad > backend/illegal.txt; sleep 5",
                        gc_pid_file.display()
                    ),
                ],
                env: BTreeMap::new(),
                stdin_prompt: None,
                resume_cmd: None,
                resume_args: vec![],
                resume_stdin_prompt: None,
                ..Default::default()
            },
                ..Default::default()
        })
        .unwrap(),
    )
    .await?;

    // Parallel sibling `对抗式验真` with `RestForOne` depending on `slot-ui-a`
    let _ = send_uds_rpc(
        sock_path,
        "slot.create_and_run",
        serde_json::to_value(CreateSlotRequest {
            slot_id: Some("slot-verify-a".into()),
            root_run_id: root_a.clone(),
            parent_run_id: Some(parent_a_run_id.clone()),
            parent_slot_id: Some("slot-backend-a".into()),
            bot_id: "verifier".into(),
            bot_name: "对抗式验真".into(),
            agent: "codex".into(),
            permission_mode: "full".into(),
            cwd: work_a.clone(),
            isolation: IsolationMode::Cow,
            sync_peer_call: true,
            contract: TaskContract {
                contract_version: 1,
                goal_spec: "adversarially verify ui/panel.json".into(),
                write_scope_globs: vec!["ui/**".into()],
                forbidden_patterns: vec![],
                side_effect_class: SideEffectClass::Idempotent,
                compensation_cmd: None,
                objective_gates: vec![ObjectiveGate::FileContainsRegex {
                    id: "verify-panel".into(),
                    path: "ui/panel.json".into(),
                    pattern: "\"ready\"\\s*:\\s*true".into(),
                }],
                required_output_fields: vec![],
                require_mcp_handoff: false,
                ..Default::default()
            },
            depends_on_slots: vec!["slot-ui-a".into()],
            supervision: SupervisionStrategy::RestForOne,
            max_epochs: 3,
            transport_timeout_ms: 15_000,
            semantic_timeout_ms: 15_000,
            skip_merge: false,
            worker: WorkerExecSpec {
                cmd: "/bin/sh".into(),
                args: vec!["-c".into(), "cat ui/panel.json".into()],
                env: BTreeMap::new(),
                stdin_prompt: None,
                resume_cmd: None,
                resume_args: vec![],
                resume_stdin_prompt: None,
                ..Default::default()
            },
                ..Default::default()
        })
        .unwrap(),
    )
    .await?;

    // Coordinator zero-polling wakeup via `events.wait_for_events`
    let t_detect = Instant::now();
    let ev_resp = send_uds_rpc(
        sock_path,
        "events.wait_for_events",
        json!({ "afterEventId": 0, "rootRunId": root_a, "waitMs": 4000 }),
    )
    .await?;
    let wakeup_ms = (t_detect.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
    let ev_list = ev_resp.result.unwrap()["events"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert!(
        ev_list.iter().any(|e| e["eventType"] == "ScopeViolation"),
        "Coordinator must receive ScopeViolation via wait_for_events, got {ev_list:?}"
    );
    assert!(
        !work_a.join("backend/illegal.txt").exists(),
        "out-of-scope write must never reach work_a"
    );

    let gc_pid: i32 = fs::read_to_string(&gc_pid_file)
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0);
    assert!(gc_pid > 1, "grandchild PID must be captured from Leaf #1");
    tokio::time::sleep(Duration::from_millis(60)).await;
    let orphan_alive = is_pid_alive(gc_pid);
    assert!(
        !orphan_alive,
        "orphan grandchild PID {gc_pid} must be reaped after ScopeViolation"
    );

    // Start Model A waiter (`slot.wait`) over UDS, then hot-swap `#1 -> #2` directly bypassing `后端开发`!
    let sock_w1 = sock_path.to_path_buf();
    let wait_ui_fut = tokio::spawn(async move {
        send_uds_rpc(&sock_w1, "slot.wait", json!({ "slotId": "slot-ui-a" })).await
    });
    let sock_w2 = sock_path.to_path_buf();
    let wait_verify_fut = tokio::spawn(async move {
        send_uds_rpc(&sock_w2, "slot.wait", json!({ "slotId": "slot-verify-a" })).await
    });

    let big_str = "z".repeat(110 * 1024); // > 100 KiB JSONL line
    let t_swap = Instant::now();
    let swap_resp = send_uds_rpc(
        sock_path,
        "slot.hot_swap",
        serde_json::to_value(HotSwapRequest {
            slot_id: "slot-ui-a".into(),
            new_bot_id: Some("ui-expert-v2".into()),
            new_bot_name: Some("电脑操作专家#2".into()),
            revised_task: Some("write valid ui/panel.json".into()),
            worker: WorkerExecSpec {
                cmd: "/bin/sh".into(),
                args: vec![
                    "-c".into(),
                    format!(
                        "printf '{{\"type\":\"thread.started\",\"thread_id\":\"th-bench-2\"}}\\n{{\"type\":\"item.completed\",\"item\":{{\"id\":\"c1\",\"type\":\"mcp_tool_call\",\"server\":\"zg\",\"tool\":\"write_panel\",\"aggregated_output\":\"{big_str}\"}}}}\\n{{\"type\":\"turn.completed\",\"usage\":{{\"input_tokens\":1850,\"output_tokens\":450}}}}\\n' && printf '{{\"ready\":true,\"epoch\":2}}' > ui/panel.json"
                    ),
                ],
                env: BTreeMap::new(),
                stdin_prompt: None,
                resume_cmd: None,
                resume_args: vec![],
                resume_stdin_prompt: None,
                ..Default::default()
            },
            reason: "bypass upstream after ScopeViolation".into(),
            ..Default::default()
        })
        .unwrap(),
    )
    .await?;
    assert!(swap_resp.ok, "hot_swap_slot failed: {:?}", swap_resp.error);

    let res_ui = wait_ui_fut.await.map_err(|e| e.to_string())??;
    let res_verify = wait_verify_fut.await.map_err(|e| e.to_string())??;
    let hotswap_and_verify_ms = (t_swap.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
    assert_eq!(res_ui.result.as_ref().unwrap()["state"], "completed");
    assert_eq!(res_ui.result.as_ref().unwrap()["epoch"], 2);
    assert_eq!(res_verify.result.as_ref().unwrap()["state"], "completed");
    assert_eq!(
        res_verify.result.as_ref().unwrap()["epoch"],
        2,
        "RestForOne must advance dependent slot-verify-a to epoch 2"
    );

    // Also prove true post-completion RestForOne invalidation: `slot-verify-a` ALREADY completed epoch 2;
    // swapping `slot-ui-a` to epoch 3 must invalidate `slot-verify-a` and re-run it at epoch 3!
    let swap3_resp = send_uds_rpc(
        sock_path,
        "slot.hot_swap",
        serde_json::to_value(HotSwapRequest {
            slot_id: "slot-ui-a".into(),
            revised_task: Some("upgrade ui/panel.json to epoch 3".into()),
            worker: WorkerExecSpec {
                cmd: "/bin/sh".into(),
                args: vec![
                    "-c".into(),
                    "printf '{\"ready\":true,\"epoch\":3}' > ui/panel.json".into(),
                ],
                env: BTreeMap::new(),
                stdin_prompt: None,
                resume_cmd: None,
                resume_args: vec![],
                resume_stdin_prompt: None,
                ..Default::default()
            },
            reason: "post-completion RestForOne re-verification check".into(),
            ..Default::default()
        })
        .unwrap(),
    )
    .await?;
    assert!(swap3_resp.ok);
    let res_verify_3 = send_uds_rpc(sock_path, "slot.wait", json!({ "slotId": "slot-verify-a" })).await?;
    assert_eq!(res_verify_3.result.as_ref().unwrap()["state"], "completed");
    assert_eq!(
        res_verify_3.result.as_ref().unwrap()["epoch"],
        3,
        "RestForOne must reset an already-completed verifier to epoch 3"
    );

    let saga_executed = saga_marker.exists();
    assert!(saga_executed, "Compensatable Saga hook must execute");

    let dag_resp = send_uds_rpc(sock_path, "slot.inspect_dag", json!({ "rootRunId": root_a })).await?;
    let tel = dag_resp.result.as_ref().unwrap()["telemetrySummary"].clone();
    assert_eq!(tel["totalTokens"].as_u64(), Some(2300), "110KiB JSONL telemetry tokens must equal 2300");
    assert_eq!(tel["totalToolCalls"].as_u64(), Some(1), "110KiB JSONL telemetry tool calls must equal 1");
    assert_eq!(tel["totalSteps"].as_u64(), Some(1), "110KiB JSONL telemetry steps must equal 1");

    // 5. Scenario B over UDS: Model B (`waiting_on_slots` exit -> DependencyMailbox -> proactive SessionResume)
    let root_b = "bench-root-model-b".to_string();
    let r_parent_b = send_uds_rpc(
        sock_path,
        "slot.create_and_run",
        serde_json::to_value(CreateSlotRequest {
            slot_id: Some("slot-backend-b".into()),
            root_run_id: root_b.clone(),
            parent_run_id: None,
            parent_slot_id: None,
            bot_id: "backend".into(),
            bot_name: "后端开发".into(),
            agent: "codex".into(),
            permission_mode: "full".into(),
            cwd: work_b.clone(),
            isolation: IsolationMode::Cow,
            sync_peer_call: false,
            contract: TaskContract {
                contract_version: 1,
                goal_spec: "wait and resume on mailbox".into(),
                write_scope_globs: vec!["backend/**".into()],
                forbidden_patterns: vec![],
                side_effect_class: SideEffectClass::Idempotent,
                compensation_cmd: None,
                objective_gates: vec![ObjectiveGate::FileExists {
                    id: "resumed-file".into(),
                    path: "backend/model_b_resumed.json".into(),
                    min_bytes: 5,
                }],
                required_output_fields: vec![],
                require_mcp_handoff: false,
                ..Default::default()
            },
            depends_on_slots: vec![],
            supervision: SupervisionStrategy::OneForOne,
            max_epochs: 3,
            transport_timeout_ms: 15_000,
            semantic_timeout_ms: 15_000,
            skip_merge: false,
            worker: WorkerExecSpec {
                cmd: "/bin/sh".into(),
                args: vec!["-c".into(), "sleep 0.05; echo 'parent_exiting_for_model_b'".into()],
                env: BTreeMap::new(),
                stdin_prompt: None,
                resume_cmd: Some("/bin/sh".into()),
                resume_args: vec![
                    "-c".into(),
                    "printf '%s' \"$ZEROGROK_MAILBOX_JSON\" > backend/model_b_resumed.json".into(),
                ],
                resume_stdin_prompt: None,
                ..Default::default()
            },
                ..Default::default()
        })
        .unwrap(),
    )
    .await?;
    let parent_b_run_id = r_parent_b.result.unwrap()["runId"].as_str().unwrap().to_string();
    let _ = send_uds_rpc(
        sock_path,
        "slot.mark_waiting_on_slots",
        json!({ "runId": parent_b_run_id }),
    )
    .await?;

    let _ = send_uds_rpc(
        sock_path,
        "slot.create_and_run",
        serde_json::to_value(CreateSlotRequest {
            slot_id: Some("slot-ui-b".into()),
            root_run_id: root_b.clone(),
            parent_run_id: Some(parent_b_run_id),
            parent_slot_id: Some("slot-backend-b".into()),
            bot_id: "ui-expert".into(),
            bot_name: "电脑操作专家".into(),
            agent: "codex".into(),
            permission_mode: "full".into(),
            cwd: work_b.clone(),
            isolation: IsolationMode::Cow,
            sync_peer_call: false,
            contract: TaskContract {
                contract_version: 1,
                goal_spec: "ui done".into(),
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
            transport_timeout_ms: 15_000,
            semantic_timeout_ms: 15_000,
            skip_merge: false,
            worker: WorkerExecSpec {
                cmd: "/bin/sh".into(),
                // Child sleeps 0.18s so parent (`sleep 0.05`) exits first while child is active, proving Model B dead-parent wakeup!
                args: vec!["-c".into(), "sleep 0.18 && echo 'ok' > ui/b.txt".into()],
                env: BTreeMap::new(),
                stdin_prompt: None,
                resume_cmd: None,
                resume_args: vec![],
                resume_stdin_prompt: None,
                ..Default::default()
            },
                ..Default::default()
        })
        .unwrap(),
    )
    .await?;

    let b_res = tokio::time::timeout(
        Duration::from_secs(5),
        send_uds_rpc(sock_path, "slot.wait", json!({ "slotId": "slot-backend-b" })),
    )
    .await
    .map_err(|_| "Model B slot.wait timed out".to_string())??;
    assert_eq!(b_res.result.as_ref().unwrap()["state"], "completed");
    let resumed_body = fs::read_to_string(work_b.join("backend/model_b_resumed.json"))
        .map_err(|e| format!("read model_b_resumed.json failed: {e}"))?;
    assert!(resumed_body.contains("slot-ui-b"));

    // Verify 0 foreign keys in live benchmark DB
    let fk_count: i64 = store
        .with_conn(|c| c.query_row("PRAGMA foreign_keys", [], |r| r.get(0)))
        .map_err(|e| e.to_string())?;
    assert_eq!(fk_count, 0, "SQLite PRAGMA foreign_keys must stay 0");

    let uds_ping_vs_poll_x = (30_000.0 / uds_ping_median_ms.max(0.001)).round();
    let event_wakeup_speedup_x = ((30_000.0 / wakeup_ms.max(1.0)) * 10.0).round() / 10.0;
    let cow_speedup = ((cp_300_median_ms / cow_300_median_ms.max(0.01)) * 10.0).round() / 10.0;

    Ok(json!({
        "status": "ACCEPTED",
        "metrics": {
            "udsPingMedianMs": uds_ping_median_ms,
            "legacyPollingMs": 30000,
            "udsPingVsLegacyPollRatioX": uds_ping_vs_poll_x,
            "eventPushWakeupSpeedupX": event_wakeup_speedup_x,
            "cowSandbox300FilesMedianMs": cow_300_median_ms,
            "recursiveCp300FilesMedianMs": cp_300_median_ms,
            "cowSandboxSpeedupX": cow_speedup,
            "workspaceCloneMs": workspace_clone_ms,
            "workspaceCloneBackend": workspace_backend,
            "rustBinarySpawnMedianMs": rust_bin_median_ms,
            "codexNativeVsShim": codex_native_ms,
            "guardrailScopeViolationWakeupMs": wakeup_ms,
            "hotswapAndRestForOneVerifyMs": hotswap_and_verify_ms,
        },
        "invariants": {
            "sqliteForeignKeysPragma": fk_count,
            "orphanGrandchildAlive": orphan_alive,
            "sagaCompensationExecuted": saga_executed,
            "modelABypassHotswapVerified": true,
            "modelBSessionResumeVerified": true,
            "restForOnePostCompletionResetVerified": true,
            "telemetry110KiBLineSummary": tel,
        }
    }))
}
