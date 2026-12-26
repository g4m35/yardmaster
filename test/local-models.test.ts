import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { detectAgents, getAdapter } from '../src/adapters/index.ts';
import { buildMethods, localClient } from '../src/api.ts';
import { describeAllowance, readAllowance, recordUsageDelta, release, reserve } from '../src/budgets.ts';
import { AGENT_FAMILY, agentSettings, loadConfig, resolveConfig, unknownSettings } from '../src/config.ts';
import { Coordinator } from '../src/coordinator.ts';
import { openDb } from '../src/db.ts';
import { Hub } from '../src/hub.ts';
import { discoverLocalModels, probeLocalProvider, validateLocalEndpoint } from '../src/local-models.ts';
import { runOneShot } from '../src/oneshot.ts';
import { PairingStore } from '../src/pairing.ts';
import { planGoalManaged } from '../src/planner.ts';
import { runReview } from '../src/review.ts';
import { remoteClient } from '../src/rpc.ts';
import { chooseAgent, chooseReviewer } from '../src/router.ts';
import { runAttempt, Semaphore, worktreePathFor } from '../src/runner.ts';
import { UsageMeter } from '../src/usage.ts';
import { sandbox, sh } from './helpers.ts';

const runFile = promisify(execFile);
const cliFile = join(import.meta.dirname, '..', 'src', 'cli.ts');
const models = { cheap: 'coder-small', standard: 'coder', strong: 'coder-large' };
const configFor = (endpoint: string, extra = {}) => resolveConfig([{ agents: { local: { enabled: true, endpoint, models, ...extra } } }]);
const tool = (id: string, name: string, args: Record<string, string>) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const completion = (message: { content?: string; tool_calls?: ReturnType<typeof tool>[] }, usage?: object) =>
  ({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage });
const json = (res: ServerResponse, data: unknown) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
};

type ChatRequest = {
  model: string;
  temperature?: number;
  tools: { function: { name: string } }[];
  messages: { role: string; content?: string; tool_call_id?: string }[];
};

async function serverFor(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const errors: unknown[] = [];
  const server = createServer((req, res) => {
    void Promise.resolve().then(() => handler(req, res)).catch(error => {
      errors.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    assert.deepEqual(errors, []);
  });
  return `http://127.0.0.1:${address.port}`;
}

async function chatServer(t: TestContext, respond: (body: ChatRequest, req: IncomingMessage, res: ServerResponse) => unknown) {
  return serverFor(t, async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const result = respond(JSON.parse(body) as ChatRequest, req, res);
    if (result !== undefined) json(res, result);
  });
}

function changeEnv(t: TestContext, name: string, value: string) {
  const old = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
}

test('local coding uses real worktree tools and persists zero API cost despite exhausted budgets', async t => {
  changeEnv(t, 'YM_FIXTURE_LOCAL_TOKEN', 'fixture-local');
  changeEnv(t, 'OPENAI_API_KEY', 'fixture-cloud');
  let turns = 0;
  const endpoint = await chatServer(t, (body, req) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-local');
    assert.equal(body.model, models.standard);
    assert.equal(body.temperature, 0.25);
    assert.deepEqual(body.tools.map(item => item.function.name).sort(),
      ['edit_file', 'list_files', 'read_file', 'run_command', 'search_files', 'write_file']);
    turns++;
    const results = Object.fromEntries(body.messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id!, m.content]));
    const usage = { prompt_tokens: 30, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 5 } };
    if (turns === 1) return completion({ tool_calls: [
      tool('write', 'write_file', { path: 'note.txt', content: 'old text\n' }),
      tool('traversal', 'write_file', { path: '../escape.txt', content: 'bad' }),
      tool('metadata', 'write_file', { path: '.git/config', content: 'bad' }),
      tool('symlink', 'read_file', { path: 'outside/private.txt' }),
    ] }, usage);
    assert.equal(results.write, 'File written.');
    assert.match(results.traversal!, /escapes the worktree/);
    assert.match(results.metadata!, /Git metadata/);
    assert.match(results.symlink!, /escapes the worktree/);
    if (turns === 2) return completion({ tool_calls: [
      tool('edit', 'edit_file', { path: 'note.txt', old_text: 'old', new_text: 'new' }),
      tool('read', 'read_file', { path: 'note.txt' }),
      tool('list', 'list_files', { path: '.' }),
      tool('find', 'search_files', { path: '.', query: 'new text' }),
      tool('shell', 'run_command', { command: 'test -f .git && test -z "${YM_FIXTURE_LOCAL_TOKEN:-}${OPENAI_API_KEY:-}" && cat note.txt' }),
    ] }, usage);
    assert.equal(results.edit, 'File edited.');
    assert.equal(results.read, 'new text\n');
    assert.match(results.list!, /note\.txt/);
    assert.doesNotMatch(results.list!, /\.git|outside|private/);
    assert.match(results.find!, /note\.txt:1: new text/);
    assert.match(results.shell!, /^Exit code 0\.\nnew text/);
    return completion({ content: 'Updated note.txt.' }, usage);
  });
  const box = sandbox({
    agents: { local: { enabled: true, endpoint: endpoint + '/v1/', models, apiKeyEnv: 'YM_FIXTURE_LOCAL_TOKEN', temperature: 0.25 } },
    routing: { standard: ['mock', 'local'] }, budget: { dailyUsd: 0, perTaskUsd: 0 },
    review: { mode: 'never' }, worktree: { warmStart: 'off' },
  });
  writeFileSync(join(box.root, 'private.txt'), 'outside the worktree');
  symlinkSync(box.root, join(box.repo, 'outside'));
  sh(box.repo, 'git', ['add', 'outside']);
  sh(box.repo, 'git', ['commit', '-qm', 'symlink fixture']);
  const config = loadConfig(box.repo);
  const coord = new Coordinator(openDb(join(box.home, 'local.sqlite')));
  t.after(() => coord.db.close());
  const api = localClient(buildMethods(coord, { machineId: 'm1' }));
  const project = await coord.registerProject(box.repo);
  const task = coord.addTasks(project.id, [{ title: 'Create note', prompt: 'Write and verify note.txt', files: ['note.txt'], tier: 'standard' }], 'test').created[0]!;
  const claim = coord.claimNext({ machineId: 'm1', agents: ['mock', 'local'], repos: { [project.id]: box.repo }, runningByAgent: {} });
  assert.ok(claim);
  assert.equal(claim.route.agent, 'local');
  assert.equal(claim.reservation.amountUsd, 0);
  const allowance = { taskId: task.id, taskCapUsd: 0, dailyCapUsd: 5 };
  assert.equal(readAllowance(coord.db, allowance).heldUnspentUsd, 0);
  assert.equal(readAllowance(coord.db, allowance).awaitingUsage, 0);
  const cloud = reserve(coord.db, { phase: 'plan', projectId: project.id, taskId: null, taskCapUsd: null, dailyCapUsd: 5, enforcement: 'reactive' });
  assert.ok(cloud.ok);
  assert.equal(cloud.reservation.amountUsd, 5);
  release(coord.db, cloud.reservation.id, { kind: 'no_launch' });
  const result = await runAttempt({ api, machineId: 'm1', task: claim.task, project, repoPath: box.repo, config,
    agent: claim.route.agent, model: claim.route.model, startPoint: 'main', verifySlots: new Semaphore(1), installed: ['local'] });
  assert.equal(result.status, 'ready', result.message);
  const cwd = worktreePathFor(config, project, task.id);
  assert.equal(readFileSync(join(cwd, 'note.txt'), 'utf8'), 'new text\n');
  assert.equal(existsSync(join(dirname(cwd), 'escape.txt')), false);
  assert.equal(readFileSync(join(box.root, 'private.txt'), 'utf8'), 'outside the worktree');
  assert.equal(turns, 3);
  const [run] = coord.runsFor(task.id);
  assert.ok(run);
  assert.equal(run.usage_provenance, 'local');
  assert.equal(run.cost_estimated, false);
  assert.equal(coord.db.prepare('SELECT cost_estimated FROM runs WHERE id = ?').get(run.id)?.cost_estimated, 0);
  assert.equal(run.cost_usd, 0);
  assert.equal(run.tokens_in, 90);
  assert.equal(run.tokens_out, 21);
  assert.equal(run.cache_read_tokens, 15);
  const ledger = coord.db.prepare('SELECT DISTINCT provenance FROM usage_ledger WHERE run_id = ?').all(run.id);
  assert.deepEqual(ledger.map(row => row.provenance), ['local']);
  const local = readAllowance(coord.db, allowance);
  assert.equal(local.dailyRemainingUsd, 5);
  assert.match(describeAllowance(local).join('\n'), /\$0\.00 observed today \(local — zero API cost; local compute\/power not metered\)/);
  recordUsageDelta(coord.db, { runId: 'cloud-fixture', sequence: 1, taskId: null, projectId: project.id, tokensIn: 2, tokensOut: 1, costUsd: 1, provenance: 'estimated' });
  const mixed = readAllowance(coord.db, allowance);
  assert.equal(mixed.provenance, 'mixed');
  assert.equal(mixed.observedTodayUsd, 1);
});

test('read-only plans and reviews reject undeclared tools and retain provenance with missing counts', async t => {
  const plan = { tasks: [{ title: 'Local plan', prompt: 'Update documentation', files: ['README.md'] }] };
  const endpoint = await chatServer(t, body => {
    assert.deepEqual(body.tools.map(item => item.function.name).sort(), ['list_files', 'read_file', 'search_files']);
    const prompt = body.messages.find(m => m.role === 'user')!.content!;
    const review = prompt.includes('YARDMASTER-REVIEW');
    const output = review ? { verdict: 'approve', issues: [], summary: 'Looks correct.' } : plan;
    if (body.messages.every(m => m.role !== 'tool')) {
      return completion({ content: JSON.stringify({ tool_calls: [
        tool('write', 'write_file', { path: 'bad.txt', content: 'bad' }),
        tool('shell', 'run_command', { command: 'touch bad.txt' }),
        tool('read', 'read_file', { path: 'README.md' }),
      ] }) });
    }
    assert.deepEqual(body.messages.filter(m => m.role === 'tool').map(m => m.content),
      ['Tool is unavailable in this mode.', 'Tool is unavailable in this mode.', '# demo\n']);
    return completion({ content: JSON.stringify(output) }, review ? { prompt_tokens: 10, completion_tokens: 3 } : undefined);
  });
  const box = sandbox({ agents: { local: { enabled: true, endpoint, models } }, review: { reviewers: ['local'], maxTurns: 15 }, budget: { dailyUsd: 0, perTaskUsd: 0 } });
  const config = loadConfig(box.repo);
  const database = join(box.home, 'local.sqlite');
  const coord = new Coordinator(openDb(database));
  t.after(() => coord.db.close());
  const client = localClient(buildMethods(coord, { machineId: 'm1' }));
  const project = await coord.registerProject(box.repo);
  const managed = await planGoalManaged('Update documentation', { cwd: box.repo, agent: 'local', config, client, projectId: project.id, machineId: 'm1', hub: `local:${database}` });
  assert.equal(managed.tasks[0]!.title, 'Local plan');
  assert.equal(managed.tokensIn, 0);
  assert.equal(managed.tokensOut, 0);
  const row = coord.db.prepare("SELECT usage_provenance, cost_estimated, cost_usd FROM runs WHERE role = 'plan'").get();
  assert.equal(row?.usage_provenance, 'local');
  assert.equal(row?.cost_estimated, 0);
  assert.equal(row?.cost_usd, 0);

  const task = coord.addTasks(project.id, plan.tasks, 'test').created[0]!;
  const review = await runReview({ config, task, cwd: box.repo, implementer: 'codex', installed: ['local'], base: 'HEAD' });
  assert.ok('review' in review, JSON.stringify(review));
  assert.equal(review.review.verdict, 'approve');
  assert.equal(review.usage.provenance, 'local');
  assert.equal(review.costEstimated, false);
  assert.equal(review.tokensIn, 10);
  assert.equal(review.tokensOut, 3);
  assert.equal(existsSync(join(box.repo, 'bad.txt')), false);
});

test('local detection is opt-in and supports tier, offline and cross-family routing', t => {
  changeEnv(t, 'YARDMASTER_LOCAL_MODEL', '');
  changeEnv(t, 'YARDMASTER_LOCAL_URL', '');
  const defaultConfig = resolveConfig([{}]);
  assert.equal(detectAgents(defaultConfig).includes('local'), false);
  assert.equal(detectAgents(resolveConfig([{ agents: { local: { enabled: true } } }])).includes('local'), false);
  const overrides = { agents: { local: { provider: 'llamacpp', temperature: 0.1, maxTurns: 15, requestTimeoutMs: 2000, apiKeyEnv: 'LOCAL_TOKEN' } } };
  assert.deepEqual(unknownSettings(overrides), []);
  assert.equal(detectAgents(resolveConfig([overrides])).includes('local'), false);
  process.env.YARDMASTER_LOCAL_MODEL = 'env-model';
  assert.ok(detectAgents(resolveConfig([{ agents: { local: { enabled: true } } }])).includes('local'));
  const config = resolveConfig([overrides, {
    agents: { local: { enabled: true, models: { standard: 'offline-model' } } },
    routing: { cheap: ['codex', 'local'] }, review: { reviewers: ['codex', 'local'] },
  }]);
  assert.equal(agentSettings(config, 'local').maxParallel, 1);
  const route = chooseAgent({ config, tier: 'cheap', forced: null, installed: ['local'], runningByAgent: {}, stats: {} });
  assert.deepEqual([route?.agent, route?.model], ['local', 'offline-model']);
  assert.equal(chooseAgent({ config: defaultConfig, tier: 'cheap', forced: null, installed: ['local'], runningByAgent: {}, stats: {} }), null);
  assert.equal(chooseReviewer(config, 'codex', ['codex', 'local'], AGENT_FAMILY), 'local');
  assert.equal(chooseReviewer(config, 'local', ['local'], AGENT_FAMILY), 'local');
  const spec = getAdapter('local')!.build({ cwd: '.', prompt: 'stdin only', model: null, settings: agentSettings(config, 'local'), maxTurns: 4 });
  assert.equal(spec.stdin, 'stdin only');
  assert.equal(spec.args.length, 1);
  assert.equal(JSON.parse(spec.env!.YM_LOCAL_CONFIG!).maxTurns, 4);
});

test('endpoint validation refuses remote HTTP, URL credentials and HTTP redirects', async t => {
  const box = sandbox();
  assert.equal(validateLocalEndpoint('http://127.2.3.4:8000/base/v1///'), 'http://127.2.3.4:8000/base');
  assert.equal(validateLocalEndpoint('http://[::1]:8000/v1'), 'http://[::1]:8000');
  assert.equal(validateLocalEndpoint('http://localhost:8000/'), 'http://localhost:8000');
  assert.throws(() => validateLocalEndpoint('https://example.invalid'), /loopback/);
  assert.throws(() => validateLocalEndpoint('http://192.168.1.2', true), /HTTPS/);
  assert.throws(() => validateLocalEndpoint('http://user:token@localhost:3333'), /without credentials/);
  assert.equal(validateLocalEndpoint('https://example.invalid/v1', true), 'https://example.invalid');

  const remote = await runOneShot({ agent: 'local', config: configFor('http://192.168.1.2'), model: 'coder', prompt: 'never send this', cwd: box.repo });
  assert.equal(remote.ok, false);
  assert.match(remote.error, /loopback/);
  let redirected = 0;
  const endpoint = await serverFor(t, (req, res) => {
    if (req.url === '/sink') { redirected++; return json(res, {}); }
    res.writeHead(307, { location: '/sink' });
    res.end();
  });
  const result = await runOneShot({ agent: 'local', config: configFor(endpoint), model: 'coder', prompt: 'never redirect this', cwd: box.repo });
  assert.equal(result.ok, false);
  assert.match(result.error, /redirects are refused/);
  const probe = await probeLocalProvider({ provider: 'openai-compatible', endpoint });
  assert.equal(probe.reachable, false);
  assert.equal(redirected, 0);
});

test('local discovery handles Ollama and OpenAI model lists and unreachable endpoints', async t => {
  const endpoint = await serverFor(t, (req, res) => {
    if (req.url === '/api/tags') return json(res, { models: [{ name: 'ollama-one' }, { name: 'ollama-one' }, { name: 'ollama-two' }] });
    assert.equal(req.url, '/v1/models');
    json(res, { data: [{ id: 'openai-format' }] });
  });
  const ollama = await discoverLocalModels(configFor(endpoint + '/v1/', { provider: 'ollama' }));
  assert.ok(ollama.configured && ollama.enabled && ollama.reachable);
  assert.equal(ollama.endpoint, endpoint);
  assert.deepEqual(ollama.models, ['ollama-one', 'ollama-two']);
  assert.ok(ollama.detectedServers.some(server => server.endpoint === endpoint && server.reachable));
  const openai = await discoverLocalModels(configFor(endpoint));
  assert.deepEqual(openai.models, ['openai-format']);

  const unresponsive = await serverFor(t, () => undefined);
  const unreachable = await discoverLocalModels(configFor(unresponsive), { timeoutMs: 100 });
  assert.equal(unreachable.reachable, false);
  assert.deepEqual(unreachable.models, []);
  assert.match(unreachable.error ?? '', /timed out/);
});

test('turn caps and timeouts finish cleanly', async t => {
  const box = sandbox();
  const endpoint = await chatServer(t, () => completion({ tool_calls: [tool('late', 'write_file', { path: 'late.txt', content: 'bad' })] }));
  const last = await runOneShot({ agent: 'local', config: configFor(endpoint), prompt: 'turn limit', cwd: box.repo, maxTurns: 1 });
  assert.equal(last.ok, false);
  assert.match(last.error, /1-turn limit/);
  assert.equal(existsSync(join(box.repo, 'late.txt')), false);
  assert.equal(last.usage.provenance, 'local');
  const hung = await chatServer(t, () => undefined);
  const timeout = await runOneShot({ agent: 'local', config: configFor(hung, { requestTimeoutMs: 1000 }), prompt: 'request timeout', cwd: box.repo });
  assert.equal(timeout.ok, false);
  assert.match(timeout.error, /request timed out/);
  assert.equal(timeout.reaped, true);
  const abort = new AbortController();
  const canceledEndpoint = await chatServer(t, () => { abort.abort('test interruption'); });
  const canceled = await runOneShot({ agent: 'local', config: configFor(canceledEndpoint), prompt: 'interrupt', cwd: box.repo, signal: abort.signal });
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.reaped, true);
});

test('usage counts local tokens without estimating spend and mixes with cloud usage', () => {
  const reported = { type: 'usage' as const, tokensIn: 50, tokensOut: 10, costUsd: 5, cumulative: false };
  const price = { inPerM: 3, outPerM: 15 };
  const meter = new UsageMeter(price);
  meter.add({ ...reported, local: true });
  assert.equal(meter.provenance, 'local');
  assert.equal(meter.estimated, false);
  assert.equal(meter.spent, 0);
  meter.add({ ...reported, costUsd: 0.25 });
  assert.equal(meter.provenance, 'mixed');
  assert.equal(meter.spent, 0.25);
  assert.equal(meter.tokensIn, 100);
  const builtIn = new UsageMeter(price, 0, { local: true });
  builtIn.add(reported);
  assert.equal(builtIn.provenance, 'local');
  assert.equal(builtIn.spent, 0);
});

test('owner RPCs persist local configuration and deny real worker credentials; status and doctor report readiness', async t => {
  const box = sandbox({ note: 'preserve user setting', agents: { codex: { enabled: false, maxParallel: 9 } } });
  const endpoint = await serverFor(t, (req, res) => {
    assert.equal(req.url, '/api/tags');
    json(res, { models: [{ name: 'cli-coder' }] });
  });
  const ownerToken = 'fixture-owner';
  const hub = new Hub({ db: openDb(join(box.home, 'local.sqlite')), token: ownerToken, machineId: 'm-hub', host: '127.0.0.1', port: 0, includeMock: false, quiet: true });
  t.after(async () => { await hub.stop(); hub.coord.db.close(); });
  const project = await hub.coord.registerProject(box.repo);
  const store = new PairingStore(hub.coord.db, { ownerId: 'personal' });
  const invite = store.createInvitation({ kind: 'owner', ownerId: 'personal' }, { projectId: project.id });
  const { token } = store.redeemInvitation(invite.code, 'm-worker');
  const url = await hub.start();
  const owner = remoteClient(url, ownerToken);
  const worker = remoteClient(url, token);
  assert.equal((await owner['local.status']({})).enabled, false);
  const patch = { enabled: true, provider: 'ollama' as const, endpoint, models: { standard: 'cli-coder' },
    includeInRouting: true, includeInReviewers: true, maxParallel: 2, temperature: 0.2 };
  await assert.rejects(worker['local.status']({}), /not permitted|scope|denied|authorized/i);
  await assert.rejects(worker['local.configure'](patch), /not permitted|scope|denied|authorized/i);
  await assert.rejects(owner['local.configure']({ endpoint: 'http://192.168.1.7', allowRemoteEndpoint: true }), /HTTPS/);
  const status = await owner['local.configure'](patch);
  assert.ok(status.enabled && status.reachable && status.includeInReviewers);
  assert.deepEqual(status.routingTiers, ['cheap', 'standard', 'strong']);
  assert.equal(status.settings.maxParallel, 2);
  assert.equal(status.settings.temperature, 0.2);
  assert.deepEqual((await owner['local.status']({})).models, ['cli-coder']);

  const cli = (args: string[]) => runFile(process.execPath, [cliFile, ...args], { cwd: box.repo, env: { ...process.env, NO_COLOR: '1' }, timeout: 15_000 });
  const { stdout } = await cli(['local', 'status', '--json']);
  assert.deepEqual(JSON.parse(stdout).models, ['cli-coder']);
  assert.match((await cli(['local', 'models', '--provider', 'ollama', '--endpoint', endpoint])).stdout, /cli-coder/);
  const doctor = (await cli(['doctor', '--details'])).stdout;
  assert.match(doctor, /local model readiness\s+ready/);
  assert.match(doctor, /Local model server: ollama.*cli-coder/);
  assert.match(doctor, /Cost coverage: provider-reported \/ estimated \/ local \(zero API cost\) \/ unknown; missing usage is not free\./);
  await Promise.all([
    cli(['local', 'configure', '--provider', 'ollama', '--model', 'cli-coder', '--cheap', 'small', '--enable', '--route', '--review']),
    owner['local.configure']({ maxParallel: 4 }),
  ]);
  await cli(['local', 'configure', '--disable']);
  const saved = JSON.parse(readFileSync(join(box.home, 'config.json'), 'utf8'));
  assert.equal(saved.note, 'preserve user setting');
  assert.equal(saved.agents.codex.maxParallel, 9);
  assert.equal(saved.agents.local.enabled, false);
  assert.equal(saved.agents.local.maxParallel, 4);
  assert.deepEqual(saved.agents.local.models, { cheap: 'small', standard: 'cli-coder', strong: 'cli-coder' });
  const removed = await owner['local.configure']({ includeInRouting: false, includeInReviewers: false });
  assert.equal(removed.includeInRouting, false);
  assert.equal(removed.includeInReviewers, false);
});
