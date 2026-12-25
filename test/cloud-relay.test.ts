import test from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allowsDashboardRpc } from '../src/dashboard-auth.ts';
import { DashboardSessions } from '../src/dashboard-session.ts';
import { cloudConfigPath, codeLookupHash, DEFAULT_CLOUD_URL, disableCloudConfig, ensureCloudConfig, normalizeCloudUrl, readCloudConfig } from '../src/cloud-config.ts';
import { openDb } from '../src/db.ts';
import { sandbox } from './helpers.ts';

test('DashboardSessions supports user-made access codes, lookup hashes, clearing, and rate limiting', () => {
  const box = sandbox();
  const db = openDb(join(box.home, 'y.db'));
  try {
    const sessions = new DashboardSessions(db);
    assert.equal(sessions.hasAccessCode(), false);
    assert.throws(() => sessions.setAccessCode('short'), /between 12 and 64/);

    const saved = sessions.setAccessCode('my-secret-2026');
    assert.equal(sessions.hasAccessCode(), true);
    assert.equal(saved.lookupHash, codeLookupHash('my-secret-2026'));
    assert.ok(sessions.activeLookupHashes().includes(saved.lookupHash));

    // Wrong code fails; right code mints a device token bound to the origin
    assert.equal(sessions.redeem('wrong-code', 'Phone', DEFAULT_CLOUD_URL), null);
    const paired = sessions.redeem('my-secret-2026', 'iPhone', DEFAULT_CLOUD_URL);
    assert.ok(paired);
    assert.equal(paired.identity.label, 'iPhone');
    assert.ok(sessions.authenticate(paired.token, DEFAULT_CLOUD_URL));
    assert.equal(sessions.authenticate(paired.token, 'https://other.example.com'), null);

    // Clearing the access code keeps already-paired devices valid, blocks new pairings with the old code
    sessions.clearAccessCode();
    assert.equal(sessions.hasAccessCode(), false);
    assert.ok(sessions.authenticate(paired.token, DEFAULT_CLOUD_URL));
    assert.equal(sessions.redeem('my-secret-2026', 'Second Phone', DEFAULT_CLOUD_URL), null);
  } finally {
    db.close();
  }
});

test('a new access code must be long and your own; a short one saved by an earlier version keeps working', () => {
  const box = sandbox();
  const db = openDb(join(box.home, 'y.db'));
  try {
    const sessions = new DashboardSessions(db);
    for (const [code, why] of [['elevenchars', /between 12 and 64/], ['   elevenchars   ', /between 12 and 64/], ['x'.repeat(65), /between 12 and 64/],
      ['123412341234', /5 different/], ['your-secret-code', /example/], ['tab\tinside-the-code', /control/]] as const) {
      assert.throws(() => sessions.setAccessCode(code), why, code);
    }
    assert.equal(sessions.hasAccessCode(), false, 'a refused code saves nothing');
    sessions.setAccessCode('twelve-chars');

    const salt = 'ab'.repeat(16);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('dashboard.access_code.v1', JSON.stringify({
      salt, hash: scryptSync('abc123', salt, 32).toString('hex'), lookupHash: codeLookupHash('abc123'), updatedAt: 1, sessionTtlMs: 86_400_000 }));
    assert.deepEqual(sessions.activeLookupHashes(), [codeLookupHash('abc123')]);
    assert.ok(sessions.redeem('abc123', 'Phone', DEFAULT_CLOUD_URL));
    assert.throws(() => sessions.setAccessCode('short1'), /between 12 and 64/);
    assert.ok(sessions.redeem('abc123', 'Laptop', DEFAULT_CLOUD_URL), 'a refused replacement leaves the saved code in place');
  } finally {
    db.close();
  }
});

test('allowsDashboardRpc allows onboarding, cloud.status, and agent selection while denying privileged mutations', () => {
  assert.equal(allowsDashboardRpc('onboarding.status', {}), true);
  assert.equal(allowsDashboardRpc('onboarding.connect', { agent: 'claude' }), true);
  assert.equal(allowsDashboardRpc('onboarding.initProject', { path: '~/dev/app' }), true);
  assert.equal(allowsDashboardRpc('cloud.status', {}), true);
  assert.equal(allowsDashboardRpc('task.add', {
    projectId: 'p-one',
    createdBy: 'dashboard',
    tasks: [{ title: 'Fix test', prompt: 'Fix test', agent: 'codex' }],
  }), true);

  // Privileged hub controls remain strictly denied to paired browser devices
  assert.equal(allowsDashboardRpc('cloud.setAccessCode', { code: 'abcdef' }), false);
  assert.equal(allowsDashboardRpc('cloud.reload', {}), false);
  assert.equal(allowsDashboardRpc('cloud.invite', {}), false);
  assert.equal(allowsDashboardRpc('pair.invite', {}), false);
});

test('normalizeCloudUrl enforces https except loopback test origins', () => {
  assert.equal(normalizeCloudUrl('https://yardmaster-cloud.private-intake.workers.dev/'), DEFAULT_CLOUD_URL);
  assert.equal(normalizeCloudUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.throws(() => normalizeCloudUrl('http://example.com'), /https/);
  assert.throws(() => normalizeCloudUrl('https://example.com/path'), /plain origin/);
});

test('cloud setup keeps a relay once it is set, and only a new hub gets the default one', () => {
  const box = sandbox();
  const previous = process.env.YARDMASTER_HOME;
  process.env.YARDMASTER_HOME = box.home;
  try {
    assert.equal(ensureCloudConfig().url, DEFAULT_CLOUD_URL);
    const own = ensureCloudConfig('https://relay.example/');
    assert.equal(own.url, 'https://relay.example');
    disableCloudConfig();
    assert.deepEqual(ensureCloudConfig(), own, 'turning it on again never moves a hub to the default relay');
    assert.throws(() => ensureCloudConfig('https://YOUR-RELAY'), /Replace YOUR-RELAY/);
    assert.equal(readCloudConfig()?.url, own.url);

    // A damaged file never falls back to the default relay or a new identity.
    writeFileSync(cloudConfigPath(), JSON.stringify({ ...own, url: 'not an address' }));
    assert.throws(() => ensureCloudConfig(), /relay address in .* cannot be read/);
    assert.deepEqual(ensureCloudConfig('https://relay.example'), own);
    writeFileSync(cloudConfigPath(), '{"enabled":true,"hubId":"hub-');
    assert.throws(() => ensureCloudConfig('https://relay.example'), /cloud\.json cannot be read/);
    assert.equal(readFileSync(cloudConfigPath(), 'utf8'), '{"enabled":true,"hubId":"hub-');
  } finally {
    if (previous === undefined) delete process.env.YARDMASTER_HOME; else process.env.YARDMASTER_HOME = previous;
  }
});
