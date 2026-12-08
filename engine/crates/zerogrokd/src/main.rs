//! Thin CLI & UDS daemon entry point for `zerogrokd`.

mod bench;

use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::net::{UnixListener, UnixStream};
use tokio::signal::unix::{signal, SignalKind};
use tokio::sync::Notify;
use zerogrok_core::line_scanner::cached_current_exe_build_id;
use zerogrok_core::slot_engine::{CreateSlotRequest, HotSwapRequest, SlotOrchestrator};
use zerogrok_proto::{
    fnv1a_64, read_frame, write_frame, RpcRequest, RpcResponse, MAX_FRAME_BYTES,
};
use zerogrok_store::Store;

fn current_euid() -> u32 {
    unsafe { libc::geteuid() }
}

/// Returns a `0700` UID-private runtime directory under `/tmp` so UDS sockets never sit in world-writable `/tmp`.
fn ensure_private_runtime_dir() -> Result<PathBuf, String> {
    let uid = current_euid();
    let dir = std::env::temp_dir().join(format!("zg-u{uid}"));
    if !dir.exists() {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("failed to create private runtime dir {}: {e}", dir.display()))?;
    }
    let meta = fs::symlink_metadata(&dir)
        .map_err(|e| format!("failed to stat private runtime dir {}: {e}", dir.display()))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!(
            "unsafe runtime path {}: must be a non-symlink directory",
            dir.display()
        ));
    }
    if meta.uid() != uid {
        return Err(format!(
            "private runtime dir {} owned by uid {}, expected {}",
            dir.display(),
            meta.uid(),
            uid
        ));
    }
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("failed to chmod 0700 {}: {e}", dir.display()))?;
    Ok(dir)
}

fn absolutize_path(p: &Path) -> Result<PathBuf, String> {
    if p.is_absolute() {
        return Ok(p.to_path_buf());
    }
    let cwd = std::env::current_dir().map_err(|e| format!("current_dir failed: {e}"))?;
    Ok(cwd.join(p))
}

fn default_socket_path() -> PathBuf {
    ensure_private_runtime_dir()
        .map(|d| d.join("zerogrokd.sock"))
        .unwrap_or_else(|_| PathBuf::from(format!("/tmp/zg-u{}-zerogrokd.sock", current_euid())))
}

/// Normalizes `--socket` to an absolute path and resolves macOS 104-byte `sun_path` limit by mapping
/// long socket paths into a `0700` UID-private `/tmp/zg-u<uid>/` directory (`<original>.addr` written after bind).
fn resolve_bind_socket_path(requested: &Path) -> Result<(PathBuf, Option<PathBuf>), String> {
    let abs = absolutize_path(requested)?;
    let raw = abs.to_string_lossy();
    if raw.len() <= 96 {
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create socket parent {}: {e}", parent.display()))?;
        }
        return Ok((abs, None));
    }
    let priv_dir = ensure_private_runtime_dir()?;
    let hashed = priv_dir.join(format!("s-{:012x}.sock", fnv1a_64(&raw)));
    let addr_file = PathBuf::from(format!("{raw}.addr"));
    if let Some(parent) = addr_file.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create addr parent {}: {e}", parent.display()))?;
    }
    Ok((hashed, Some(addr_file)))
}

/// Safely binds `bind_path` with `0600` permissions, refusing to delete non-sockets or hijack a live `zerogrokd` instance.
fn bind_private_uds_listener(
    bind_path: &Path,
    addr_file: Option<&Path>,
) -> Result<UnixListener, String> {
    let lock_path = PathBuf::from(format!("{}.lock", bind_path.to_string_lossy()));
    let lock_file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(&lock_path)
        .map_err(|e| format!("failed to open UDS bind lock {}: {e}", lock_path.display()))?;
    loop {
        let rc = unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_EX) };
        if rc == 0 {
            break;
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::EINTR) {
            return Err(format!("failed to lock UDS bind lock {}: {err}", lock_path.display()));
        }
    }

    if let Ok(meta) = fs::symlink_metadata(bind_path) {
        if !meta.file_type().is_socket() {
            return Err(format!(
                "refusing to overwrite non-socket path {}",
                bind_path.display()
            ));
        }
        if std::os::unix::net::UnixStream::connect(bind_path).is_ok() {
            return Err(format!(
                "another zerogrokd instance is already listening on {}",
                bind_path.display()
            ));
        }
        fs::remove_file(bind_path)
            .map_err(|e| format!("failed to remove stale socket {}: {e}", bind_path.display()))?;
    }

    let listener = UnixListener::bind(bind_path)
        .map_err(|e| format!("failed to bind UDS socket {}: {e}", bind_path.display()))?;
    fs::set_permissions(bind_path, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("failed to chmod 0600 socket {}: {e}", bind_path.display()))?;

    if let Some(af) = addr_file {
        fs::write(af, bind_path.to_string_lossy().as_bytes())
            .map_err(|e| format!("failed to write addr file {}: {e}", af.display()))?;
        let _ = fs::set_permissions(af, fs::Permissions::from_mode(0o600));
    }
    Ok(listener)
}

fn resolve_connect_socket_path(requested: &Path) -> Result<PathBuf, String> {
    let abs = absolutize_path(requested)?;
    let addr_file = PathBuf::from(format!("{}.addr", abs.to_string_lossy()));
    let uid = current_euid();
    if let Ok(meta) = fs::symlink_metadata(&addr_file) {
        if meta.file_type().is_symlink() || meta.uid() != uid {
            return Err(format!(
                "unsafe or foreign-owned addr pointer file {}",
                addr_file.display()
            ));
        }
        if let Ok(target) = fs::read_to_string(&addr_file) {
            let trimmed = target.trim();
            if !trimmed.is_empty() {
                let target_path = PathBuf::from(trimmed);
                if let Ok(smeta) = fs::symlink_metadata(&target_path) {
                    if smeta.uid() != uid {
                        return Err(format!(
                            "refusing to connect foreign-owned socket {}",
                            target_path.display()
                        ));
                    }
                }
                return Ok(target_path);
            }
        }
    }
    Ok(abs)
}

/// Writes an `RpcResponse` frame, substituting a structured `response_too_large` error frame when payload > `MAX_FRAME_BYTES`
/// so clients never deadlock waiting on `read_frame`.
async fn send_rpc_response(
    stream: &mut UnixStream,
    req_id: &str,
    resp: &RpcResponse,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(resp).unwrap_or_else(|e| {
        serde_json::to_vec(&RpcResponse::err(req_id, "serialize_error", e.to_string())).unwrap()
    });
    if bytes.len() > MAX_FRAME_BYTES {
        let fallback = RpcResponse::err(
            req_id,
            "response_too_large",
            format!(
                "RPC response ({} bytes) exceeds MAX_FRAME_BYTES ({MAX_FRAME_BYTES})",
                bytes.len()
            ),
        );
        let fb_bytes = serde_json::to_vec(&fallback).unwrap();
        return write_frame(stream, &fb_bytes).await;
    }
    write_frame(stream, &bytes).await
}

/// Core RPC dispatcher mapping UDS operations to `SlotOrchestrator` business services.
async fn dispatch_rpc(
    orch: SlotOrchestrator,
    req: RpcRequest,
    shutdown: Option<Arc<Notify>>,
) -> RpcResponse {
    let id = req.id.clone();
    match req.op.as_str() {
        "daemon.ping" => {
            let active_runs = orch.active_run_count();
            RpcResponse::ok(
                id,
                json!({
                    "pid": std::process::id(),
                    "version": env!("CARGO_PKG_VERSION"),
                    "buildId": cached_current_exe_build_id(),
                    "activeRuns": active_runs,
                    "dbPath": orch.store.db_path(),
                    "sandboxRoot": orch.sandbox_root,
                }),
            )
        }
        "daemon.resolve_codex" => {
            let requested = req.params["cmd"].as_str().unwrap_or("codex");
            let resolved = zerogrok_core::native_bin::find_and_resolve_codex(requested);
            let is_native = zerogrok_core::native_bin::is_native_macho_or_elf(&resolved);
            RpcResponse::ok(
                id,
                json!({
                    "requestedCmd": requested,
                    "resolvedNativeBinary": resolved,
                    "isNativeBinary": is_native,
                }),
            )
        }
        "daemon.shutdown" => {
            if let Some(n) = shutdown {
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    // `notify_one` stores a permit if the accept loop is mid-iteration, preventing lost shutdown wakeups!
                    n.notify_one();
                });
            }
            RpcResponse::ok(id, json!({ "shuttingDown": true }))
        }
        "slot.create_and_run" => match serde_json::from_value::<CreateSlotRequest>(req.params) {
            Ok(parsed) => match orch.create_and_run_slot(parsed).await {
                Ok((slot_id, run_id, fencing)) => RpcResponse::ok(
                    id,
                    json!({ "slotId": slot_id, "runId": run_id, "fencing": fencing }),
                ),
                Err(e) => RpcResponse::err(id, "create_slot_failed", e),
            },
            Err(e) => RpcResponse::err(id, "invalid_params", e.to_string()),
        },
        "slot.wait" => {
            let slot_id = req.params["slotId"].as_str().unwrap_or("");
            if slot_id.is_empty() {
                return RpcResponse::err(id, "invalid_params", "missing slotId");
            }
            match orch.wait_for_slot(slot_id).await {
                Ok(res) => RpcResponse::ok(id, serde_json::to_value(res).unwrap_or(Value::Null)),
                Err(e) => RpcResponse::err(id, "slot_wait_failed", e),
            }
        }
        "slot.mark_waiting_on_slots" => {
            let run_id = req.params["runId"].as_str().unwrap_or("");
            if run_id.is_empty() {
                return RpcResponse::err(id, "invalid_params", "missing runId");
            }
            let orch_c = orch.clone();
            let rid_owned = run_id.to_string();
            let mark_res = tokio::task::spawn_blocking(move || {
                orch_c.mark_run_waiting_on_slots(&rid_owned)
            })
            .await
            .map_err(|e| e.to_string())
            .and_then(|r| r);
            match mark_res {
                Ok(()) => RpcResponse::ok(id, json!({ "runId": run_id, "status": "waiting_on_slots" })),
                Err(e) => RpcResponse::err(id, "mark_waiting_failed", e),
            }
        }
        "slot.hot_swap" => match serde_json::from_value::<HotSwapRequest>(req.params) {
            Ok(parsed) => match orch.hot_swap_slot(parsed).await {
                Ok(out) => RpcResponse::ok(
                    id,
                    json!({
                        "newRunId": out.new_run_id,
                        "fencing": out.fencing,
                        "oldRunId": out.old_run_id,
                        "inheritedPriorSandbox": out.inherited_prior_sandbox,
                        "inheritedChangedFiles": out.inherited_changed_files,
                        "relinkedChildRunIds": out.relinked_child_run_ids,
                    }),
                ),
                Err(e) => RpcResponse::err(id, "hot_swap_failed", e),
            },
            Err(e) => RpcResponse::err(id, "invalid_params", e.to_string()),
        },
        "slot.cancel" => {
            let run_id = req.params["runId"].as_str().unwrap_or("");
            let cascade = req.params["cascade"].as_bool().unwrap_or(false);
            let reason = req.params["reason"].as_str().unwrap_or("coordinator_cancel");
            if run_id.is_empty() {
                return RpcResponse::err(id, "invalid_params", "missing runId");
            }
            let cancelled = orch.cancel_run(run_id, cascade, reason).await;
            RpcResponse::ok(id, json!({ "cancelledRunIds": cancelled }))
        }
        "slot.inspect_dag" => {
            let root_run_id = req.params["rootRunId"].as_str().unwrap_or("");
            if root_run_id.is_empty() {
                return RpcResponse::err(id, "invalid_params", "missing rootRunId");
            }
            let orch_c = orch.clone();
            let root_owned = root_run_id.to_string();
            let res = tokio::task::spawn_blocking(move || orch_c.inspect_dag(&root_owned))
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| r);
            match res {
                Ok(val) => RpcResponse::ok(id, val),
                Err(e) => RpcResponse::err(id, "inspect_failed", e),
            }
        }
        "events.wait_for_events" => {
            let after_id = req.params["afterEventId"].as_i64().unwrap_or(0);
            let root_run_id = req.params["rootRunId"].as_str();
            let wait_ms = req.params["waitMs"].as_u64().unwrap_or(30_000);
            let events = orch.wait_for_events(after_id, root_run_id, wait_ms).await;
            let next_cursor = events.last().map(|e| e.event_id).unwrap_or(after_id);
            RpcResponse::ok(id, json!({ "nextCursor": next_cursor, "events": events }))
        }
        other => RpcResponse::err(id, "unknown_op", format!("unsupported RPC op `{other}`")),
    }
}

fn flag_value(args: &[String], name: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == name).map(|w| w[1].clone())
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() >= 2 && args[1] == "--build-id" {
        if let Some(build_id) = cached_current_exe_build_id() {
            println!("{build_id}");
            return;
        }
        std::process::exit(1);
    }
    if args.len() < 2 || args[1] == "--version" || args[1] == "-V" {
        println!("zerogrokd {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    match args[1].as_str() {
        "serve" => {
            // Pre-compute executable buildId at startup so later binary replacement triggers restart detection.
            let _ = cached_current_exe_build_id();
            let sock_req = flag_value(&args[2..], "--socket")
                .map(PathBuf::from)
                .unwrap_or_else(default_socket_path);
            let db_path = PathBuf::from(
                flag_value(&args[2..], "--db").unwrap_or_else(|| {
                    ensure_private_runtime_dir()
                        .map(|d| d.join("zerogrokd.db").to_string_lossy().to_string())
                        .unwrap_or_else(|_| "/tmp/zerogrokd.db".to_string())
                }),
            );
            let sb_root = PathBuf::from(
                flag_value(&args[2..], "--sandbox-root").unwrap_or_else(|| {
                    ensure_private_runtime_dir()
                        .map(|d| d.join("sandboxes").to_string_lossy().to_string())
                        .unwrap_or_else(|_| "/tmp/zerogrokd-sandboxes".to_string())
                }),
            );

            let (bind_path, addr_file) = match resolve_bind_socket_path(&sock_req) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("Failed to resolve UDS path: {e}");
                    std::process::exit(1);
                }
            };
            let listener = match bind_private_uds_listener(&bind_path, addr_file.as_deref()) {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1);
                }
            };
            let store = Store::open(&db_path).expect("open SQLite WAL store");
            let mut orch = SlotOrchestrator::new(store, sb_root);
            orch.set_socket_path(bind_path.clone());
            let shutdown = Arc::new(Notify::new());
            let mut sigterm = signal(SignalKind::terminate()).expect("register SIGTERM handler");
            let mut sigint = signal(SignalKind::interrupt()).expect("register SIGINT handler");

            println!(
                "{}",
                json!({ "ready": true, "socket": bind_path, "db": db_path, "pid": std::process::id() })
            );

            loop {
                tokio::select! {
                    _ = shutdown.notified() => break,
                    _ = sigterm.recv() => break,
                    _ = sigint.recv() => break,
                    acc = listener.accept() => {
                        let Ok((mut stream, _)) = acc else { break; };
                        let o = orch.clone();
                        let sd = shutdown.clone();
                        tokio::spawn(async move {
                            while let Ok(Some(frame)) = read_frame(&mut stream).await {
                                let req: RpcRequest = match serde_json::from_slice(&frame) {
                                    Ok(r) => r,
                                    Err(e) => {
                                        let err_r = RpcResponse::err("bad", "invalid_json", e.to_string());
                                        if send_rpc_response(&mut stream, "bad", &err_r).await.is_err() {
                                            break;
                                        }
                                        continue;
                                    }
                                };
                                let req_id = req.id.clone();
                                let resp = dispatch_rpc(o.clone(), req, Some(sd.clone())).await;
                                if send_rpc_response(&mut stream, &req_id, &resp).await.is_err() {
                                    break;
                                }
                            }
                        });
                    }
                }
            }

            orch.cancel_all_active().await;
            let _ = fs::remove_file(&bind_path);
            if let Some(af) = addr_file {
                let _ = fs::remove_file(af);
            }
        }
        "rpc" => {
            let sock_req = flag_value(&args[2..], "--socket")
                .map(PathBuf::from)
                .unwrap_or_else(default_socket_path);
            let op = flag_value(&args[2..], "--op").expect("--op required");
            let params_str = flag_value(&args[2..], "--params").unwrap_or_else(|| "{}".to_string());
            let params: Value = serde_json::from_str(&params_str).expect("valid JSON for --params");
            let conn_path = match resolve_connect_socket_path(&sock_req) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1);
                }
            };
            let mut stream = UnixStream::connect(&conn_path)
                .await
                .unwrap_or_else(|e| panic!("failed to connect {}: {e}", conn_path.display()));
            let req = RpcRequest {
                id: uuid::Uuid::new_v4().to_string(),
                op,
                params,
            };
            write_frame(&mut stream, &serde_json::to_vec(&req).unwrap())
                .await
                .expect("write frame");
            let resp_bytes = read_frame(&mut stream)
                .await
                .expect("read frame")
                .expect("non-EOF response");
            let resp: RpcResponse = serde_json::from_slice(&resp_bytes).expect("decode response");
            println!("{}", serde_json::to_string_pretty(&resp).unwrap());
            if !resp.ok {
                std::process::exit(1);
            }
        }
        "benchmark" => {
            let ws = PathBuf::from(
                flag_value(&args[2..], "--workspace").unwrap_or_else(|| ".".to_string()),
            );
            match bench::run_benchmark(&ws, |o, r| dispatch_rpc(o, r, None)).await {
                Ok(report) => println!("{}", serde_json::to_string_pretty(&report).unwrap()),
                Err(e) => {
                    eprintln!("Benchmark failed: {e}");
                    std::process::exit(1);
                }
            }
        }
        other => {
            eprintln!("Unknown subcommand `{other}`. Expected serve | rpc | benchmark");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn daemon_socket_security_and_native_check_regressions() {
        // 1. STD-08: relative `--socket` path must resolve to an absolute path so child sandboxes never fail ENOENT.
        let (rel_bound, _) = resolve_bind_socket_path(Path::new("rel-test-zg.sock")).unwrap();
        assert!(
            rel_bound.is_absolute(),
            "STD-08: relative socket path must normalize to absolute, got {}",
            rel_bound.display()
        );

        // 2. STD-15 & STD-08: >96 byte socket path fallback resides in 0700 UID-private dir with 0600 socket mode,
        //    and binding a second listener on a live socket is refused!
        let long_base =
            std::env::temp_dir().join(format!("zg-long-{}-{}", "x".repeat(90), uuid::Uuid::new_v4()));
        let long_sock = long_base.join("daemon.sock");
        let (bound_long, addr_opt) = resolve_bind_socket_path(&long_sock).unwrap();
        let parent_dir = bound_long.parent().unwrap();
        assert_ne!(
            parent_dir,
            Path::new("/tmp"),
            "STD-15: fallback socket must not sit directly in world-writable /tmp"
        );
        let dir_mode = fs::metadata(parent_dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "STD-15: private socket dir must be mode 0700");

        let listener1 = bind_private_uds_listener(&bound_long, addr_opt.as_deref()).unwrap();
        let sock_mode = fs::symlink_metadata(&bound_long).unwrap().permissions().mode() & 0o777;
        assert_eq!(sock_mode, 0o600, "STD-15: bound UDS socket must be mode 0600");
        assert!(
            bind_private_uds_listener(&bound_long, addr_opt.as_deref()).is_err(),
            "STD-08: must refuse overwriting a live listening socket"
        );
        drop(listener1);
        let _ = fs::remove_file(&bound_long);
        if let Some(af) = addr_opt {
            let _ = fs::remove_file(af);
        }
        let _ = fs::remove_dir_all(&long_base);

        // 3. STD-15: oversized (>16 MiB) RPC response returns `response_too_large` error frame instead of hanging client!
        let (mut c_stream, mut s_stream) = UnixStream::pair().unwrap();
        let huge = "y".repeat(MAX_FRAME_BYTES + 1024);
        let oversized_resp = RpcResponse::ok("req-big", json!({ "blob": huge }));
        send_rpc_response(&mut s_stream, "req-big", &oversized_resp)
            .await
            .unwrap();
        let raw_reply = read_frame(&mut c_stream).await.unwrap().unwrap();
        let decoded: RpcResponse = serde_json::from_slice(&raw_reply).unwrap();
        assert!(!decoded.ok);
        assert_eq!(decoded.error.unwrap().code, "response_too_large");

        // 4. STD-15: daemon.resolve_codex reports isNativeBinary=false for Cargo.toml and true for Mach-O `/bin/sh`.
        let store = Store::open_in_memory().unwrap();
        let orch = SlotOrchestrator::new(store, std::env::temp_dir().join("zg-d-sb"));
        let cargo_toml = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../Cargo.toml");
        let resp_bad = dispatch_rpc(
            orch.clone(),
            RpcRequest {
                id: "r1".into(),
                op: "daemon.resolve_codex".into(),
                params: json!({ "cmd": cargo_toml }),
            },
            None,
        )
        .await;
        assert_eq!(resp_bad.result.unwrap()["isNativeBinary"], false);

        let resp_macho = dispatch_rpc(
            orch,
            RpcRequest {
                id: "r2".into(),
                op: "daemon.resolve_codex".into(),
                params: json!({ "cmd": "/bin/sh" }),
            },
            None,
        )
        .await;
        assert_eq!(resp_macho.result.unwrap()["isNativeBinary"], true);

        // 5. cached_current_exe_build_id is non-empty and deterministic (warmed on serve startup).
        let id1 = zerogrok_core::line_scanner::cached_current_exe_build_id();
        let id2 = zerogrok_core::line_scanner::cached_current_exe_build_id();
        assert!(id1.is_some() && id1 == id2 && !id1.unwrap().is_empty());

        // 6. Concurrent bind_private_uds_listener on a stale socket serializes via flock: exactly 1 succeeds.
        let conc_dir = PathBuf::from(format!("/tmp/zg-r-{}", &uuid::Uuid::new_v4().to_string()[..8]));
        fs::create_dir_all(&conc_dir).unwrap();
        let conc_sock = conc_dir.join("race.sock");
        {
            let _stale = UnixListener::bind(&conc_sock).unwrap();
        }
        assert!(conc_sock.exists());
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let rt_handle = tokio::runtime::Handle::current();
        let s1 = conc_sock.clone();
        let s2 = conc_sock.clone();
        let b1 = barrier.clone();
        let b2 = barrier.clone();
        let rt1 = rt_handle.clone();
        let rt2 = rt_handle.clone();
        let h1 = std::thread::spawn(move || {
            let _g = rt1.enter();
            b1.wait();
            bind_private_uds_listener(&s1, None)
        });
        let h2 = std::thread::spawn(move || {
            let _g = rt2.enter();
            b2.wait();
            bind_private_uds_listener(&s2, None)
        });
        let r1 = h1.join().unwrap();
        let r2 = h2.join().unwrap();
        let ok_count = [r1.is_ok(), r2.is_ok()].into_iter().filter(|b| *b).count();
        assert_eq!(ok_count, 1, "exactly one concurrent binder must succeed while the other sees live listener");
        let winner = r1.ok().or_else(|| r2.ok()).unwrap();
        assert!(
            std::os::unix::net::UnixStream::connect(&conc_sock).is_ok(),
            "winning listener socket must remain linked and connectable"
        );
        drop(winner);
        let _ = fs::remove_dir_all(&conc_dir);
    }
}
