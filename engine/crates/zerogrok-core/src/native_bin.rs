//! Native binary resolution (bypassing npm Node shims) & `codex exec resume` argument builder.

use std::ffi::OsStr;
use std::fs;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

/// Resolves `@openai/codex` npm `.js` shim directly to its native Rust `codex` executable, saving ~32ms/spawn.
pub fn resolve_codex_native_binary(shim_or_bin: &Path) -> PathBuf {
    let real = fs::canonicalize(shim_or_bin).unwrap_or_else(|_| shim_or_bin.to_path_buf());
    let ext = real.extension().and_then(|s| s.to_str()).unwrap_or("");
    if !matches!(ext, "js" | "mjs" | "cjs") {
        return real;
    }

    let Some(pkg_root) = real.parent().and_then(|p| p.parent()) else {
        return shim_or_bin.to_path_buf();
    };

    let (pkg_name, triple, bin_name) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => ("codex-darwin-arm64", "aarch64-apple-darwin", "codex"),
        ("macos", "x86_64") => ("codex-darwin-x64", "x86_64-apple-darwin", "codex"),
        ("linux", "aarch64") => ("codex-linux-arm64", "aarch64-unknown-linux-musl", "codex"),
        ("linux", "x86_64") => ("codex-linux-x64", "x86_64-unknown-linux-musl", "codex"),
        _ => return shim_or_bin.to_path_buf(),
    };

    let rel_native = Path::new("vendor").join(triple).join("bin").join(bin_name);
    let candidates = [
        pkg_root
            .join("node_modules")
            .join("@openai")
            .join(pkg_name)
            .join(&rel_native),
        pkg_root.join("..").join(pkg_name).join(&rel_native),
        pkg_root
            .join("..")
            .join("..")
            .join("@openai")
            .join(pkg_name)
            .join(&rel_native),
        pkg_root.join(&rel_native),
    ];

    for cand in candidates {
        if is_executable_file(&cand) {
            return fs::canonicalize(&cand).unwrap_or(cand);
        }
    }
    shim_or_bin.to_path_buf()
}

/// Locates `cmd` on `PATH` (or common Homebrew/local locations) and unwraps npm `.js` shims.
pub fn find_and_resolve_codex(cmd: &str) -> PathBuf {
    find_and_resolve_codex_with_path(cmd, None)
}

/// Locates `cmd` preferring `custom_path` (e.g. `worker.env["PATH"]`) before process `PATH`.
pub fn find_and_resolve_codex_with_path(cmd: &str, custom_path: Option<&OsStr>) -> PathBuf {
    let p = Path::new(cmd);
    if p.is_absolute() || cmd.contains('/') {
        return resolve_codex_native_binary(p);
    }
    let env_path = std::env::var_os("PATH");
    let effective_path = custom_path.or(env_path.as_deref());
    if let Some(path_var) = effective_path {
        for dir in std::env::split_paths(path_var) {
            let cand = dir.join(cmd);
            if is_executable_file(&cand) {
                return resolve_codex_native_binary(&cand);
            }
        }
    }
    if cmd == "codex" {
        for fallback in ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"] {
            let fb = Path::new(fallback);
            if is_executable_file(fb) {
                return resolve_codex_native_binary(fb);
            }
        }
    }
    PathBuf::from(cmd)
}

pub fn is_executable_file(path: &Path) -> bool {
    match fs::metadata(path) {
        Ok(m) => m.is_file() && (m.permissions().mode() & 0o111 != 0),
        Err(_) => false,
    }
}

/// Verifies `path` is an executable native Mach-O or ELF binary (rejecting text files and `#!` scripts).
pub fn is_native_macho_or_elf(path: &Path) -> bool {
    if !is_executable_file(path) {
        return false;
    }
    let Ok(mut f) = fs::File::open(path) else {
        return false;
    };
    let mut magic = [0u8; 4];
    if f.read_exact(&mut magic).is_err() {
        return false;
    }
    if magic == [0x7f, b'E', b'L', b'F'] {
        return true;
    }
    matches!(
        u32::from_be_bytes(magic),
        0xfeed_facf | 0xcffa_edfe | 0xfeed_face | 0xcefa_edfe | 0xcafe_babe | 0xbeba_feca
    )
}

/// Validates that a session/thread identifier is safe for CLI positional forwarding (rejecting empty, `-`-prefixed, or non-token chars).
pub fn is_valid_session_id(id: &str) -> bool {
    let s = id.trim();
    !s.is_empty()
        && s == id
        && !s.starts_with('-')
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
}

/// Builds `codex exec resume` CLI arguments without `-s`/`-C`/`--approve-for-me` (which `exec resume` rejects).
/// Unknown `permission_mode` fails safe to `read-only`, invalid/`-`-prefixed `thread_id` is rejected, and `--` isolates positional arguments.
pub fn build_codex_resume_args(
    thread_id: &str,
    permission_mode: &str,
    model: Option<&str>,
) -> Result<Vec<String>, String> {
    let trimmed = thread_id.trim();
    if !is_valid_session_id(trimmed) {
        return Err(format!(
            "invalid session/thread_id `{thread_id}`: must be non-empty, <=128 ASCII token chars, and not start with `-`"
        ));
    }
    let mut args = vec![
        "exec".to_string(),
        "resume".to_string(),
        "--json".to_string(),
        "--skip-git-repo-check".to_string(),
    ];
    if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
        args.push("-m".into());
        args.push(m.trim().into());
    }
    match permission_mode {
        "ask" => {
            args.extend([
                "-c".into(),
                "sandbox_mode=\"read-only\"".into(),
                "-c".into(),
                "approval_policy=\"on-request\"".into(),
            ]);
        }
        "agent" => {
            args.extend([
                "-c".into(),
                "sandbox_mode=\"workspace-write\"".into(),
                "-c".into(),
                "approval_policy=\"on-request\"".into(),
                "-c".into(),
                "approvals_reviewer=\"guardian_subagent\"".into(),
            ]);
        }
        "full" => {
            args.push("--dangerously-bypass-approvals-and-sandbox".into());
        }
        // "chat", "plan", or any unrecognized mode fails safe to read-only.
        _ => {
            args.extend(["-c".into(), "sandbox_mode=\"read-only\"".into()]);
        }
    }
    args.push("--".into());
    args.push(trimmed.to_string());
    args.push("-".to_string());
    Ok(args)
}
