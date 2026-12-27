// Builds the relay for remote access, with the dashboard it serves, into Cloudflare Build Output v1
// (`relay/.cloudflare/output/v1/`) so `cd relay && cf deploy --prebuilt` ships it with zero extra deps.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dashboardHtml = join(root, 'src', 'dashboard', 'index.html');
const notices = join(root, 'THIRD_PARTY_NOTICES.md');

if (!existsSync(dashboardHtml)) {
  throw new Error('src/dashboard/index.html is missing. Run `npm run build:dashboard` first.');
}

const relay = join(root, 'relay');
const cloudflare = join(relay, '.cloudflare');
const output = join(cloudflare, 'output');
const outRoot = join(output, 'v1');
const workerDir = join(outRoot, 'workers', 'default');
const bundleDir = join(workerDir, 'bundle');
const assetsDir = join(workerDir, 'assets');

// The CLI rejects multiple output versions. Only clear this builder's generated
// directories, and never follow a linked parent when cleaning an older build.
for (const dir of [relay, cloudflare, output]) {
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing to build through a symlink: ${dir}`);
  }
}
rmSync(join(output, 'v0'), { recursive: true, force: true });
rmSync(outRoot, { recursive: true, force: true });
mkdirSync(bundleDir, { recursive: true });
mkdirSync(assetsDir, { recursive: true });

// 1. Bundle the Worker + Durable Objects into one ESM module.
await build({
  entryPoints: [join(root, 'relay', 'src', 'worker.ts')],
  outfile: join(bundleDir, 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  external: ['cloudflare:workers'],
  conditions: ['workerd', 'worker', 'browser'],
});

// 2. The dashboard's static files.
copyFileSync(dashboardHtml, join(assetsDir, 'index.html'));
if (existsSync(notices)) copyFileSync(notices, join(assetsDir, 'THIRD_PARTY_NOTICES.txt'));

writeFileSync(
  join(assetsDir, 'manifest.webmanifest'),
  JSON.stringify({
    name: 'Yardmaster',
    short_name: 'Yardmaster',
    description: 'Your projects, coding agents and tasks, from any device.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#171717',
    theme_color: '#171717',
    icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
  }, null, 2) + '\n',
);

writeFileSync(
  join(assetsDir, 'icon.svg'),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#171717"/><path d="M18 46L32 18l14 28M23.5 36h17" fill="none" stroke="#fafafa" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>\n`,
);

// Compiled first, because the oldest supported Node releases cannot import TypeScript.
const { outputFiles: [compiled] } = await build({ entryPoints: [join(root, 'src', 'service-worker.ts')], format: 'esm', write: false });
const { serviceWorkerSource } = await import('data:text/javascript;base64,' + Buffer.from(compiled.contents).toString('base64'));
// Named after the page it keeps, so every deployment of a new page starts a new cache.
writeFileSync(join(assetsDir, 'sw.js'), serviceWorkerSource('relay-' + createHash('sha256').update(readFileSync(dashboardHtml)).digest('hex').slice(0, 16)));

// 3. Emit Cloudflare Build Output v1 metadata & worker config.
writeFileSync(
  join(outRoot, 'config.json'),
  JSON.stringify({
    buildContext: { isPreview: false, mode: 'production' },
  }),
);

writeFileSync(
  join(workerDir, 'worker.config.json'),
  JSON.stringify({
    name: 'yardmaster-cloud',
    compatibilityDate: '2026-12-04',
    compatibilityFlags: ['nodejs_compat'],
    workersDev: true,
    previewUrls: false,
    assets: {
      htmlHandling: 'none',
      notFoundHandling: 'none',
      runWorkerFirst: true,
    },
    exports: {
      HubRelayDO: { type: 'durable-object', state: 'created', storage: 'sqlite' },
      CodeDirectoryDO: { type: 'durable-object', state: 'created', storage: 'sqlite' },
    },
    env: {
      ASSETS: { type: 'assets' },
      HUB_RELAY: { type: 'durable-object', worker: 'yardmaster-cloud', exportName: 'HubRelayDO' },
      CODE_DIRECTORY: { type: 'durable-object', worker: 'yardmaster-cloud', exportName: 'CodeDirectoryDO' },
    },
    manifest: { type: 'partial', mainModule: 'index.js', modules: {} },
  }),
);

console.log('Built relay/.cloudflare/output/v1/ (the relay and its dashboard).');
