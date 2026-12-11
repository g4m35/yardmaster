// Builds the Always-On Yardmaster Cloud Relay & Hosted Dashboard into Cloudflare Build Output v1
// (`relay/.cloudflare/output/v1/`) so `cd relay && cf deploy --prebuilt` ships it with zero extra deps.
import { build } from 'esbuild';
import { copyFileSync, existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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

// 2. Populate Always-On Dashboard static assets.
copyFileSync(dashboardHtml, join(assetsDir, 'index.html'));
if (existsSync(notices)) copyFileSync(notices, join(assetsDir, 'THIRD_PARTY_NOTICES.txt'));

writeFileSync(
  join(assetsDir, 'manifest.webmanifest'),
  JSON.stringify({
    name: 'Yardmaster',
    short_name: 'Yardmaster',
    description: 'Always-on multi-agent orchestration and project command center.',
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

writeFileSync(
  join(assetsDir, 'sw.js'),
  `const CACHE = 'ym-cloud-v1';
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icon.svg']))); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/relay/')) return;
  e.respondWith(fetch(e.request).then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return res; }).catch(() => caches.match(e.request)));
});
`,
);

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

console.log('Built relay/.cloudflare/output/v1/ (Always-On Cloud Relay + Dashboard).');
