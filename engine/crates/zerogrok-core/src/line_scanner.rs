//! Streaming 16 MiB JSONL scanner & Codex/Pi/ZeroGrok telemetry accumulator
//! (eliminates 64 KiB silent line drops & `0 tok / 0 tools / 0 steps` loss).

use serde_json::Value;
use std::collections::{HashMap, HashSet};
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

pub struct TelemetryAccumulator {
    pub telemetry: RunTelemetry,
    pub native_session_id: Option<String>,
    has_wave_in_turn: bool,
    turn_has_step: bool,
    seen_tools: HashSet<String>,
    pending_tool_args: HashMap<String, String>,
}

impl Default for TelemetryAccumulator {
    fn default() -> Self {
        Self {
            telemetry: RunTelemetry::default(),
            native_session_id: None,
            has_wave_in_turn: false,
            turn_has_step: false,
            seen_tools: HashSet::new(),
            pending_tool_args: HashMap::new(),
        }
    }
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
                        cache_write_tokens: None,
                        total_tokens: total,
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
                    });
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

    fn add_usage(&mut self, delta: TokenUsage) {
        let cur = self.telemetry.usage.get_or_insert_with(TokenUsage::default);
        cur.input_tokens += delta.input_tokens;
        cur.output_tokens += delta.output_tokens;
        cur.total_tokens += delta.total_tokens;
        if let Some(c) = delta.cache_read_tokens {
            cur.cache_read_tokens = Some(cur.cache_read_tokens.unwrap_or(0) + c);
        }
        if let Some(cw) = delta.cache_write_tokens {
            cur.cache_write_tokens = Some(cur.cache_write_tokens.unwrap_or(0) + cw);
        }
    }
}
