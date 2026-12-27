import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import decodeQR from 'qr/decode.js';
import { ensureCloudConfig } from '../src/cloud-config.ts';
import { DashboardSessions } from '../src/dashboard-session.ts';
import { openDb } from '../src/db.ts';
import { pairingLink, terminalQr } from '../src/pairing-link.ts';
import { sandbox } from './helpers.ts';

/** Reads the picture back the way a camera sees it: dark and light squares, two rows to a line. */
function scan(picture: string): string {
  const rows = picture.trimEnd().split('\n').flatMap((line) => {
    // eslint-disable-next-line no-control-regex
    const cells = [...line.replace(/\x1b\[[\d;]*m/g, '')];
    return [cells.map((c) => c === '█' || c === '▀'), cells.map((c) => c === '█' || c === '▄')];
  });
  const scale = 4, width = rows[0]!.length * scale, height = rows.length * scale;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    data.set(Array(3).fill(rows[Math.floor(y / scale)]![Math.floor(x / scale)] ? 0 : 255).concat(255), (y * width + x) * 4);
  }
  return decodeQR({ width, height, data });
}

test('the QR code in the terminal holds exactly the pairing link', () => {
  const link = pairingLink('https://yardmaster-cloud.example.workers.dev', 'ymdi_' + 'aB3-_'.repeat(6) + 'xy');
  assert.equal(link, 'https://yardmaster-cloud.example.workers.dev/#pair=ymdi_aB3-_aB3-_aB3-_aB3-_aB3-_aB3-_xy');
  const picture = terminalQr(link);
  assert.equal(scan(picture), link);
  assert.ok(picture.split('\n').every((line) => [...line.replace(/\x1b\[[\d;]*m/g, '')].length <= 60), 'it fits a narrow terminal');
});

test('a reusable access code is never put in a link', () => {
  assert.throws(() => pairingLink('https://relay.example', 'my-own-access-code'), /one-time/);
});

const cli = (home: string, cwd: string, ...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), ...args], { cwd, encoding: 'utf8',
  env: { PATH: process.env.PATH, HOME: home, YARDMASTER_HOME: home, YM_GITHUB_API: 'http://127.0.0.1:9', NO_COLOR: '1' } });

test('ym cloud invite prints a link that works once, and no picture when a program reads it', () => {
  const box = sandbox();
  const off = cli(box.home, box.repo, 'cloud', 'invite');
  assert.equal(off.status, 1);
  assert.match(off.stderr, /Remote access is off/);

  ensureCloudConfig('https://relay.example');
  const res = cli(box.home, box.repo, 'cloud', 'invite');
  assert.equal(res.status, 0, res.stderr);
  const code = /https:\/\/relay\.example\/#pair=(ymdi_[\w-]{32})\s/.exec(res.stdout)?.[1];
  assert.ok(code, res.stdout);
  assert.doesNotMatch(res.stdout, /[█▀▄]/);
  assert.match(res.stdout, /ym hub start/, 'the hub is not running, so the link would not work yet');
  const db = openDb(join(box.home, 'yardmaster.db'));
  try {
    const sessions = new DashboardSessions(db);
    assert.ok(sessions.redeem(code, 'Phone', 'https://relay.example'));
    assert.equal(sessions.redeem(code, 'Phone', 'https://relay.example'), null);
  } finally { db.close(); }
});

test('setting up remote access never says it is on before the hub is connected', () => {
  const box = sandbox();
  const res = cli(box.home, box.repo, 'cloud', 'setup', '--url', 'https://relay.example');
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /is on\b|24\/7|[Aa]lways-on/);
  assert.match(res.stdout, /ym hub start/);
  assert.match(cli(box.home, box.repo, 'cloud', 'status').stdout, /set up/);
  assert.match(cli(box.home, box.repo, 'cloud', 'off').stdout, /Remote access is off/);
});
