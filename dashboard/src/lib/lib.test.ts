import { describe, expect, test } from 'vitest';
import { board, now } from '@/test/fixtures';
import { pauseView, queueReason, statusSentence, warningGroups, workLists } from './derive';
import { parsePatch } from './diff';
import { ago, elapsed, feedText, phaseOf, roughAgo, shortTitle, tidyActivity, tidyPaths } from './format';
import { listed, outsideFiles } from './scope';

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
    expect(tidyActivity('tool Bash cd "/Users/owner/real outreach/worktrees/t-0123456789ab" && cd \'my app\' && npm test')).toBe("Running: cd 'my app' && npm test");
    expect(tidyPaths(`16:24 tool Bash cd "${wt}"; npm test\n16:25 edit Write ${wt}/src/a.ts`, wt)).toBe('16:24 tool Bash npm test\n16:25 edit Write src/a.ts');
  });
  test('phases read as plain words, and a stopped task keeps none', () => {
    expect(phaseOf({ status: 'running', phase: 'agent' })).toBe('Coding');
    expect(phaseOf({ status: 'running', phase: 'setup:spawning' })).toBe('Installing dependencies');
    expect(phaseOf({ status: 'verifying', phase: 'review_wait' })).toBe('In review');
    expect(phaseOf({ status: 'ready', needsApproval: true })).toBe('Waiting for your approval');
    expect(phaseOf({ status: 'needs_human', phase: 'agent' })).toBe('');
  });
  test('elapsed time keeps counting from the start', () => {
    expect(elapsed(now - 30_000, now)).toBe('under 1m');
    expect(elapsed(now - 12 * 60_000, now)).toBe('12m');
    expect(elapsed(now - 95 * 60_000, now)).toBe('1h 35m');
  });
  test('the feed names a task in a few words and drops machine ids', () => {
    const long = 'BestSpace issue #148: isolate the KaTeX stylesheet from plain assistant chat. Today src/components/ai-elements/message.tsx imports the stylesheet';
    expect(feedText(`Merged "${long}" into yardmaster/trial`)).toBe('Merged "BestSpace issue #148: isolate the KaTeX stylesh…" into yardmaster/trial');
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
    expect(statusSentence(b, lists, null)).toBe('3 tasks need you. 1 task working. 22 tasks queued');
  });
  test('an older hub without kinds still tells a question from a failure', () => {
    const old = board({ attention: [{ id: 'a', title: 'A', status: 'needs_human', why: 'The agent stopped to ask a question: "Which one?". Answer it by adding details to the task and retrying.' }] });
    const [item] = workLists(old).needs;
    expect(item!.kind).toBe('question');
    expect(item!.question).toBe('Which one?');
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
});

describe('allowed files', () => {
  test('files a pattern already allows are not reported again; braces are one pattern', () => {
    expect(outsideFiles('Changed files outside its declared scope: docs/ledger.md, src/chat/new.ts, src/privacy/map.ts. Only change src/chat/**, docs/ledger.json.', ['src/chat/**', 'docs/ledger.json']).files).toEqual(['docs/ledger.md', 'src/privacy/map.ts']);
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
