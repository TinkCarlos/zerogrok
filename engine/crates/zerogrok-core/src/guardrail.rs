//! 0-Token GuardrailEngine: macOS `kqueue` + `proc_listchildpids` descendant PID tree reaper,
//! fast workspace write-scope sentinel, `blake3` tool-thrash detector, and dual-clock watchdog.

use crate::contract::compile_globs;
use crate::line_scanner::ParsedToolEvent;
use crate::sandbox::{
    capture_manifest_incremental, capture_manifest_incremental_fixed, FileSnapshotMeta,
};
use globset::GlobSet;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::sync::watch;
use zerogrok_proto::{fnv1a_64, GuardrailTrip, SideEffectClass, TaskContract};

type PidStartStamp = (u64, u64);

#[cfg(target_os = "macos")]
struct OwnedKq(libc::c_int);

#[cfg(target_os = "macos")]
impl Drop for OwnedKq {
    fn drop(&mut self) {
        if self.0 >= 0 {
            unsafe {
                libc::close(self.0);
            }
        }
    }
}

/// Tracks root PID and all forked descendants via macOS `kqueue` (`EVFILT_PROC` + `NOTE_TRACK`)
/// supplemented by `proc_listchildpids` snapshots, binding `(tv_sec, tv_usec)` start timestamps
/// to prevent PID-wraparound collateral kills and ensuring 0 orphan survivors on termination.
#[derive(Clone)]
pub struct PidTreeTracker {
    pids: Arc<Mutex<HashMap<i32, Option<PidStartStamp>>>>,
    #[cfg(target_os = "macos")]
    kq: Option<Arc<OwnedKq>>,
    stop_flag: Arc<AtomicBool>,
    root_pid: i32,
    owns_pgid: bool,
}

impl Drop for PidTreeTracker {
    fn drop(&mut self) {
        // When the last clone drops, signal background kqueue watcher thread to exit cleanly.
        if Arc::strong_count(&self.stop_flag) <= 2 {
            self.stop_flag.store(true, Ordering::Relaxed);
        }
    }
}

impl PidTreeTracker {
    pub fn attach(root_pid: i32) -> Self {
        let is_group_leader = root_pid > 1 && unsafe { libc::getpgid(root_pid) } == root_pid;
        Self::attach_internal(root_pid, is_group_leader)
    }

    /// Attaches to a child spawned with `pre_exec(|| libc::setpgid(0, 0))`, guaranteeing group-wide
    /// reaping (`kill(-root_pid, ...)`) even if `root_pid` double-forked and exited in sub-millisecond time
    /// before `attach` ran (XNU forbids reusing `root_pid` while `pgfind(root_pid)` is non-empty).
    pub fn attach_pgid(root_pid: i32) -> Self {
        Self::attach_internal(root_pid, root_pid > 1)
    }

    fn attach_internal(root_pid: i32, owns_pgid: bool) -> Self {
        let root_start = pid_start_stamp(root_pid);
        let mut initial = HashMap::new();
        if root_pid > 1 {
            #[cfg(target_os = "macos")]
            if let Some(st) = root_start {
                initial.insert(root_pid, Some(st));
            }
            #[cfg(not(target_os = "macos"))]
            initial.insert(root_pid, root_start);
        }

        // Register kqueue SYNCHRONOUSLY before initial descendant scan so double-forks cannot slip through!
        #[cfg(target_os = "macos")]
        let kq_arc = register_kqueue_proc_watch(root_pid).map(|fd| Arc::new(OwnedKq(fd)));

        let stop_flag = Arc::new(AtomicBool::new(false));
        let tracker = Self {
            pids: Arc::new(Mutex::new(initial)),
            #[cfg(target_os = "macos")]
            kq: kq_arc.clone(),
            stop_flag: stop_flag.clone(),
            root_pid,
            owns_pgid,
        };
        tracker.refresh_descendants();

        #[cfg(target_os = "macos")]
        if let Some(kq_ref) = kq_arc {
            let pids_ref = tracker.pids.clone();
            std::thread::spawn(move || {
                run_kqueue_proc_watcher(kq_ref, root_pid, root_start, pids_ref, stop_flag);
            });
        }
        tracker
    }

    /// Synchronously drains queued `NOTE_CHILD` kqueue events and BFS-scans all live tracked PIDs
    /// (continuing to track surviving children even after `root_pid` itself has exited!).
    pub fn refresh_descendants(&self) {
        #[cfg(target_os = "macos")]
        {
            if let Some(ref kq_ref) = self.kq {
                drain_kqueue_events_nonblocking(kq_ref.0, &self.pids);
            }
            let seeds: Vec<i32> = {
                let mut guard = self.pids.lock().unwrap_or_else(|e| e.into_inner());
                guard.retain(|&pid, &mut st| is_matching_pid_alive(pid, st));
                guard.keys().copied().collect()
            };
            let mut visited = HashSet::new();
            let mut queue = VecDeque::new();
            for s in seeds {
                queue.push_back(s);
            }
            while let Some(ppid) = queue.pop_front() {
                if !visited.insert(ppid) {
                    continue;
                }
                for child in list_child_pids_macos(ppid) {
                    if !visited.contains(&child) {
                        queue.push_back(child);
                    }
                }
            }
            let mut guard = self.pids.lock().unwrap_or_else(|e| e.into_inner());
            for pid in visited {
                if !guard.contains_key(&pid) {
                    // Never insert `(pid, None)` on macOS so dead short-lived PIDs cannot wildcard-match on reuse!
                    if let Some(st) = pid_start_stamp(pid) {
                        guard.insert(pid, Some(st));
                    }
                }
            }
        }
    }

    pub fn tracked_pids(&self) -> Vec<i32> {
        self.refresh_descendants();
        let mut guard = self.pids.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|&pid, &mut expected_start| is_matching_pid_alive(pid, expected_start));
        guard.keys().copied().collect()
    }

    /// Sends `SIGTERM` to verified live descendants (leaves first) & verified process group, waits `grace_ms`, then `SIGKILL`s survivors.
    pub fn kill_process_tree(&self, grace_ms: u64) -> Vec<i32> {
        self.refresh_descendants();
        let snapshot: Vec<(i32, Option<PidStartStamp>)> = {
            let mut guard = self.pids.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|&pid, &mut st| is_matching_pid_alive(pid, st));
            let mut v: Vec<_> = guard.iter().map(|(&p, &st)| (p, st)).collect();
            v.sort_by_key(|&(p, _)| if p == self.root_pid { 1 } else { 0 });
            v
        };

        let pgrp_alive = || -> bool {
            self.owns_pgid
                && self.root_pid > 1
                && unsafe { libc::kill(-self.root_pid, 0) == 0 }
        };

        if snapshot.is_empty() && !pgrp_alive() {
            self.stop_flag.store(true, Ordering::Relaxed);
            return Vec::new();
        }

        for &(pid, st) in &snapshot {
            if pid > 1 && is_matching_pid_alive(pid, st) {
                unsafe {
                    libc::kill(pid, libc::SIGTERM);
                }
            }
        }
        if pgrp_alive() {
            unsafe {
                libc::kill(-self.root_pid, libc::SIGTERM);
            }
        }

        let deadline = Instant::now() + Duration::from_millis(grace_ms.clamp(20, 10_000));
        while Instant::now() < deadline {
            if !pgrp_alive() && !snapshot.iter().any(|&(p, st)| is_matching_pid_alive(p, st)) {
                self.stop_flag.store(true, Ordering::Relaxed);
                return snapshot.into_iter().map(|(p, _)| p).collect();
            }
            std::thread::sleep(Duration::from_millis(15));
        }

        self.refresh_descendants();
        let final_snapshot: Vec<(i32, Option<PidStartStamp>)> = {
            let mut guard = self.pids.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|&pid, &mut st| is_matching_pid_alive(pid, st));
            let mut v: Vec<_> = guard.iter().map(|(&p, &st)| (p, st)).collect();
            v.sort_by_key(|&(p, _)| if p == self.root_pid { 1 } else { 0 });
            v
        };
        for &(pid, st) in &final_snapshot {
            if pid > 1 && is_matching_pid_alive(pid, st) {
                unsafe {
                    libc::kill(pid, libc::SIGKILL);
                }
            }
        }
        if pgrp_alive() {
            unsafe {
                libc::kill(-self.root_pid, libc::SIGKILL);
            }
        }
        self.stop_flag.store(true, Ordering::Relaxed);
        snapshot.into_iter().map(|(p, _)| p).collect()
    }
}

pub fn is_pid_alive(pid: i32) -> bool {
    if pid <= 1 {
        return false;
    }
    let rc = unsafe { libc::kill(pid, 0) };
    if rc != 0 {
        return std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
    }
    #[cfg(target_os = "macos")]
    {
        if let Some((status, _)) = query_macos_bsdinfo(pid) {
            const SZOMB: u32 = 5;
            return status != SZOMB;
        }
        return false;
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

fn pid_start_stamp(pid: i32) -> Option<PidStartStamp> {
    #[cfg(target_os = "macos")]
    {
        query_macos_bsdinfo(pid).map(|(_, st)| st)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pid;
        None
    }
}

fn is_matching_pid_alive(pid: i32, expected_start: Option<PidStartStamp>) -> bool {
    if !is_pid_alive(pid) {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        let Some(exp) = expected_start else {
            return false;
        };
        return match query_macos_bsdinfo(pid) {
            Some((status, actual)) => status != 5 && actual == exp,
            None => false,
        };
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = expected_start;
        true
    }
}

#[cfg(target_os = "macos")]
#[repr(C)]
struct ProcBsdInfo {
    pbi_flags: u32,
    pbi_status: u32,
    pbi_xstatus: u32,
    pbi_pid: u32,
    pbi_ppid: u32,
    pbi_uid: u32,
    pbi_gid: u32,
    pbi_ruid: u32,
    pbi_rgid: u32,
    pbi_svuid: u32,
    pbi_svgid: u32,
    rfu_1: u32,
    pbi_comm: [u8; 16],
    pbi_name: [u8; 32],
    pbi_nfiles: u32,
    pbi_pgid: u32,
    pbi_pjobc: u32,
    e_tdev: u32,
    e_tpgid: u32,
    pbi_nice: i32,
    pbi_start_tvsec: u64,
    pbi_start_tvusec: u64,
}

#[cfg(target_os = "macos")]
const _: () = assert!(std::mem::size_of::<ProcBsdInfo>() == 136);

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn proc_listchildpids(ppid: libc::c_int, buffer: *mut libc::c_void, buffersize: libc::c_int) -> libc::c_int;
    fn proc_pidinfo(
        pid: libc::c_int,
        flavor: libc::c_int,
        arg: u64,
        buffer: *mut libc::c_void,
        buffersize: libc::c_int,
    ) -> libc::c_int;
}

#[cfg(target_os = "macos")]
fn query_macos_bsdinfo(pid: i32) -> Option<(u32, PidStartStamp)> {
    if pid <= 1 {
        return None;
    }
    const PROC_PIDTBSDINFO: libc::c_int = 3;
    let mut info: ProcBsdInfo = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        proc_pidinfo(
            pid,
            PROC_PIDTBSDINFO,
            0,
            &mut info as *mut _ as *mut libc::c_void,
            std::mem::size_of::<ProcBsdInfo>() as libc::c_int,
        )
    };
    if rc <= 0 {
        return None;
    }
    Some((info.pbi_status, (info.pbi_start_tvsec, info.pbi_start_tvusec)))
}

#[cfg(target_os = "macos")]
fn list_child_pids_macos(ppid: i32) -> Vec<i32> {
    let mut cap = 256usize;
    loop {
        let mut buf = vec![0i32; cap];
        let count = unsafe {
            proc_listchildpids(
                ppid,
                buf.as_mut_ptr() as *mut libc::c_void,
                (buf.len() * std::mem::size_of::<i32>()) as libc::c_int,
            )
        };
        if count <= 0 {
            return Vec::new();
        }
        let n = count as usize;
        if n >= cap && cap < 16_384 {
            cap *= 2;
            continue;
        }
        let limit = n.min(buf.len());
        return buf.into_iter().take(limit).filter(|&p| p > 1).collect();
    }
}

#[cfg(target_os = "macos")]
fn register_kqueue_proc_watch(root_pid: i32) -> Option<libc::c_int> {
    if root_pid <= 1 {
        return None;
    }
    let kq = unsafe { libc::kqueue() };
    if kq < 0 {
        return None;
    }
    let kev = libc::kevent {
        ident: root_pid as libc::uintptr_t,
        filter: libc::EVFILT_PROC,
        flags: libc::EV_ADD | libc::EV_ENABLE | libc::EV_CLEAR,
        fflags: libc::NOTE_EXIT | libc::NOTE_FORK | libc::NOTE_EXEC | libc::NOTE_TRACK,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    let rc = unsafe { libc::kevent(kq, &kev, 1, std::ptr::null_mut(), 0, std::ptr::null()) };
    if rc < 0 {
        unsafe { libc::close(kq) };
        return None;
    }
    Some(kq)
}

#[cfg(target_os = "macos")]
fn drain_kqueue_events_nonblocking(
    kq: libc::c_int,
    pids_ref: &Mutex<HashMap<i32, Option<PidStartStamp>>>,
) {
    let mut events = [libc::kevent {
        ident: 0,
        filter: 0,
        flags: 0,
        fflags: 0,
        data: 0,
        udata: std::ptr::null_mut(),
    }; 32];
    let zero_ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    loop {
        let n = unsafe {
            libc::kevent(
                kq,
                std::ptr::null(),
                0,
                events.as_mut_ptr(),
                32,
                &zero_ts,
            )
        };
        if n <= 0 {
            break;
        }
        let mut g = pids_ref.lock().unwrap_or_else(|e| e.into_inner());
        for ev in events.iter().take(n as usize) {
            let pid = ev.ident as i32;
            if ev.fflags & libc::NOTE_CHILD != 0 && pid > 1 {
                if let Some(stamp) = pid_start_stamp(pid) {
                    g.insert(pid, Some(stamp));
                }
            }
            if ev.fflags & libc::NOTE_EXIT != 0 {
                g.remove(&pid);
            }
        }
        if (n as usize) < events.len() {
            break;
        }
    }
}

#[cfg(target_os = "macos")]
fn run_kqueue_proc_watcher(
    kq_ref: Arc<OwnedKq>,
    root_pid: i32,
    root_start: Option<PidStartStamp>,
    pids_ref: Arc<Mutex<HashMap<i32, Option<PidStartStamp>>>>,
    stop_flag: Arc<AtomicBool>,
) {
    let mut events = [libc::kevent {
        ident: 0,
        filter: 0,
        flags: 0,
        fflags: 0,
        data: 0,
        udata: std::ptr::null_mut(),
    }; 32];

    let timeout = libc::timespec {
        tv_sec: 0,
        tv_nsec: 250_000_000,
    };

    loop {
        if stop_flag.load(Ordering::Relaxed) {
            break;
        }
        let n = unsafe {
            libc::kevent(
                kq_ref.0,
                std::ptr::null(),
                0,
                events.as_mut_ptr(),
                32,
                &timeout,
            )
        };
        if n < 0 {
            if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            break;
        }
        {
            let mut g = pids_ref.lock().unwrap_or_else(|e| e.into_inner());
            for ev in events.iter().take(n as usize) {
                let pid = ev.ident as i32;
                if ev.fflags & libc::NOTE_CHILD != 0 && pid > 1 {
                    if let Some(stamp) = pid_start_stamp(pid) {
                        g.insert(pid, Some(stamp));
                    }
                }
                if ev.fflags & libc::NOTE_EXIT != 0 {
                    g.remove(&pid);
                }
            }
        }
        let any_tracked_alive = {
            let mut g = pids_ref.lock().unwrap_or_else(|e| e.into_inner());
            g.retain(|&p, &mut st| is_matching_pid_alive(p, st));
            !g.is_empty()
        };
        if !any_tracked_alive && !is_matching_pid_alive(root_pid, root_start) {
            break;
        }
    }
}

/// Rolling `blake3` fingerprint detector catching identical repeating tool failures (`>= 3` within 8 calls).
pub struct ThrashDetector {
    window: VecDeque<([u8; 32], String, String)>,
    capacity: usize,
    threshold: u8,
}

impl Default for ThrashDetector {
    fn default() -> Self {
        Self {
            window: VecDeque::with_capacity(8),
            capacity: 8,
            threshold: 3,
        }
    }
}

impl ThrashDetector {
    pub fn observe(&mut self, ev: &ParsedToolEvent) -> Option<GuardrailTrip> {
        if !ev.is_error {
            return None;
        }
        let mut hasher = blake3::Hasher::new();
        hasher.update(ev.tool_name.as_bytes());
        hasher.update(b"\x00");
        hasher.update(ev.args_canonical.as_bytes());
        hasher.update(b"\x00");
        hasher.update(ev.error_sig.as_bytes());
        let fp = *hasher.finalize().as_bytes();

        if self.window.len() >= self.capacity {
            self.window.pop_front();
        }
        self.window
            .push_back((fp, ev.tool_name.clone(), ev.error_sig.clone()));

        let count = self.window.iter().filter(|(h, _, _)| *h == fp).count() as u8;
        if count >= self.threshold {
            return Some(GuardrailTrip::ThrashDetected {
                tool_name: ev.tool_name.clone(),
                repeat_count: count,
                error_sig: ev.error_sig.chars().take(160).collect(),
            });
        }
        None
    }
}

/// Dual-clock watchdog separating transport bytes from semantic progress & child-slot hold.
pub struct DualLivenessWatchdog {
    pub transport_timeout: Duration,
    pub semantic_timeout: Duration,
    pub last_transport: Instant,
    pub last_semantic: Instant,
}

impl DualLivenessWatchdog {
    pub fn new(transport_timeout_ms: u64, semantic_timeout_ms: u64) -> Self {
        let now = Instant::now();
        Self {
            transport_timeout: Duration::from_millis(transport_timeout_ms),
            semantic_timeout: Duration::from_millis(semantic_timeout_ms),
            last_transport: now,
            last_semantic: now,
        }
    }

    pub fn touch_transport(&mut self) {
        self.last_transport = Instant::now();
    }

    pub fn touch_semantic(&mut self) {
        let now = Instant::now();
        self.last_transport = now;
        self.last_semantic = now;
    }

    pub fn check(&self, active_child_hold: bool) -> Option<GuardrailTrip> {
        if active_child_hold {
            return None;
        }
        let t_idle = self.last_transport.elapsed();
        if self.transport_timeout.as_millis() > 0 && t_idle >= self.transport_timeout {
            return Some(GuardrailTrip::TransportTimeout {
                idle_ms: t_idle.as_millis() as u64,
            });
        }
        let s_idle = self.last_semantic.elapsed();
        if self.semantic_timeout.as_millis() > 0 && s_idle >= self.semantic_timeout {
            return Some(GuardrailTrip::SemanticStall {
                stall_ms: s_idle.as_millis() as u64,
            });
        }
        None
    }
}

/// Checks sandbox directory diffs (additions, modifications, symlinks, AND deletions) against `TaskContract` scope allowlists at 0 tokens,
/// returning any trip together with an FNV-1a digest of current mutated paths so silent file writes keep the liveness watchdog alive.
pub fn check_scope_violation_with_activity(
    sandbox_dir: &Path,
    base_manifest: &BTreeMap<PathBuf, FileSnapshotMeta>,
    contract: &TaskContract,
    allow_set: Option<&GlobSet>,
    forbid_set: Option<&GlobSet>,
) -> (Option<GuardrailTrip>, u64) {
    check_scope_violation_with_activity_fixed(
        sandbox_dir,
        base_manifest,
        contract,
        allow_set,
        forbid_set,
        None,
    )
}

pub fn check_scope_violation_with_activity_fixed(
    sandbox_dir: &Path,
    base_manifest: &BTreeMap<PathBuf, FileSnapshotMeta>,
    contract: &TaskContract,
    allow_set: Option<&GlobSet>,
    forbid_set: Option<&GlobSet>,
    skipped_cachedir_targets: Option<&BTreeSet<PathBuf>>,
) -> (Option<GuardrailTrip>, u64) {
    let scan_res = match skipped_cachedir_targets {
        Some(fixed) => capture_manifest_incremental_fixed(sandbox_dir, Some(base_manifest), fixed, true),
        None => capture_manifest_incremental(sandbox_dir, Some(base_manifest), true),
    };
    let cur = match scan_res {
        Ok(m) => m,
        Err(e) => {
            return (
                Some(GuardrailTrip::ForbiddenPattern {
                    detail: format!("sandbox manifest scan error: {e}"),
                }),
                0,
            );
        }
    };

    let mut mutated_paths: Vec<PathBuf> = Vec::new();
    let mut activity_hash: u64 = 0xcbf29ce484222325;
    let hash_entry = |acc: u64, tag: u8, rel: &Path, meta: Option<&FileSnapshotMeta>| -> u64 {
        let mut h = (acc ^ (tag as u64)).wrapping_mul(0x100000001b3);
        h ^= fnv1a_64(&rel.to_string_lossy());
        if let Some(m) = meta {
            h = h.wrapping_mul(0x100000001b3) ^ m.size;
            h = h.wrapping_mul(0x100000001b3) ^ (m.mtime_ns as u64);
        }
        h.wrapping_mul(0x100000001b3)
    };
    for (rel, cur_meta) in &cur {
        let changed = match base_manifest.get(rel) {
            None => true,
            Some(b) => b.blake3_hex != cur_meta.blake3_hex || b.is_symlink != cur_meta.is_symlink,
        };
        if changed {
            mutated_paths.push(rel.clone());
            activity_hash = hash_entry(activity_hash, 1, rel, Some(cur_meta));
        }
    }
    // Also catch unauthorized deletions mid-flight!
    for rel in base_manifest.keys() {
        if !cur.contains_key(rel) {
            mutated_paths.push(rel.clone());
            activity_hash = hash_entry(activity_hash, 2, rel, None);
        }
    }
    let activity_sig = if mutated_paths.is_empty() { 0 } else { activity_hash | 1 };

    for rel in mutated_paths {
        let rel_s = rel.to_string_lossy().to_string();
        if contract.side_effect_class == SideEffectClass::ReadOnly {
            return (
                Some(GuardrailTrip::ScopeViolation {
                    path: rel_s,
                    rule: "ReadOnly contract forbids all writes/deletes".into(),
                }),
                activity_sig,
            );
        }
        if let Some(fs) = forbid_set {
            if fs.is_match(&rel_s) {
                return (
                    Some(GuardrailTrip::ScopeViolation {
                        path: rel_s,
                        rule: "matched forbiddenPatterns".into(),
                    }),
                    activity_sig,
                );
            }
        }
        if !contract.write_scope_globs.is_empty() {
            if let Some(aset) = allow_set {
                if !aset.is_match(&rel_s) {
                    return (
                        Some(GuardrailTrip::ScopeViolation {
                            path: rel_s,
                            rule: "outside writeScopeGlobs".into(),
                        }),
                        activity_sig,
                    );
                }
            }
        }
    }
    (None, activity_sig)
}

pub fn check_scope_violation(
    sandbox_dir: &Path,
    base_manifest: &BTreeMap<PathBuf, FileSnapshotMeta>,
    contract: &TaskContract,
    allow_set: Option<&GlobSet>,
    forbid_set: Option<&GlobSet>,
) -> Option<GuardrailTrip> {
    check_scope_violation_with_activity(sandbox_dir, base_manifest, contract, allow_set, forbid_set).0
}

/// Probes Antigravity (`agy`) local SQLite conversation / transcript files for live thinking writes.
pub fn probe_agy_conversation_sig(home_dir: &Path, conversation_id: &str) -> Option<u64> {
    if !crate::native_bin::is_valid_session_id(conversation_id) {
        return None;
    }
    let cli_root = home_dir.join(".gemini").join("antigravity-cli");
    let conv_dir = cli_root.join("conversations");
    let candidates = [
        conv_dir.join(format!("{conversation_id}.db")),
        conv_dir.join(format!("{conversation_id}.db-wal")),
        cli_root
            .join("brain")
            .join(conversation_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl"),
    ];
    let mut found = false;
    let mut sig: u64 = 0xcbf29ce484222325;
    for (idx, p) in candidates.iter().enumerate() {
        sig ^= (idx as u64) + 1;
        if let Ok(meta) = std::fs::metadata(p) {
            found = true;
            let len = meta.len();
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0);
            sig = (sig.wrapping_mul(0x100000001b3)) ^ len;
            sig = (sig.wrapping_mul(0x100000001b3)) ^ mtime_ns;
        }
        sig = sig.wrapping_mul(0x100000001b3);
    }
    if found {
        Some(sig | 1)
    } else {
        None
    }
}

/// Bounded file-modification fingerprint for `IsolationMode::Shared` workspaces without a CoW sentinel.
pub fn probe_workspace_write_sig(dir: &Path, max_entries: usize) -> u64 {
    let mut stack = vec![dir.to_path_buf()];
    let mut visited = 0usize;
    let mut sig: u64 = 0xcbf29ce484222325;
    while let Some(cur) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&cur) else {
            continue;
        };
        let mut names: Vec<_> = entries.flatten().collect();
        names.sort_by_key(|e| e.file_name());
        for entry in names {
            if visited >= max_entries {
                return sig;
            }
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            if matches!(name_s.as_ref(), ".git" | "node_modules" | "target") {
                continue;
            }
            let p = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                stack.push(p);
                continue;
            }
            visited += 1;
            if let Ok(meta) = entry.metadata() {
                let len = meta.len();
                let mtime_ns = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos() as u64)
                    .unwrap_or(0);
                let rel = p.strip_prefix(dir).unwrap_or(&p);
                sig ^= fnv1a_64(&rel.to_string_lossy());
                sig = sig.wrapping_mul(0x100000001b3) ^ len;
                sig = sig.wrapping_mul(0x100000001b3) ^ mtime_ns;
            }
        }
    }
    sig
}

const SENTINEL_MIN_INTERVAL_MS: u64 = 25;
const SENTINEL_MAX_INTERVAL_MS: u64 = 1_000;

/// Computes the next scope-sentinel sleep delay: stays at 25 ms when scans are cheap (<= 6 ms),
/// scales proportionally (4x scan cost) to bound CPU/stat contention on large workspaces,
/// and widens up to 2x (capped at 1 s) during extended idle streaks on medium/large scans.
pub fn adaptive_sentinel_delay_ms(scan_ms: u64, idle_streak: u32) -> u64 {
    let base = scan_ms
        .saturating_mul(4)
        .clamp(SENTINEL_MIN_INTERVAL_MS, SENTINEL_MAX_INTERVAL_MS);
    if scan_ms >= 5 && idle_streak >= 8 {
        base.saturating_mul(2).min(SENTINEL_MAX_INTERVAL_MS)
    } else {
        base
    }
}

/// Spawns an asynchronous 0-token scope sentinel loop inside the worker's isolated CoW sandbox.
pub fn spawn_scope_sentinel(
    sandbox_dir: PathBuf,
    base_manifest: BTreeMap<PathBuf, FileSnapshotMeta>,
    contract: TaskContract,
    trip_tx: watch::Sender<Option<GuardrailTrip>>,
    activity_sig: Option<Arc<AtomicU64>>,
    skipped_cachedir_targets: BTreeSet<PathBuf>,
) -> tokio::task::JoinHandle<()> {
    let allow_res = compile_globs(&contract.write_scope_globs);
    let forbid_res = compile_globs(&contract.forbidden_patterns);
    if let Err(e) = &allow_res {
        let _ = trip_tx.send(Some(GuardrailTrip::ForbiddenPattern { detail: e.clone() }));
    }
    if let Err(e) = &forbid_res {
        let _ = trip_tx.send(Some(GuardrailTrip::ForbiddenPattern { detail: e.clone() }));
    }
    let allow_set = allow_res.ok().map(Arc::new);
    let forbid_set = forbid_res.ok().map(Arc::new);
    let shared_base = Arc::new(base_manifest);
    let shared_contract = Arc::new(contract);
    let shared_skipped = Arc::new(skipped_cachedir_targets);

    tokio::spawn(async move {
        let mut prev_sig: u64 = 0;
        let mut idle_streak: u32 = 0;
        loop {
            if trip_tx.borrow().is_some() {
                break;
            }
            let s_dir = sandbox_dir.clone();
            let base = shared_base.clone();
            let ctr = shared_contract.clone();
            let aset = allow_set.clone();
            let fset = forbid_set.clone();
            let sset = shared_skipped.clone();
            let scan_started = Instant::now();
            let (violation, sig) = tokio::task::spawn_blocking(move || {
                check_scope_violation_with_activity_fixed(
                    &s_dir,
                    &base,
                    &ctr,
                    aset.as_deref(),
                    fset.as_deref(),
                    Some(&sset),
                )
            })
            .await
            .unwrap_or((None, 0));
            let scan_ms = scan_started.elapsed().as_millis() as u64;

            if let Some(ref counter) = activity_sig {
                counter.store(sig, Ordering::Relaxed);
            }
            if let Some(trip) = violation {
                let _ = trip_tx.send(Some(trip));
                break;
            }
            if sig != prev_sig {
                prev_sig = sig;
                idle_streak = 0;
            } else {
                idle_streak = idle_streak.saturating_add(1);
            }
            let delay_ms = adaptive_sentinel_delay_ms(scan_ms, idle_streak);
            tokio::select! {
                _ = trip_tx.closed() => break,
                _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adaptive_sentinel_stays_fast_for_cheap_scans_and_backs_off_when_expensive() {
        assert_eq!(adaptive_sentinel_delay_ms(0, 0), 25);
        assert_eq!(adaptive_sentinel_delay_ms(4, 20), 25);
        assert_eq!(adaptive_sentinel_delay_ms(6, 0), 25);
        assert_eq!(adaptive_sentinel_delay_ms(6, 8), 50);
        assert_eq!(adaptive_sentinel_delay_ms(20, 0), 80);
        assert_eq!(adaptive_sentinel_delay_ms(20, 8), 160);
        assert_eq!(adaptive_sentinel_delay_ms(500, 0), 1_000);
        assert_eq!(adaptive_sentinel_delay_ms(500, 12), 1_000);
    }
}
