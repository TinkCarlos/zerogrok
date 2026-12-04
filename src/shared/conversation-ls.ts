const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const RAW_LOOPBACK_ADDR_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const SAFE_ERR_CODE_RE = /^[A-Z0-9_]{1,40}$/;

const DEFAULT_TIMEOUT_MS = 1_200;
const DEFAULT_LIST_PAGE_SIZE = 100;

export type LsFetchResult<T> =
  | ({ ok: true } & T)
  | { ok: false; status?: number; error: string };

export function normalizeSingleLine(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.replace(/\s+/g, ' ').trim();
  return normalized || undefined;
}

export function parseLoopbackLsOrigin(rawAddress: string | undefined): {
  origin?: string;
  invalidReason?: string;
} {
  const trimmed = rawAddress?.trim() ?? '';
  if (!trimmed) return {};
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return { invalidReason: 'invalid_ls_address' };
  }

  let withoutScheme = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    if (!/^http:\/\//i.test(trimmed)) {
      return { invalidReason: 'non_loopback_address' };
    }
    withoutScheme = trimmed.slice('http://'.length);
  }
  if (withoutScheme.endsWith('/')) {
    withoutScheme = withoutScheme.slice(0, -1);
  }
  if (!RAW_LOOPBACK_ADDR_RE.test(withoutScheme)) {
    return { invalidReason: 'non_loopback_address' };
  }

  let parsed: URL;
  try {
    parsed = new URL(`http://${withoutScheme}`);
  } catch {
    return { invalidReason: 'invalid_ls_address' };
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return { invalidReason: 'non_loopback_address' };
  }
  return { origin: parsed.origin };
}

export function resolveLoopbackLsEndpoint(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): { origin?: string; token?: string; invalidReason?: string } {
  const rawAddr = env.ANTIGRAVITY_LS_ADDRESS;
  const token = env.ANTIGRAVITY_CSRF_TOKEN?.trim() || undefined;
  const { origin, invalidReason } = parseLoopbackLsOrigin(rawAddr);
  if (invalidReason) return { invalidReason };
  if (!origin || !token) return {};
  return { origin, token };
}

interface RawConversationRecord {
  id?: unknown;
  conversationId?: unknown;
  annotations?: { title?: unknown } | null;
  state?: { summary?: unknown } | null;
}

function extractConversationId(conv: unknown): string | undefined {
  if (!conv || typeof conv !== 'object') return undefined;
  const record = conv as RawConversationRecord;
  if (typeof record.id === 'string' && record.id.trim()) return record.id.trim();
  if (typeof record.conversationId === 'string' && record.conversationId.trim()) return record.conversationId.trim();
  return undefined;
}

function extractConversationTitle(conv: unknown): string | undefined {
  if (!conv || typeof conv !== 'object') return undefined;
  const record = conv as RawConversationRecord;
  return normalizeSingleLine(record.annotations?.title) || normalizeSingleLine(record.state?.summary);
}

function extractSafeErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === 'string' && SAFE_ERR_CODE_RE.test(direct)) return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === 'string' && SAFE_ERR_CODE_RE.test(causeCode)) return causeCode;
  }
  return undefined;
}

async function postConnectJson(
  fetchImpl: typeof fetch,
  url: string,
  body: unknown,
  csrfToken: string,
  timeoutMs: number,
): Promise<LsFetchResult<{ data: unknown }>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, status: response.status, error: `HTTP ${response.status}` };
    }
    try {
      const data = await response.json();
      return { ok: true, data };
    } catch {
      return { ok: false, error: 'invalid_json' };
    }
  } catch (err) {
    if (
      controller.signal.aborted ||
      (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
    ) {
      return { ok: false, error: 'timeout' };
    }
    const code = extractSafeErrorCode(err);
    return { ok: false, error: code ? `network_error:${code}` : 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchConversationListTitles(
  origin: string,
  csrfToken: string,
  options: { fetchImpl?: typeof fetch; pageSize?: number; timeoutMs?: number } = {},
): Promise<LsFetchResult<{ titles: Map<string, string> }>> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const pageSize = options.pageSize ?? DEFAULT_LIST_PAGE_SIZE;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const res = await postConnectJson(
    fetchImpl,
    `${origin}/product.v1.ConversationService/ListConversations`,
    { pageSize, includeArchived: true },
    csrfToken,
    timeoutMs,
  );
  if (!res.ok) return res;
  if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
    return { ok: false, error: 'invalid_json' };
  }
  const rawConversations = (res.data as { conversations?: unknown }).conversations;
  if (rawConversations !== undefined && !Array.isArray(rawConversations)) {
    return { ok: false, error: 'invalid_json' };
  }
  const titles = new Map<string, string>();
  for (const conv of rawConversations ?? []) {
    const id = extractConversationId(conv);
    const title = extractConversationTitle(conv);
    if (id && title) titles.set(id, title);
  }
  return { ok: true, titles };
}

export async function fetchConversationTitle(
  origin: string,
  csrfToken: string,
  conversationId: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<LsFetchResult<{ title?: string }>> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const res = await postConnectJson(
    fetchImpl,
    `${origin}/product.v1.ConversationService/GetConversation`,
    { conversationId },
    csrfToken,
    timeoutMs,
  );
  if (!res.ok) return res;
  if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
    return { ok: false, error: 'invalid_json' };
  }
  const payload = res.data as { conversation?: unknown };
  const conv = payload.conversation && typeof payload.conversation === 'object'
    ? payload.conversation
    : res.data;
  return { ok: true, title: extractConversationTitle(conv) };
}
