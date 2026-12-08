import type { AgentType } from '../shared/types.ts';

type ProviderGroup = 'openai' | 'anthropic' | 'google' | 'cursor';

const PROVIDER_ENV_GROUPS: Record<ProviderGroup, readonly string[]> = {
  openai: [
    'OPENAI_API_KEY',
    'OPENAI_ORG_ID',
    'OPENAI_PROJECT',
    'OPENAI_BASE_URL',
    'CODEX_API_KEY',
    'AZURE_OPENAI_API_KEY',
    'AZURE_OPENAI_ENDPOINT',
  ],
  anthropic: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
  ],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'VERTEX_API_KEY'],
  cursor: ['CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN'],
};

const OTHER_PROVIDER_ENV_KEYS: readonly string[] = [
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'XAI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'COHERE_API_KEY',
  'PERPLEXITY_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'REPLICATE_API_TOKEN',
  'HF_TOKEN',
  'HUGGING_FACE_HUB_TOKEN',
  'DASHSCOPE_API_KEY',
  'ZHIPU_API_KEY',
  'MOONSHOT_API_KEY',
  'MINIMAX_API_KEY',
  'ARK_API_KEY',
  'SILICONFLOW_API_KEY',
];

const VENDOR_SECRET_PATTERN =
  /^(OPENAI|ANTHROPIC|CLAUDE|GEMINI|CURSOR|CODEX|OPENROUTER|DEEPSEEK|MISTRAL|COHERE|GROQ|XAI|PERPLEXITY|TOGETHER|FIREWORKS|DASHSCOPE|ZHIPU|MOONSHOT|MINIMAX|ARK|SILICONFLOW|VERTEX)_[A-Z0-9_]*(KEY|TOKEN|SECRET)$/i;

const MODEL_PREFIX_TO_KEYS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^(openai|codex|gpt|o[134])(\/|-|$)/i, PROVIDER_ENV_GROUPS.openai],
  [/^(anthropic|claude)(\/|-|$)/i, PROVIDER_ENV_GROUPS.anthropic],
  [/^(google|gemini|gemini-app|vertex)(\/|-|$)/i, PROVIDER_ENV_GROUPS.google],
  [/^cursor(\/|-|$)/i, PROVIDER_ENV_GROUPS.cursor],
  [/^openrouter(\/|$)/i, ['OPENROUTER_API_KEY']],
  [/^deepseek(\/|-|$)/i, ['DEEPSEEK_API_KEY']],
  [/^(xai|grok)(\/|-|$)/i, ['XAI_API_KEY']],
  [/^groq(\/|$)/i, ['GROQ_API_KEY']],
  [/^mistral(\/|-|$)/i, ['MISTRAL_API_KEY']],
  [/^cohere(\/|-|$)/i, ['COHERE_API_KEY']],
  [/^perplexity(\/|$)/i, ['PERPLEXITY_API_KEY']],
  [/^together(\/|$)/i, ['TOGETHER_API_KEY']],
  [/^fireworks(\/|$)/i, ['FIREWORKS_API_KEY']],
  [/^(dashscope|qwen)(\/|-|$)/i, ['DASHSCOPE_API_KEY']],
  [/^(zhipu|glm)(\/|-|$)/i, ['ZHIPU_API_KEY']],
  [/^(moonshot|kimi)(\/|-|$)/i, ['MOONSHOT_API_KEY']],
  [/^minimax(\/|-|$)/i, ['MINIMAX_API_KEY']],
  [/^ark(\/|$)/i, ['ARK_API_KEY']],
  [/^siliconflow(\/|$)/i, ['SILICONFLOW_API_KEY']],
];

function resolveAllowedProviderKeys(
  agent: AgentType | string,
  model?: string,
  cliCommand?: string,
): Set<string> | undefined {
  if (agent === 'codex') return new Set(PROVIDER_ENV_GROUPS.openai);
  if (agent === 'antigravity') return new Set(PROVIDER_ENV_GROUPS.google);
  if (agent === 'cursor') return new Set(PROVIDER_ENV_GROUPS.cursor);
  if (agent === 'claude') return new Set(PROVIDER_ENV_GROUPS.anthropic);

  if (agent === 'acp') {
    const rawCmd = (cliCommand ?? '').trim();
    const firstToken =
      (rawCmd.startsWith('"') || rawCmd.startsWith("'")) && rawCmd.indexOf(rawCmd[0], 1) > 0
        ? rawCmd.slice(1, rawCmd.indexOf(rawCmd[0], 1))
        : (rawCmd.split(/\s+/)[0] ?? '');
    const cmdName = firstToken.toLowerCase().split(/[\\/]/).pop() ?? '';
    if (
      !cmdName ||
      cmdName === 'agy' ||
      cmdName.startsWith('antigravity') ||
      cmdName === 'gemini' ||
      cmdName.startsWith('gemini-')
    ) {
      return new Set(PROVIDER_ENV_GROUPS.google);
    }
    if (cmdName.includes('claude')) return new Set(PROVIDER_ENV_GROUPS.anthropic);
    if (cmdName.includes('cursor')) return new Set(PROVIDER_ENV_GROUPS.cursor);
    if (cmdName.includes('codex')) return new Set(PROVIDER_ENV_GROUPS.openai);
  }

  const trimmedModel = model?.trim() ?? '';
  if (!trimmedModel) {
    // When a multi-provider CLI (pi/opencode/generic acp) runs with default model,
    // keep its configured env intact except explicitly unrelated cursor/codex/claude tokens?
    // Conservative: return undefined when provider cannot be inferred to avoid breaking default configs.
    return undefined;
  }

  // Bare slugs on `pi` (without `provider/` prefix) route through Cursor-backed models (`PI_CURSOR_CONTEXT`).
  if (agent === 'pi' && !trimmedModel.includes('/')) {
    return new Set(PROVIDER_ENV_GROUPS.cursor);
  }

  for (const [pattern, keys] of MODEL_PREFIX_TO_KEYS) {
    if (pattern.test(trimmedModel)) {
      return new Set(keys);
    }
  }
  return undefined;
}

/**
 * Collects third-party provider credential env keys that do not belong to the target engine/model,
 * so child shell/tool executions cannot accidentally inherit unrelated host provider secrets.
 */
export function collectCrossProviderScrubEnvKeys(opts: {
  agent: AgentType | string;
  model?: string;
  cliCommand?: string;
  sourceEnv?: NodeJS.ProcessEnv;
  explicitEnvKeys?: Iterable<string>;
}): string[] {
  const allowedKeys = resolveAllowedProviderKeys(opts.agent, opts.model, opts.cliCommand);
  if (!allowedKeys) return [];

  const explicit = new Set(opts.explicitEnvKeys ?? []);
  const scrub = new Set<string>();

  const addIfDisallowed = (key: string): void => {
    if (!allowedKeys.has(key) && !explicit.has(key)) {
      scrub.add(key);
    }
  };

  for (const groupKeys of Object.values(PROVIDER_ENV_GROUPS)) {
    for (const key of groupKeys) addIfDisallowed(key);
  }
  for (const key of OTHER_PROVIDER_ENV_KEYS) {
    addIfDisallowed(key);
  }
  if (opts.sourceEnv) {
    for (const key of Object.keys(opts.sourceEnv)) {
      if (VENDOR_SECRET_PATTERN.test(key)) {
        addIfDisallowed(key);
      }
    }
  }

  return Array.from(scrub).sort();
}
