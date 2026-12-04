import {
  fetchConversationListTitles,
  fetchConversationTitle,
  normalizeSingleLine,
  parseLoopbackLsOrigin,
  resolveLoopbackLsEndpoint,
} from '../shared/conversation-ls.ts';

export { normalizeSingleLine, parseLoopbackLsOrigin };

export interface ConversationTitleDiagnostics {
  envAvailable: boolean;
  enabled: boolean;
  cachedCount: number;
  lastFetchOk: boolean | null;
  lastError?: string;
}

export interface ResolveTitlesOptions {
  hookTitleFallback?: (convId: string) => string | undefined;
}

export interface ConversationTitleResolverLike {
  resolveTitles(
    conversationIds: readonly string[],
    options?: ResolveTitlesOptions,
  ): Promise<Map<string, string>>;
  getDiagnostics?: () => ConversationTitleDiagnostics;
}

export interface ConversationTitleResolverOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  enabled?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  listTtlMs?: number;
  negativeTtlMs?: number;
  listTimeoutMs?: number;
  getTimeoutMs?: number;
  maxMissingFetch?: number;
  listPageSize?: number;
}

const DEFAULT_LIST_TTL_MS = 20_000;
const DEFAULT_NEGATIVE_TTL_MS = 60_000;
const DEFAULT_LIST_TIMEOUT_MS = 1_500;
const DEFAULT_GET_TIMEOUT_MS = 1_200;
const DEFAULT_MAX_MISSING_FETCH = 12;
const DEFAULT_LIST_PAGE_SIZE = 100;

export class ConversationTitleResolver implements ConversationTitleResolverLike {
  private readonly env: NodeJS.ProcessEnv | Record<string, string | undefined>;
  private readonly enabled: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly listTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly listTimeoutMs: number;
  private readonly getTimeoutMs: number;
  private readonly maxMissingFetch: number;
  private readonly listPageSize: number;

  private readonly titleCache = new Map<string, string>();
  private readonly missingCache = new Map<string, number>();
  private readonly getInFlight = new Map<string, Promise<string | undefined>>();
  private listFetchedAtMs: number | null = null;
  private listInFlight: Promise<boolean> | undefined;
  private lastFetchOk: boolean | null = null;
  private lastError: string | undefined;

  constructor(options: ConversationTitleResolverOptions = {}) {
    this.env = options.env ?? process.env;
    this.enabled = options.enabled ?? true;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    this.listTtlMs = options.listTtlMs ?? DEFAULT_LIST_TTL_MS;
    this.negativeTtlMs = options.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;
    this.listTimeoutMs = options.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
    this.getTimeoutMs = options.getTimeoutMs ?? DEFAULT_GET_TIMEOUT_MS;
    this.maxMissingFetch = options.maxMissingFetch ?? DEFAULT_MAX_MISSING_FETCH;
    this.listPageSize = options.listPageSize ?? DEFAULT_LIST_PAGE_SIZE;
  }

  private resolveEndpoint(): { origin?: string; token?: string; invalidReason?: string } {
    return resolveLoopbackLsEndpoint(this.env);
  }

  private async refreshList(origin: string, token: string): Promise<boolean> {
    if (this.listInFlight) return this.listInFlight;

    const promise = (async () => {
      const res = await fetchConversationListTitles(origin, token, {
        fetchImpl: this.fetchImpl,
        pageSize: this.listPageSize,
        timeoutMs: this.listTimeoutMs,
      });
      if (!res.ok) {
        this.lastFetchOk = false;
        this.lastError = res.error;
        return false;
      }
      for (const [id, title] of res.titles) {
        this.titleCache.set(id, title);
        this.missingCache.delete(id);
      }
      this.listFetchedAtMs = this.now();
      this.lastFetchOk = true;
      this.lastError = undefined;
      return true;
    })().finally(() => {
      this.listInFlight = undefined;
    });

    this.listInFlight = promise;
    return promise;
  }

  private async fetchSingleConversation(
    origin: string,
    token: string,
    convId: string,
  ): Promise<string | undefined> {
    const existing = this.getInFlight.get(convId);
    if (existing) return existing;

    const promise = (async () => {
      const res = await fetchConversationTitle(origin, token, convId, {
        fetchImpl: this.fetchImpl,
        timeoutMs: this.getTimeoutMs,
      });
      if (!res.ok) {
        this.missingCache.set(convId, this.now() + this.negativeTtlMs);
        if (res.status !== 404) {
          this.lastFetchOk = false;
          this.lastError = res.error;
        }
        return undefined;
      }
      if (res.title) {
        this.titleCache.set(convId, res.title);
        this.missingCache.delete(convId);
        return res.title;
      }
      this.missingCache.set(convId, this.now() + this.negativeTtlMs);
      return undefined;
    })().finally(() => {
      this.getInFlight.delete(convId);
    });

    this.getInFlight.set(convId, promise);
    return promise;
  }

  async resolveTitles(
    conversationIds: readonly string[],
    options?: ResolveTitlesOptions,
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of conversationIds) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      uniqueIds.push(id);
    }
    if (uniqueIds.length === 0) return result;

    if (this.enabled) {
      const endpoint = this.resolveEndpoint();
      if (endpoint.invalidReason) {
        this.lastFetchOk = false;
        this.lastError = endpoint.invalidReason;
      } else if (endpoint.origin && endpoint.token) {
        const listFresh = this.listFetchedAtMs !== null && (this.now() - this.listFetchedAtMs) < this.listTtlMs;
        const listOk = listFresh ? true : await this.refreshList(endpoint.origin, endpoint.token);
        if (listOk && this.maxMissingFetch > 0) {
          const nowMs = this.now();
          const missingIds: string[] = [];
          for (const id of uniqueIds) {
            if (this.titleCache.has(id)) continue;
            const negUntil = this.missingCache.get(id);
            if (negUntil !== undefined) {
              if (nowMs < negUntil) continue;
              this.missingCache.delete(id);
            }
            missingIds.push(id);
            if (missingIds.length >= this.maxMissingFetch) break;
          }
          if (missingIds.length > 0) {
            await Promise.all(
              missingIds.map((id) => this.fetchSingleConversation(endpoint.origin!, endpoint.token!, id)),
            );
          }
        }
      }
    }

    for (const id of uniqueIds) {
      const cached = this.enabled ? this.titleCache.get(id) : undefined;
      if (cached) {
        result.set(id, cached);
        continue;
      }
      try {
        const fallback = normalizeSingleLine(options?.hookTitleFallback?.(id));
        if (fallback) result.set(id, fallback);
      } catch {
        // Ignore fallback I/O errors so title resolution never fails the caller.
      }
    }

    return result;
  }

  getDiagnostics(): ConversationTitleDiagnostics {
    const endpoint = this.resolveEndpoint();
    const error = this.lastError ?? (this.enabled ? endpoint.invalidReason : undefined);
    return {
      envAvailable: Boolean(endpoint.origin && endpoint.token),
      enabled: this.enabled,
      cachedCount: this.titleCache.size,
      lastFetchOk: this.lastFetchOk,
      ...(error ? { lastError: error } : {}),
    };
  }
}
