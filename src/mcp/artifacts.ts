import { createHash } from 'node:crypto';

export const RUNTIME_ABI_VERSION = 1;
export const UI_RESOURCE_URI = 'ui://agent-bots/manager.html';
export const INLINE_CARD_RESOURCE_URI = 'ui://agent-bots/inline-card.html';

export interface RuntimeUi {
  manager: string;
  inlineCard: string;
}

export function hashArtifact(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

const buildMeta = /<meta name="zerogrok-ui-build" content="[^"]*">/g;

export function fingerprintUi(ui: RuntimeUi): string {
  return hashArtifact(JSON.stringify([ui.manager.replace(buildMeta, ''), ui.inlineCard.replace(buildMeta, '')]));
}

export function withUiBuildId(html: string, id: string): string {
  const marker = `<meta name="zerogrok-ui-build" content="${id}">`;
  if (!/<\/head>/i.test(html)) return html.replace(buildMeta, marker);
  return html.replace(buildMeta, '').replace(/<\/head>/i, (end) => marker + end);
}

export function buildManifest(runtime: Uint8Array, ui: RuntimeUi) {
  return {
    runtimeAbiVersion: RUNTIME_ABI_VERSION,
    buildId: hashArtifact(runtime),
    uiBuildId: fingerprintUi(ui),
    uiAssets: {
      'manager.html': hashArtifact(ui.manager),
      'inline-card.html': hashArtifact(ui.inlineCard),
    },
  };
}

export function assertBuildManifest(
  raw: string,
  expected: ReturnType<typeof buildManifest>,
  ui: RuntimeUi,
): void {
  const manifest = JSON.parse(raw);
  if (manifest?.runtimeAbiVersion !== RUNTIME_ABI_VERSION || manifest.buildId !== expected.buildId) {
    throw new Error('Build manifest does not match the ZeroGrok runtime artifact.');
  }
  if (
    manifest.uiBuildId !== expected.uiBuildId ||
    manifest.uiAssets?.['manager.html'] !== expected.uiAssets['manager.html'] ||
    manifest.uiAssets?.['inline-card.html'] !== expected.uiAssets['inline-card.html'] ||
    !Object.values(ui).every((html) => html.includes(`<meta name="zerogrok-ui-build" content="${expected.uiBuildId}">`))
  ) {
    throw new Error('Build manifest does not match the ZeroGrok UI artifacts.');
  }
}
