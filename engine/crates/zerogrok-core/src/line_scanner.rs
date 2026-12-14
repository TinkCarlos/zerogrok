//! Streaming 16 MiB JSONL scanner & multi-engine (Codex/Pi/Cursor/OpenCode/Antigravity) telemetry accumulator
//! (eliminates 64 KiB silent line drops & keeps `DualLivenessWatchdog` + `ThrashDetector` accurate across all 5 engines).

use regex::Regex;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, OnceLock};
use zerogrok_proto::{RunTelemetry, TokenUsage};

pub const DEFAULT_MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
const OVERSIZED_SAMPLE_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone)]
pub struct ParsedLineOutcome {
    pub tool_event: Option<ParsedToolEvent>,
    pub semantic_progress: bool,
}

/// Incremental `O(N)` byte line scanner supporting lines up to 16 MiB without quadratic reallocation.
pub struct ByteLineScanner {
    buf: Vec<u8>,
    skipping_oversized: bool,
    max_line_bytes: usize,
}

impl Default for ByteLineScanner {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_LINE_BYTES)
    }
}

impl ByteLineScanner {
    pub fn new(max_line_bytes: usize) -> Self {
        Self {
            buf: Vec::with_capacity(8192),
            skipping_oversized: false,
            max_line_bytes,
        }
    }

    fn emit_oversized_marker<F: FnMut(&str)>(&mut self, tail_chunk: &[u8], on_line: &mut F) {
        let cap = self.max_line_bytes.min(OVERSIZED_SAMPLE_BYTES);
        let sample = if self.buf.is_empty() {
            String::from_utf8_lossy(&tail_chunk[..tail_chunk.len().min(cap)]).into_owned()
        } else {
            if self.buf.len() < cap {
                let need = (cap - self.buf.len()).min(tail_chunk.len());
                self.buf.extend_from_slice(&tail_chunk[..need]);
            }
            String::from_utf8_lossy(&self.buf[..self.buf.len().min(cap)]).into_owned()
        };
        self.buf.clear();
        self.buf.shrink_to(8192);
        let marker = serde_json::json!({
            "type": "oversized_line_dropped",
            "sample": sample,
        })
        .to_string();
        on_line(&marker);
    }

    pub fn push<F: FnMut(&str)>(&mut self, chunk: &[u8], mut on_line: F) {
        let mut offset = 0usize;
        while offset < chunk.len() {
            let nl_rel = chunk[offset..].iter().position(|&b| b == b'\n');
            if self.skipping_oversized {
                match nl_rel {
                    None => return,
                    Some(rel) => {
                        self.skipping_oversized = false;
                        offset += rel + 1;
                        continue;
                    }
                }
            }

            match nl_rel {
                None => {
                    let rem = &chunk[offset..];
                    if self.buf.len() + rem.len() > self.max_line_bytes {
                        self.emit_oversized_marker(rem, &mut on_line);
                        self.skipping_oversized = true;
                        return;
                    }
                    self.buf.extend_from_slice(rem);
                    return;
                }
                Some(rel) => {
                    let seg = &chunk[offset..offset + rel];
                    if self.buf.len() + seg.len() > self.max_line_bytes {
                        self.emit_oversized_marker(seg, &mut on_line);
                    } else if self.buf.is_empty() {
                        let s = String::from_utf8_lossy(seg);
                        on_line(&s);
                    } else {
                        self.buf.extend_from_slice(seg);
                        let s = String::from_utf8_lossy(&self.buf).into_owned();
                        self.buf.clear();
                        if self.buf.capacity() > 65_536 {
                            self.buf.shrink_to(8192);
                        }
                        on_line(&s);
                    }
                    offset += rel + 1;
                }
            }
        }
    }

    pub fn flush<F: FnMut(&str)>(&mut self, mut on_line: F) {
        if !self.buf.is_empty() {
            let s = String::from_utf8_lossy(&self.buf).into_owned();
            self.buf.clear();
            self.buf.shrink_to(8192);
            on_line(&s);
        }
        self.skipping_oversized = false;
    }
}

/// Accumulates accurate token usage, tool counts, execution steps, and session IDs from JSONL streams.
#[derive(Debug, Clone)]
pub struct ParsedToolEvent {
    pub tool_name: String,
    pub args_canonical: String,
    pub is_error: bool,
    pub error_sig: String,
}

#[derive(Default)]
pub(crate) struct AgyExitSignals {
    pub denied_actions: Vec<String>,
    pub result_error: Option<String>,
    pub top_errors: Vec<String>,
    pub has_result_response: bool,
    pub brain_tool_denials: Vec<String>,
    pub non_brain_tool_denials: Vec<String>,
}

pub struct TelemetryAccumulator {
    pub telemetry: RunTelemetry,
    pub native_session_id: Option<String>,
    pub(crate) agy_exit: AgyExitSignals,
    has_wave_in_turn: bool,
    turn_has_step: bool,
    usage_authoritative: bool,
    anon_counter: u64,
    seen_tools: HashSet<String>,
    seen_steps: HashSet<String>,
    seen_usage_keys: HashSet<String>,
    pending_tool_args: HashMap<String, String>,
}

impl Default for TelemetryAccumulator {
    fn default() -> Self {
        Self {
            telemetry: RunTelemetry::default(),
            native_session_id: None,
            agy_exit: AgyExitSignals::default(),
            has_wave_in_turn: false,
            turn_has_step: false,
            usage_authoritative: false,
            anon_counter: 0,
            seen_tools: HashSet::new(),
            seen_steps: HashSet::new(),
            seen_usage_keys: HashSet::new(),
            pending_tool_args: HashMap::new(),
        }
    }
}

fn json_u64(val: Option<&Value>) -> Option<u64> {
    let v = val?;
    v.as_u64()
        .or_else(|| v.as_f64().filter(|f| f.is_finite() && *f >= 0.0).map(|f| f as u64))
}

fn extract_cursor_tool_name(obj: &Map<String, Value>) -> String {
    if let Some(tc) = obj.get("tool_call").and_then(|v| v.as_object()) {
        let call_key = tc
            .keys()
            .find(|k| k.ends_with("ToolCall") || k.ends_with("_tool_call"))
            .or_else(|| tc.keys().next());
        if let Some(k) = call_key {
            return k.strip_suffix("ToolCall").unwrap_or(k).to_string();
        }
    }
    obj.get("toolName")
        .or_else(|| obj.get("name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("tool")
        .to_string()
}

fn extract_cursor_tool_args(obj: &Map<String, Value>) -> String {
    if let Some(tc) = obj.get("tool_call").and_then(|v| v.as_object()) {
        let call_key = tc
            .keys()
            .find(|k| k.ends_with("ToolCall") || k.ends_with("_tool_call"))
            .or_else(|| tc.keys().next());
        if let Some(args) = call_key
            .and_then(|k| tc.get(k))
            .and_then(|v| v.as_object())
            .and_then(|inner| inner.get("args"))
        {
            return args.to_string();
        }
        if let Some(args) = tc.get("args") {
            return args.to_string();
        }
    }
    obj.get("args")
        .or_else(|| obj.get("arguments"))
        .or_else(|| obj.get("input"))
        .map(|v| v.to_string())
        .unwrap_or_default()
}

fn extract_cursor_tool_error(obj: &Map<String, Value>) -> (bool, String) {
    if obj.get("is_error").and_then(|v| v.as_bool()) == Some(true)
        || obj.get("isError").and_then(|v| v.as_bool()) == Some(true)
    {
        let sig = obj
            .get("error")
            .map(|v| v.to_string())
            .unwrap_or_else(|| "cursor tool error".to_string());
        return (true, sig);
    }
    if let Some(tc) = obj.get("tool_call").and_then(|v| v.as_object()) {
        if let Some(err) = tc.get("error").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
            return (true, err.to_string());
        }
        for val in tc.values() {
            if let Some(err) = val
                .as_object()
                .and_then(|inner| inner.get("result"))
                .and_then(|r| r.as_object())
                .and_then(|res| res.get("error"))
                .filter(|v| !v.is_null())
            {
                return (true, err.to_string());
            }
        }
    }
    (false, String::new())
}

fn nonempty_text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn agy_error_message(value: Option<&Value>) -> Option<&str> {
    nonempty_text(value).or_else(|| nonempty_text(value.and_then(|v| v.get("message"))))
}

pub(crate) fn is_agy_permission_denial(message: &str) -> bool {
    static DENIAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)permission check failed|user denied permission|was auto-denied|headless mode cannot prompt|permission denied|approval required|action (?:blocked|denied|rejected)").expect("valid denial pattern")
    });
    DENIAL.is_match(message)
}

fn is_agy_brain_artifact_write(tool_name: &str, message: &str) -> bool {
    static WRITE_FILE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\bwrite_file\b").expect("valid write tool pattern"));
    static BRAIN_ARTIFACT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(?:^|["'(])[^\n"']*[/\\]\.gemini[/\\]antigravity-cli[/\\]brain[/\\][^"'()\s]+"#)
            .expect("valid brain artifact path pattern")
    });
    (matches!(
        tool_name,
        "write_file"
            | "edit_file"
            | "write_to_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "notebook_edit"
    ) || WRITE_FILE.is_match(message))
        && BRAIN_ARTIFACT.is_match(message)
}

fn extract_agy_usage(usage_obj: &Map<String, Value>) -> TokenUsage {
    let input = json_u64(usage_obj.get("input_tokens")).unwrap_or(0);
    let output = json_u64(usage_obj.get("output_tokens")).unwrap_or(0);
    let thinking = json_u64(usage_obj.get("thinking_tokens")).unwrap_or(0);
    let cache_read = json_u64(usage_obj.get("cache_read_tokens")).filter(|c| *c > 0);
    let total = json_u64(usage_obj.get("total_tokens")).unwrap_or(input + output + thinking);
    TokenUsage {
        input_tokens: input,
        output_tokens: output + thinking,
        thinking_tokens: (thinking > 0).then_some(thinking),
        cache_read_tokens: cache_read,
        cache_write_tokens: None,
        total_tokens: total,
    }
}

fn has_measured_usage(u: &TokenUsage) -> bool {
    u.input_tokens > 0
        || u.output_tokens > 0
        || u.total_tokens > 0
        || u.thinking_tokens.unwrap_or(0) > 0
        || u.cache_read_tokens.unwrap_or(0) > 0
        || u.cache_write_tokens.unwrap_or(0) > 0
}

impl TelemetryAccumulator {
    pub fn ingest_line(&mut self, raw: &str) -> ParsedLineOutcome {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: false,
            };
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: false,
            };
        };
        let Some(obj) = val.as_object() else {
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: false,
            };
        };
        if obj.get("isReplay").and_then(|v| v.as_bool()) == Some(true)
            || obj.get("replay").and_then(|v| v.as_bool()) == Some(true)
        {
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: false,
            };
        }
        let event_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");

        if event_type == "oversized_line_dropped" {
            self.telemetry.dropped_oversized_lines += 1;
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: false,
            };
        }

        // Session ID capture across engines (lock first valid captured session ID to prevent spoofing/flag injection)
        if event_type == "thread.started" {
            if self.native_session_id.is_none() {
                if let Some(tid) = obj
                    .get("thread_id")
                    .and_then(|v| v.as_str())
                    .filter(|s| crate::native_bin::is_valid_session_id(s))
                {
                    self.native_session_id = Some(tid.to_string());
                }
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }
        if event_type == "session" {
            if self.native_session_id.is_none() {
                if let Some(sid) = obj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| crate::native_bin::is_valid_session_id(s))
                {
                    self.native_session_id = Some(sid.to_string());
                }
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }
        if let Some(sid) = obj
            .get("session_id")
            .or_else(|| obj.get("sessionID"))
            .or_else(|| obj.get("conversation_id"))
            .and_then(|v| v.as_str())
            .filter(|s| crate::native_bin::is_valid_session_id(s))
        {
            if self.native_session_id.is_none() {
                self.native_session_id = Some(sid.to_string());
            }
        }
        if self.telemetry.model.is_none() {
            if let Some(m) = obj.get("model").and_then(|v| v.as_str()) {
                self.telemetry.model = Some(m.to_string());
            }
        }

        // Codex item.started / item.completed
        if (event_type == "item.started" || event_type == "item.completed")
            && obj.get("item").and_then(|v| v.as_object()).is_some()
        {
            let Some(item) = obj.get("item").and_then(|v| v.as_object()) else {
                return ParsedLineOutcome {
                    tool_event: None,
                    semantic_progress: false,
                };
            };
            let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let item_id = item
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let is_tool = matches!(
                item_type,
                "command_execution"
                    | "tool_call"
                    | "mcp_tool_call"
                    | "file_change"
                    | "web_search"
                    | "collab_tool_call"
                    | "dynamic_tool_call"
                    | "image_generation"
            );

            if is_tool {
                let tool_name = match (
                    item.get("server").and_then(|v| v.as_str()),
                    item.get("tool").and_then(|v| v.as_str()),
                    item.get("name").and_then(|v| v.as_str()),
                ) {
                    (Some(srv), Some(tool), _) => format!("{srv}:{tool}"),
                    (_, Some(tool), _) => tool.to_string(),
                    (_, _, Some(name)) => name.to_string(),
                    _ => item_type.to_string(),
                };

                if event_type == "item.started" {
                    if !self.has_wave_in_turn {
                        self.telemetry.steps += 1;
                        self.has_wave_in_turn = true;
                        self.turn_has_step = true;
                    }
                    if item_id.is_empty() || self.seen_tools.insert(item_id) {
                        self.telemetry.total_tool_calls += 1;
                        *self.telemetry.tool_counts.entry(tool_name).or_insert(0) += 1;
                    }
                    return ParsedLineOutcome {
                        tool_event: None,
                        semantic_progress: true,
                    };
                }

                // item.completed (symmetric empty-id handling)
                if item_id.is_empty() || self.seen_tools.insert(item_id) {
                    if !self.has_wave_in_turn {
                        self.telemetry.steps += 1;
                        self.has_wave_in_turn = true;
                        self.turn_has_step = true;
                    }
                    self.telemetry.total_tool_calls += 1;
                    *self
                        .telemetry
                        .tool_counts
                        .entry(tool_name.clone())
                        .or_insert(0) += 1;
                }
                let exit_nonzero = item
                    .get("exit_code")
                    .and_then(|v| v.as_i64())
                    .map(|c| c != 0)
                    .unwrap_or(false);
                let is_err = exit_nonzero
                    || item.get("status").and_then(|v| v.as_str()) == Some("failed")
                    || item.get("is_error").and_then(|v| v.as_bool()) == Some(true);
                let args_canon = item
                    .get("arguments")
                    .or_else(|| item.get("command"))
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                let err_sig = item
                    .get("error")
                    .or_else(|| item.get("aggregated_output"))
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                return ParsedLineOutcome {
                    tool_event: Some(ParsedToolEvent {
                        tool_name,
                        args_canonical: args_canon,
                        is_error: is_err,
                        error_sig: err_sig,
                    }),
                    semantic_progress: !is_err,
                };
            }

            if item_type == "reasoning" {
                self.has_wave_in_turn = false;
                return ParsedLineOutcome {
                    tool_event: None,
                    semantic_progress: true,
                };
            }

            if item_type == "agent_message" && event_type == "item.completed" {
                self.telemetry.steps += 1;
                self.has_wave_in_turn = false;
                self.turn_has_step = true;
                return ParsedLineOutcome {
                    tool_event: None,
                    semantic_progress: true,
                };
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: false,
            };
        }

        // Codex turn.completed usage
        if event_type == "turn.completed" {
            if !self.turn_has_step && !self.has_wave_in_turn {
                self.telemetry.steps += 1;
            }
            self.has_wave_in_turn = false;
            self.turn_has_step = false;
            if let Some(u) = obj.get("usage").and_then(|v| v.as_object()) {
                let raw_in = u.get("input_tokens").and_then(|v| v.as_u64());
                let raw_out = u.get("output_tokens").and_then(|v| v.as_u64());
                let raw_total = u.get("total_tokens").and_then(|v| v.as_u64());
                if raw_in.is_some() || raw_out.is_some() || raw_total.is_some() {
                    let input = raw_in.unwrap_or(0);
                    let output = raw_out.unwrap_or(0);
                    let cached = u.get("cached_input_tokens").and_then(|v| v.as_u64());
                    let total = raw_total.unwrap_or(input + output);
                    self.add_usage(TokenUsage {
                        input_tokens: input,
                        output_tokens: output,
                        cache_read_tokens: cached,
                        total_tokens: total,
                        ..Default::default()
                    });
                }
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        // Pi / generic JSONL events
        if event_type == "tool_execution_start" {
            let call_id = obj
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let tool_name = obj
                .get("toolName")
                .or_else(|| obj.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            if !call_id.is_empty() {
                if let Some(args_v) = obj.get("args") {
                    if self.pending_tool_args.len() >= 1024 {
                        self.pending_tool_args.clear();
                    }
                    self.pending_tool_args.insert(call_id.clone(), args_v.to_string());
                }
            }
            if call_id.is_empty() || self.seen_tools.insert(call_id) {
                self.telemetry.total_tool_calls += 1;
                *self.telemetry.tool_counts.entry(tool_name).or_insert(0) += 1;
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        if event_type == "tool_execution_end" {
            let call_id = obj
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let tool_name = obj
                .get("toolName")
                .or_else(|| obj.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let cached_args = if !call_id.is_empty() {
                self.pending_tool_args.remove(&call_id)
            } else {
                None
            };
            if call_id.is_empty() || self.seen_tools.insert(call_id) {
                self.telemetry.total_tool_calls += 1;
                *self
                    .telemetry
                    .tool_counts
                    .entry(tool_name.clone())
                    .or_insert(0) += 1;
            }
            let is_err = obj.get("isError").and_then(|v| v.as_bool()) == Some(true);
            let args_canon = obj
                .get("args")
                .map(|v| v.to_string())
                .or(cached_args)
                .unwrap_or_default();
            let err_sig = obj
                .get("error")
                .or_else(|| if is_err { obj.get("result") } else { None })
                .map(|v| v.to_string())
                .unwrap_or_default();
            return ParsedLineOutcome {
                tool_event: Some(ParsedToolEvent {
                    tool_name,
                    args_canonical: args_canon,
                    is_error: is_err,
                    error_sig: err_sig,
                }),
                semantic_progress: !is_err,
            };
        }

        if event_type == "message_end" {
            let Some(msg) = obj.get("message").and_then(|v| v.as_object()) else {
                return ParsedLineOutcome {
                    tool_event: None,
                    semantic_progress: false,
                };
            };
            if msg.get("role").and_then(|v| v.as_str()) != Some("assistant") {
                return ParsedLineOutcome {
                    tool_event: None,
                    semantic_progress: false,
                };
            }
            if self.telemetry.model.is_none() {
                if let Some(m) = msg.get("model").and_then(|v| v.as_str()) {
                    self.telemetry.model = Some(m.to_string());
                }
            }
            self.telemetry.steps += 1;
            if let Some(u) = msg.get("usage").and_then(|v| v.as_object()) {
                let input = u
                    .get("input")
                    .or_else(|| u.get("inputTokens"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let output = u
                    .get("output")
                    .or_else(|| u.get("outputTokens"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let cache_read = u
                    .get("cacheRead")
                    .or_else(|| u.get("cacheReadTokens"))
                    .and_then(|v| v.as_u64());
                let cache_write = u
                    .get("cacheWrite")
                    .or_else(|| u.get("cacheWriteTokens"))
                    .and_then(|v| v.as_u64());
                let total = u
                    .get("totalTokens")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(input + output + cache_read.unwrap_or(0) + cache_write.unwrap_or(0));
                if total > 0 || input > 0 || output > 0 {
                    self.add_usage(TokenUsage {
                        input_tokens: input,
                        output_tokens: output,
                        cache_read_tokens: cache_read,
                        cache_write_tokens: cache_write,
                        total_tokens: total,
                        ..Default::default()
                    });
                }
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        // Antigravity (agy) stream-json events (`event: "init" | "step_update" | "result" | "error"`)
        if let Some(agy_event) = obj.get("event").and_then(|v| v.as_str()) {
            match agy_event {
                "init" => {
                    if self.native_session_id.is_none() {
                        if let Some(sid) = obj
                            .get("conversation_id")
                            .and_then(|v| v.as_str())
                            .filter(|s| crate::native_bin::is_valid_session_id(s))
                        {
                            self.native_session_id = Some(sid.to_string());
                        }
                    }
                    if let Some(init_obj) = obj.get("init").and_then(|v| v.as_object()) {
                        if self.native_session_id.is_none() {
                            if let Some(sid) = init_obj
                                .get("session_id")
                                .or_else(|| init_obj.get("sessionID"))
                                .or_else(|| init_obj.get("conversation_id"))
                                .and_then(|v| v.as_str())
                                .filter(|s| crate::native_bin::is_valid_session_id(s))
                            {
                                self.native_session_id = Some(sid.to_string());
                            }
                        }
                        if self.telemetry.model.is_none() {
                            if let Some(m) = init_obj.get("model").and_then(|v| v.as_str()) {
                                self.telemetry.model = Some(m.to_string());
                            }
                        }
                    }
                    return ParsedLineOutcome {
                        tool_event: None,
                        semantic_progress: true,
                    };
                }
                "step_update" => {
                    let Some(su) = obj.get("step_update").and_then(|v| v.as_object()) else {
                        return ParsedLineOutcome {
                            tool_event: None,
                            semantic_progress: false,
                        };
                    };
                    if self.native_session_id.is_none() {
                        if let Some(sid) = su
                            .get("conversation_id")
                            .or_else(|| obj.get("conversation_id"))
                            .and_then(|v| v.as_str())
                            .filter(|s| crate::native_bin::is_valid_session_id(s))
                        {
                            self.native_session_id = Some(sid.to_string());
                        }
                    }
                    let step_type = su.get("step_type").and_then(|v| v.as_str()).unwrap_or("");
                    let state = su.get("state").and_then(|v| v.as_str()).unwrap_or("");
                    let step_idx = su.get("step_index").and_then(|v| v.as_u64());

                    if step_type == "agent_response" || step_type == "thinking" {
                        if state == "DONE" {
                            if let Some(idx) = step_idx {
                                self.bump_step_unique(&format!("agy-turn:{idx}"));
                            } else {
                                self.telemetry.steps += 1;
                            }
                        }
                        if !self.usage_authoritative {
                            if let Some(u_obj) = su.get("usage").and_then(|v| v.as_object()) {
                                let usage_key = match step_idx {
                                    Some(idx) => format!("agy-step:{idx}"),
                                    None => {
                                        self.anon_counter += 1;
                                        format!("agy-usage-{}", self.anon_counter)
                                    }
                                };
                                if self.seen_usage_keys.insert(usage_key) {
                                    let delta = extract_agy_usage(u_obj);
                                    self.add_usage(delta);
                                }
                            }
                        }
                        return ParsedLineOutcome {
                            tool_event: None,
                            semantic_progress: true,
                        };
                    }

                    if step_type == "tool" {
                        let call_id = match step_idx {
                            Some(idx) => format!("agy-tool-{idx}"),
                            None => {
                                self.anon_counter += 1;
                                format!("agy-tool-anon-{}", self.anon_counter)
                            }
                        };
                        let tool_info = su.get("tool_info").and_then(|v| v.as_object());
                        let tool_name = su
                            .get("tool_name")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .or_else(|| {
                                tool_info
                                    .and_then(|ti| ti.get("name"))
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                            })
                            .unwrap_or("tool")
                            .to_string();
                        let err_val = tool_info
                            .and_then(|ti| ti.get("error"))
                            .or_else(|| su.get("error"));
                        let err_msg = agy_error_message(err_val);
                        if let Some(message) = err_msg.filter(|msg| is_agy_permission_denial(msg)) {
                            let denials = if is_agy_brain_artifact_write(&tool_name, message) {
                                &mut self.agy_exit.brain_tool_denials
                            } else {
                                &mut self.agy_exit.non_brain_tool_denials
                            };
                            denials.push(message.to_owned());
                        }
                        let params_canon = tool_info
                            .and_then(|ti| {
                                ti.get("parameters")
                                    .or_else(|| ti.get("arguments"))
                                    .or_else(|| ti.get("input"))
                            })
                            .map(|v| v.to_string())
                            .unwrap_or_default();

                        if state == "ACTIVE" {
                            if !params_canon.is_empty() {
                                if self.pending_tool_args.len() >= 1024 {
                                    self.pending_tool_args.clear();
                                }
                                self.pending_tool_args.insert(call_id.clone(), params_canon);
                            }
                            if self.seen_tools.insert(call_id) {
                                self.telemetry.total_tool_calls += 1;
                                *self.telemetry.tool_counts.entry(tool_name).or_insert(0) += 1;
                            }
                            return ParsedLineOutcome {
                                tool_event: None,
                                semantic_progress: true,
                            };
                        }

                        if state == "DONE" || state == "ERROR" {
                            let cached_args = self.pending_tool_args.remove(&call_id);
                            if self.seen_tools.insert(call_id) {
                                self.telemetry.total_tool_calls += 1;
                                *self
                                    .telemetry
                                    .tool_counts
                                    .entry(tool_name.clone())
                                    .or_insert(0) += 1;
                            }
                            let is_err = state == "ERROR" || err_msg.is_some();
                            let err_sig = err_msg
                                .map(str::to_owned)
                                .or_else(|| err_val.map(Value::to_string))
                                .unwrap_or_default();
                            let args_canon = if !params_canon.is_empty() {
                                params_canon
                            } else {
                                cached_args.unwrap_or_default()
                            };
                            return ParsedLineOutcome {
                                tool_event: Some(ParsedToolEvent {
                                    tool_name,
                                    args_canonical: args_canon,
                                    is_error: is_err,
                                    error_sig: err_sig,
                                }),
                                semantic_progress: !is_err,
                            };
                        }
                    }

                    return ParsedLineOutcome {
                        tool_event: None,
                        semantic_progress: false,
                    };
                }
                "result" => {
                    if let Some(result) = obj.get("result").and_then(Value::as_object) {
                        self.agy_exit.has_result_response |=
                            nonempty_text(result.get("response")).is_some();
                        if let Some(actions) = result.get("denied_actions").and_then(Value::as_array) {
                            self.agy_exit.denied_actions.extend(actions.iter().filter_map(|item| {
                                let action = nonempty_text(item.get("action"));
                                let display = nonempty_text(item.get("display_name"));
                                match (action, display) {
                                    (Some(action), Some(display)) => Some(format!("{action} ({display})")),
                                    _ => action.or(display).map(str::to_owned),
                                }
                            }));
                        }
                        if let Some(error) = agy_error_message(result.get("error")) {
                            self.agy_exit.result_error = Some(error.to_string());
                        } else if let Some(status) = nonempty_text(result.get("status")).filter(|s| {
                            !s.eq_ignore_ascii_case("SUCCESS") && !s.eq_ignore_ascii_case("OK")
                        }) {
                            self.agy_exit.result_error = Some(format!("Antigravity result status: {status:?}"));
                        }
                        if let Some(u_obj) = result.get("usage").and_then(Value::as_object) {
                            let next_usage = extract_agy_usage(u_obj);
                            if has_measured_usage(&next_usage) || self.telemetry.usage.is_none() {
                                self.usage_authoritative = true;
                                self.telemetry.usage = Some(next_usage);
                            }
                        }
                    }
                    return ParsedLineOutcome {
                        tool_event: None,
                        semantic_progress: true,
                    };
                }
                "error" => {
                    if let Some(message) = nonempty_text(obj.get("message"))
                        .or_else(|| agy_error_message(obj.get("error")))
                    {
                        self.agy_exit.top_errors.push(message.to_string());
                    }
                    return ParsedLineOutcome {
                        tool_event: None,
                        semantic_progress: false,
                    };
                }
                _ => {
                    return ParsedLineOutcome {
                        tool_event: None,
                        semantic_progress: false,
                    };
                }
            }
        }

        // Cursor stream-json events
        if event_type == "system" && obj.get("subtype").and_then(|v| v.as_str()) == Some("init") {
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        if event_type == "tool_call" {
            let call_id = obj
                .get("call_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    self.anon_counter += 1;
                    format!("cursor-{}", self.anon_counter)
                });
            let tool_name = extract_cursor_tool_name(obj);
            let args_canon = extract_cursor_tool_args(obj);
            let subtype = obj.get("subtype").and_then(|v| v.as_str()).unwrap_or("");
            if subtype == "completed" {
                let cached_args = self.pending_tool_args.remove(&call_id);
                if self.seen_tools.insert(call_id) {
                    self.telemetry.total_tool_calls += 1;
                    *self
                        .telemetry
                        .tool_counts
                        .entry(tool_name.clone())
                        .or_insert(0) += 1;
                }
                let (is_err, err_sig) = extract_cursor_tool_error(obj);
                return ParsedLineOutcome {
                    tool_event: Some(ParsedToolEvent {
                        tool_name,
                        args_canonical: if !args_canon.is_empty() {
                            args_canon
                        } else {
                            cached_args.unwrap_or_default()
                        },
                        is_error: is_err,
                        error_sig: err_sig,
                    }),
                    semantic_progress: !is_err,
                };
            }
            if !args_canon.is_empty() {
                if self.pending_tool_args.len() >= 1024 {
                    self.pending_tool_args.clear();
                }
                self.pending_tool_args.insert(call_id.clone(), args_canon);
            }
            if self.seen_tools.insert(call_id) {
                self.telemetry.total_tool_calls += 1;
                *self.telemetry.tool_counts.entry(tool_name).or_insert(0) += 1;
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        if event_type == "assistant" && obj.get("message").and_then(|v| v.as_object()).is_some() {
            if self.telemetry.model.is_none() {
                if let Some(m) = obj
                    .get("message")
                    .and_then(|v| v.as_object())
                    .and_then(|msg| msg.get("model"))
                    .and_then(|v| v.as_str())
                {
                    self.telemetry.model = Some(m.to_string());
                }
            }
            if let Some(call_id) = obj
                .get("model_call_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                self.bump_step_unique(&format!("cursor-call:{call_id}"));
            } else {
                self.telemetry.steps += 1;
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        if event_type != "result"
            && obj.get("usage").and_then(|v| v.as_object()).is_some()
            && !self.usage_authoritative
            && (event_type == "usage" || event_type == "model_call")
        {
            if let Some(u_obj) = obj.get("usage").and_then(|v| v.as_object()) {
                let call_id = obj
                    .get("model_call_id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| {
                        self.anon_counter += 1;
                        format!("cursor-usage-{}", self.anon_counter)
                    });
                if self.seen_usage_keys.insert(call_id.clone()) {
                    if let Some(mcid) = obj
                        .get("model_call_id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        self.bump_step_unique(&format!("cursor-call:{mcid}"));
                    }
                    let input = json_u64(u_obj.get("input_tokens").or_else(|| u_obj.get("inputTokens"))).unwrap_or(0);
                    let output = json_u64(u_obj.get("output_tokens").or_else(|| u_obj.get("outputTokens"))).unwrap_or(0);
                    let cache_read = json_u64(
                        u_obj
                            .get("cache_read_tokens")
                            .or_else(|| u_obj.get("cached_input_tokens"))
                            .or_else(|| u_obj.get("cacheReadTokens")),
                    );
                    let cache_write =
                        json_u64(u_obj.get("cache_write_tokens").or_else(|| u_obj.get("cacheWriteTokens")));
                    let total = json_u64(u_obj.get("total_tokens").or_else(|| u_obj.get("totalTokens")))
                        .unwrap_or(input + output);
                    self.add_usage(TokenUsage {
                        input_tokens: input,
                        output_tokens: output,
                        cache_read_tokens: cache_read,
                        cache_write_tokens: cache_write,
                        total_tokens: total,
                        ..Default::default()
                    });
                }
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        if event_type == "result" {
            if let Some(u_obj) = obj.get("usage").and_then(|v| v.as_object()) {
                let input = json_u64(u_obj.get("input_tokens").or_else(|| u_obj.get("inputTokens"))).unwrap_or(0);
                let output = json_u64(u_obj.get("output_tokens").or_else(|| u_obj.get("outputTokens"))).unwrap_or(0);
                let cache_read = json_u64(
                    u_obj
                        .get("cache_read_tokens")
                        .or_else(|| u_obj.get("cached_input_tokens"))
                        .or_else(|| u_obj.get("cacheReadTokens")),
                );
                let cache_write =
                    json_u64(u_obj.get("cache_write_tokens").or_else(|| u_obj.get("cacheWriteTokens")));
                let total = json_u64(u_obj.get("total_tokens").or_else(|| u_obj.get("totalTokens")))
                    .unwrap_or(input + output);
                let next_usage = TokenUsage {
                    input_tokens: input,
                    output_tokens: output,
                    cache_read_tokens: cache_read,
                    cache_write_tokens: cache_write,
                    total_tokens: total,
                    ..Default::default()
                };
                if has_measured_usage(&next_usage) || self.telemetry.usage.is_none() {
                    self.usage_authoritative = true;
                    self.telemetry.usage = Some(next_usage);
                }
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        // OpenCode events
        if event_type == "tool_use" && obj.get("part").and_then(|v| v.as_object()).is_some() {
            let part = obj.get("part").and_then(|v| v.as_object()).unwrap();
            let call_id = part
                .get("id")
                .or_else(|| part.get("callID"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    self.anon_counter += 1;
                    format!("oc-{}", self.anon_counter)
                });
            let tool_name = part
                .get("tool")
                .or_else(|| part.get("name"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("tool")
                .to_string();
            let state_obj = part.get("state").and_then(|v| v.as_object());
            let status = state_obj
                .and_then(|s| s.get("status"))
                .and_then(|v| v.as_str())
                .unwrap_or("completed");
            let args_canon = state_obj
                .and_then(|s| s.get("input"))
                .map(|v| v.to_string())
                .unwrap_or_default();

            if status == "pending" || status == "running" {
                if !args_canon.is_empty() {
                    if self.pending_tool_args.len() >= 1024 {
                        self.pending_tool_args.clear();
                    }
                    self.pending_tool_args.insert(call_id.clone(), args_canon);
                }
                if self.seen_tools.insert(call_id) {
                    self.telemetry.total_tool_calls += 1;
                    *self.telemetry.tool_counts.entry(tool_name).or_insert(0) += 1;
                }
                return ParsedLineOutcome {
                    tool_event: None,
                    semantic_progress: true,
                };
            }

            let cached_args = self.pending_tool_args.remove(&call_id);
            if self.seen_tools.insert(call_id) {
                self.telemetry.total_tool_calls += 1;
                *self
                    .telemetry
                    .tool_counts
                    .entry(tool_name.clone())
                    .or_insert(0) += 1;
            }
            let is_err = status == "error";
            let err_sig = if is_err {
                state_obj
                    .and_then(|s| s.get("error"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool_use error")
                    .to_string()
            } else {
                String::new()
            };
            return ParsedLineOutcome {
                tool_event: Some(ParsedToolEvent {
                    tool_name,
                    args_canonical: if !args_canon.is_empty() {
                        args_canon
                    } else {
                        cached_args.unwrap_or_default()
                    },
                    is_error: is_err,
                    error_sig: err_sig,
                }),
                semantic_progress: !is_err,
            };
        }

        if (event_type == "text" || event_type == "reasoning")
            && (obj.get("part").and_then(|v| v.as_object()).is_some()
                || obj.get("text").and_then(|v| v.as_str()).is_some())
        {
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        if event_type == "step_finish" {
            let part = obj.get("part").and_then(|v| v.as_object());
            if let Some(step_id) = part.and_then(|p| p.get("id")).and_then(|v| v.as_str()) {
                self.bump_step_unique(&format!("oc-step:{step_id}"));
            } else {
                self.telemetry.steps += 1;
            }
            let tokens = part
                .and_then(|p| p.get("tokens"))
                .and_then(|v| v.as_object())
                .or_else(|| obj.get("tokens").and_then(|v| v.as_object()));
            if let Some(t_obj) = tokens {
                if !self.usage_authoritative {
                    let usage_key = part
                        .and_then(|p| p.get("id"))
                        .and_then(|v| v.as_str())
                        .map(|id| format!("oc-step:{id}"))
                        .unwrap_or_else(|| {
                            self.anon_counter += 1;
                            format!("oc-usage-{}", self.anon_counter)
                        });
                    if self.seen_usage_keys.insert(usage_key) {
                        let input = json_u64(t_obj.get("input")).unwrap_or(0);
                        let output = json_u64(t_obj.get("output")).unwrap_or(0);
                        let reasoning = json_u64(t_obj.get("reasoning")).unwrap_or(0);
                        let cache = t_obj.get("cache").and_then(|v| v.as_object());
                        let cache_read = cache.and_then(|c| json_u64(c.get("read")));
                        let cache_write = cache.and_then(|c| json_u64(c.get("write")));
                        let total = json_u64(t_obj.get("total"))
                            .unwrap_or(input + output + reasoning + cache_read.unwrap_or(0) + cache_write.unwrap_or(0));
                        self.add_usage(TokenUsage {
                            input_tokens: input,
                            output_tokens: output + reasoning,
                            thinking_tokens: (reasoning > 0).then_some(reasoning),
                            cache_read_tokens: cache_read,
                            cache_write_tokens: cache_write,
                            total_tokens: total,
                        });
                    }
                }
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        // ZeroGrok ACP runner normalized events
        if event_type == "acp_session" {
            if self.native_session_id.is_none() {
                if let Some(sid) = obj
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .filter(|s| crate::native_bin::is_valid_session_id(s))
                {
                    self.native_session_id = Some(sid.to_string());
                }
            }
            if let Some(m) = obj.get("model").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                self.telemetry.model = Some(m.to_string());
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        if event_type == "acp_text" || event_type == "acp_thought" {
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        if event_type == "acp_tool_start" {
            let call_id = obj
                .get("callId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    self.anon_counter += 1;
                    format!("acp-{}", self.anon_counter)
                });
            let tool_name = obj
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("tool")
                .to_string();
            if self.seen_tools.insert(call_id) {
                self.telemetry.total_tool_calls += 1;
                *self.telemetry.tool_counts.entry(tool_name).or_insert(0) += 1;
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        if event_type == "acp_tool_end" {
            let call_id = obj
                .get("callId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    self.anon_counter += 1;
                    format!("acp-{}", self.anon_counter)
                });
            let tool_name = obj
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("tool")
                .to_string();
            if self.seen_tools.insert(call_id) {
                self.telemetry.total_tool_calls += 1;
                *self
                    .telemetry
                    .tool_counts
                    .entry(tool_name.clone())
                    .or_insert(0) += 1;
            }
            let is_err = obj.get("isError").and_then(|v| v.as_bool()).unwrap_or(false);
            return ParsedLineOutcome {
                tool_event: Some(ParsedToolEvent {
                    tool_name,
                    args_canonical: String::new(),
                    is_error: is_err,
                    error_sig: if is_err { "acp_tool_error".to_string() } else { String::new() },
                }),
                semantic_progress: !is_err,
            };
        }

        if event_type == "acp_usage" || event_type == "acp_result" {
            if event_type == "acp_result" {
                if let Some(sid) = obj.get("sessionId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    self.bump_step_unique(&format!("acp-turn:{sid}"));
                } else {
                    self.telemetry.steps += 1;
                }
            }
            if let Some(u_obj) = obj.get("usage").and_then(|v| v.as_object()) {
                let input = json_u64(u_obj.get("inputTokens")).unwrap_or(0);
                let output = json_u64(u_obj.get("outputTokens")).unwrap_or(0);
                let thinking = json_u64(u_obj.get("thinkingTokens")).unwrap_or(0);
                let cache_read = json_u64(u_obj.get("cacheReadTokens")).filter(|c| *c > 0);
                let total = json_u64(u_obj.get("totalTokens")).unwrap_or(input + output);
                let next_usage = TokenUsage {
                    input_tokens: input,
                    output_tokens: output,
                    thinking_tokens: (thinking > 0).then_some(thinking),
                    cache_read_tokens: cache_read,
                    cache_write_tokens: None,
                    total_tokens: total,
                };
                if event_type == "acp_result" {
                    if has_measured_usage(&next_usage) || self.telemetry.usage.is_none() {
                        self.usage_authoritative = true;
                        self.telemetry.usage = Some(next_usage);
                    }
                } else if has_measured_usage(&next_usage) && !self.usage_authoritative {
                    self.telemetry.usage = Some(next_usage);
                }
            }
            return ParsedLineOutcome {
                tool_event: None,
                semantic_progress: true,
            };
        }

        ParsedLineOutcome {
            tool_event: None,
            semantic_progress: false,
        }
    }

    fn bump_step_unique(&mut self, key: &str) {
        if self.seen_steps.insert(key.to_string()) {
            self.telemetry.steps += 1;
        }
    }

    fn add_usage(&mut self, delta: TokenUsage) {
        let cur = self.telemetry.usage.get_or_insert_with(TokenUsage::default);
        cur.input_tokens += delta.input_tokens;
        cur.output_tokens += delta.output_tokens;
        cur.total_tokens += delta.total_tokens;
        if let Some(t) = delta.thinking_tokens {
            cur.thinking_tokens = Some(cur.thinking_tokens.unwrap_or(0) + t);
        }
        if let Some(c) = delta.cache_read_tokens {
            cur.cache_read_tokens = Some(cur.cache_read_tokens.unwrap_or(0) + c);
        }
        if let Some(cw) = delta.cache_write_tokens {
            cur.cache_write_tokens = Some(cur.cache_write_tokens.unwrap_or(0) + cw);
        }
    }
}

/// Computes deterministic blake3 hex digest of a binary file so `zerogrokd` and Node agree on build identity.
pub fn compute_binary_build_id(path: &std::path::Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    Some(blake3::hash(&bytes).to_hex().to_string())
}

pub fn cached_current_exe_build_id() -> Option<&'static str> {
    static BUILD_ID: OnceLock<Option<String>> = OnceLock::new();
    BUILD_ID
        .get_or_init(|| std::env::current_exe().ok().and_then(|p| compute_binary_build_id(&p)))
        .as_deref()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::guardrail::{DualLivenessWatchdog, ThrashDetector};

    #[test]
    fn parses_agy_cursor_and_opencode_semantic_progress_and_errors() {
        // Top-level conversation_id on agy init must populate native_session_id.
        let mut top_acc = TelemetryAccumulator::default();
        top_acc.ingest_line(r#"{"event":"init","conversation_id":"conv-top-agy-1","init":{"model":"gemini-4-carbon-high"}}"#);
        assert_eq!(top_acc.native_session_id.as_deref(), Some("conv-top-agy-1"));

        let mut acc = TelemetryAccumulator::default();

        // 1. Antigravity init + active/done tools + streaming agent_response + authoritative result
        let init_out = acc.ingest_line(r#"{"event":"init","init":{"session_id":"sess-agy-1","model":"gemini-4-neon-xhigh"}}"#);
        assert!(init_out.semantic_progress);
        assert_eq!(acc.native_session_id.as_deref(), Some("sess-agy-1"));
        assert_eq!(acc.telemetry.model.as_deref(), Some("gemini-4-neon-xhigh"));

        let active_tool = acc.ingest_line(r#"{"event":"step_update","step_update":{"step_index":1,"step_type":"tool","state":"ACTIVE","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"src/a.ts"}}}}"#);
        assert!(active_tool.semantic_progress);
        assert!(active_tool.tool_event.is_none());

        let done_tool = acc.ingest_line(r#"{"event":"step_update","step_update":{"step_index":1,"step_type":"tool","state":"DONE","tool_name":"read_file","tool_info":{"name":"read_file"}}}"#);
        assert!(done_tool.semantic_progress);
        assert!(!done_tool.tool_event.as_ref().unwrap().is_error);

        let err_tool = acc.ingest_line(r#"{"event":"step_update","step_update":{"step_index":2,"step_type":"tool","state":"ERROR","tool_name":"edit_file","tool_info":{"name":"edit_file","parameters":{"Path":"src/a.ts"},"error":{"message":"Target not found"}}}}"#);
        assert!(!err_tool.semantic_progress);
        assert!(err_tool.tool_event.as_ref().unwrap().is_error);
        assert_eq!(err_tool.tool_event.as_ref().unwrap().error_sig, "Target not found");

        let msg_active = acc.ingest_line(r#"{"event":"step_update","step_update":{"step_index":3,"step_type":"agent_response","state":"ACTIVE","text_delta":"Working..."}}"#);
        assert!(msg_active.semantic_progress);

        let msg_done = acc.ingest_line(r#"{"event":"step_update","step_update":{"step_index":3,"step_type":"agent_response","state":"DONE","usage":{"input_tokens":100,"output_tokens":20,"thinking_tokens":10,"total_tokens":130}}}"#);
        assert!(msg_done.semantic_progress);
        assert_eq!(acc.telemetry.steps, 1);

        let agy_res = acc.ingest_line(r#"{"event":"result","result":{"status":"SUCCESS","usage":{"input_tokens":200,"output_tokens":40,"thinking_tokens":10,"total_tokens":250}}}"#);
        assert!(agy_res.semantic_progress);
        // Authoritative result must overwrite rather than sum step_update(130) + result(250).
        assert_eq!(acc.telemetry.usage.as_ref().unwrap().total_tokens, 250);
        assert_eq!(acc.telemetry.total_tool_calls, 2);

        // 2. Cursor events & OpenCode events
        let mut c_acc = TelemetryAccumulator::default();
        assert!(c_acc.ingest_line(r#"{"type":"system","subtype":"init"}"#).semantic_progress);
        assert!(c_acc.ingest_line(r#"{"type":"tool_call","call_id":"c1","tool_call":{"readToolCall":{"args":{"path":"x.ts"}}}}"#).semantic_progress);
        let c_done = c_acc.ingest_line(r#"{"type":"tool_call","subtype":"completed","call_id":"c1","tool_call":{"readToolCall":{"result":{"error":"ENOENT"}}}}"#);
        assert!(!c_done.semantic_progress);
        assert!(c_done.tool_event.unwrap().is_error);
        assert!(c_acc.ingest_line(r#"{"type":"assistant","model_call_id":"mc1","message":{"model":"gpt-5"}}"#).semantic_progress);
        assert!(c_acc.ingest_line(r#"{"type":"result","usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}"#).semantic_progress);

        let mut o_acc = TelemetryAccumulator::default();
        assert!(o_acc.ingest_line(r#"{"type":"tool_use","part":{"id":"p1","tool":"bash","state":{"status":"running","input":{"command":"ls"}}}}"#).semantic_progress);
        let o_err = o_acc.ingest_line(r#"{"type":"tool_use","part":{"id":"p1","tool":"bash","state":{"status":"error","error":"exit 2"}}}"#);
        assert!(!o_err.semantic_progress);
        assert!(o_err.tool_event.unwrap().is_error);
        assert!(o_acc.ingest_line(r#"{"type":"reasoning","text":"thinking"}"#).semantic_progress);
        assert!(o_acc.ingest_line(r#"{"type":"step_finish","part":{"id":"sf1","tokens":{"input":3,"output":4,"reasoning":1}}}"#).semantic_progress);
        assert_eq!(o_acc.telemetry.usage.as_ref().unwrap().output_tokens, 5);
    }

    #[test]
    fn agy_tool_progress_resets_semantic_watchdog_and_feeds_thrash_detector() {
        let mut acc = TelemetryAccumulator::default();
        let mut watchdog = DualLivenessWatchdog::new(150, 120);
        let mut thrash = ThrashDetector::default();

        std::thread::sleep(std::time::Duration::from_millis(60));
        let out = acc.ingest_line(r#"{"event":"step_update","step_update":{"step_index":1,"step_type":"tool","state":"ACTIVE","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"foo.ts"}}}}"#);
        assert!(out.semantic_progress);
        watchdog.touch_semantic();
        std::thread::sleep(std::time::Duration::from_millis(70));
        // Total elapsed ~130ms > 120ms semantic_timeout, yet semantic clock was reset at 60ms -> still alive!
        assert!(watchdog.check(false).is_none());

        // 3 identical failing edit_file calls under agy MUST trip ThrashDetected.
        for idx in 1..=3 {
            let line = format!(
                r#"{{"event":"step_update","step_update":{{"step_index":{idx},"step_type":"tool","state":"ERROR","tool_name":"edit_file","tool_info":{{"name":"edit_file","parameters":{{"Path":"foo.ts"}},"error":{{"message":"mismatch"}}}}}}}}"#
            );
            let parsed = acc.ingest_line(&line);
            let tripped = parsed.tool_event.as_ref().and_then(|ev| thrash.observe(ev));
            if idx < 3 {
                assert!(tripped.is_none());
            } else {
                assert!(matches!(tripped, Some(zerogrok_proto::GuardrailTrip::ThrashDetected { .. })));
            }
        }
    }

    #[test]
    fn parses_acp_events_thinking_tokens_is_replay_and_unicode_line_separators() {
        let mut acc = TelemetryAccumulator::default();
        // Historical replay frame must be ignored.
        let replay = acc.ingest_line(r#"{"type":"acp_tool_start","callId":"old1","name":"write","isReplay":true}"#);
        assert!(!replay.semantic_progress);
        assert_eq!(acc.telemetry.total_tool_calls, 0);

        assert!(acc.ingest_line(r#"{"type":"acp_session","sessionId":"sess-acp-1","model":"gemini-4-neon-high"}"#).semantic_progress);
        assert_eq!(acc.native_session_id.as_deref(), Some("sess-acp-1"));
        assert_eq!(acc.telemetry.model.as_deref(), Some("gemini-4-neon-high"));

        assert!(acc.ingest_line(r#"{"type":"acp_tool_start","callId":"t1","name":"read_file","kind":"read"}"#).semantic_progress);
        assert!(acc.ingest_line(r#"{"type":"acp_tool_end","callId":"t1","name":"read_file","isError":false}"#).semantic_progress);
        assert!(acc.ingest_line(r#"{"type":"acp_result","sessionId":"sess-acp-1","usage":{"inputTokens":100,"outputTokens":80,"thinkingTokens":30,"cacheReadTokens":60,"totalTokens":180}}"#).semantic_progress);
        let usage = acc.telemetry.usage.as_ref().unwrap();
        assert_eq!(usage.thinking_tokens, Some(30));
        assert_eq!(usage.cache_read_tokens, Some(60));
        assert_eq!(usage.total_tokens, 180);

        // ByteLineScanner must split strictly on `\n` and keep U+2028/U+2029 inside JSON intact.
        let mut scanner = ByteLineScanner::new(64 * 1024);
        let mut lines = Vec::new();
        let payload = "{\"type\":\"acp_text\",\"text\":\"a\u{2028}b\u{2029}c\"}\n".as_bytes();
        scanner.push(payload, |l| lines.push(l.to_string()));
        assert_eq!(lines.len(), 1);
        assert!(serde_json::from_str::<Value>(&lines[0]).is_ok());
    }
}
