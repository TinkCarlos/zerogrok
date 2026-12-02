import { applyDocumentTheme } from '@modelcontextprotocol/ext-apps';
import { UI_THEMES, type UiTheme } from '../shared/types.ts';

export function normalizeTheme(raw: unknown): UiTheme | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  return (UI_THEMES as readonly string[]).includes(trimmed) ? (trimmed as UiTheme) : undefined;
}

export function resolveEffectiveTheme(
  themePref: UiTheme,
  hostTheme?: unknown,
): 'light' | 'dark' {
  if (themePref === 'light' || themePref === 'dark') {
    return themePref;
  }
  if (hostTheme === 'dark' || hostTheme === 'light') {
    return hostTheme;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
    } catch {
      // Ignore matchMedia errors under minimal WebView shims
    }
  }
  return 'light';
}

export function applyThemePreference(
  doc: Document | undefined,
  themePref: UiTheme,
  hostTheme?: unknown,
): 'light' | 'dark' {
  const resolved = resolveEffectiveTheme(themePref, hostTheme);
  if (!doc) return resolved;
  try {
    doc.documentElement?.setAttribute?.('data-theme-mode', themePref);
    doc.documentElement?.setAttribute?.('data-theme', resolved);
    if (typeof document !== 'undefined' && doc === document) {
      applyDocumentTheme(resolved);
    }
  } catch {
    // Ignore under minimal test DOM shims
  }
  return resolved;
}
