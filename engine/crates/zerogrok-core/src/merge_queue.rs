//! Per-`cwd_identity` serialized merge queue with staging `clonefile` integration,
//! 3-way `git merge-file`, post-merge `ObjectiveGate` validation, symlink-safe writes, and atomic rollback.

use crate::contract::evaluate_objective_gates_with_excluded;
use crate::sandbox::{
    capture_manifest_fixed, cleanup_sandbox_async, clone_directory_with_excluded,
    strip_lock_artifacts, FileSnapshotMeta, SandboxHandle,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot, Notify};
use uuid::Uuid;
use zerogrok_proto::{MergeStatus, ObjectiveGate};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteSet {
    pub added: Vec<PathBuf>,
    pub modified: Vec<PathBuf>,
    pub deleted: Vec<PathBuf>,
}

impl WriteSet {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.modified.is_empty() && self.deleted.is_empty()
    }

    pub fn touched_paths(&self) -> Vec<PathBuf> {
        self.added
            .iter()
            .chain(self.modified.iter())
            .chain(self.deleted.iter())
            .cloned()
            .collect()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeOutcome {
    pub status: MergeStatus,
    pub write_set: WriteSet,
    pub conflict_files: Vec<PathBuf>,
    pub conflict_patch_path: Option<PathBuf>,
    pub detail: String,
}

struct MergeJob {
    sandbox: SandboxHandle,
    base_snapshot_dir: PathBuf,
    post_merge_gates: Vec<ObjectiveGate>,
    forbidden_patterns: Vec<String>,
    precomputed_sandbox_manifest: Option<BTreeMap<PathBuf, FileSnapshotMeta>>,
    fencing_valid: Box<dyn Fn() -> bool + Send + Sync>,
    reply: oneshot::Sender<MergeOutcome>,
}

/// Serializes merges & shared writes per `cwd_identity` so parallel sandboxes integrate safely into `real_cwd`.
#[derive(Clone)]
pub struct SerialMergeQueue {
    queues: Arc<Mutex<HashMap<String, mpsc::Sender<MergeJob>>>>,
    cwd_locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    in_flight: Arc<AtomicUsize>,
    drain_notify: Arc<Notify>,
    conflict_dir: PathBuf,
    staging_root: PathBuf,
    trash_root: PathBuf,
}

struct InFlightGuard {
    in_flight: Arc<AtomicUsize>,
    drain_notify: Arc<Notify>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if self.in_flight.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.drain_notify.notify_waiters();
        }
    }
}

impl SerialMergeQueue {
    pub fn new(sandbox_root: &Path) -> Self {
        Self {
            queues: Arc::new(Mutex::new(HashMap::new())),
            cwd_locks: Arc::new(Mutex::new(HashMap::new())),
            in_flight: Arc::new(AtomicUsize::new(0)),
            drain_notify: Arc::new(Notify::new()),
            conflict_dir: sandbox_root.join("conflicts"),
            staging_root: sandbox_root.join("staging"),
            trash_root: sandbox_root.join(".trash"),
        }
    }

    /// Returns a per-`cwd_identity` async mutex shared across `SerialMergeQueue`, `IsolationMode::Shared` writes, and Saga hooks.
    pub fn cwd_lock(&self, cwd_identity: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self.cwd_locks.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(cwd_identity.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Waits until all currently queued/running merge jobs complete so daemon shutdown never truncates mid-write.
    pub async fn drain_all(&self) {
        loop {
            let notified = self.drain_notify.notified();
            if self.in_flight.load(Ordering::SeqCst) == 0 {
                return;
            }
            notified.await;
        }
    }

    /// Exports a unified patch of sandbox mutations without touching `real_cwd`, then cleans up the sandbox.
    pub async fn export_sandbox_diff_without_merge(
        &self,
        sandbox: SandboxHandle,
        base_snapshot_dir: PathBuf,
    ) -> MergeOutcome {
        self.export_sandbox_diff_without_merge_with_manifest(sandbox, base_snapshot_dir, None)
            .await
    }

    pub async fn export_sandbox_diff_without_merge_with_manifest(
        &self,
        sandbox: SandboxHandle,
        base_snapshot_dir: PathBuf,
        precomputed_sandbox_manifest: Option<BTreeMap<PathBuf, FileSnapshotMeta>>,
    ) -> MergeOutcome {
        let conflict_dir = self.conflict_dir.clone();
        let trash_root = self.trash_root.clone();
        self.in_flight.fetch_add(1, Ordering::SeqCst);
        let guard = InFlightGuard {
            in_flight: self.in_flight.clone(),
            drain_notify: self.drain_notify.clone(),
        };
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            let sandbox_manifest = match precomputed_sandbox_manifest {
                Some(manifest) => manifest,
                None => match capture_manifest_fixed(
                    &sandbox.sandbox_dir,
                    &sandbox.skipped_cachedir_targets,
                ) {
                    Ok(manifest) => manifest,
                    Err(err) => {
                        return MergeOutcome {
                            status: MergeStatus::GateFailed,
                            write_set: WriteSet {
                                added: vec![],
                                modified: vec![],
                                deleted: vec![],
                            },
                            conflict_files: vec![],
                            conflict_patch_path: None,
                            detail: format!(
                                "skip_merge export failed: capture_manifest error: {err} (sandbox preserved at {})",
                                sandbox.sandbox_dir.display()
                            ),
                        };
                    }
                },
            };
            let write_set = compute_write_set(&sandbox.base_manifest, &sandbox_manifest);
            let mut patch_sections = Vec::new();
            for rel in &write_set.added {
                patch_sections.push(build_unified_diff_section(
                    &base_snapshot_dir,
                    &sandbox.sandbox_dir,
                    rel,
                    "added",
                    None,
                    sandbox_manifest.get(rel),
                ));
            }
            for rel in &write_set.modified {
                patch_sections.push(build_unified_diff_section(
                    &base_snapshot_dir,
                    &sandbox.sandbox_dir,
                    rel,
                    "modified",
                    sandbox.base_manifest.get(rel),
                    sandbox_manifest.get(rel),
                ));
            }
            for rel in &write_set.deleted {
                patch_sections.push(build_unified_diff_section(
                    &base_snapshot_dir,
                    &sandbox.sandbox_dir,
                    rel,
                    "deleted",
                    sandbox.base_manifest.get(rel),
                    None,
                ));
            }
            let patch_path = if patch_sections.is_empty() {
                None
            } else {
                match write_conflict_patch(&conflict_dir, &sandbox.run_id, &patch_sections) {
                    Some(path) => Some(path),
                    None => {
                        return MergeOutcome {
                            status: MergeStatus::GateFailed,
                            write_set,
                            conflict_files: vec![],
                            conflict_patch_path: None,
                            detail: format!(
                                "skip_merge export failed: unable to write patch file (sandbox preserved at {})",
                                sandbox.sandbox_dir.display()
                            ),
                        };
                    }
                }
            };
            cleanup_sandbox_async(&sandbox.sandbox_dir, &trash_root);
            MergeOutcome {
                status: MergeStatus::Skipped,
                write_set,
                conflict_files: vec![],
                conflict_patch_path: patch_path,
                detail: "skip_merge enabled; real_cwd preserved untouched".to_string(),
            }
        })
        .await
        .unwrap_or_else(|e| MergeOutcome {
            status: MergeStatus::GateFailed,
            write_set: WriteSet {
                added: vec![],
                modified: vec![],
                deleted: vec![],
            },
            conflict_files: vec![],
            conflict_patch_path: None,
            detail: format!("skip_merge export worker panicked: {e}"),
        })
    }

    /// Removes idle per-`cwd` channels/locks and cleans up conflict `.patch` artifacts for evicted runs.
    pub fn prune_idle_queues_and_patches(&self, evicted_run_ids: &[String]) {
        for rid in evicted_run_ids {
            let p = self.conflict_dir.join(format!("{rid}.patch"));
            if p.exists() {
                let _ = fs::remove_file(p);
            }
        }
        if self.in_flight.load(Ordering::SeqCst) == 0 {
            let mut qmap = self.queues.lock().unwrap_or_else(|e| e.into_inner());
            qmap.retain(|_, tx| tx.strong_count() > 1 || tx.capacity() < 64);
            let mut lmap = self.cwd_locks.lock().unwrap_or_else(|e| e.into_inner());
            lmap.retain(|_, lk| Arc::strong_count(lk) > 1);
        }
    }

    pub async fn enqueue_merge<F>(
        &self,
        sandbox: SandboxHandle,
        base_snapshot_dir: PathBuf,
        post_merge_gates: Vec<ObjectiveGate>,
        fencing_valid: F,
    ) -> MergeOutcome
    where
        F: Fn() -> bool + Send + Sync + 'static,
    {
        self.enqueue_merge_with_forbidden(sandbox, base_snapshot_dir, post_merge_gates, Vec::new(), fencing_valid)
            .await
    }

    pub async fn enqueue_merge_with_forbidden<F>(
        &self,
        sandbox: SandboxHandle,
        base_snapshot_dir: PathBuf,
        post_merge_gates: Vec<ObjectiveGate>,
        forbidden_patterns: Vec<String>,
        fencing_valid: F,
    ) -> MergeOutcome
    where
        F: Fn() -> bool + Send + Sync + 'static,
    {
        self.enqueue_merge_with_manifest(
            sandbox,
            base_snapshot_dir,
            post_merge_gates,
            forbidden_patterns,
            None,
            fencing_valid,
        )
        .await
    }

    pub async fn enqueue_merge_with_manifest<F>(
        &self,
        sandbox: SandboxHandle,
        base_snapshot_dir: PathBuf,
        post_merge_gates: Vec<ObjectiveGate>,
        forbidden_patterns: Vec<String>,
        precomputed_sandbox_manifest: Option<BTreeMap<PathBuf, FileSnapshotMeta>>,
        fencing_valid: F,
    ) -> MergeOutcome
    where
        F: Fn() -> bool + Send + Sync + 'static,
    {
        self.in_flight.fetch_add(1, Ordering::SeqCst);
        let cwd_lk = self.cwd_lock(&sandbox.cwd_identity);
        let sender = {
            let mut map = self.queues.lock().unwrap_or_else(|e| e.into_inner());
            map.entry(sandbox.cwd_identity.clone())
                .or_insert_with(|| {
                    let (tx, mut rx) = mpsc::channel::<MergeJob>(64);
                    let conflict_dir = self.conflict_dir.clone();
                    let staging_root = self.staging_root.clone();
                    let trash_root = self.trash_root.clone();
                    let in_flight = self.in_flight.clone();
                    let drain_notify = self.drain_notify.clone();
                    let dir_lock = cwd_lk.clone();
                    tokio::spawn(async move {
                        while let Some(job) = rx.recv().await {
                            let _guard = dir_lock.lock().await;
                            let c_dir = conflict_dir.clone();
                            let s_root = staging_root.clone();
                            let t_root = trash_root.clone();
                            let outcome = tokio::task::spawn_blocking(move || {
                                execute_merge_job(
                                    &job.sandbox,
                                    &job.base_snapshot_dir,
                                    &job.post_merge_gates,
                                    &job.forbidden_patterns,
                                    job.precomputed_sandbox_manifest.as_ref(),
                                    &*job.fencing_valid,
                                    &c_dir,
                                    &s_root,
                                    &t_root,
                                )
                            })
                            .await
                            .unwrap_or_else(|e| MergeOutcome {
                                status: MergeStatus::Conflict,
                                write_set: WriteSet {
                                    added: vec![],
                                    modified: vec![],
                                    deleted: vec![],
                                },
                                conflict_files: vec![],
                                conflict_patch_path: None,
                                detail: format!("merge worker panicked: {e}"),
                            });
                            let _ = job.reply.send(outcome);
                            if in_flight.fetch_sub(1, Ordering::SeqCst) == 1 {
                                drain_notify.notify_waiters();
                            }
                        }
                    });
                    tx
                })
                .clone()
        };

        let (reply_tx, reply_rx) = oneshot::channel();
        if sender
            .send(MergeJob {
                sandbox,
                base_snapshot_dir,
                post_merge_gates,
                forbidden_patterns,
                precomputed_sandbox_manifest,
                fencing_valid: Box::new(fencing_valid),
                reply: reply_tx,
            })
            .await
            .is_err()
        {
            if self.in_flight.fetch_sub(1, Ordering::SeqCst) == 1 {
                self.drain_notify.notify_waiters();
            }
            return MergeOutcome {
                status: MergeStatus::Conflict,
                write_set: WriteSet {
                    added: vec![],
                    modified: vec![],
                    deleted: vec![],
                },
                conflict_files: vec![],
                conflict_patch_path: None,
                detail: "merge queue channel closed".to_string(),
            };
        }

        reply_rx.await.unwrap_or_else(|_| MergeOutcome {
            status: MergeStatus::Conflict,
            write_set: WriteSet {
                added: vec![],
                modified: vec![],
                deleted: vec![],
            },
            conflict_files: vec![],
            conflict_patch_path: None,
            detail: "merge reply dropped".to_string(),
        })
    }
}

pub fn compute_write_set(
    base: &BTreeMap<PathBuf, FileSnapshotMeta>,
    current: &BTreeMap<PathBuf, FileSnapshotMeta>,
) -> WriteSet {
    let mut added = Vec::new();
    let mut modified = Vec::new();
    let mut deleted = Vec::new();

    for (rel, cur_meta) in current {
        match base.get(rel) {
            None => added.push(rel.clone()),
            Some(base_meta)
                if base_meta.blake3_hex != cur_meta.blake3_hex
                    || base_meta.is_symlink != cur_meta.is_symlink =>
            {
                modified.push(rel.clone());
            }
            _ => {}
        }
    }
    for rel in base.keys() {
        if !current.contains_key(rel) {
            deleted.push(rel.clone());
        }
    }
    WriteSet {
        added,
        modified,
        deleted,
    }
}

fn ensure_safe_rel_and_no_symlink_ancestors(root: &Path, rel: &Path) -> Result<(), String> {
    let mut comps_vec = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(s) => comps_vec.push(s),
            Component::CurDir => {}
            _ => return Err(format!("unsafe relative merge path `{}`", rel.display())),
        }
    }
    if comps_vec.is_empty() {
        return Err("empty relative merge path".into());
    }
    let mut cur = root.to_path_buf();
    for seg in &comps_vec[..comps_vec.len() - 1] {
        cur.push(seg);
        if let Ok(m) = fs::symlink_metadata(&cur) {
            if m.file_type().is_symlink() {
                return Err(format!(
                    "refusing to traverse symlinked parent directory `{}`",
                    cur.display()
                ));
            }
        }
    }
    Ok(())
}

fn prune_empty_ancestors(stop_root: &Path, file_path: &Path) {
    let mut cur = file_path.parent();
    while let Some(dir) = cur {
        if dir == stop_root || !dir.starts_with(stop_root) {
            break;
        }
        let is_empty = fs::read_dir(dir)
            .map(|mut rd| rd.next().is_none())
            .unwrap_or(false);
        if is_empty {
            let _ = fs::remove_dir(dir);
            cur = dir.parent();
        } else {
            break;
        }
    }
}

/// Copies a regular file or recreates a symlink into `dst` WITHOUT ever following an existing symlink at `dst`.
fn write_entry_nofollow(src: &Path, dst: &Path) -> std::io::Result<()> {
    if let Some(p) = dst.parent() {
        fs::create_dir_all(p)?;
    }
    let src_meta = fs::symlink_metadata(src)?;
    if fs::symlink_metadata(dst).is_ok() {
        fs::remove_file(dst)?;
    }
    if src_meta.file_type().is_symlink() {
        let link_target = fs::read_link(src)?;
        std::os::unix::fs::symlink(link_target, dst)?;
    } else {
        fs::copy(src, dst)?;
        let _ = fs::set_permissions(dst, fs::Permissions::from_mode(src_meta.permissions().mode()));
    }
    Ok(())
}

/// Atomically installs `src` onto `target` via sibling temp entry + `rename(2)` (never follows `target` symlinks or fails on `0o444`).
fn atomic_install_entry(src: &Path, target: &Path, tag: &str) -> std::io::Result<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = target.with_file_name(format!(".zg-apply-{tag}-{}.tmp", Uuid::new_v4()));
    let src_meta = fs::symlink_metadata(src)?;
    if src_meta.file_type().is_symlink() {
        let link_target = fs::read_link(src)?;
        std::os::unix::fs::symlink(link_target, &tmp)?;
    } else {
        fs::copy(src, &tmp)?;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(src_meta.permissions().mode()));
    }
    if let Err(e) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

enum BackupEntry {
    Absent(PathBuf),
    Regular { rel: PathBuf, bak_path: PathBuf, mode: u32 },
    Symlink { rel: PathBuf, link_target: PathBuf },
}

fn capture_backup_entry(real_cwd: &Path, backup_dir: &Path, rel: &Path) -> std::io::Result<BackupEntry> {
    let target = real_cwd.join(rel);
    let Ok(lmeta) = fs::symlink_metadata(&target) else {
        return Ok(BackupEntry::Absent(rel.to_path_buf()));
    };
    if lmeta.file_type().is_symlink() {
        let link_target = fs::read_link(&target)?;
        Ok(BackupEntry::Symlink {
            rel: rel.to_path_buf(),
            link_target,
        })
    } else {
        let bak = backup_dir.join(rel);
        if let Some(bp) = bak.parent() {
            fs::create_dir_all(bp)?;
        }
        fs::copy(&target, &bak)?;
        Ok(BackupEntry::Regular {
            rel: rel.to_path_buf(),
            bak_path: bak,
            mode: lmeta.permissions().mode(),
        })
    }
}

fn rollback_entries(real_cwd: &Path, backed: &[BackupEntry]) {
    for item in backed.iter().rev() {
        match item {
            BackupEntry::Absent(rel) => {
                let target = real_cwd.join(rel);
                if fs::symlink_metadata(&target).is_ok() {
                    let _ = fs::remove_file(&target);
                }
                prune_empty_ancestors(real_cwd, &target);
            }
            BackupEntry::Regular { rel, bak_path, mode } => {
                let target = real_cwd.join(rel);
                if bak_path.exists() {
                    if let Some(p) = target.parent() {
                        let _ = fs::create_dir_all(p);
                    }
                    let tmp = target.with_file_name(format!(".zg-rb-{}.tmp", Uuid::new_v4()));
                    if fs::copy(bak_path, &tmp).is_ok() {
                        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(*mode));
                        let _ = fs::rename(&tmp, &target);
                    }
                }
            }
            BackupEntry::Symlink { rel, link_target } => {
                let target = real_cwd.join(rel);
                if let Some(p) = target.parent() {
                    let _ = fs::create_dir_all(p);
                }
                let tmp = target.with_file_name(format!(".zg-rbsym-{}.tmp", Uuid::new_v4()));
                if std::os::unix::fs::symlink(link_target, &tmp).is_ok() {
                    let _ = fs::rename(&tmp, &target);
                }
            }
        }
    }
}

fn execute_merge_job(
    sandbox: &SandboxHandle,
    base_snapshot_dir: &Path,
    post_merge_gates: &[ObjectiveGate],
    forbidden_patterns: &[String],
    precomputed_sandbox_manifest: Option<&BTreeMap<PathBuf, FileSnapshotMeta>>,
    fencing_valid: &(dyn Fn() -> bool + Send + Sync),
    conflict_dir: &Path,
    staging_root: &Path,
    trash_root: &Path,
) -> MergeOutcome {
    if !fencing_valid() {
        cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
        return MergeOutcome {
            status: MergeStatus::Skipped,
            write_set: WriteSet {
                added: vec![],
                modified: vec![],
                deleted: vec![],
            },
            conflict_files: vec![],
            conflict_patch_path: None,
            detail: "STALE_FENCING_TOKEN before merge".to_string(),
        };
    }

    let computed_manifest;
    let sandbox_manifest = match precomputed_sandbox_manifest {
        Some(manifest) => manifest,
        None => {
            let Ok(manifest) = capture_manifest_fixed(
                &sandbox.sandbox_dir,
                &sandbox.skipped_cachedir_targets,
            ) else {
                cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
                return MergeOutcome {
                    status: MergeStatus::Conflict,
                    write_set: WriteSet {
                        added: vec![],
                        modified: vec![],
                        deleted: vec![],
                    },
                    conflict_files: vec![],
                    conflict_patch_path: None,
                    detail: "failed to capture sandbox manifest".to_string(),
                };
            };
            computed_manifest = manifest;
            &computed_manifest
        }
    };

    let write_set = compute_write_set(&sandbox.base_manifest, sandbox_manifest);
    if write_set.is_empty() {
        cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
        return MergeOutcome {
            status: MergeStatus::Skipped,
            write_set,
            conflict_files: vec![],
            conflict_patch_path: None,
            detail: "no file mutations in sandbox".to_string(),
        };
    }

    let Ok(real_manifest) = capture_manifest_fixed(
        &sandbox.real_cwd,
        &sandbox.skipped_cachedir_targets,
    ) else {
        cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
        return MergeOutcome {
            status: MergeStatus::Conflict,
            write_set,
            conflict_files: vec![],
            conflict_patch_path: None,
            detail: "failed to capture real_cwd manifest".to_string(),
        };
    };

    if let Err(e) = fs::create_dir_all(staging_root) {
        cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
        return MergeOutcome {
            status: MergeStatus::Conflict,
            write_set,
            conflict_files: vec![],
            conflict_patch_path: None,
            detail: format!("failed to prepare staging root: {e}"),
        };
    }

    let integration_dir = staging_root.join(format!("int-{}", sandbox.run_id));
    if integration_dir.exists() {
        cleanup_sandbox_async(&integration_dir, trash_root);
    }
    if let Err(e) = clone_directory_with_excluded(&sandbox.real_cwd, &integration_dir, &sandbox.skipped_cachedir_targets) {
        cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
        return MergeOutcome {
            status: MergeStatus::Conflict,
            write_set,
            conflict_files: vec![],
            conflict_patch_path: None,
            detail: format!("failed to clone integration dir: {e}"),
        };
    }
    strip_lock_artifacts(&integration_dir);

    let mut conflict_files = Vec::new();
    let mut patch_sections = Vec::new();

    // 1. Apply deletions FIRST in `integration_dir` (and prune emptied parent directories) so file->dir refactors succeed!
    let deleted_paths = write_set.deleted.clone();
    for rel in &deleted_paths {
        if let Err(e) = ensure_safe_rel_and_no_symlink_ancestors(&integration_dir, rel) {
            conflict_files.push(rel.clone());
            patch_sections.push(e);
            continue;
        }
        let base_meta = sandbox.base_manifest.get(rel);
        let real_meta = real_manifest.get(rel);
        let real_changed = match (base_meta, real_meta) {
            (Some(b), Some(r)) => b.blake3_hex != r.blake3_hex || b.is_symlink != r.is_symlink,
            (Some(_), None) => false,
            _ => true,
        };
        if real_changed {
            conflict_files.push(rel.clone());
            patch_sections.push(format!("delete-vs-modify conflict on {}", rel.display()));
        } else {
            let target = integration_dir.join(rel);
            if fs::symlink_metadata(&target).is_ok() {
                if let Err(e) = fs::remove_file(&target) {
                    conflict_files.push(rel.clone());
                    patch_sections.push(format!("staging remove error {}: {e}", rel.display()));
                    continue;
                }
                prune_empty_ancestors(&integration_dir, &target);
            }
        }
    }

    // 2. Apply additions & modifications (unlinking any existing symlink before writing; 3-way merge only on regular files).
    let apply_paths: Vec<PathBuf> = write_set
        .added
        .iter()
        .chain(write_set.modified.iter())
        .cloned()
        .collect();
    for rel in &apply_paths {
        if let Err(e) = ensure_safe_rel_and_no_symlink_ancestors(&integration_dir, rel) {
            conflict_files.push(rel.clone());
            patch_sections.push(e);
            continue;
        }
        let src_file = sandbox.sandbox_dir.join(rel);
        let dst_file = integration_dir.join(rel);
        let base_meta = sandbox.base_manifest.get(rel);
        let real_meta = real_manifest.get(rel);
        let cur_meta = sandbox_manifest.get(rel);

        let real_changed = match (base_meta, real_meta) {
            (None, None) => false,
            (Some(b), Some(r)) => b.blake3_hex != r.blake3_hex || b.is_symlink != r.is_symlink,
            _ => true,
        };

        if !real_changed {
            if let Err(e) = write_entry_nofollow(&src_file, &dst_file) {
                conflict_files.push(rel.clone());
                patch_sections.push(format!("staging write error {}: {e}", rel.display()));
            }
            continue;
        }

        let any_symlink = base_meta.map(|m| m.is_symlink).unwrap_or(false)
            || real_meta.map(|m| m.is_symlink).unwrap_or(false)
            || cur_meta.map(|m| m.is_symlink).unwrap_or(false);
        if any_symlink {
            conflict_files.push(rel.clone());
            patch_sections.push(format!("concurrent symlink conflict on {}", rel.display()));
            continue;
        }

        // Overlapping regular-file change -> attempt 3-way merge using git merge-file.
        let base_file = base_snapshot_dir.join(rel);
        let current_real_file = sandbox.real_cwd.join(rel);
        if !base_file.exists() || !current_real_file.exists() {
            conflict_files.push(rel.clone());
            patch_sections.push(format!("concurrent add/delete conflict on {}", rel.display()));
            continue;
        }
        match run_git_merge_file(&current_real_file, &base_file, &src_file) {
            Ok(merged_bytes) => {
                if let Some(p) = dst_file.parent() {
                    let _ = fs::create_dir_all(p);
                }
                if fs::symlink_metadata(&dst_file).is_ok() {
                    let _ = fs::remove_file(&dst_file);
                }
                if let Err(e) = fs::write(&dst_file, merged_bytes) {
                    conflict_files.push(rel.clone());
                    patch_sections.push(format!("write merged {}: {e}", rel.display()));
                } else {
                    let merged_mode = cur_meta
                        .filter(|cm| Some(cm.mode) != base_meta.map(|bm| bm.mode))
                        .map(|cm| cm.mode)
                        .or_else(|| real_meta.map(|rm| rm.mode))
                        .or_else(|| cur_meta.map(|cm| cm.mode));
                    if let Some(mode) = merged_mode {
                        let _ = fs::set_permissions(&dst_file, fs::Permissions::from_mode(mode));
                    }
                }
            }
            Err(diff_note) => {
                conflict_files.push(rel.clone());
                patch_sections.push(format!("=== CONFLICT {} ===\n{}", rel.display(), diff_note));
            }
        }
    }

    if !conflict_files.is_empty() {
        let patch_path = write_conflict_patch(conflict_dir, &sandbox.run_id, &patch_sections);
        cleanup_sandbox_async(&integration_dir, trash_root);
        cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
        return MergeOutcome {
            status: MergeStatus::Conflict,
            write_set,
            conflict_files,
            conflict_patch_path: patch_path,
            detail: "3-way merge conflict detected; real_cwd preserved untouched".to_string(),
        };
    }

    // 3. Run post-merge objective gates inside `integration_dir` against `real_manifest` & `forbidden_patterns`.
    if !post_merge_gates.is_empty() {
        let report = evaluate_objective_gates_with_excluded(
            &integration_dir,
            post_merge_gates,
            Some(&real_manifest),
            forbidden_patterns,
            Some(&sandbox.skipped_cachedir_targets),
        );
        if !report.passed {
            cleanup_sandbox_async(&integration_dir, trash_root);
            cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
            return MergeOutcome {
                status: MergeStatus::GateFailed,
                write_set,
                conflict_files: vec![],
                conflict_patch_path: None,
                detail: format!(
                    "post-merge objective gate failed: {:?}",
                    report
                        .results
                        .into_iter()
                        .filter(|r| !r.ok)
                        .collect::<Vec<_>>()
                ),
            };
        }
    }

    // Re-check FencingToken right before touching `real_cwd` so superseded/cancelled runs never mutate host workspace!
    if !fencing_valid() {
        cleanup_sandbox_async(&integration_dir, trash_root);
        cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
        return MergeOutcome {
            status: MergeStatus::Skipped,
            write_set,
            conflict_files: vec![],
            conflict_patch_path: None,
            detail: "STALE_FENCING_TOKEN before atomic apply".to_string(),
        };
    }

    // 4. Atomic write-back on `real_cwd`: back up & delete `deleted` FIRST, then back up & rename `added`/`modified`.
    let backup_dir = staging_root.join(format!("bak-{}", sandbox.run_id));
    let _ = fs::create_dir_all(&backup_dir);
    let mut backed_up: Vec<BackupEntry> = Vec::new();

    let deleted_paths = write_set.deleted.clone();
    for rel in &deleted_paths {
        if let Err(e) = ensure_safe_rel_and_no_symlink_ancestors(&sandbox.real_cwd, rel) {
            rollback_entries(&sandbox.real_cwd, &backed_up);
            cleanup_sandbox_async(&backup_dir, trash_root);
            cleanup_sandbox_async(&integration_dir, trash_root);
            cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
            return MergeOutcome {
                status: MergeStatus::Conflict,
                write_set,
                conflict_files: vec![rel.clone()],
                conflict_patch_path: None,
                detail: e,
            };
        }
        match capture_backup_entry(&sandbox.real_cwd, &backup_dir, rel) {
            Ok(bak_entry) => backed_up.push(bak_entry),
            Err(e) => {
                rollback_entries(&sandbox.real_cwd, &backed_up);
                cleanup_sandbox_async(&backup_dir, trash_root);
                cleanup_sandbox_async(&integration_dir, trash_root);
                cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
                return MergeOutcome {
                    status: MergeStatus::Conflict,
                    write_set,
                    conflict_files: vec![rel.clone()],
                    conflict_patch_path: None,
                    detail: format!("delete backup failed {}: {e}", rel.display()),
                };
            }
        }
        let target = sandbox.real_cwd.join(rel);
        if fs::symlink_metadata(&target).is_ok() {
            if let Err(e) = fs::remove_file(&target) {
                rollback_entries(&sandbox.real_cwd, &backed_up);
                cleanup_sandbox_async(&backup_dir, trash_root);
                cleanup_sandbox_async(&integration_dir, trash_root);
                cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
                return MergeOutcome {
                    status: MergeStatus::Conflict,
                    write_set,
                    conflict_files: vec![rel.clone()],
                    conflict_patch_path: None,
                    detail: format!("delete apply failed {}: {e}", rel.display()),
                };
            }
            prune_empty_ancestors(&sandbox.real_cwd, &target);
        }
    }

    let apply_paths: Vec<PathBuf> = write_set
        .added
        .iter()
        .chain(write_set.modified.iter())
        .cloned()
        .collect();
    for rel in &apply_paths {
        if let Err(e) = ensure_safe_rel_and_no_symlink_ancestors(&sandbox.real_cwd, rel) {
            rollback_entries(&sandbox.real_cwd, &backed_up);
            cleanup_sandbox_async(&backup_dir, trash_root);
            cleanup_sandbox_async(&integration_dir, trash_root);
            cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
            return MergeOutcome {
                status: MergeStatus::Conflict,
                write_set,
                conflict_files: vec![rel.clone()],
                conflict_patch_path: None,
                detail: e,
            };
        }
        match capture_backup_entry(&sandbox.real_cwd, &backup_dir, rel) {
            Ok(bak_entry) => backed_up.push(bak_entry),
            Err(e) => {
                rollback_entries(&sandbox.real_cwd, &backed_up);
                cleanup_sandbox_async(&backup_dir, trash_root);
                cleanup_sandbox_async(&integration_dir, trash_root);
                cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
                return MergeOutcome {
                    status: MergeStatus::Conflict,
                    write_set,
                    conflict_files: vec![rel.clone()],
                    conflict_patch_path: None,
                    detail: format!("backup failed {}: {e}", rel.display()),
                };
            }
        }
        let staged = integration_dir.join(rel);
        let target = sandbox.real_cwd.join(rel);
        if let Err(e) = atomic_install_entry(&staged, &target, &sandbox.run_id) {
            rollback_entries(&sandbox.real_cwd, &backed_up);
            cleanup_sandbox_async(&backup_dir, trash_root);
            cleanup_sandbox_async(&integration_dir, trash_root);
            cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);
            return MergeOutcome {
                status: MergeStatus::Conflict,
                write_set,
                conflict_files: vec![rel.clone()],
                conflict_patch_path: None,
                detail: format!("atomic apply failed {}: {e}", rel.display()),
            };
        }
    }

    cleanup_sandbox_async(&backup_dir, trash_root);
    cleanup_sandbox_async(&integration_dir, trash_root);
    cleanup_sandbox_async(&sandbox.sandbox_dir, trash_root);

    MergeOutcome {
        status: MergeStatus::Merged,
        write_set,
        conflict_files: vec![],
        conflict_patch_path: None,
        detail: "cleanly merged after staging integration gates".to_string(),
    }
}

fn run_git_merge_file(current: &Path, base: &Path, other: &Path) -> Result<Vec<u8>, String> {
    let out = Command::new("git")
        .arg("merge-file")
        .arg("-p")
        .arg(current)
        .arg(base)
        .arg(other)
        .output()
        .map_err(|e| format!("failed to spawn git merge-file: {e}"))?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        let mut note = String::from_utf8_lossy(&out.stdout).to_string();
        let err_s = String::from_utf8_lossy(&out.stderr);
        if !err_s.trim().is_empty() {
            if !note.is_empty() {
                note.push('\n');
            }
            note.push_str(err_s.trim());
        }
        Err(note)
    }
}

fn build_unified_diff_section(
    base_dir: &Path,
    sandbox_dir: &Path,
    rel: &Path,
    kind: &str,
    base_meta: Option<&FileSnapshotMeta>,
    cur_meta: Option<&FileSnapshotMeta>,
) -> String {
    let rel_str = rel.display().to_string();
    let base_symlink = base_meta.map(|m| m.is_symlink).unwrap_or(false);
    let cur_symlink = cur_meta.map(|m| m.is_symlink).unwrap_or(false);
    if base_symlink || cur_symlink {
        let old_target = if base_symlink {
            fs::read_link(base_dir.join(rel))
                .map(|p| p.display().to_string())
                .unwrap_or_else(|_| "<unreadable>".to_string())
        } else {
            "<none>".to_string()
        };
        let new_target = if cur_symlink {
            fs::read_link(sandbox_dir.join(rel))
                .map(|p| p.display().to_string())
                .unwrap_or_else(|_| "<unreadable>".to_string())
        } else {
            "<none>".to_string()
        };
        return format!("--- a/{rel_str}\n+++ b/{rel_str}\n@@ symlink ({kind}) @@\n- {old_target}\n+ {new_target}");
    }

    let null_path = Path::new("/dev/null");
    let old_path_buf = base_dir.join(rel);
    let new_path_buf = sandbox_dir.join(rel);
    let (old_arg, old_label) = match kind {
        "added" => (null_path, "/dev/null".to_string()),
        _ => (old_path_buf.as_path(), format!("a/{rel_str}")),
    };
    let (new_arg, new_label) = match kind {
        "deleted" => (null_path, "/dev/null".to_string()),
        _ => (new_path_buf.as_path(), format!("b/{rel_str}")),
    };
    let out = Command::new("diff")
        .arg("-u")
        .arg("-L")
        .arg(&old_label)
        .arg("-L")
        .arg(&new_label)
        .arg("--")
        .arg(old_arg)
        .arg(new_arg)
        .output();
    match out {
        Ok(res) if res.status.code() == Some(0) || res.status.code() == Some(1) => {
            let mut text = String::from_utf8_lossy(&res.stdout).into_owned();
            if text.trim().is_empty() {
                format!("diff -- {kind} {rel_str} (no textual delta)\n")
            } else {
                if !text.ends_with('\n') {
                    text.push('\n');
                }
                text
            }
        }
        Ok(res) => format!(
            "--- a/{rel_str}\n+++ b/{rel_str}\n# diff ({kind}) exited {:?}: {}\n",
            res.status.code(),
            String::from_utf8_lossy(&res.stderr).trim()
        ),
        Err(e) => format!("--- a/{rel_str}\n+++ b/{rel_str}\n# failed to run diff ({kind}): {e}\n"),
    }
}

fn write_conflict_patch(conflict_dir: &Path, run_id: &str, sections: &[String]) -> Option<PathBuf> {
    if fs::create_dir_all(conflict_dir).is_err() {
        return None;
    }
    let path = conflict_dir.join(format!("{run_id}.patch"));
    let mut content = String::new();
    for (idx, sec) in sections.iter().enumerate() {
        if idx > 0 {
            content.push('\n');
        }
        content.push_str(sec);
        if !sec.ends_with('\n') {
            content.push('\n');
        }
    }
    if fs::write(&path, content).is_ok() {
        Some(path)
    } else {
        None
    }
}
