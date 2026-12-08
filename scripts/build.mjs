import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';
import { buildManifest, fingerprintUi, withUiBuildId } from '../src/mcp/artifacts.ts';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const pluginManifest = JSON.parse(await readFile(path.join(rootDir, 'plugin.json'), 'utf8'));
const appVersion = typeof pluginManifest.version === 'string' && pluginManifest.version.trim()
  ? pluginManifest.version.trim()
  : '';
if (!appVersion) throw new Error('plugin.json is missing a valid version string.');

async function writeArtifact(outRel, bytes) {
  const output = path.join(distDir, outRel);
  await mkdir(path.dirname(output), { recursive: true });
  const temp = `${output}.${process.pid}.tmp`;
  try {
    await writeFile(temp, bytes);
    await rename(temp, output);
  } finally {
    await rm(temp, { force: true });
  }
}

async function compileNode(entryRel, cjsInterop = false, define = undefined, external = undefined) {
  const result = await build({
    entryPoints: [path.join(rootDir, entryRel)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    ...(external ? { external } : {}),
    ...(define ? { define } : {}),
    ...(cjsInterop ? {
      // Bundled CommonJS dependencies need require() inside ESM.
      banner: { js: "import { createRequire as __bundleRequire } from 'node:module'; const require = __bundleRequire(import.meta.url);" },
    } : {}),
  });
  return result.outputFiles[0].contents;
}

async function compileOverviewWidget() {
  const cssRaw = await readFile(path.join(rootDir, 'src/overview/overview-widget.css'), 'utf8');
  const cssResult = await transform(cssRaw, { loader: 'css', minify: true });
  const jsResult = await build({
    entryPoints: [path.join(rootDir, 'src/overview/overview-widget.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    define: {
      __ZEROGROK_OVERVIEW_WIDGET_CSS__: JSON.stringify(cssResult.code),
    },
  });
  return jsResult.outputFiles[0].text;
}

async function compileUi(entryRel, cssRel, templateRel) {
  const [jsResult, cssRaw, template] = await Promise.all([
    build({
      entryPoints: [path.join(rootDir, entryRel)],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      define: {
        __ZEROGROK_APP_VERSION__: JSON.stringify(appVersion),
      },
    }),
    readFile(path.join(rootDir, cssRel), 'utf8'),
    readFile(path.join(rootDir, templateRel), 'utf8'),
  ]);
  const cssResult = await transform(cssRaw, { loader: 'css', minify: true });

  const bundledJs = jsResult.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const minifiedCss = cssResult.code.replace(/<\/style/gi, '<\\/style');
  return template
    .replace('<!-- INLINE_STYLE -->', () => `<style>${minifiedCss}</style>`)
    .replace('<!-- INLINE_SCRIPT -->', () => `<script>${bundledJs}</script>`);
}

const nodeEntries = [
  ['src/mcp/server.ts', 'mcp/server.mjs', true],
  ['src/hooks/pre-invocation.ts', 'hooks/pre-invocation.mjs'],
  ['src/hooks/stop.ts', 'hooks/stop.mjs'],
  ['src/adapters/pi-ask-guard.ts', 'adapters/pi-ask-guard.mjs'],
  ['src/adapters/pi-bridge.ts', 'adapters/pi-bridge.mjs'],
  ['src/cli/peer.ts', 'cli/peer.mjs', false, ['./peer-standalone.mjs', './peer-standalone.ts']],
  ['src/cli/peer-standalone.ts', 'cli/peer-standalone.mjs', true],
  ['src/cli/acp-runner.ts', 'cli/acp-runner.mjs'],
];
const overviewWidgetJs = await compileOverviewWidget();
const [runtime, manager, inlineCard, entries] = await Promise.all([
  compileNode('src/mcp/runtime.ts', true, {
    __ZEROGROK_OVERVIEW_WIDGET_JS__: JSON.stringify(overviewWidgetJs),
  }),
  compileUi('src/ui/app.ts', 'src/ui/styles.css', 'src/ui/manager.html'),
  compileUi('src/ui/inline-card.ts', 'src/ui/inline-card.css', 'src/ui/inline-card.html'),
  Promise.all(nodeEntries.map(async ([entry, output, cjs, external]) => [output, await compileNode(entry, cjs, undefined, external)])),
]);
const uiBuildId = fingerprintUi({ manager, inlineCard });
const managerHtml = withUiBuildId(manager, uiBuildId);
const inlineCardHtml = withUiBuildId(inlineCard, uiBuildId);

await Promise.all([
  ...entries.map(([file, bytes]) => writeArtifact(file, bytes)),
  writeArtifact('mcp/runtime.mjs', runtime),
  writeArtifact('ui/manager.html', managerHtml),
  writeArtifact('ui/inline-card.html', inlineCardHtml),
]);
function findBuiltZerogrokd() {
  const candidates = [
    process.env.ZEROGROKD_BIN?.trim(),
    path.join(rootDir, 'engine/target/release/zerogrokd'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Optional native engine binary not present; pure Node fallback remains functional.
    }
  }
  return undefined;
}

const zerogrokdBin = findBuiltZerogrokd();
if (zerogrokdBin) {
  const dest = path.join(distDir, 'bin/zerogrokd');
  const temp = `${dest}.${process.pid}.tmp`;
  await mkdir(path.dirname(dest), { recursive: true });
  try {
    await copyFile(zerogrokdBin, temp);
    await chmod(temp, 0o755);
    await rename(temp, dest);
  } finally {
    await rm(temp, { force: true });
  }
}

// Publish the manifest last so a reload can reject partially replaced files.
const manifest = buildManifest(runtime, { manager: managerHtml, inlineCard: inlineCardHtml });
await writeArtifact('build-manifest.json', JSON.stringify(manifest, null, 2) + '\n');
