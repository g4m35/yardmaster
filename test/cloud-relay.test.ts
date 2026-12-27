import test from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allowsDashboardRpc } from '../src/dashboard-auth.ts';
import { DashboardSessions } from '../src/dashboard-session.ts';
import { cloudConfigPath, codeLookupHash, disableCloudConfig, ensureCloudConfig, normalizeCloudUrl, readCloudConfig } from '../src/cloud-config.ts';
import { openDb } from '../src/db.ts';
import { sandbox } from './helpers.ts';

const RELAY = 'https://relay.example';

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
    assert.equal(sessions.redeem('wrong-code', 'Phone', RELAY), null);
    const paired = sessions.redeem('my-secret-2026', 'iPhone', RELAY);
    assert.ok(paired);
    assert.equal(paired.identity.label, 'iPhone');
    assert.ok(sessions.authenticate(paired.token, RELAY));
    assert.equal(sessions.authenticate(paired.token, 'https://other.example.com'), null);

    // Clearing the access code keeps already-paired devices valid, blocks new pairings with the old code
    sessions.clearAccessCode();
    assert.equal(sessions.hasAccessCode(), false);
    assert.ok(sessions.authenticate(paired.token, RELAY));
    assert.equal(sessions.redeem('my-secret-2026', 'Second Phone', RELAY), null);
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
    assert.ok(sessions.redeem('abc123', 'Phone', RELAY));
    assert.throws(() => sessions.setAccessCode('short1'), /between 12 and 64/);
    assert.ok(sessions.redeem('abc123', 'Laptop', RELAY), 'a refused replacement leaves the saved code in place');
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
  // A joined computer runs code for this hub, so a phone or a browser elsewhere can never add or remove one.
  for (const method of ['fleet.invite', 'fleet.revoke', 'fleet.devices', 'fleet.leave']) assert.equal(allowsDashboardRpc(method, {}), false, method);
});

test('normalizeCloudUrl enforces https except loopback test origins', () => {
  assert.equal(normalizeCloudUrl('https://relay.example/'), RELAY);
  assert.equal(normalizeCloudUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.throws(() => normalizeCloudUrl('http://example.com'), /https/);
  assert.throws(() => normalizeCloudUrl('https://example.com/path'), /plain origin/);
});

test('cloud setup needs a relay address once, then keeps it', () => {
  const box = sandbox();
  const previous = process.env.YARDMASTER_HOME;
  process.env.YARDMASTER_HOME = box.home;
  try {
    assert.throws(() => ensureCloudConfig(), /address of your relay/);
    assert.equal(readCloudConfig(), null, 'nothing is saved without an address');
    const first = ensureCloudConfig('https://relay.example/');
    assert.equal(first.url, RELAY);
    disableCloudConfig();
    assert.deepEqual(ensureCloudConfig(), first, 'turning it on again keeps the relay, the hub id and the secret');
    assert.equal(ensureCloudConfig('https://other.example').url, 'https://other.example');
    assert.equal(readCloudConfig()?.hubId, first.hubId);
    assert.throws(() => ensureCloudConfig('https://YOUR-RELAY'), /Replace YOUR-RELAY/);
    assert.equal(readCloudConfig()?.url, 'https://other.example', 'the example address never replaces a real one');

    // A damaged file keeps the hub's identity when it still can, and is never replaced by a new one.
    writeFileSync(cloudConfigPath(), JSON.stringify({ ...first, url: 'not an address' }));
    assert.throws(() => ensureCloudConfig(), /address of your relay/);
    assert.deepEqual(ensureCloudConfig(RELAY), first);
    writeFileSync(cloudConfigPath(), '{"enabled":true,"hubId":"hub-');
    assert.throws(() => ensureCloudConfig(RELAY), /cloud\.json cannot be read/);
    assert.equal(readFileSync(cloudConfigPath(), 'utf8'), '{"enabled":true,"hubId":"hub-');
  } finally {
    if (previous === undefined) delete process.env.YARDMASTER_HOME; else process.env.YARDMASTER_HOME = previous;
  }
});
