import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Client as McpClient } from '@modelcontextprotocol/client';
import { buildMethods, localClient, type Client } from '../src/api.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { runHook } from '../src/hook.ts';
import { buildMcpServer, mcpSessionName } from '../src/mcp.ts';
import { machineId } from '../src/paths.ts';
import { sandbox, tempDir } from './helpers.ts';

const SESSION_ENV = ['YARDMASTER_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PROJECT_DIR', 'YARDMASTER_TASK_ID'] as const;

/** One interactive client: its MCP server keeps the session id it was started with, its hooks get the current one. */
async function withClient(clientName: string, run: (f: {
  repo: string; coord: Coordinator; projectId: string;
  call: (name: string, args: Record<string, unknown>) => Promise<string>;
  /** `shellSession` is the CLAUDE_CODE_SESSION_ID the hook runs with; Claude Code sets it to the hook's own id. */
  edit: (sessionId: string, shellSession?: string) => Promise<{ code: number; stderr?: string }>;
}) => Promise<void>, opts: { mcpSession?: string; cwd?: string } = {}): Promise<void> {
  const before = Object.fromEntries(SESSION_ENV.map((k) => [k, process.env[k]]));
  for (const k of SESSION_ENV) delete process.env[k];
  const box = sandbox();
  const coord = new Coordinator(openDb(':memory:'));
  const project = await coord.registerProject(box.repo);
  const api: Client = localClient(buildMethods(coord, { machineId: machineId() }));
  const mcpSession = opts.mcpSession ?? 'claude-session-1';
  const server = buildMcpServer({ client: api, cwd: opts.cwd ?? box.repo, identity: '', agentName: null, claims: new Map(),
    sessionName: () => mcpSessionName('mcp-fallback', mcpSession, server.server.getClientVersion()?.name) });
  const mcp = new McpClient({ name: clientName, version: '1' });
  type Wire = { onmessage?: (m: unknown) => void; start(): Promise<void>; close(): Promise<void>; send(m: unknown): Promise<void> };
  const wire = (peer: () => Wire): Wire => ({ start: async () => {}, close: async () => {}, send: async (m) => queueMicrotask(() => peer().onmessage?.(structuredClone(m))) });
  const a: Wire = wire(() => b);
  const b: Wire = wire(() => a);
  await server.connect(a as never);
  await mcp.connect(b as never);
  const hook = async (event: string, sessionId: string, shellSession = sessionId) => {
    process.env.CLAUDE_CODE_SESSION_ID = shellSession;
    try {
      return await runHook(event, JSON.stringify({ cwd: box.repo, session_id: sessionId, tool_name: 'Edit', tool_input: { file_path: join(box.repo, 'src/a.ts') } }), async () => api);
    } finally { delete process.env.CLAUDE_CODE_SESSION_ID; }
  };
  try {
    await run({ repo: box.repo, coord, projectId: project.id,
      call: async (name, args) => ((await mcp.callTool({ name, arguments: args })).content as { text: string }[]).map((c) => c.text).join('\n'),
      edit: (id, shellSession) => hook('pre-edit', id, shellSession) });
  } finally {
    await mcp.close(); await server.close(); coord.db.close();
    for (const k of SESSION_ENV) if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
  }
}

test('a Claude Code session can edit the files it reserved with yard_claim_files', async () => {
  await withClient('claude-code', async (f) => {
    assert.match(await f.call('yard_claim_files', { patterns: ['src/a.ts'] }), /Reserved/);
    assert.equal((await f.edit('claude-session-1')).code, 0);
    assert.equal((await f.edit('another-session')).code, 2, 'another session in the same folder is still blocked');
  });
});

test('a Claude Code session can edit the files of a task it took', async () => {
  await withClient('claude-code', async (f) => {
    const task = f.coord.addTasks(f.projectId, [{ title: 'Change file a', files: ['src/a.ts'] }], 'test').created[0]!;
    assert.match(await f.call('yard_take_task', { id: task.id }), /You have/);
    assert.equal((await f.edit('claude-session-1')).code, 0);
    assert.equal((await f.edit('another-session')).code, 2);
  });
});

test('after /clear the block says how to release the reservation, and releasing it works', async () => {
  await withClient('claude-code', async (f) => {
    await f.call('yard_claim_files', { patterns: ['src/a.ts'] });
    const blocked = await f.edit('claude-session-after-clear');
    assert.equal(blocked.code, 2);
    assert.match(blocked.stderr!, /If that is you.*call yard_release_files, then edit/s);
    assert.match(await f.call('yard_release_files', {}), /Released 1/);
    assert.equal((await f.edit('claude-session-after-clear')).code, 0);
  });
});

test('after /clear the block on a taken task names a way out that works, in one step', async () => {
  await withClient('claude-code', async (f) => {
    const task = f.coord.addTasks(f.projectId, [{ title: 'Change file a', files: ['src/a.ts'] }], 'test').created[0]!;
    await f.call('yard_take_task', { id: task.id });
    const blocked = (await f.edit('claude-session-after-clear')).stderr!;
    assert.match(blocked, /task "Change file a"/, 'names the task, not only the reservation that came with it');
    assert.match(blocked, /committed.*yard_finish_task.*outcome "failed", then edit.*yard_control retry/s);
    await f.call('yard_finish_task', { id: task.id, summary: 'Not started; the chat was cleared', outcome: 'failed' });
    assert.equal((await f.edit('claude-session-after-clear')).code, 0);
    await f.call('yard_control', { id: task.id, action: 'retry' });
    assert.equal(f.coord.getTask(task.id)!.status, 'queued', 'or a background agent can do it');
  });
});

test('another client started from a Claude Code shell does not inherit its identity', async () => {
  await withClient('codex-mcp-client', async (f) => {
    await f.call('yard_claim_files', { patterns: ['src/a.ts'] });
    assert.equal((await f.edit('claude-session-1')).code, 2);
  });
});

test('a hook that inherited another session id keeps its own identity', async () => {
  await withClient('claude-code', async (f) => {
    await f.call('yard_claim_files', { patterns: ['src/a.ts'] });
    assert.equal((await f.edit('codex-session', 'claude-session-1')).code, 2);
    assert.equal((await f.edit('claude-session-1')).code, 0);
  });
});

test('YARDMASTER_SESSION wins, and a client that has not introduced itself gets its own name', () => {
  assert.equal(mcpSessionName('f', 'id', undefined), 'f');
  const before = process.env.YARDMASTER_SESSION;
  process.env.YARDMASTER_SESSION = 'chosen';
  try { assert.equal(mcpSessionName('f', 'id', 'claude-code'), 'chosen'); }
  finally { if (before === undefined) delete process.env.YARDMASTER_SESSION; else process.env.YARDMASTER_SESSION = before; }
});

test('tools started outside a repository use the Claude project folder, or say how to name the project', async () => {
  const outside = tempDir('ym-outside-');
  await withClient('claude-code', async (f) => {
    assert.match(await f.call('yard_status', {}), /could not tell which project you mean.*repo set to the full path/s);
    assert.match(await f.call('yard_status', { repo: join(outside, 'missing') }), /could not tell which project/);
    assert.match(await f.call('yard_status', { repo: f.repo }), /Tasks:/);
    process.env.CLAUDE_PROJECT_DIR = f.repo;
    assert.match(await f.call('yard_status', {}), /Tasks:/);
    process.env.YARDMASTER_TASK_ID = 't-1';
    assert.match(await f.call('yard_status', {}), /could not tell/, 'a background task never borrows the main checkout');
  }, { cwd: outside });
});
