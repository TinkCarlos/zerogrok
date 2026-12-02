const READ_ONLY_TOOLS = new Set(['read', 'grep', 'find', 'ls']);

interface ToolCallEvent {
  toolName?: unknown;
}

interface ToolCallDecision {
  block: true;
  reason: string;
  terminate: true;
}

interface PiExtensionApi {
  on(
    event: 'tool_call',
    handler: (event: ToolCallEvent) => Promise<ToolCallDecision | void>,
  ): void;
}

function readAllowedBridgeTools(): Set<string> {
  const raw = process.env.PI_BOT_ALLOWED_BRIDGE_TOOLS ?? '';
  delete process.env.PI_BOT_ALLOWED_BRIDGE_TOOLS;
  const out = new Set<string>();
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (trimmed.startsWith('mcp__zerogrok__')) {
      out.add(trimmed);
    }
  }
  return out;
}

function consumePermissionMode(): string | undefined {
  const raw = process.env.PI_BOT_PERMISSION_MODE;
  if (raw === undefined) return undefined;
  delete process.env.PI_BOT_PERMISSION_MODE;
  return raw;
}

export default function piAskGuard(pi: PiExtensionApi): void {
  let cachedAllowedTools: Set<string> | undefined;
  let cachedMode = consumePermissionMode();
  const getAllowedTools = (): Set<string> => {
    if (cachedAllowedTools && !process.env.PI_BOT_ALLOWED_BRIDGE_TOOLS) {
      return cachedAllowedTools;
    }
    const next = readAllowedBridgeTools();
    if (next.size > 0 || !cachedAllowedTools) {
      cachedAllowedTools = next;
    }
    return cachedAllowedTools;
  };

  pi.on('tool_call', async (event) => {
    const nextMode = consumePermissionMode();
    if (nextMode !== undefined) {
      cachedMode = nextMode;
    }
    const mode = cachedMode ?? 'ask';
    const allowedBridgeTools = getAllowedTools();
    const toolName =
      typeof event?.toolName === 'string' && event.toolName.trim()
        ? event.toolName.trim()
        : 'unknown';

    if (mode === 'chat') {
      return {
        block: true,
        reason: `[CHAT_TOOL_BLOCKED] Tool "${toolName}" is blocked in chat mode.`,
        terminate: true,
      };
    }

    if (mode === 'plan') {
      if (READ_ONLY_TOOLS.has(toolName) || allowedBridgeTools.has(toolName)) return;
      return {
        block: true,
        reason: `[PLAN_WRITE_BLOCKED] Tool "${toolName}" is blocked in plan mode (read-only).`,
        terminate: true,
      };
    }

    if (mode === 'ask') {
      if (READ_ONLY_TOOLS.has(toolName) || allowedBridgeTools.has(toolName)) return;
      return {
        block: true,
        reason: `[ASK_APPROVAL_REQUIRED] Tool "${toolName}" requires explicit user approval in ask mode.`,
        terminate: true,
      };
    }

    return {
      block: true,
      reason: `[UNKNOWN_MODE_BLOCKED] Tool "${toolName}" is blocked because permission mode "${mode}" is not permitted in pi-ask-guard.`,
      terminate: true,
    };
  });
}
