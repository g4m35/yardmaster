import { describe, expect, test } from 'vitest';
import { board, digest, feature, now, piece } from '@/test/fixtures';
import { featureGroups, featureNeeds, featureSentence, firstFeatureNeed, needsParts, pauseView, queueReason, reviewOf, statusSentence, stopReason, warningGroups, workLists } from './derive';
import { parsePatch } from './diff';
import { digestSummary } from './features';
import { agoWords, ago, duration, elapsed, feedText, phaseOf, roughAgo, shortTitle, tidyActivity, tidyPaths } from './format';
import { parseRoute, routeHash } from './route';
import { listed, outsideFiles } from './scope';
import { trackInputModality } from './modality';

describe('plain words for a row', () => {
  test('a row on a slow clock says just now under a minute; exact ages keep their seconds', () => {
    expect(roughAgo(now - 25_000, now)).toBe('just now');
    expect(roughAgo(now, now)).toBe('just now');
    expect(roughAgo(now - 59_999, now)).toBe('just now');
    expect(roughAgo(now - 60_000, now)).toBe('1m ago');
    expect(roughAgo(now - 3 * 3600_000, now)).toBe('3h ago');
    expect(roughAgo(null, now)).toBe('age unknown');
    expect(roughAgo(now + 5000, now)).toBe('age unknown');
    expect(ago(now - 25_000, now)).toBe('25s ago');
  });
  const wt = '/home/fixture/work/ym-managed/shop-1a2b3c/t-7837e47d0d4259a5';
  test('a long request becomes its first sentence, clipped', () => {
    expect(shortTitle("Shop issue #148: isolate the math stylesheet from plain chat. Today src/chat/message.tsx imports 'katex/dist/katex.min.css'")).toBe('Shop issue #148: isolate the math stylesheet from plain chat');
    expect(shortTitle('Fix login. Then update the docs.')).toBe('Fix login');
    expect(shortTitle('x'.repeat(200))).toHaveLength(96);
  });
  test('agent activity drops only the step into its own working copy and environment noise', () => {
    expect(tidyActivity(`tool Bash cd ${wt}; PATH="/home/fixture/.nvm/v22/b…`)).toBe('Running a command');
    expect(tidyActivity(`edit Write ${wt}/src/chat/message-response.tsx`)).toBe('Editing src/chat/message-response.tsx');
    expect(tidyActivity(`tool Bash cd ${wt} && cd packages/web && npm test`)).toBe('Running: cd packages/web && npm test');
    expect(tidyActivity('tool Bash cd "/Users/owner/acme workspace/worktrees/t-0123456789ab" && cd \'my app\' && npm test')).toBe("Running: cd 'my app' && npm test");
    expect(tidyPaths(`16:24 tool Bash cd "${wt}"; npm test\n16:25 edit Write ${wt}/src/a.ts`, wt)).toBe('16:24 tool Bash npm test\n16:25 edit Write src/a.ts');
  });
  test('phases read as plain words, and a stopped task keeps none', () => {
    expect(phaseOf({ status: 'running', phase: 'agent' })).toBe('Coding');
    expect(phaseOf({ status: 'running', phase: 'setup:spawning' })).toBe('Installing dependencies');
    expect(phaseOf({ status: 'verifying', phase: 'review_wait' })).toBe('In review');
    expect(phaseOf({ status: 'ready', needsApproval: true })).toBe('Ready to approve');
    expect(phaseOf({ status: 'needs_human', phase: 'agent' })).toBe('');
    expect(phaseOf({ status: 'ready' })).toBe('Merging soon');
    expect(phaseOf({ status: 'ready', waiting: 'Remote access is off.' })).toBe('Waiting for remote access');
  });
  test('elapsed time keeps counting from the start', () => {
    expect(elapsed(now - 30_000, now)).toBe('under 1m');
    expect(elapsed(now - 12 * 60_000, now)).toBe('12m');
    expect(elapsed(now - 95 * 60_000, now)).toBe('1h 35m');
  });
  test('the feed names a task in a few words and drops machine ids', () => {
    const long = 'Acme issue #148: isolate the KaTeX stylesheet from plain assistant chat. Today src/components/ai-elements/message.tsx imports the stylesheet';
    expect(feedText(`Merged "${long}" into yardmaster/trial`)).toBe('Merged "Acme issue #148: isolate the KaTeX stylesheet f…" into yardmaster/trial');
    expect(feedText('Hub started on http://127.0.0.1:7777 (m-laptop-754067)')).toBe('Hub started on http://127.0.0.1:7777');
  });
});

describe('one list of what needs the owner', () => {
  const ready = { id: 't-ready', title: 'Approval fixture', status: 'ready' as const, needsApproval: true };
  const b = board({
    active: [ready, { id: 't-run', title: 'Running', status: 'running' }, { id: 't-ask', title: 'Asking', status: 'running', asking: 'Should I also update the schema?' },
      ...Array.from({ length: 22 }, (_, i) => ({ id: 'q' + i, title: 'Queued ' + i, status: 'queued' as const }))],
    attention: [
      { id: 't-ready', title: 'Approval fixture', status: 'ready', why: 'Checks and review passed. Waiting for your approval.', kind: 'approval' },
      { id: 't-stop', title: 'Stopped', status: 'needs_human', why: 'The agent exited with an error: TypeError', kind: 'failure' },
    ],
  });
  test('a task waiting for approval is counted once, and a running agent that asks is waiting on the owner', () => {
    const lists = workLists(b);
    expect(lists.needs.map((n) => [n.id, n.kind])).toEqual([['t-ask', 'question'], ['t-ready', 'approval'], ['t-stop', 'failure']]);
    expect(lists.needs[0]!.question).toBe('Should I also update the schema?');
    expect(lists.working.map((t) => t.id)).toEqual(['t-run']);
    expect(lists.queued).toHaveLength(22);
    expect(statusSentence(b, lists, null)).toBe('3 tasks need you. 1 task working. 22 tasks waiting');
  });
  test('an older or newer hub without kinds still tells questions and scope stops from failures', () => {
    const b = board({
      attention: [
        { id: 'a', title: 'A', status: 'needs_human', why: 'The agent stopped to ask a question: "Which one?". Answer it by adding details to the task and retrying.' },
        { id: 'b', title: 'B', status: 'needs_human', why: 'The coding agent stopped to ask a question: "Which two?". Answer it by adding details and trying again, in the dashboard or with ym retry <id> --note "your answer".' },
        { id: 'c', title: 'C', status: 'needs_human', why: 'Changed files outside its declared scope: docs/a.md. Only change src/**.' },
        { id: 'd', title: 'D', status: 'needs_human', why: 'Changed files outside its allowed list: docs/b.md. Only change src/**.' },
      ],
    });
    const byId = new Map(workLists(b).needs.map((n) => [n.id, n]));
    expect(byId.get('a')!.kind).toBe('question');
    expect(byId.get('a')!.question).toBe('Which one?');
    expect(byId.get('b')!.kind).toBe('question');
    expect(byId.get('b')!.question).toBe('Which two?');
    expect(byId.get('c')!.kind).toBe('scope');
    expect(byId.get('d')!.kind).toBe('scope');
  });
  test('the sentence for quiet, paused and empty hubs', () => {
    expect(statusSentence(board(), workLists(board()), null)).toBe('All quiet. Nothing is running');
    const paused = board({ pausedProjects: [{ id: 'p-one', name: 'Fixture', by: 'you', since: now }] });
    expect(statusSentence(paused, workLists(paused), pauseView(paused, 'p-one'))).toBe('Paused. Nothing is running');
    expect(statusSentence(board({ projects: [] }), workLists(board()), null)).toBe('No project yet');
  });
});

describe('pauses', () => {
  test('a project paused on its own shows in the every-project view, with who and since when', () => {
    const b = board({ pausedProjects: [{ id: 'p-one', name: 'Fixture', by: 'dashboard', since: 1000 }] });
    expect(pauseView(b, 'p-one')).toEqual({ all: false, by: 'dashboard', since: 1000, projects: b.pausedProjects });
    expect(pauseView(b, null)?.projects).toHaveLength(1);
    expect(pauseView(board(), 'p-one')).toBeNull();
    expect(pauseView(board({ paused: { paused: true, by: 'you', scope: 'all', since: 5 } }), 'p-one')).toEqual({ all: true, by: 'you', since: 5, projects: [] });
  });
});

describe('warnings', () => {
  const stall = (n: number) => ({ taskId: 't' + n, kind: 'queue_stall' as const, detail: 'every agent slot is busy. It will start when one frees up, or raise maxParallel.', message: `"T${n}" is ready but hasn't started: every agent slot is busy.` });
  test('warnings fold by kind with a count; queue stalls become one reason for the whole queue', () => {
    const warnings = [stall(1), stall(2), stall(3), { taskId: 'a', kind: 'slow_progress' as const, message: '"A" has run 25 min without changing any files ($0.40 so far).' }, { taskId: 'b', kind: 'slow_progress' as const, message: '"B" has run 30 min without changing any files.' }];
    const groups = warningGroups(warnings);
    expect(groups.map((g) => [g.kind, g.items.length, g.title])).toEqual([['slow_progress', 2, '2 tasks are running without changing any files']]);
    expect(queueReason(warnings, [])).toBe('Every agent slot is busy. It will start when one frees up, or raise maxParallel.');
  });
  test('warnings without kinds still match both old and new stall messages', () => {
    const oldOnly = [{ taskId: 't1', message: '"T1" is ready but hasn\'t started: no machine is online.' }];
    const newOnly = [{ taskId: 't2', message: '"T2" is waiting to start: no machine is online.' }];
    expect(warningGroups(oldOnly)).toEqual([]);
    expect(warningGroups(newOnly)).toEqual([]);
    expect(queueReason(oldOnly, [])).toBe('No machine is online.');
    expect(queueReason(newOnly, [])).toBe('No machine is online.');
  });
});

describe('allowed files', () => {
  test('files a pattern already allows are not reported again; braces are one pattern', () => {
    expect(outsideFiles('Changed files outside its declared scope: docs/ledger.md, src/chat/new.ts, src/privacy/map.ts. Only change src/chat/**, docs/ledger.json.', ['src/chat/**', 'docs/ledger.json']).files).toEqual(['docs/ledger.md', 'src/privacy/map.ts']);
    expect(outsideFiles('Changed files outside its allowed list: docs/ledger.md, src/chat/new.ts, src/privacy/map.ts. Only change src/chat/**, docs/ledger.json.', ['src/chat/**', 'docs/ledger.json']).files).toEqual(['docs/ledger.md', 'src/privacy/map.ts']);
    expect(outsideFiles('Changed files outside its declared scope: src/client/app.ts, docs/guide/a.md, gen/out.md, ab.ts, lib/x.ts. Only change src/{client,server}/**, docs, gen/**/out.md, a?.ts.', ['src/{client,server}/**', 'docs', 'gen/**/out.md', 'a?.ts']).files).toEqual(['lib/x.ts']);
    expect(listed('src/{client,server}/**, docs, docs')).toEqual(['src/{client,server}/**', 'docs']);
  });
});

describe('the change', () => {
  test('inside a hunk, lines that look like file headers are changed lines', () => {
    const patch = 'diff --git a/src/a.ts b/src/a.ts\nindex 1111111..2222222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n keep\n-old line\n--- counter;\n+new line\n+++ counter;\n';
    const { sections } = parsePatch(patch, [{ path: 'src/a.ts' }]);
    expect(sections).toHaveLength(1);
    expect(sections[0]!.lines.filter((l) => l.kind === 'add').map((l) => l.text)).toEqual(['+new line', '+++ counter;']);
    expect(sections[0]!.lines.filter((l) => l.kind === 'add').map((l) => l.number)).toEqual([2, 3]);
    expect(sections[0]!.lines.filter((l) => l.kind === 'del').map((l) => l.text)).toEqual(['-old line', '--- counter;']);
    expect(sections[0]!.lines.some((l) => /index 1111111|\+\+\+ b\//.test(l.text))).toBe(false);
  });
});

describe('routes', () => {
  test('an empty or unknown address opens Overview, the home', () => {
    expect(parseRoute('')).toEqual({ view: 'overview', task: null, entry: null, feature: null, project: null, invalidLink: null });
    expect(parseRoute('#/')).toMatchObject({ view: 'overview', task: null, feature: null });
    expect(parseRoute('#/nowhere/else')).toMatchObject({ view: 'overview', task: null, feature: null });
  });
  test('existing and legacy links keep working', () => {
    expect(parseRoute('#/work/task/t-one')).toMatchObject({ view: 'work', task: 't-one', feature: null });
    expect(parseRoute('#/activity')).toMatchObject({ view: 'system', task: null });
    expect(parseRoute('#/hub/agent/run%3Ar-one')).toMatchObject({ view: 'system', entry: 'run:r-one' });
    expect(parseRoute('#/t3/task/x')).toMatchObject({ view: 'system', task: 'x' });
    expect(parseRoute('#/work/task/%ZZ')).toMatchObject({ view: 'work', task: null, invalidLink: '#/work/task/%ZZ' });
  });
  test('legacy feature links map onto Overview and round-trip cleanly', () => {
    const open = parseRoute('#/features/feature/task%3At-lone');
    expect(open).toMatchObject({ view: 'overview', feature: 'task:t-lone', task: null });
    expect(routeHash(open)).toBe('#/overview/feature/task%3At-lone');
    const pieceRoute = parseRoute('#/overview/task/t-one');
    expect(pieceRoute).toMatchObject({ view: 'overview', task: 't-one', feature: null });
    expect(routeHash(pieceRoute)).toBe('#/overview/task/t-one');
    expect(parseRoute('#/work/feature/x')).toMatchObject({ view: 'work', feature: null, invalidLink: null });
    expect(routeHash({ view: 'work', task: null, entry: null, feature: 'x' })).toBe('#/work');
    expect(parseRoute('#/overview/feature/')).toMatchObject({ view: 'overview', feature: null, invalidLink: '#/overview/feature/' });
  });
  test('Projects and Overview project links open the full project workspace', () => {
    expect(parseRoute('#/projects')).toEqual({ view: 'projects', task: null, entry: null, feature: null, project: null, invalidLink: null });
    const open = parseRoute('#/projects/project/pp-0123456789ab');
    expect(open).toMatchObject({ view: 'projects', project: 'pp-0123456789ab', task: null, feature: null });
    expect(routeHash(open)).toBe('#/projects/project/pp-0123456789ab');
    expect(routeHash({ view: 'projects', task: null, entry: null, project: 'a/b c' })).toBe('#/projects/project/a%2Fb%20c');
    expect(parseRoute('#/projects/project/a%2Fb%20c')).toMatchObject({ project: 'a/b c' });
    expect(parseRoute('#/overview/project/pp-0123456789ab')).toMatchObject({ view: 'projects', project: 'pp-0123456789ab', invalidLink: null });
    expect(routeHash({ view: 'work', task: null, entry: null, project: 'x' })).toBe('#/work');
    expect(parseRoute('#/projects/project/')).toMatchObject({ view: 'projects', project: null, invalidLink: '#/projects/project/' });
    expect(parseRoute('#/projects/project/%ZZ')).toMatchObject({ view: 'projects', project: null, invalidLink: '#/projects/project/%ZZ' });
  });
});

describe('features in plain words', () => {
  const groups = (list: Parameters<typeof featureGroups>[0]) => featureGroups(list);
  test('the sentence speaks in features, counting a flagged feature once, as needing the owner', () => {
    const list = [
      feature('a', { stage: 'ready', flags: ['needs_you'] }), feature('b', { flags: ['stuck'] }),
      feature('c'), feature('d', { stage: 'checking', flags: ['slow'] }), feature('e', { stage: 'checking' }), feature('f', { stage: 'building' }),
      feature('g', { stage: 'planned' }), feature('h', { stage: 'finished' }),
    ];
    const g = groups(list);
    expect([g.needs, g.progress, g.planned, g.finished].map((x) => x.map((f) => f.id))).toEqual([['a', 'b'], ['c', 'd', 'e', 'f'], ['g'], ['h']]);
    expect(featureSentence(g, null)).toBe('2 features need you. 4 in progress. 1 planned. 1 finished recently');
    expect(featureSentence(groups([feature('a', { flags: ['needs_you'] })]), null)).toBe('1 feature needs you');
    expect(featureSentence(groups([feature('c'), feature('d'), feature('e'), feature('f', { flags: ['needs_you'] })]), null)).toBe('1 feature needs you. 3 in progress');
    expect(featureSentence(groups([feature('c')]), null)).toBe('1 feature in progress. Nothing needs you');
    expect(featureSentence(groups([feature('g', { stage: 'planned' })]), pauseView(board({ paused: { paused: true, scope: 'all', by: 'you', since: 1 } }), null))).toBe('1 feature planned while paused. Nothing needs you');
    expect(featureSentence(groups([]), null)).toBe('No features yet');
  });
  test('one needs-you number: features first, then projects, and a count after a project names features again', () => {
    const g = groups([feature('a', { flags: ['needs_you'] }), feature('b', { flags: ['stuck'] }), feature('c'), feature('d', { stage: 'planned' })]);
    expect(featureSentence(g, null, 1)).toBe('2 features need you. 1 project needs you. 1 feature in progress. 1 planned');
    expect(featureSentence(groups([feature('c')]), null, 2)).toBe('2 projects need you. 1 feature in progress');
    expect(featureSentence(groups([]), null, 1)).toBe('1 project needs you');
    expect(needsParts(3, 1)).toEqual(['3 features need you.', '1 project needs you.']);
    expect(needsParts(0, 0)).toEqual([]);
  });
  test('a feature\'s waiting pieces become the board\'s need rows, longest waiting first; the first with an action leads the page', () => {
    const asked = { id: 't-ask', title: 'Ask', status: 'needs_human' as const, kind: 'question' as const, why: '', question: 'Which color?' };
    const ready = { id: 't-ok', title: 'Ok', status: 'ready' as const, kind: 'approval' as const, why: 'Waiting.' };
    const needs = workLists(board({ attention: [asked, ready] })).needs;
    const f = feature('a', { flags: ['needs_you'], pieces: [piece('t-ok', { wait: 'approval', waitingSince: now - 10 }), piece('t-ask', { wait: 'question', waitingSince: now - 900 }), piece('t-gone', { wait: 'failure', waitingSince: now - 5000 })] });
    expect(featureNeeds(f, needs).map((n) => n.id)).toEqual(['t-ask', 't-ok']);
    expect(firstFeatureNeed(featureGroups([feature('quiet'), f]), needs)).toBe('t-ask');
    expect(firstFeatureNeed(featureGroups([feature('quiet')]), needs)).toBeUndefined();
  });
  test('a stuck feature gives its stopped piece\'s reason', () => {
    const f = feature('s', { flags: ['stuck'], pieces: [piece('t1', { wait: 'failure', why: 'The checks failed the same way twice.', waitingSince: now - 100 }), piece('t2')] });
    expect(stopReason(f)).toBe('The checks failed the same way twice.');
    expect(stopReason(feature('n', { flags: ['needs_you'], pieces: [piece('t3', { wait: 'question', why: 'Which?' })] }))).toBeNull();
  });
  test('Review starts at the piece that has waited longest in the first feature that needs the owner', () => {
    const late = piece('t-late', { wait: 'approval', waitingSince: now - 1000 });
    const early = piece('t-early', { wait: 'question', waitingSince: now - 9000 });
    const g = featureGroups([feature('quiet'), feature('a', { flags: ['needs_you'], pieces: [piece('t-ok'), late, early] })]);
    expect(reviewOf(g)).toMatchObject({ feature: { id: 'a' }, piece: { taskId: 't-early' } });
    expect(reviewOf(featureGroups([feature('quiet')]))).toBeNull();
  });
  test('durations read the way a person says them', () => {
    expect(duration(20_000)).toBe('under a minute');
    expect(duration(40 * 60_000)).toBe('40 minutes');
    expect(duration(5 * 3600_000)).toBe('5 hours');
    expect(duration(30 * 3600_000)).toBe('30 hours');
    expect(duration(2 * 86400_000)).toBe('2 days');
    expect(agoWords(now - 10_000, now)).toBe('just now');
    expect(agoWords(now - 2 * 3600_000, now)).toBe('2 hours ago');
  });
  test('the digest says facts in sentences, most urgent named first, and nothing when nothing changed', () => {
    const item = (featureId: string, why?: string) => ({ featureId, name: 'Name ' + featureId, projectName: 'Fixture', at: now, why });
    expect(digestSummary(digest(), now)).toBeNull();
    const summary = digestSummary(digest({ since: now - 60_000, finished: [item('a'), item('b')], needsYou: [item('c', 'It asked which color.')], stuck: [item('d')], started: [item('a'), item('e'), item('f'), item('g')] }), now)!;
    expect(summary.lead).toMatch(/^Since .+: 2 features finished, 1 needs you, 1 got stuck, 4 features added\.$/);
    expect(summary.lines.map((l) => [l.featureId, l.text])).toEqual([['c', 'needs you: It asked which color.'], ['d', 'got stuck'], ['a', 'finished'], ['b', 'finished'], ['e', 'added']]);
    expect(digestSummary(digest({ stuck: [item('d'), item('e')] }), now)!.lead).toMatch(/: 2 features got stuck\.$/);
    expect(digestSummary(digest({ needsYou: [item('d')], started: [item('e'), item('f')] }), now)!.lead).toMatch(/: 1 feature needs you, 2 features added\.$/);
    expect(digestSummary(digest({ finished: [item('a')], started: [item('e')] }), now)!.lead).toMatch(/: 1 feature finished, 1 feature added\.$/);
    expect(digestSummary(digest({ started: [item('e')] }), now)!.lead).toMatch(/: 1 feature added\.$/);
  });
});

describe('pointer focus on tabs', () => {
  test('a press marks pointer input and a key marks keyboard input, and the style sheet keeps tabs ringless only after a press', async () => {
    const stop = trackInputModality(document);
    try {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(document.documentElement.dataset.input).toBe('pointer');
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      expect(document.documentElement.dataset.input).toBe('keyboard');
    } finally { stop(); }
    expect(document.documentElement.dataset.input).toBeUndefined();
    const fs = await import(/* @vite-ignore */ 'node:fs' as string) as { readFileSync: (path: URL, encoding: 'utf8') => string };
    // Read through a variable: Vite rewrites a literal new URL(path, import.meta.url) into a served address.
    const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    expect(read('../styles/app.css')).toMatch(/:root\[data-input="pointer"\] \[role="tab"\]:focus-visible \{ outline: none !important; \}/);
    expect(read('../app/AgentOnboarding.module.css'), 'commands do not widen the page on a phone').toMatch(/\.panel > \* \{ min-width: 0; \}/);
    expect(read('../main.tsx')).toMatch(/trackInputModality\(\);/);
  });
});
