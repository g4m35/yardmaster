import { test } from 'node:test';
import assert from 'node:assert/strict';
import { joinedComputer, joinedWorld, mock } from './joined-harness.ts';
import { settleTasks, sh, until } from './helpers.ts';

/** Short connection drops, at the moments where they used to stop healthy work or leave it waiting forever. */

type Call = { method: string; patch: { phase?: string; status?: string; pid?: number | null }; phase: string | null | undefined };

type Lost = 'the request' | 'only its answer';
/** Losing the answer matters most where a call must not be made twice; the rest take turns, because each drop takes seconds. */
const MOMENTS: { name: string; lost: Lost[]; at: (call: Call) => boolean }[] = [
  { name: 'while the attempt starts', lost: ['the request', 'only its answer'], at: (c) => c.method === 'run.start' },
  { name: 'before the agent may start', lost: ['the request'], at: (c) => c.patch.phase === 'agent:spawning' },
  { name: 'as the agent registers', lost: ['only its answer'], at: (c) => c.patch.phase === 'agent' && typeof c.patch.pid === 'number' },
  { name: 'in a git command next to the agent', lost: ['the request'], at: (c) => c.method === 'run.utility' && c.phase === 'agent' },
  { name: 'as the agent ends', lost: ['the request'], at: (c) => c.patch.phase === 'collect' },
  { name: 'before a check may start', lost: ['only its answer'], at: (c) => c.patch.phase === 'verify:spawning' },
  { name: 'during a check', lost: ['the request'], at: (c) => c.patch.phase === 'verify' && typeof c.patch.pid === 'number' },
  { name: 'as the finished work is reported', lost: ['the request', 'only its answer'], at: (c) => c.method === 'task.update' && c.patch.status === 'ready' },
];

for (const lost of ['the request', 'only its answer'] as Lost[]) test(`a connection that drops and loses ${lost} costs no work, whenever that happens`, { timeout: 170_000 }, async (t) => {
  const w = await joinedWorld(t);
  await joinedComputer(t, w, { pace: { overlapMs: 300, reportMs: 200 } });
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  for (const { name, at } of MOMENTS.filter((m) => m.lost.includes(lost))) {
    const file = `${name.replaceAll(' ', '-')}/a.txt`;
    let cut = 0, id = '';
    globalThis.fetch = async (url, init) => {
      const method = /\/api\/rpc\/([\w.]+)$/.exec(String(url))?.[1];
      if (cut || !method || !id || !(init?.headers && 'x-yardmaster-channel' in init.headers)) return real(url, init);
      const params = JSON.parse(String(init.body)) as { patch?: Call['patch'] };
      if (!at({ method, patch: params.patch ?? {}, phase: w.hub.coord.latestRun(id)?.phase })) return real(url, init);
      cut = Date.now();
      if (lost === 'only its answer') await real(url, init);
      w.cut();
      throw new Error('The connection was cut.');
    };
    id = w.hub.coord.addTasks(w.project.id, [mock(`Drop ${name}`, `@mock sleep 1500\n@mock write ${file} kept`, [`${file.split('/')[0]}/**`])], 'test').created[0]!.id;
    const [done] = await settleTasks(w.hub.coord, [id], w.root, 45_000);
    assert.ok(cut, `${name}: the connection was cut`);
    const runs = w.hub.coord.runsFor(id);
    assert.deepEqual([done!.status, runs.length], ['done', 1], `${name}: ${JSON.stringify({ attention: (done as { attention?: string }).attention, runs: runs.map((r) => [r.status, r.phase, r.stop_reason]) })}`);
    assert.equal(sh(w.repo, 'git', ['show', `yardmaster/integration:${file}`]), 'kept');
    t.diagnostic(`${name}: done ${((Date.now() - cut) / 1000).toFixed(1)} s after the drop`);
  }
  await until(() => w.wires().length, (n) => n === 1, 5000, 'one connection');
});
