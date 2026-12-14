//! Stage-3 0-Token `ContractVerifier` blocking unverified `done` handoffs & `exit_code == 0` fallbacks.

use crate::guardrail::PidTreeTracker;
use crate::merge_queue::compute_write_set;
use crate::sandbox::{
    capture_manifest, capture_manifest_fixed, resolve_safe_rel_path, FileSnapshotMeta,
};
use globset::{Glob, GlobSet, GlobSetBuilder};
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use zerogrok_proto::{
    GateCheckResult, GateReport, HandoffEnvelope, ObjectiveGate, SideEffectClass, TaskContract,
};

const MAX_SUBPROCESS_TIMEOUT_MS: u64 = 3_600_000;

pub fn compile_globs(patterns: &[String]) -> Result<GlobSet, String> {
    let mut builder = GlobSetBuilder::new();
    for pat in patterns {
        let glob = Glob::new(pat).map_err(|e| format!("invalid glob `{pat}`: {e}"))?;
        builder.add(glob);
    }
    builder.build().map_err(|e| format!("failed to build globset: {e}"))
}

/// Verifies a candidate `HandoffEnvelope` against `TaskContract` at 0 LLM tokens inside `sandbox_dir`.
///
/// When `base_manifest` is `None` (shared live directory with no isolated sandbox baseline),
/// only pure `SideEffectClass::ReadOnly` contracts with empty `write_scope_globs` AND empty
/// `forbidden_patterns` skip directory-diff auditing; all writable or scoped/forbidden contracts fail closed.
fn capture_authoritative_manifest(
    dir: &Path,
    skipped_targets: Option<&BTreeSet<PathBuf>>,
) -> std::io::Result<BTreeMap<PathBuf, FileSnapshotMeta>> {
    match skipped_targets {
        Some(fixed) => capture_manifest_fixed(dir, fixed),
        None => capture_manifest(dir),
    }
}

pub fn verify_commit_contract(
    contract: &TaskContract,
    epoch: u32,
    sandbox_dir: &Path,
    base_manifest: Option<&BTreeMap<PathBuf, FileSnapshotMeta>>,
    handoff: &HandoffEnvelope,
) -> GateReport {
    verify_commit_contract_with_excluded(contract, epoch, sandbox_dir, base_manifest, handoff, None)
}

pub fn verify_commit_contract_with_excluded(
    contract: &TaskContract,
    epoch: u32,
    sandbox_dir: &Path,
    base_manifest: Option<&BTreeMap<PathBuf, FileSnapshotMeta>>,
    handoff: &HandoffEnvelope,
    skipped_cachedir_targets: Option<&BTreeSet<PathBuf>>,
) -> GateReport {
    verify_commit_contract_with_manifest(
        contract,
        epoch,
        sandbox_dir,
        base_manifest,
        handoff,
        skipped_cachedir_targets,
    )
    .0
}

/// Authoritatively verifies `contract` and optionally returns the full BLAKE3 `sandbox_dir` manifest
/// when all checks passed and no `ShellCommand` gate could mutate `sandbox_dir` after hashing.
pub fn verify_commit_contract_with_manifest(
    contract: &TaskContract,
    epoch: u32,
    sandbox_dir: &Path,
    base_manifest: Option<&BTreeMap<PathBuf, FileSnapshotMeta>>,
    handoff: &HandoffEnvelope,
    skipped_cachedir_targets: Option<&BTreeSet<PathBuf>>,
) -> (GateReport, Option<BTreeMap<PathBuf, FileSnapshotMeta>>) {
    let mut results = Vec::new();
    let mut captured_sandbox_manifest: Option<BTreeMap<PathBuf, FileSnapshotMeta>> = None;

    if contract.require_mcp_handoff && handoff.source != "mcp_tool" {
        results.push(GateCheckResult {
            id: "handoff_source".into(),
            ok: false,
            detail: Some(format!(
                "require_mcp_handoff=true rejects source `{}`",
                handoff.source
            )),
        });
    }

    if !contract.required_output_fields.is_empty() {
        let obj = handoff
            .structured_output
            .as_ref()
            .and_then(|v| v.as_object());
        for field in &contract.required_output_fields {
            let present = obj.map(|m| m.contains_key(field) && !m[field].is_null()).unwrap_or(false);
            results.push(GateCheckResult {
                id: format!("schema_field:{field}"),
                ok: present,
                detail: if present {
                    None
                } else {
                    Some(format!("missing required structuredOutput field `{field}`"))
                },
            });
        }
    }

    // Scope audit against full sandbox manifest diff (fail-closed on manifest/glob error or missing baseline).
    match base_manifest {
        None => {
            if contract.side_effect_class != SideEffectClass::ReadOnly
                || !contract.write_scope_globs.is_empty()
                || !contract.forbidden_patterns.is_empty()
            {
                results.push(GateCheckResult {
                    id: "scope_manifest".into(),
                    ok: false,
                    detail: Some(
                        "writable or scoped/forbidden contract requires isolated sandbox or baseline manifest".into(),
                    ),
                });
            }
        }
        Some(base_manifest) => match capture_authoritative_manifest(sandbox_dir, skipped_cachedir_targets) {
            Err(e) => {
                results.push(GateCheckResult {
                    id: "scope_manifest".into(),
                    ok: false,
                    detail: Some(format!("failed to capture sandbox manifest: {e}")),
                });
            }
            Ok(cur_manifest) => {
                let write_set = compute_write_set(base_manifest, &cur_manifest);
                let allow_res = compile_globs(&contract.write_scope_globs);
                let forbid_res = compile_globs(&contract.forbidden_patterns);
                if let Err(e) = &allow_res {
                    results.push(GateCheckResult {
                        id: "write_scope_compile".into(),
                        ok: false,
                        detail: Some(e.clone()),
                    });
                }
                if let Err(e) = &forbid_res {
                    results.push(GateCheckResult {
                        id: "forbidden_compile".into(),
                        ok: false,
                        detail: Some(e.clone()),
                    });
                }
                for touched in write_set.touched_paths() {
                    let rel_s = touched.to_string_lossy();
                    if contract.side_effect_class == SideEffectClass::ReadOnly {
                        results.push(GateCheckResult {
                            id: "readonly_scope".into(),
                            ok: false,
                            detail: Some(format!("ReadOnly contract mutated `{rel_s}`")),
                        });
                        continue;
                    }
                    if let Ok(ref fset) = forbid_res {
                        if fset.is_match(&*rel_s) {
                            results.push(GateCheckResult {
                                id: "forbidden_path".into(),
                                ok: false,
                                detail: Some(format!("touched forbidden path `{rel_s}`")),
                            });
                        }
                    }
                    if !contract.write_scope_globs.is_empty() {
                        if let Ok(ref aset) = allow_res {
                            if !aset.is_match(&*rel_s) {
                                results.push(GateCheckResult {
                                    id: "write_scope".into(),
                                    ok: false,
                                    detail: Some(format!("path `{rel_s}` outside writeScopeGlobs")),
                                });
                            }
                        }
                    }
                }
                captured_sandbox_manifest = Some(cur_manifest);
            }
        },
    }

    let gate_report = evaluate_objective_gates_with_excluded(
        sandbox_dir,
        &contract.objective_gates,
        base_manifest,
        &contract.forbidden_patterns,
        skipped_cachedir_targets,
    );
    results.extend(gate_report.results);

    let passed = results.iter().all(|r| r.ok);
    let has_shell_gate = contract
        .objective_gates
        .iter()
        .any(|g| matches!(g, ObjectiveGate::ShellCommand { .. }));
    let reusable_manifest = if passed && !has_shell_gate {
        captured_sandbox_manifest
    } else {
        None
    };
    (
        GateReport {
            passed,
            contract_version: contract.contract_version,
            epoch,
            results,
        },
        reusable_manifest,
    )
}

pub fn evaluate_objective_gates(
    work_dir: &Path,
    gates: &[ObjectiveGate],
    base_manifest: Option<&BTreeMap<PathBuf, FileSnapshotMeta>>,
    forbidden_patterns: &[String],
) -> GateReport {
    evaluate_objective_gates_with_excluded(work_dir, gates, base_manifest, forbidden_patterns, None)
}

pub fn evaluate_objective_gates_with_excluded(
    work_dir: &Path,
    gates: &[ObjectiveGate],
    base_manifest: Option<&BTreeMap<PathBuf, FileSnapshotMeta>>,
    forbidden_patterns: &[String],
    skipped_cachedir_targets: Option<&BTreeSet<PathBuf>>,
) -> GateReport {
    let mut results = Vec::new();
    for gate in gates {
        let res = match gate {
            ObjectiveGate::ShellCommand {
                id,
                cmd,
                args,
                expect_exit_code,
                timeout_ms,
            } => run_shell_gate(id, work_dir, cmd, args, *expect_exit_code, *timeout_ms),
            ObjectiveGate::FileExists {
                id,
                path,
                min_bytes,
            } => match resolve_safe_rel_path(work_dir, Path::new(path)) {
                Err(e) => GateCheckResult {
                    id: id.clone(),
                    ok: false,
                    detail: Some(e),
                },
                Ok(target) => match fs::symlink_metadata(&target) {
                    Ok(m) if m.is_file() && !m.file_type().is_symlink() && m.len() >= *min_bytes => {
                        GateCheckResult {
                            id: id.clone(),
                            ok: true,
                            detail: None,
                        }
                    }
                    Ok(m) => GateCheckResult {
                        id: id.clone(),
                        ok: false,
                        detail: Some(format!(
                            "`{path}` size {} < min_bytes {} (or non-regular file)",
                            m.len(),
                            min_bytes
                        )),
                    },
                    Err(e) => GateCheckResult {
                        id: id.clone(),
                        ok: false,
                        detail: Some(format!("`{path}` missing: {e}")),
                    },
                },
            },
            ObjectiveGate::FileContainsRegex { id, path, pattern } => {
                match resolve_safe_rel_path(work_dir, Path::new(path)) {
                    Err(e) => GateCheckResult {
                        id: id.clone(),
                        ok: false,
                        detail: Some(e),
                    },
                    Ok(target) => match (fs::read_to_string(&target), Regex::new(pattern)) {
                        (Ok(body), Ok(re)) => {
                            let matched = re.is_match(&body);
                            GateCheckResult {
                                id: id.clone(),
                                ok: matched,
                                detail: if matched {
                                    None
                                } else {
                                    Some(format!("`{path}` did not match /{pattern}/"))
                                },
                            }
                        }
                        (Err(e), _) => GateCheckResult {
                            id: id.clone(),
                            ok: false,
                            detail: Some(format!("read `{path}` failed: {e}")),
                        },
                        (_, Err(e)) => GateCheckResult {
                            id: id.clone(),
                            ok: false,
                            detail: Some(format!("invalid regex `{pattern}`: {e}")),
                        },
                    },
                }
            }
            ObjectiveGate::DiffNonEmpty { id, path_globs } => match base_manifest {
                None => GateCheckResult {
                    id: id.clone(),
                    ok: false,
                    detail: Some("diff_non_empty requires isolated sandbox base_manifest".into()),
                },
                Some(base_manifest) => match capture_authoritative_manifest(work_dir, skipped_cachedir_targets) {
                    Ok(cur) => {
                        let ws = compute_write_set(base_manifest, &cur);
                        let touched = ws.touched_paths();
                        let matched = if path_globs.is_empty() {
                            !touched.is_empty()
                        } else if let Ok(gs) = compile_globs(path_globs) {
                            touched.iter().any(|p| gs.is_match(p))
                        } else {
                            false
                        };
                        GateCheckResult {
                            id: id.clone(),
                            ok: matched,
                            detail: if matched {
                                None
                            } else {
                                Some("diff_non_empty found no matching mutations".into())
                            },
                        }
                    }
                    Err(e) => GateCheckResult {
                        id: id.clone(),
                        ok: false,
                        detail: Some(format!("manifest error: {e}")),
                    },
                },
            },
            ObjectiveGate::NoForbiddenChanges { id } => match base_manifest {
                None => GateCheckResult {
                    id: id.clone(),
                    ok: false,
                    detail: Some("no_forbidden_changes requires isolated sandbox base_manifest".into()),
                },
                Some(base_manifest) => match (
                    capture_authoritative_manifest(work_dir, skipped_cachedir_targets),
                    compile_globs(forbidden_patterns),
                ) {
                    (Ok(cur), Ok(fset)) => {
                        let ws = compute_write_set(base_manifest, &cur);
                        let bad = ws.touched_paths().into_iter().find(|p| fset.is_match(p));
                        GateCheckResult {
                            id: id.clone(),
                            ok: bad.is_none(),
                            detail: bad.map(|p| format!("forbidden path mutated: {}", p.display())),
                        }
                    }
                    (Err(e), _) => GateCheckResult {
                        id: id.clone(),
                        ok: false,
                        detail: Some(format!("manifest error: {e}")),
                    },
                    (_, Err(e)) => GateCheckResult {
                        id: id.clone(),
                        ok: false,
                        detail: Some(e),
                    },
                },
            },
        };
        results.push(res);
    }

    let passed = results.iter().all(|r| r.ok);
    GateReport {
        passed,
        contract_version: 1,
        epoch: 1,
        results,
    }
}

/// Runs an external gate or Saga command in its own process group with nullified stdio, clamped timeout,
/// and `PidTreeTracker` full-tree reaping on both timeout and normal exit (0 orphan survivors).
pub(crate) fn run_isolated_command_with_timeout(
    work_dir: &Path,
    cmd: &str,
    args: &[String],
    extra_env: Option<&BTreeMap<String, String>>,
    timeout_ms: u64,
) -> Result<i32, String> {
    let clamped_ms = timeout_ms.clamp(100, MAX_SUBPROCESS_TIMEOUT_MS);
    let mut command = Command::new(cmd);
    command
        .args(args)
        .current_dir(work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(envs) = extra_env {
        command.envs(envs);
    }
    unsafe {
        command.pre_exec(|| {
            libc::setpgid(0, 0);
            Ok(())
        });
    }

    let mut child = command
        .spawn()
        .map_err(|e| format!("failed to spawn `{cmd}`: {e}"))?;
    let tracker = PidTreeTracker::attach_pgid(child.id() as i32);
    let deadline = Instant::now() + Duration::from_millis(clamped_ms);

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                tracker.kill_process_tree(100);
                return Ok(status.code().unwrap_or(-1));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    tracker.kill_process_tree(150);
                    let _ = child.wait();
                    return Err(format!("`{cmd}` timed out after {clamped_ms}ms"));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => {
                tracker.kill_process_tree(100);
                let _ = child.wait();
                return Err(format!("wait error: {e}"));
            }
        }
    }
}

fn run_shell_gate(
    id: &str,
    work_dir: &Path,
    cmd: &str,
    args: &[String],
    expect_exit_code: i32,
    timeout_ms: u64,
) -> GateCheckResult {
    match run_isolated_command_with_timeout(work_dir, cmd, args, None, timeout_ms) {
        Ok(code) => {
            let ok = code == expect_exit_code;
            GateCheckResult {
                id: id.to_string(),
                ok,
                detail: if ok {
                    None
                } else {
                    Some(format!("exit code {code} != expected {expect_exit_code}"))
                },
            }
        }
        Err(detail) => GateCheckResult {
            id: id.to_string(),
            ok: false,
            detail: Some(detail),
        },
    }
}
