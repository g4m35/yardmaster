import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildMethods, localClient } from '../src/api.ts';
import { cursorMcpDeeplink, inspectAgents } from '../src/connect.ts';
import { agentPrompt } from '../src/onboarding-text.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { sandbox } from './helpers.ts';

test('inspectAgents detects MCP config, hooks, skill, and generates Cursor deep link & code snippets', () => {
  const box = sandbox();
  const fakeHome = join(box.home, 'fake-home');
  mkdirSync(join(fakeHome, '.cursor'), { recursive: true });
  writeFileSync(
    join(fakeHome, '.cursor', 'mcp.json'),
    JSON.stringify({ mcpServers: { yardmaster: { command: 'ym', args: ['mcp'] } } }),
  );
  mkdirSync(join(fakeHome, '.agents', 'skills', 'yardmaster'), { recursive: true });
  writeFileSync(join(fakeHome, '.agents', 'skills', 'yardmaster', 'SKILL.md'), '# skill');

  const inspected = inspectAgents({ home: fakeHome, availableRunners: ['codex'] });
  assert.equal(inspected.skillInstalled, true);
  const cursor = inspected.agents.find((a) => a.id === 'cursor');
  assert.ok(cursor);
  assert.equal(cursor.mcpConfigured, true);
  assert.ok(cursor.cursorDeeplink?.startsWith('cursor://anysphere.cursor-deeplink/mcp/install?name=yardmaster&config='));
  assert.equal(inspected.snippets.agentPrompt, agentPrompt());
  assert.ok(inspected.snippets.repoConfigJson.includes('"verify"'));
  assert.ok(inspected.snippets.agentsMd.includes('yard_add_tasks'));

  const link = cursorMcpDeeplink(['/usr/local/bin/ym', 'mcp']);
  const encoded = new URL(link).searchParams.get('config');
  assert.ok(encoded);
  const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  assert.deepEqual(decoded, { command: '/usr/local/bin/ym', args: ['mcp'] });
});

test('onboarding.status, onboarding.initProject, and board.status projectId work end to end', async () => {
  const box = sandbox();
  const db = openDb(join(box.home, 'y.db'));
  try {
    const coord = new Coordinator(db);
    const client = localClient(buildMethods(coord, { machineId: 'm-hub' }));

    const initRes = await client['onboarding.initProject']({ path: box.repo, writeConfig: false });
    assert.ok(initRes.project.id);
    assert.equal(initRes.wroteConfig, false);

    const status = await client['onboarding.status']({});
    assert.equal(status.projectsCount, 1);
    assert.ok(status.agents.length >= 5);
    assert.ok(status.snippets.agentPrompt.length > 40);

    const added = coord.addTasks(initRes.project.id, [{ title: 'Test projectId on board' }], 'test', { force: true }).created[0]!;
    const board = await client['board.status']({ projectId: null });
    const row = board.active.find((t) => t.id === added.id);
    assert.ok(row);
    assert.equal(row.projectId, initRes.project.id);
  } finally {
    db.close();
  }
});
