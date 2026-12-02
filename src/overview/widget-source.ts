declare const __ZEROGROK_OVERVIEW_WIDGET_JS__: string | undefined;

export function getOverviewWidgetSource(version: string): string {
  const bundle = typeof __ZEROGROK_OVERVIEW_WIDGET_JS__ === 'string'
    ? __ZEROGROK_OVERVIEW_WIDGET_JS__
    : '';
  if (!bundle) return '';

  const verLiteral = JSON.stringify(version);
  return `(() => {
  const targetVer = ${verLiteral};
  if (globalThis.__zeroGrokOverview?.version === targetVer) return;
  try { globalThis.__zeroGrokOverview?.dispose?.(); } catch {}
  globalThis.__ZEROGROK_OVERVIEW_WIDGET_VERSION__ = targetVer;
  ${bundle}
})();`;
}
