//! Copy-on-Write workspace sandbox manager (macOS APFS `clonefile(2)` + fallback) and base manifest snapshots.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{CString, OsStr};
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxBackend {
    ApfsClonefile,
    CopyFallback,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileSnapshotMeta {
    pub size: u64,
    pub mtime_ns: i128,
    pub blake3_hex: String,
    pub mode: u32,
    #[serde(default)]
    pub is_symlink: bool,
}

#[derive(Debug, Clone)]
pub struct SandboxHandle {
    pub run_id: String,
    pub real_cwd: PathBuf,
    pub cwd_identity: String,
    pub sandbox_dir: PathBuf,
    pub backend: SandboxBackend,
    pub base_manifest: BTreeMap<PathBuf, FileSnapshotMeta>,
    pub skipped_cachedir_targets: BTreeSet<PathBuf>,
}

/// Computes canonical path and `dev:ino` identity for per-directory merge serialization.
pub fn resolve_cwd_identity(cwd: &Path) -> std::io::Result<(PathBuf, String)> {
    let canonical = fs::canonicalize(cwd)?;
    let meta = fs::metadata(&canonical)?;
    Ok((canonical, format!("{}:{}", meta.dev(), meta.ino())))
}

/// Resolves a relative path strictly inside `work_dir`, rejecting absolute paths, `..`, and any symlink component.
pub fn resolve_safe_rel_path(work_dir: &Path, rel: &Path) -> Result<PathBuf, String> {
    let mut normalized = PathBuf::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => normalized.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "unsafe path `{}`: must be relative without `..` or root prefix",
                    rel.display()
                ));
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        return Err("empty relative path".into());
    }

    let mut cur = work_dir.to_path_buf();
    for comp in normalized.components() {
        cur.push(comp);
        if let Ok(meta) = fs::symlink_metadata(&cur) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "symlink component forbidden on `{}`",
                    rel.display()
                ));
            }
        }
    }
    Ok(cur)
}

/// Creates a CoW sandbox strictly OUTSIDE `real_cwd` (preventing recursive self-cloning).
pub fn create_cow_sandbox(
    real_cwd: &Path,
    sandbox_root: &Path,
    run_id: &str,
) -> std::io::Result<SandboxHandle> {
    create_cow_sandbox_with_dir_name(real_cwd, sandbox_root, run_id, run_id)
}

fn prepare_cow_sandbox_target(
    real_cwd: &Path,
    sandbox_root: &Path,
    dir_name: &str,
    preserve_if_same_as: Option<&Path>,
) -> std::io::Result<(PathBuf, String, PathBuf, bool)> {
    let (canonical_cwd, cwd_identity) = resolve_cwd_identity(real_cwd)?;
    fs::create_dir_all(sandbox_root)?;
    let canonical_root = fs::canonicalize(sandbox_root)?;
    if canonical_root.starts_with(&canonical_cwd) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "sandbox_root {} must never reside inside real_cwd {}",
                canonical_root.display(),
                canonical_cwd.display()
            ),
        ));
    }

    let mut comps = Path::new(dir_name).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => {}
        _ => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("unsafe sandbox dir_name `{dir_name}`: must be a single normal path segment"),
            ));
        }
    }

    let sandbox_dir = canonical_root.join(dir_name);
    if sandbox_dir.parent() != Some(canonical_root.as_path()) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("sandbox_dir escaped canonical_root: {}", sandbox_dir.display()),
        ));
    }
    if canonical_cwd.starts_with(&sandbox_dir) || sandbox_dir.starts_with(&canonical_cwd) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "real_cwd {} and sandbox_dir {} must be disjoint",
                canonical_cwd.display(),
                sandbox_dir.display()
            ),
        ));
    }
    let reuse_in_place = preserve_if_same_as
        .and_then(|seed| fs::canonicalize(seed).ok())
        .is_some_and(|canon_seed| canon_seed == sandbox_dir && sandbox_dir.exists());
    if !reuse_in_place && sandbox_dir.exists() {
        fs::remove_dir_all(&sandbox_dir)?;
    }

    Ok((canonical_cwd, cwd_identity, sandbox_dir, reuse_in_place))
}

/// Creates a CoW sandbox using `dir_name` (e.g. stable `slot_id` for Model B session-resume continuity).
pub fn create_cow_sandbox_with_dir_name(
    real_cwd: &Path,
    sandbox_root: &Path,
    run_id: &str,
    dir_name: &str,
) -> std::io::Result<SandboxHandle> {
    let (canonical_cwd, cwd_identity, sandbox_dir, _) =
        prepare_cow_sandbox_target(real_cwd, sandbox_root, dir_name, None)?;

    // Clone FIRST, strip lock files, then capture `base_manifest` directly from the isolated `sandbox_dir`
    // so concurrent merges on `real_cwd` never cause a T0->T1 baseline mismatch!
    let (backend, mut skipped_cachedir_targets) = clone_directory_collecting(&canonical_cwd, &sandbox_dir)?;
    strip_lock_artifacts(&sandbox_dir);
    let (base_manifest, manifest_skipped) = capture_manifest_t0(&sandbox_dir)?;
    skipped_cachedir_targets.extend(manifest_skipped);

    Ok(SandboxHandle {
        run_id: run_id.to_string(),
        real_cwd: canonical_cwd,
        cwd_identity,
        sandbox_dir,
        backend,
        base_manifest,
        skipped_cachedir_targets,
    })
}

/// Creates a CoW sandbox seeded from a prior failed epoch's preserved sandbox while retaining the original `R0` `base_manifest`
/// so 3-way merge writes both epoch 1 and epoch 2 deltas back to `real_cwd`.
pub fn create_cow_sandbox_from_seed(
    real_cwd: &Path,
    sandbox_root: &Path,
    run_id: &str,
    dir_name: &str,
    seed_sandbox_dir: &Path,
    base_manifest: BTreeMap<PathBuf, FileSnapshotMeta>,
    skipped_cachedir_targets: BTreeSet<PathBuf>,
) -> std::io::Result<SandboxHandle> {
    let (canonical_cwd, cwd_identity, sandbox_dir, reuse_in_place) =
        prepare_cow_sandbox_target(real_cwd, sandbox_root, dir_name, Some(seed_sandbox_dir))?;

    let backend = if reuse_in_place {
        #[cfg(target_os = "macos")]
        {
            SandboxBackend::ApfsClonefile
        }
        #[cfg(not(target_os = "macos"))]
        {
            SandboxBackend::CopyFallback
        }
    } else {
        clone_directory_with_excluded(seed_sandbox_dir, &sandbox_dir, &skipped_cachedir_targets)?
    };
    strip_lock_artifacts(&sandbox_dir);

    Ok(SandboxHandle {
        run_id: run_id.to_string(),
        real_cwd: canonical_cwd,
        cwd_identity,
        sandbox_dir,
        backend,
        base_manifest,
        skipped_cachedir_targets,
    })
}

/// Computes deterministic sorted relative path deltas (`+`, `~`, `-`) between two manifests.
pub fn diff_manifest_paths(
    base: &BTreeMap<PathBuf, FileSnapshotMeta>,
    current: &BTreeMap<PathBuf, FileSnapshotMeta>,
    max_entries: usize,
) -> Vec<String> {
    let mut out = Vec::new();
    for (rel, cur_meta) in current {
        if out.len() >= max_entries {
            return out;
        }
        match base.get(rel) {
            None => out.push(format!("+ {}", rel.display())),
            Some(base_meta) if base_meta.blake3_hex != cur_meta.blake3_hex || base_meta.is_symlink != cur_meta.is_symlink => {
                out.push(format!("~ {}", rel.display()));
            }
            Some(_) => {}
        }
    }
    for rel in base.keys() {
        if out.len() >= max_entries {
            return out;
        }
        if !current.contains_key(rel) {
            out.push(format!("- {}", rel.display()));
        }
    }
    out
}

pub fn cleanup_sandbox(sandbox_dir: &Path) {
    if sandbox_dir.exists() {
        let _ = fs::remove_dir_all(sandbox_dir);
    }
}

static TRASH_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn next_trash_entry_path(trash_root: &Path) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TRASH_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    trash_root.join(format!("rm-{}-{}-{}", std::process::id(), nanos, seq))
}

/// Atomically renames `sandbox_dir` into `trash_root` in O(1) and removes it on a background thread.
/// Falls back to synchronous removal if cross-device rename fails or thread spawning is unavailable.
pub fn cleanup_sandbox_async(sandbox_dir: &Path, trash_root: &Path) {
    if fs::symlink_metadata(sandbox_dir).is_err() {
        return;
    }
    if fs::create_dir_all(trash_root).is_ok() {
        let trashed = next_trash_entry_path(trash_root);
        if fs::rename(sandbox_dir, &trashed).is_ok() {
            let reap_path = trashed.clone();
            if std::thread::Builder::new()
                .name("zg-trash-reap".into())
                .spawn(move || {
                    let _ = fs::remove_dir_all(&reap_path);
                })
                .is_err()
            {
                let _ = fs::remove_dir_all(&trashed);
            }
            return;
        }
    }
    cleanup_sandbox(sandbox_dir);
}

fn remove_trash_entries(entries: &[PathBuf]) {
    for p in entries {
        if let Ok(meta) = fs::symlink_metadata(p) {
            if meta.is_dir() && !meta.file_type().is_symlink() {
                let _ = fs::remove_dir_all(p);
            } else {
                let _ = fs::remove_file(p);
            }
        }
    }
}

/// Asynchronously removes any leftover entries inside `trash_root` (e.g. from prior daemon crashes).
pub fn sweep_trash_dir_async(trash_root: &Path) {
    if fs::symlink_metadata(trash_root).is_err() {
        return;
    }
    let Ok(rd) = fs::read_dir(trash_root) else {
        return;
    };
    let entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    if entries.is_empty() {
        return;
    }
    let bg_entries = entries.clone();
    if std::thread::Builder::new()
        .name("zg-trash-sweep".into())
        .spawn(move || remove_trash_entries(&bg_entries))
        .is_err()
    {
        remove_trash_entries(&entries);
    }
}

pub fn clone_directory(src: &Path, dst: &Path) -> std::io::Result<SandboxBackend> {
    clone_directory_collecting(src, dst).map(|(backend, _)| backend)
}

pub fn clone_directory_with_excluded(
    src: &Path,
    dst: &Path,
    skipped_targets: &BTreeSet<PathBuf>,
) -> std::io::Result<SandboxBackend> {
    #[cfg(target_os = "macos")]
    {
        if try_apfs_clonefile(src, dst)? {
            return Ok(SandboxBackend::ApfsClonefile);
        }
    }
    let mut policy = CachedirTargetPolicy::Fixed(skipped_targets);
    copy_dir_recursive(src, dst, Path::new(""), &mut policy)?;
    Ok(SandboxBackend::CopyFallback)
}

pub(crate) fn copy_dir_fallback_collecting(
    src: &Path,
    dst: &Path,
) -> std::io::Result<BTreeSet<PathBuf>> {
    let mut skipped = BTreeSet::new();
    let mut policy = CachedirTargetPolicy::Discover(&mut skipped);
    copy_dir_recursive(src, dst, Path::new(""), &mut policy)?;
    Ok(skipped)
}

fn clone_directory_collecting(
    src: &Path,
    dst: &Path,
) -> std::io::Result<(SandboxBackend, BTreeSet<PathBuf>)> {
    #[cfg(target_os = "macos")]
    {
        if try_apfs_clonefile(src, dst)? {
            return Ok((SandboxBackend::ApfsClonefile, BTreeSet::new()));
        }
    }
    // Use copy_dir_recursive instead of `git worktree add HEAD` so uncommitted host changes are preserved!
    let skipped = copy_dir_fallback_collecting(src, dst)?;
    Ok((SandboxBackend::CopyFallback, skipped))
}

#[cfg(target_os = "macos")]
fn try_apfs_clonefile(src: &Path, dst: &Path) -> std::io::Result<bool> {
    let c_src = CString::new(src.as_os_str().as_bytes()).map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "interior NUL in src path")
    })?;
    let c_dst = CString::new(dst.as_os_str().as_bytes()).map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "interior NUL in dst path")
    })?;
    let rc = unsafe { libc::clonefile(c_src.as_ptr(), c_dst.as_ptr(), 0) };
    if rc == 0 {
        return Ok(true);
    }
    let err = std::io::Error::last_os_error();
    match err.raw_os_error() {
        Some(libc::EXDEV) | Some(libc::ENOTSUP) => Ok(false),
        _ => Err(err),
    }
}

fn copy_dir_recursive(
    src: &Path,
    dst: &Path,
    rel_parent: &Path,
    target_policy: &mut CachedirTargetPolicy<'_>,
) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        if should_skip_entry_at(rel_parent, &name) {
            continue;
        }
        let s_path = entry.path();
        let d_path = dst.join(&name);
        let child_rel = if rel_parent.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            rel_parent.join(&name)
        };
        let ft = entry.file_type()?;
        if ft.is_dir() {
            if name == "target" {
                let skip = match target_policy {
                    CachedirTargetPolicy::Discover(skipped) => {
                        if is_cachedir_tagged(&s_path) {
                            skipped.insert(child_rel.clone());
                            true
                        } else {
                            false
                        }
                    }
                    CachedirTargetPolicy::Fixed(skipped) => skipped.contains(&child_rel),
                };
                if skip {
                    continue;
                }
            }
            copy_dir_recursive(&s_path, &d_path, &child_rel, target_policy)?;
        } else if ft.is_symlink() {
            let target = fs::read_link(&s_path)?;
            std::os::unix::fs::symlink(target, &d_path)?;
        } else if ft.is_file() {
            fs::copy(&s_path, &d_path)?;
            if let Ok(m) = entry.metadata() {
                let _ = fs::set_permissions(&d_path, m.permissions());
            }
        }
    }
    Ok(())
}

pub(crate) fn strip_lock_artifacts(sandbox_dir: &Path) {
    let root_candidates = [
        sandbox_dir.join(".store.lock"),
        sandbox_dir.join(".zerogrok"),
        sandbox_dir.join(".zerogrok-handoff.json"),
    ];
    for p in root_candidates {
        if let Ok(meta) = fs::symlink_metadata(&p) {
            if meta.is_dir() && !meta.file_type().is_symlink() {
                let _ = fs::remove_dir_all(&p);
            } else {
                let _ = fs::remove_file(&p);
            }
        }
    }
    // Only strip nested lock files when `.git` / `.codegraph` is a real directory (never traverse a symlinked dir!).
    for (sub_dir, files) in [
        (".git", &["index.lock"][..]),
        (".codegraph", &["writer.pid", "daemon.sock"][..]),
    ] {
        let dir_path = sandbox_dir.join(sub_dir);
        if let Ok(dm) = fs::symlink_metadata(&dir_path) {
            if dm.is_dir() && !dm.file_type().is_symlink() {
                for f in files {
                    let fp = dir_path.join(f);
                    if fs::symlink_metadata(&fp).is_ok() {
                        let _ = fs::remove_file(&fp);
                    }
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir(sandbox_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with(".zerogrok-handoff") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

const CACHEDIR_TAG_SIGNATURE: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";

// Skip nested Cargo build `target/` directories carrying a standard CACHEDIR.TAG without touching real `src/target` trees.
fn is_cachedir_tagged(dir: &Path) -> bool {
    use std::io::Read;
    let tag_path = dir.join("CACHEDIR.TAG");
    let Ok(meta) = fs::symlink_metadata(&tag_path) else {
        return false;
    };
    if !meta.file_type().is_file() {
        return false;
    }
    let Ok(mut file) = fs::File::open(&tag_path) else {
        return false;
    };
    let mut buf = [0u8; 43];
    file.read_exact(&mut buf).is_ok() && buf == *CACHEDIR_TAG_SIGNATURE
}

pub(crate) fn should_skip_entry_at(rel_parent: &Path, name: &OsStr) -> bool {
    let s = name.to_string_lossy();
    // Always skip transient daemon/VCS/lock artifacts at any depth (preserving .codegraph exclusion invariant).
    if s == ".git"
        || s == "node_modules"
        || s == ".codegraph"
        || s == ".zerogrok"
        || s.starts_with(".zerogrok-handoff")
        || s == ".DS_Store"
        || s == ".store.lock"
        || s == "index.lock"
    {
        return true;
    }
    // Only skip build `target` and `.zerogrok-sandboxes` at workspace root so nested `src/target` is preserved!
    if rel_parent.as_os_str().is_empty() && (s == "target" || s == ".zerogrok-sandboxes") {
        return true;
    }
    // Skip transient `.closed-loop/gates` runtime state while keeping `.closed-loop/tasks` protected in manifest!
    if rel_parent == Path::new(".closed-loop") && s == "gates" {
        return true;
    }
    false
}

enum CachedirTargetPolicy<'a> {
    Discover(&'a mut BTreeSet<PathBuf>),
    Fixed(&'a BTreeSet<PathBuf>),
}

/// Captures T0 baseline manifest and records the fixed set of `*/target/` paths carrying a valid `CACHEDIR.TAG`.
pub fn capture_manifest_t0(
    root: &Path,
) -> std::io::Result<(BTreeMap<PathBuf, FileSnapshotMeta>, BTreeSet<PathBuf>)> {
    let mut out = BTreeMap::new();
    let mut skipped = BTreeSet::new();
    let mut policy = CachedirTargetPolicy::Discover(&mut skipped);
    walk_manifest(root, root, Path::new(""), None, false, &mut policy, &mut out)?;
    Ok((out, skipped))
}

/// Captures relative path -> `(size, mtime_ns, blake3_hex, mode, is_symlink)` excluding transient/vendor trees.
pub fn capture_manifest(root: &Path) -> std::io::Result<BTreeMap<PathBuf, FileSnapshotMeta>> {
    capture_manifest_t0(root).map(|(manifest, _)| manifest)
}

/// Captures an authoritative full-hash manifest skipping only the T0-fixed `CACHEDIR.TAG` target set.
pub fn capture_manifest_fixed(
    root: &Path,
    skipped_targets: &BTreeSet<PathBuf>,
) -> std::io::Result<BTreeMap<PathBuf, FileSnapshotMeta>> {
    capture_manifest_incremental_fixed(root, None, skipped_targets, false)
}

/// Captures manifest reusing unchanged `(size, mtime_ns, mode)` hashes from `prev`, skipping only T0-fixed targets.
pub fn capture_manifest_incremental_fixed(
    root: &Path,
    prev: Option<&BTreeMap<PathBuf, FileSnapshotMeta>>,
    skipped_targets: &BTreeSet<PathBuf>,
    tolerate_transient_missing: bool,
) -> std::io::Result<BTreeMap<PathBuf, FileSnapshotMeta>> {
    let mut out = BTreeMap::new();
    let mut policy = CachedirTargetPolicy::Fixed(skipped_targets);
    walk_manifest(
        root,
        root,
        Path::new(""),
        prev,
        tolerate_transient_missing,
        &mut policy,
        &mut out,
    )?;
    Ok(out)
}

/// Captures manifest reusing unchanged `(size, mtime_ns, mode)` hashes from `prev` and optionally tolerating
/// transient mid-flight `NotFound` entries when scanning live worker sandboxes.
pub fn capture_manifest_incremental(
    root: &Path,
    prev: Option<&BTreeMap<PathBuf, FileSnapshotMeta>>,
    tolerate_transient_missing: bool,
) -> std::io::Result<BTreeMap<PathBuf, FileSnapshotMeta>> {
    let mut out = BTreeMap::new();
    let mut skipped = BTreeSet::new();
    let mut policy = CachedirTargetPolicy::Discover(&mut skipped);
    walk_manifest(
        root,
        root,
        Path::new(""),
        prev,
        tolerate_transient_missing,
        &mut policy,
        &mut out,
    )?;
    Ok(out)
}

fn walk_manifest(
    root: &Path,
    dir: &Path,
    rel_parent: &Path,
    prev: Option<&BTreeMap<PathBuf, FileSnapshotMeta>>,
    tolerate_missing: bool,
    target_policy: &mut CachedirTargetPolicy<'_>,
    out: &mut BTreeMap<PathBuf, FileSnapshotMeta>,
) -> std::io::Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if tolerate_missing && e.kind() == std::io::ErrorKind::NotFound && dir != root => {
            return Ok(());
        }
        Err(e) => return Err(e),
    };

    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(e) if tolerate_missing && e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        let name = entry.file_name();
        if should_skip_entry_at(rel_parent, &name) {
            continue;
        }
        let path = entry.path();
        let rel = if rel_parent.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            rel_parent.join(&name)
        };
        let ft = match entry.file_type() {
            Ok(t) => t,
            Err(e) if tolerate_missing && e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        if ft.is_dir() {
            if name == "target" {
                let skip = match target_policy {
                    CachedirTargetPolicy::Discover(skipped) => {
                        if is_cachedir_tagged(&path) {
                            skipped.insert(rel.clone());
                            true
                        } else {
                            false
                        }
                    }
                    CachedirTargetPolicy::Fixed(skipped) => skipped.contains(&rel),
                };
                if skip {
                    continue;
                }
            }
            walk_manifest(root, &path, &rel, prev, tolerate_missing, target_policy, out)?;
        } else if ft.is_symlink() {
            let lmeta = match fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(e) if tolerate_missing && e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            let target = match fs::read_link(&path) {
                Ok(t) => t,
                Err(e) if tolerate_missing && e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            let hash = blake3::hash(target.as_os_str().as_bytes()).to_hex().to_string();
            let mtime_ns = (lmeta.mtime() as i128) * 1_000_000_000 + (lmeta.mtime_nsec() as i128);
            out.insert(
                rel,
                FileSnapshotMeta {
                    size: target.as_os_str().len() as u64,
                    mtime_ns,
                    blake3_hex: hash,
                    mode: lmeta.permissions().mode(),
                    is_symlink: true,
                },
            );
        } else if ft.is_file() {
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(e) if tolerate_missing && e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            let size = meta.len();
            let mtime_ns = (meta.mtime() as i128) * 1_000_000_000 + (meta.mtime_nsec() as i128);
            let mode = meta.permissions().mode();
            let hash = if let Some(p_meta) = prev.and_then(|m| m.get(&rel)) {
                if !p_meta.is_symlink
                    && p_meta.size == size
                    && p_meta.mtime_ns == mtime_ns
                    && p_meta.mode == mode
                {
                    p_meta.blake3_hex.clone()
                } else {
                    match fs::read(&path) {
                        Ok(bytes) => blake3::hash(&bytes).to_hex().to_string(),
                        Err(e) if tolerate_missing && e.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(e) => return Err(e),
                    }
                }
            } else {
                match fs::read(&path) {
                    Ok(bytes) => blake3::hash(&bytes).to_hex().to_string(),
                    Err(e) if tolerate_missing && e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e),
                }
            };
            out.insert(
                rel,
                FileSnapshotMeta {
                    size,
                    mtime_ns,
                    blake3_hex: hash,
                    mode,
                    is_symlink: false,
                },
            );
        }
    }
    Ok(())
}

pub fn seatbelt_available() -> bool {
    #[cfg(target_os = "macos")]
    {
        Path::new("/usr/bin/sandbox-exec").is_file()
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

fn escape_sbpl_str(raw: &str) -> String {
    raw.replace('\\', "\\\\").replace('"', "\\\"")
}

fn collect_tmp_subpaths() -> Vec<String> {
    let mut dirs: Vec<PathBuf> = vec![
        PathBuf::from("/private/tmp"),
        PathBuf::from("/tmp"),
        std::env::temp_dir(),
    ];
    if let Some(t) = std::env::var_os("TMPDIR") {
        if !t.is_empty() {
            dirs.push(PathBuf::from(t));
        }
    }
    let mut out = Vec::new();
    for d in dirs {
        let resolved = fs::canonicalize(&d).unwrap_or(d);
        let s = resolved.to_string_lossy().to_string();
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

/// Builds a macOS Seatbelt SBPL profile string restricting filesystem writes.
/// `ReadOnly` allows writes only to `/dev/null`, `/dev/tty`, and temporary FIFO/stream dirs.
/// `WorkspaceWrite` additionally allows writes inside canonicalized `exec_cwd` and `extra_writable_dirs`.
pub fn build_seatbelt_sbpl(
    profile: zerogrok_proto::SeatbeltProfile,
    exec_cwd: &Path,
    extra_writable_dirs: &[PathBuf],
) -> Option<String> {
    match profile {
        zerogrok_proto::SeatbeltProfile::Off => None,
        zerogrok_proto::SeatbeltProfile::ReadOnly
        | zerogrok_proto::SeatbeltProfile::WorkspaceWrite => {
            let mut allow_rules = vec![
                "(literal \"/dev/null\")".to_string(),
                "(literal \"/dev/tty\")".to_string(),
            ];
            for tmp in collect_tmp_subpaths() {
                allow_rules.push(format!("(subpath \"{}\")", escape_sbpl_str(&tmp)));
            }
            let cwd_real = fs::canonicalize(exec_cwd).unwrap_or_else(|_| exec_cwd.to_path_buf());
            let mut extra_deny = Vec::new();
            for dir in extra_writable_dirs {
                if profile == zerogrok_proto::SeatbeltProfile::WorkspaceWrite {
                    let real = fs::canonicalize(dir).unwrap_or_else(|_| dir.clone());
                    allow_rules.push(format!(
                        "(subpath \"{}\")",
                        escape_sbpl_str(&real.to_string_lossy())
                    ));
                }
            }
            if profile == zerogrok_proto::SeatbeltProfile::ReadOnly {
                // Allow explicitly passed tmp dirs (e.g., worker TMPDIR override) before denying exec_cwd.
                for dir in extra_writable_dirs {
                    let real = fs::canonicalize(dir).unwrap_or_else(|_| dir.clone());
                    allow_rules.push(format!(
                        "(subpath \"{}\")",
                        escape_sbpl_str(&real.to_string_lossy())
                    ));
                }
                extra_deny.push(format!(
                    " (deny file-write* (subpath \"{}\"))",
                    escape_sbpl_str(&cwd_real.to_string_lossy())
                ));
            } else {
                allow_rules.push(format!(
                    "(subpath \"{}\")",
                    escape_sbpl_str(&cwd_real.to_string_lossy())
                ));
            }
            Some(format!(
                "(version 1) (allow default) (deny file-write*) (allow file-write* {}){}",
                allow_rules.join(" "),
                extra_deny.join("")
            ))
        }
    }
}
