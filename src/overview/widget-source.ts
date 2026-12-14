declare const __ZEROGROK_OVERVIEW_WIDGET_JS__: string | undefined;

export function getOverviewWidgetSource(version: string, ownerId?: string): string {
  const bundle = typeof __ZEROGROK_OVERVIEW_WIDGET_JS__ === 'string'
    ? __ZEROGROK_OVERVIEW_WIDGET_JS__
    : '';
  if (!bundle) return '';

  const verLiteral = JSON.stringify(version);
  const ownerLiteral = JSON.stringify(ownerId ?? '');
  return `(() => {
  const targetVer = ${verLiteral};
  const targetOwner = ${ownerLiteral};
  const existing = globalThis.__zeroGrokOverview;
  const alive = Boolean(existing && !existing.isDisposed?.());
  const ownerOk = !targetOwner || Boolean(existing?.ownerId);
  if (alive && existing?.version === targetVer && ownerOk) return;
  try { existing?.dispose?.(); } catch (_err) { /* ignore stale widget dispose failure before remount */ }
  globalThis.__ZEROGROK_OVERVIEW_WIDGET_VERSION__ = targetVer;
  globalThis.__ZEROGROK_OVERVIEW_WIDGET_OWNER__ = targetOwner;
  ${bundle}
})();`;
}
