import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox } from './helpers.ts';
import { Hub, dashboardPolicy } from '../src/hub.ts';
import { openDb } from '../src/db.ts';

/**
 * The served dashboard: one self-contained document the hub builds a strict policy for. Its behavior (what it shows,
 * what each button sends, live and stale states, drafts, keyboard) is tested in dashboard/src with the components.
 */

const built = new URL('../src/dashboard/index.html', import.meta.url);

function page(): string {
  assert.ok(existsSync(built), 'src/dashboard/index.html is missing. Run npm run build (or npm run build:dashboard) first.');
  return readFileSync(built, 'utf8');
}

/** Markup outside inline scripts and styles: where a remote file would be referenced. */
const markup = (html: string) => html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g, '');

test('the built dashboard is one self-contained document that loads nothing from another origin', () => {
  const html = page();
  assert.match(html, /<div id="root"><\/div>/);
  assert.equal([...html.matchAll(/<script\b[^>]*>/g)].filter((m) => /\bsrc\s*=/.test(m[0])).length, 0, 'no script is loaded from a file');
  assert.doesNotMatch(markup(html), /\b(?:src|href)\s*=(?!\s*["']?(?:data:|#|\/manifest\.webmanifest\b))/i, 'every src and href is inline or the same-origin PWA manifest');
  // Remote references in any context the browser would fetch from. Namespace URIs in strings (w3.org) are not fetched.
  const remote = [
    /\b(?:src|href)\s*=\s*["']?https?:/i,
    /url\(\s*["']?https?:/i,
    /@import\s+(?:url\()?\s*["']?https?:/i,
    /\bimport\s*\(?\s*["'`]https?:/,
    /\bfetch\(\s*["'`]https?:/,
    /\bnew\s+(?:EventSource|WebSocket)\(\s*["'`](?:https?|wss?):/,
  ];
  for (const pattern of remote) assert.doesNotMatch(html, pattern, `no remote reference matching ${pattern}`);
  assert.doesNotMatch(html, /\beval\(|new Function\(/, 'no code is built from strings at runtime');
  // Fonts travel inside the page.
  assert.match(html, /url\(\s*["']?data:font\/woff2/);
});

test('the policy allows exactly the scripts the page carries, and nothing from elsewhere', () => {
  const html = '<!doctype html><script type="module">console.log(1)</script><script src="/x.js"></script><style>p{}</style>';
  const policy = dashboardPolicy(html);
  const hash = createHash('sha256').update('console.log(1)').digest('base64');
  assert.match(policy, new RegExp(`script-src 'sha256-${hash.replace(/[+/=]/g, '\\$&')}'(;|$)`));
  assert.doesNotMatch(policy, /unsafe-eval/);
  assert.doesNotMatch(policy.split('; ').find((d) => d.startsWith('script-src'))!, /unsafe-inline|'self'|\*/);
  assert.equal(dashboardPolicy('<p>no scripts</p>').split('; ').find((d) => d.startsWith('script-src')), "script-src 'none'");
});

let hub: Hub | null = null;
after(async () => { await hub?.stop(); });

test('the hub serves the built dashboard with a strict policy that matches its script', async () => {
  const html = page();
  const box = sandbox();
  hub = new Hub({ db: openDb(join(box.home, 'y.db')), token: 'tok', machineId: `m-hub-${Date.now()}`, port: 0, host: '127.0.0.1', includeMock: true, tickMs: 150, quiet: true });
  await hub.start();
  const res = await fetch(hub.url + '/');
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.equal(body, html, 'the hub serves the build output unchanged');
  const policy = res.headers.get('content-security-policy')!;
  const directives = new Map(policy.split('; ').map((d) => [d.split(' ')[0]!, d.split(' ').slice(1)]));
  assert.deepEqual(directives.get('default-src'), ["'self'"]);
  assert.deepEqual(directives.get('connect-src'), ["'self'"]);
  assert.deepEqual(directives.get('frame-ancestors'), ["'none'"]);
  assert.deepEqual(directives.get('font-src'), ['data:']);
  assert.deepEqual(directives.get('object-src'), ["'none'"]);
  const scripts = [...body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash('sha256').update(m[1]!).digest('base64')}'`);
  assert.ok(scripts.length >= 1);
  // A browser changes these characters while it reads the page, so the script would no longer match the policy.
  assert.doesNotMatch(body, /[\0\r]/, 'the browser hashes exactly these bytes');
  assert.deepEqual(directives.get('script-src'), scripts, 'only the page\'s own script may run');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('cache-control'), 'no-store');
});
