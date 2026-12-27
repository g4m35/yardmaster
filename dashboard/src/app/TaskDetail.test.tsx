import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { board, detail, entry, fakeHub, nativeHandoff, now, registry, settle, type Respond } from '@/test/fixtures';
import { renderApp } from '@/test/render';
import { setMedia } from '@/test/setup';
import type { TaskDetail } from '@/lib/types';

let cleanupApp: (() => void) | null = null;
beforeEach(() => { location.hash = '#/work'; });
afterEach(() => { cleanupApp?.(); cleanupApp = null; vi.unstubAllGlobals(); });

/** Opens one task on a page whose hub answers with `respond`, falling back to an empty board. */
async function openTask(respond: Respond, id = 't-one') {
  const hub = fakeHub((m, p) => respond(m, p) ?? (m === 'board.status' ? board() : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : m === 'task.logs' ? '' : m === 'task.diff' ? null : {}));
  const r = renderApp();
  cleanupApp = r.unmount;
  await screen.findByRole('heading', { level: 1 });
  act(() => { location.hash = '#/work/task/' + id; window.dispatchEvent(new HashChangeEvent('hashchange')); });
  const panel = await screen.findByRole('dialog');
  return { hub, store: r.store, panel };
}

const wt = '/home/fixture/work/ym-managed/shop-1a2b3c/t-one';
const checking = (): TaskDetail => detail('t-one', { status: 'verifying', title: 'Exact fixture task', prompt: 'Exact fixture task. Then a second sentence with the detail.', budget_usd: 3, cost_usd: 1.2,
  started_at: now - 20 * 60_000, branch: 'yardmaster/t-one', base_sha: 'bf5811951c3f618a8a43c5648eae95f7014215cc', worktree: wt },
{ label: 'Checking', runs: [{ role: 'implement', agent: 'claude', model: 'opus', effort: 'high', phase: 'verify', cost_estimated: true, touched: ['src/a.ts', 'src/b.ts'] }],
  events: [{ id: 1, ts: now - 60_000, message: 'claude (opus) started "Exact fixture task"' }] });

describe('a task in view', () => {
  test('a saved change shows PR checks and can send feedback on its exact added line', async () => {
    const head = 'c'.repeat(40);
    const ready = detail('t-one', { status: 'ready', attention: 'Waiting.', base_sha: 'b'.repeat(40), head_sha: head, branch: 'yardmaster/t-one' });
    const { hub, panel } = await openTask(method => method === 'task.get' ? ready : method === 'task.diff'
      ? { source: 'artifact', files: [{ path: 'src/a.ts' }], patch: 'diff --git a/src/a.ts b/src/a.ts\n@@ -2,0 +4 @@\n+new line\n' }
      : method === 'task.pullRequest'
        ? { number: 7, url: 'https://github.com/example/repo/pull/7', draft: false, checks: [{ name: 'build', status: 'failure' }],
          changesRequestedBy: ['reviewer'], comments: [], incomplete: false }
        : undefined);
    await userEvent.click(await within(panel).findByRole('button', { name: 'Check pull request' }));
    expect(await within(panel).findByRole('link', { name: 'PR #7' })).toBeTruthy();
    expect(within(panel).getByText('Changes requested by reviewer.')).toBeTruthy();
    expect(within(panel).getByRole('list', { name: 'PR checks' }).textContent).toBe('Failed build');
    await userEvent.click(await within(panel).findByRole('button', { name: 'Request changes' }));
    await userEvent.type(within(panel).getByRole('textbox', { name: 'What should change?' }), 'Use the shared helper.');
    await userEvent.click(within(panel).getByRole('button', { name: 'Send to agent' }));
    expect(hub.calls.find(call => call.method === 'task.requestChanges')?.params).toEqual({
      id: 't-one', commit: head, path: 'src/a.ts', line: 4, note: 'Use the shared helper.',
    });
  });

  test('finished work that waits for remote access says so in the list and at the top of the task, until it does not', async () => {
    const waiting = 'Remote access is off, so the finished work is still on box.';
    let away = true;
    const { store, panel } = await openTask((m) => m === 'task.get' ? detail('t-one', { status: 'ready', ready_at: now }, { waiting: away ? waiting : null })
      : m === 'board.status' ? board({ active: [{ id: 't-one', title: 'Exact t-one', status: 'ready', readyAt: now, waiting: away ? waiting : null }] }) : undefined);
    expect(await within(panel).findByText(waiting)).toBeTruthy();
    expect(screen.getAllByText(waiting).length).toBe(2);
    expect(screen.getByText('Ready to merge · Waiting for remote access')).toBeTruthy();
    expect(screen.queryByText(/Merging soon/)).toBeNull();
    away = false;
    await act(async () => { await store.refresh(); await settle(); });
    expect((await screen.findAllByText(/Merging soon/)).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByText(waiting)).toBeNull());
  });

  test('opens on what its state calls for, and keeps the chosen panel and focus across live updates', async () => {
    const { hub, store, panel } = await openTask((m) => m === 'task.get' ? checking() : m === 'task.logs' ? `16:24 tool Bash cd "${wt}"; npm test\n16:25 edit Write ${wt}/src/a.ts` : undefined);
    expect(await within(panel).findByRole('heading', { name: 'Exact fixture task' })).toBeTruthy();
    expect(await within(panel).findByText('Running checks')).toBeTruthy();
    expect(within(panel).getByText('Fixture / t-one')).toBeTruthy();
    // Work being checked opens on what is happening; the change is one tab away and counts its files.
    expect(within(panel).getByRole('tab', { name: 'What happened' }).getAttribute('aria-selected')).toBe('true');
    expect(within(panel).getByRole('tab', { name: /Change/ }).textContent).toBe('Change2');
    await waitFor(() => expect(within(panel).getByLabelText('Activity log').textContent).toBe('16:24 tool Bash npm test\n16:25 edit Write src/a.ts'));
    expect(within(panel).getByText(/claude \(opus\) started "Exact fixture task"/)).toBeTruthy();
    expect(hub.calls.filter((c) => c.method === 'task.diff')).toHaveLength(0);
    const details = within(panel).getByRole('tab', { name: 'Details' });
    await userEvent.click(details);
    expect(within(panel).getByText('claude · opus · high effort')).toBeTruthy();
    expect(within(panel).getByText('$1.20 of $3 (estimated)')).toBeTruthy();
    expect(within(panel).getByRole('region', { name: 'Read the exact change in your project' }).textContent).toMatch(/git diff bf5811951c3f\.\.\.yardmaster\/t-one/);
    expect(within(panel).getByText(/Exact fixture task\. Then a second sentence/)).toBeTruthy();
    details.focus();
    await act(() => store.refresh());
    expect(within(panel).getByRole('tab', { name: 'Details' }).getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(details);
    // Reading the change asks the hub once.
    await userEvent.click(within(panel).getByRole('tab', { name: /Change/ }));
    await waitFor(() => expect(hub.calls.filter((c) => c.method === 'task.diff')).toHaveLength(1));
  });

  test('a finished change shows each file and its lines, read once, next to the approval', async () => {
    // A conflict fix reports every merged-in file as touched; the tab counts the change approval would merge.
    const ready = detail('t-one', { status: 'ready', attention: 'Checks and review passed. Waiting for your approval.', base_sha: 'b'.repeat(40), head_sha: 'c'.repeat(40), branch: 'yardmaster/t-one' }, { label: 'Ready to merge', runs: [{ role: 'implement', agent: 'claude', touched: Array.from({ length: 994 }, (_, i) => `f${i}.ts`) }] });
    const patch = 'diff --git a/src/a.ts b/src/a.ts\nindex 1111111..2222222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n keep\n-old line\n--- counter;\n+new line\n+++ counter;\n';
    const { hub, store, panel } = await openTask((m) => m === 'task.get' ? ready : m === 'task.diff' ? { source: 'artifact', files: [{ path: 'src/a.ts', added: 1, removed: 1 }], patch, truncated: false, note: null } : undefined);
    expect(within(panel).getByRole('tab', { name: /Change/ }).getAttribute('aria-selected')).toBe('true');
    expect(within(panel).getByText('Ready to approve')).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Approve and merge' })).toBeTruthy();
    const lines = await within(panel).findByRole('group', { name: 'Lines changed in src/a.ts' });
    expect(lines.textContent).toBe('@@ -1,3 +1,3 @@1 keep-old line--- counter;2+new line3+++ counter;');
    expect(within(panel).getByText('1 file ·', { exact: false })).toBeTruthy();
    expect(within(panel).getByRole('tab', { name: /Change/ }).textContent).toBe('Change1');
    expect(panel.textContent).not.toMatch(/994|f12\.ts/);
    await act(() => store.refresh());
    expect(hub.calls.filter((c) => c.method === 'task.diff')).toHaveLength(1);
  });

  test('a change read for an earlier version of a task is never shown next to a newer one', async () => {
    let version = detail('t-one', { status: 'needs_human', base_sha: 'b'.repeat(40), attempts: 1, last_error: 'boom' }, { label: 'Needs you', runs: [{ role: 'implement', agent: 'claude', touched: ['src/a.ts'] }] });
    const replies: ((v: unknown) => void)[] = [];
    const { store, panel } = await openTask((m) => m === 'task.get' ? version : m === 'task.diff' ? new Promise((r) => replies.push(r)) : undefined);
    // Stopped work opens on what happened; the change is one tab away.
    expect(await within(panel).findByRole('tab', { name: 'What happened', selected: true })).toBeTruthy();
    await userEvent.click(within(panel).getByRole('tab', { name: /Change/ }));
    await waitFor(() => expect(replies).toHaveLength(1));
    version = detail('t-one', { status: 'ready', attention: 'Waiting.', base_sha: 'b'.repeat(40), head_sha: 'c'.repeat(40), attempts: 2 }, { label: 'Ready to merge', runs: version.runs });
    await act(() => store.refresh());
    const file = (path: string, line: string) => ({ source: 'artifact', files: [{ path, added: 1, removed: 0 }], patch: `diff --git a/${path} b/${path}\n@@ -0,0 +1 @@\n${line}\n`, truncated: false, note: null });
    await act(async () => { replies[0]!(file('src/old.ts', '+from the working copy')); await settle(); });
    expect(within(panel).queryByText('+from the working copy')).toBeNull();
    await waitFor(() => expect(replies).toHaveLength(2));
    await act(async () => { replies[1]!(file('src/a.ts', '+from the saved commit')); await settle(); });
    expect(await within(panel).findByText('+from the saved commit')).toBeTruthy();
  });

  test('an older read that answers after the newer one never replaces the current change', async () => {
    let version = detail('t-one', { status: 'needs_human', base_sha: 'b'.repeat(40), attempts: 1, last_error: 'boom' }, { label: 'Needs you', runs: [{ role: 'implement', agent: 'claude', touched: ['src/a.ts'] }] });
    const replies: ((v: unknown) => void)[] = [];
    const { store, panel } = await openTask((m) => m === 'task.get' ? version : m === 'task.diff' ? new Promise((r) => replies.push(r)) : undefined);
    await userEvent.click(await within(panel).findByRole('tab', { name: /Change/ }));
    await waitFor(() => expect(replies).toHaveLength(1));
    version = detail('t-one', { status: 'ready', attention: 'Waiting.', base_sha: 'b'.repeat(40), head_sha: 'c'.repeat(40), attempts: 2 }, { label: 'Ready to merge', runs: version.runs });
    await act(() => store.refresh());
    await waitFor(() => expect(replies).toHaveLength(2));
    const file = (path: string, line: string) => ({ source: 'artifact', files: [{ path, added: 1, removed: 0 }], patch: `diff --git a/${path} b/${path}\n@@ -0,0 +1 @@\n${line}\n`, truncated: false, note: null });
    await act(async () => { replies[1]!(file('src/a.ts', '+from the saved commit')); await settle(); });
    expect(await within(panel).findByText('+from the saved commit')).toBeTruthy();
    await act(async () => { replies[0]!(file('src/old.ts', '+from the working copy')); await settle(); });
    expect(within(panel).getByText('+from the saved commit')).toBeTruthy();
    expect(within(panel).queryByText('+from the working copy')).toBeNull();
    expect(within(panel).queryByLabelText('Loading the change')).toBeNull();
  });

  test('an open change on a running task is read again while it is in view, in place', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    let line = '+first version';
    const patch = () => ({ source: 'working copy', files: [{ path: 'src/a.ts', added: 1, removed: 0 }], patch: `diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n${line}\n`, truncated: false, note: null });
    const running = detail('t-one', { status: 'running', base_sha: 'b'.repeat(40), started_at: now }, { runs: [{ role: 'implement', agent: 'claude', touched: ['src/a.ts'] }] });
    const { hub, panel } = await openTask((m) => m === 'task.get' ? running : m === 'task.diff' ? patch() : undefined);
    await userEvent.click(within(panel).getByRole('tab', { name: /Change/ }));
    const lines = await within(panel).findByRole('group', { name: 'Lines changed in src/a.ts' });
    expect(lines.textContent).toMatch(/first version/);
    line = '+second version';
    await act(async () => { await vi.advanceTimersByTimeAsync(11_000); await settle(); });
    await waitFor(() => expect(lines.textContent).toMatch(/second version/));
    // The same file box is updated, so the panel keeps its scroll position.
    expect(within(panel).getByRole('group', { name: 'Lines changed in src/a.ts' })).toBe(lines);
    const reads = () => hub.calls.filter((c) => c.method === 'task.diff').length;
    const before = reads();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); await settle(); });
    expect(reads() - before).toBeLessThanOrEqual(3);
    // Not while another panel is in view.
    await userEvent.click(within(panel).getByRole('tab', { name: 'Details' }));
    // The change panel leaves once its exit animation ends.
    await waitFor(() => expect(within(panel).queryByRole('group', { name: 'Lines changed in src/a.ts' })).toBeNull());
    const hidden = reads();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); await settle(); });
    expect(reads()).toBe(hidden);
  });

  test('a change that could not be read says so beside a retry, and is not remembered as the change', async () => {
    let fail = true;
    const ready = detail('t-one', { status: 'ready', attention: 'Waiting.', base_sha: 'b'.repeat(40), head_sha: 'c'.repeat(40), branch: 'yardmaster/t-one' }, { label: 'Ready to merge' });
    const { hub, panel } = await openTask((m) => m === 'task.get' ? ready : m === 'task.diff' ? (fail ? new Error('down') : { source: 'artifact', files: [{ path: 'src/a.ts', added: 1, removed: 0 }], patch: 'diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+read the second time\n', truncated: false, note: null }) : undefined);
    expect(await within(panel).findByText('The change could not be read')).toBeTruthy();
    expect(within(panel).getByText(/Cannot reach your hub/)).toBeTruthy();
    fail = false;
    await userEvent.click(within(panel).getByRole('button', { name: 'Read the change again' }));
    expect(await within(panel).findByText('+read the second time')).toBeTruthy();
    expect(within(panel).queryByText('The change could not be read')).toBeNull();
    expect(hub.calls.filter((c) => c.method === 'task.diff')).toHaveLength(2);
  });

  test('closing the task returns focus to the row that opened it', async () => {
    fakeHub((m) => m === 'board.status' ? board({ active: [{ id: 't-one', title: 'Exact t-one', status: 'running', startedAt: now }] }) : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : m === 'task.get' ? detail('t-one') : m === 'task.logs' ? '' : null);
    const r = renderApp();
    cleanupApp = r.unmount;
    const row = await screen.findByRole('button', { name: /Exact t-one/ });
    await userEvent.click(row);
    await screen.findByRole('dialog');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(row);
  });

  test('a task stopped for touching other files can have its allowed files widened', async () => {
    let stopped = detail('t-one', { status: 'needs_human', scope: ['src/chat/**', 'docs/ledger.json'], started_at: now - 60_000,
      last_error: 'Changed files outside its declared scope: docs/ledger.md, src/chat/new.ts, src/privacy/map.ts. Only change src/chat/**, docs/ledger.json.' }, { label: 'Needs you', runs: [{ role: 'implement', agent: 'claude', phase: 'agent' }] });
    const { hub, store, panel } = await openTask((m) => m === 'task.get' ? stopped : m === 'task.setScope' ? {} : undefined);
    // The last run's phase is history once the task has stopped.
    expect(within(panel).queryByText('Coding')).toBeNull();
    expect(within(panel).getByText(/stopped for changing 2 files outside this list: docs\/ledger\.md, src\/privacy\/map\.ts/)).toBeTruthy();
    const field = () => within(panel).getByRole('textbox', { name: 'Files this task may change' }) as HTMLInputElement;
    expect(field().value).toBe('src/chat/**, docs/ledger.json');
    await userEvent.click(within(panel).getByRole('button', { name: 'Add them to the list' }));
    expect(field().value).toBe('src/chat/**, docs/ledger.json, docs/ledger.md, src/privacy/map.ts');
    await act(() => store.refresh());
    expect(field().value).toBe('src/chat/**, docs/ledger.json, docs/ledger.md, src/privacy/map.ts');
    // Putting the saved list back is no longer a draft.
    fireEvent.change(field(), { target: { value: 'src/chat/**, docs/ledger.json' } });
    await act(() => store.refresh());
    expect(field().value).toBe('src/chat/**, docs/ledger.json');
    await userEvent.click(within(panel).getByRole('button', { name: 'Add them to the list' }));
    await userEvent.click(within(panel).getByRole('button', { name: 'Save allowed files' }));
    expect(hub.calls.find((c) => c.method === 'task.setScope')!.params).toEqual({ id: 't-one', scope: ['src/chat/**', 'docs/ledger.json', 'docs/ledger.md', 'src/privacy/map.ts'], by: 'dashboard' });
    expect(await within(panel).findByText(/Choose Try again/)).toBeTruthy();
    stopped = detail('t-one', { status: 'done' }, { label: 'Done' });
    await act(() => store.refresh());
    expect(within(panel).queryByRole('textbox', { name: 'Files this task may change' })).toBeNull();
  });

  test('guidance typed for a running task survives live updates and closing; R jumps to it', async () => {
    const { store, panel } = await openTask((m) => m === 'task.get' ? detail('t-one') : undefined);
    const box = within(panel).getByRole('textbox', { name: 'Redirect the agent' }) as HTMLTextAreaElement;
    await userEvent.type(box, 'Use the existing date helper');
    box.setSelectionRange(4, 12);
    await act(() => store.refresh());
    expect(within(panel).getByRole('textbox', { name: 'Redirect the agent' })).toBe(box);
    expect([box.value, box.selectionStart, box.selectionEnd, document.activeElement === box]).toEqual(['Use the existing date helper', 4, 12, true]);
    box.blur();
    fireEvent.keyDown(document.body, { key: 'r' });
    expect(document.activeElement).toBe(box);
    act(() => { location.hash = '#/work'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    act(() => { location.hash = '#/work/task/t-one'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(((await screen.findByRole('textbox', { name: 'Redirect the agent' })) as HTMLTextAreaElement).value).toBe('Use the existing date helper');
  });

  test('the guidance box shows only in states where the hub acts on guidance, and says when it applies', async () => {
    const box = (panel: HTMLElement) => within(panel).queryByRole('textbox', { name: /Guidance|Redirect/ });
    const cases: [TaskDetail['task']['status'], string | null][] = [
      ['queued', 'The agent reads this when it starts.'],
      ['running', 'The agent restarts now with this and keeps its work so far.'],
      ['verifying', 'The agent restarts now with this and keeps its work so far.'],
      // A stopped task takes its guidance as the note on Try again instead (one call).
      ['needs_human', null], ['failed', null], ['canceled', null], ['ready', null], ['merging', null], ['done', null],
    ];
    for (const [status, help] of cases) {
      const { panel } = await openTask((m) => m === 'task.get' ? detail('t-one', { status, last_error: status === 'needs_human' || status === 'failed' ? 'The agent exited with an error: tests failed' : null }) : undefined);
      await within(panel).findByRole('tab', { name: 'Details' });
      if (help) {
        expect(box(panel), status).toBeTruthy();
        expect(within(panel).getByText(help), status).toBeTruthy();
      } else {
        expect(box(panel), status).toBeNull();
      }
      cleanupApp?.();
      cleanupApp = null;
      location.hash = '#/work';
    }
  });

  test.each(['needs_human', 'failed', 'canceled'] as const)('a %s task offers one optional note box and Try again, sent as one call', async (status) => {
    const { hub, panel } = await openTask((m) => m === 'task.get' ? detail('t-one', { status, last_error: 'The agent exited with an error: tests failed' }) : undefined);
    const decision = within(panel).getByRole('region', { name: 'Decision' });
    expect(within(panel).getAllByRole('textbox')).toEqual([within(decision).getByRole('textbox', { name: 'Retry note (optional)' })]);
    expect(within(panel).queryByRole('region', { name: 'Guide this task' })).toBeNull();
    expect(within(decision).queryByText(/try it again, then send guidance/i)).toBeNull();
    await userEvent.type(within(decision).getByRole('textbox', { name: 'Retry note (optional)' }), 'Run the tests with the fake clock');
    await userEvent.click(within(decision).getByRole('button', { name: 'Try again' }));
    expect(await within(decision).findByRole('button', { name: 'Waiting again' })).toBeTruthy();
    expect(hub.controls()).toEqual([['t-one', 'retry', 'Run the tests with the fake clock']]);
  });

  test('R focuses the note box on a stopped task', async () => {
    const { panel } = await openTask((m) => m === 'task.get' ? detail('t-one', { status: 'failed', last_error: 'tests failed' }) : undefined);
    const box = within(panel).getByRole('textbox', { name: 'Retry note (optional)' });
    fireEvent.keyDown(document.body, { key: 'r' });
    expect(document.activeElement).toBe(box);
  });

  test('a note typed in the row is the one the task detail shows and sends', async () => {
    const failing = { id: 't-one', title: 'Exact t-one', status: 'failed' as const, kind: 'failure' as const, why: 'tests failed' };
    const hub = fakeHub((m) => m === 'board.status' ? board({ attention: [failing] }) : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : m === 'task.get' ? detail('t-one', { status: 'failed', last_error: 'tests failed' }) : m === 'task.logs' ? '' : m === 'task.diff' ? null : {});
    const r = renderApp();
    cleanupApp = r.unmount;
    await userEvent.click(await screen.findByRole('button', { name: 'Add a note' }));
    const rowBox = screen.getByRole('textbox', { name: 'Retry note (optional)' });
    await userEvent.type(rowBox, 'Pin the date');
    act(() => { location.hash = '#/work/task/t-one'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    const panel = await screen.findByRole('dialog');
    const box = within(panel).getByRole('textbox', { name: 'Retry note (optional)' }) as HTMLTextAreaElement;
    expect(box.value).toBe('Pin the date');
    await userEvent.type(box, ' to UTC');
    await userEvent.click(within(panel).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(hub.controls()).toEqual([['t-one', 'retry', 'Pin the date to UTC']]));
  });

  test('a retry note typed in task detail opens the row box and can be removed from the shared draft', async () => {
    const failing = { id: 't-one', title: 'Exact t-one', status: 'failed' as const, kind: 'failure' as const, why: 'tests failed' };
    fakeHub((m) => m === 'board.status' ? board({ attention: [failing] }) : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : m === 'task.get' ? detail('t-one', { status: 'failed', last_error: 'tests failed' }) : m === 'task.logs' ? '' : m === 'task.diff' ? null : {});
    const r = renderApp();
    cleanupApp = r.unmount;
    const row = (await screen.findByRole('button', { name: failing.title })).closest('li')!;
    expect(row.querySelector('textarea')).toBeNull();
    await userEvent.click(within(row).getByRole('button', { name: failing.title }));
    const panel = await screen.findByRole('dialog');
    await userEvent.type(within(panel).getByRole('textbox', { name: 'Retry note (optional)' }), 'Pin the date to UTC');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(row).getByRole<HTMLTextAreaElement>('textbox', { name: 'Retry note (optional)' }).value).toBe('Pin the date to UTC');
    await userEvent.click(within(row).getByRole('button', { name: 'Remove note' }));
    expect(row.querySelector('textarea')).toBeNull();
    await userEvent.click(within(row).getByRole('button', { name: failing.title }));
    expect(within(await screen.findByRole('dialog')).getByRole<HTMLTextAreaElement>('textbox', { name: 'Retry note (optional)' }).value).toBe('');
  });

  test('a row box opened by a draft from task detail stays open while its text is cleared and replaced', async () => {
    const failing = { id: 't-one', title: 'Exact t-one', status: 'failed' as const, kind: 'failure' as const, why: 'tests failed' };
    const hub = fakeHub((m) => m === 'board.status' ? board({ attention: [failing] }) : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : m === 'task.get' ? detail('t-one', { status: 'failed', last_error: 'tests failed' }) : m === 'task.logs' ? '' : m === 'task.diff' ? null : {});
    const r = renderApp();
    cleanupApp = r.unmount;
    const row = (await screen.findByRole('button', { name: failing.title })).closest('li')!;
    await userEvent.click(within(row).getByRole('button', { name: failing.title }));
    await userEvent.type(within(await screen.findByRole('dialog')).getByRole('textbox', { name: 'Retry note (optional)' }), 'Pin the date to UTC');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const box = within(row).getByRole<HTMLTextAreaElement>('textbox', { name: 'Retry note (optional)' });
    await userEvent.clear(box);
    expect([box.isConnected, document.activeElement === box]).toEqual([true, true]);
    expect(within(row).getByRole('button', { name: 'Remove note', expanded: true })).toBeTruthy();
    await userEvent.type(box, 'Use the fake clock');
    await userEvent.click(within(row).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(hub.controls()).toEqual([['t-one', 'retry', 'Use the fake clock']]));
  });

  test.each(['needs_human', 'queued', 'running', 'verifying'] as const)('a native task in %s points to the native client instead of offering guidance', async (status) => {
    const task = { status, native_handoff: nativeHandoff };
    const { panel } = await openTask((m) => m === 'task.get' ? detail('t-one', task) : undefined);
    expect(within(panel).queryByRole('textbox')).toBeNull();
    expect(within(panel).getAllByText(/make the change there, take the task again by its id, and submit it again/i)).toHaveLength(1);
    expect(within(panel).getByRole('button', { name: 'Cancel task' })).toBeTruthy();
  });

  test('a failed native task tells the owner to retry and resubmit from the native client', async () => {
    const task = { status: 'failed' as const, native_handoff: nativeHandoff, last_error: 'Gave up after 3 attempts.' };
    const { panel } = await openTask((m) => m === 'task.get' ? detail('t-one', task) : undefined);
    const decision = within(panel).getByRole('region', { name: 'Decision' });
    expect(within(decision).queryByText(/try it again, then send guidance/i)).toBeNull();
    expect(within(decision).getByText(/choose Try again, then take the task again by its id and submit it again/i)).toBeTruthy();
    expect(within(decision).getAllByRole('button').map((b) => b.textContent)).toEqual(['Try again', 'Cancel task']);
    expect(within(panel).queryByRole('textbox')).toBeNull();
  });

  test('a failed task offers its note box, Try again and Cancel task, and is named as failed', async () => {
    let task = detail('t-one', { status: 'failed', last_error: 'Gave up after 3 attempts.' }, { label: 'Failed' });
    const { hub, store, panel } = await openTask((m) => m === 'task.get' ? task : undefined);
    const decision = within(panel).getByRole('region', { name: 'Decision' });
    expect(within(decision).getAllByRole('button').map((b) => b.textContent)).toEqual(['Try again', 'Cancel task']);
    // Named as its badge names it, not as a stop.
    expect(within(decision).getByText('Failed')).toBeTruthy();
    expect(within(decision).queryByText('Stopped')).toBeNull();
    await userEvent.click(within(decision).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(hub.controls()).toEqual([['t-one', 'retry']]));
    // Queued again, it takes guidance in the same place.
    task = detail('t-one', { status: 'queued' }, { label: 'Queued' });
    await act(() => store.refresh());
    expect(await within(panel).findByRole('textbox', { name: 'Guidance for this task' })).toBeTruthy();
    expect(hub.controls()).toEqual([['t-one', 'retry']]);
  });

  test('a note whose Try again fails stays in its box, with the error beside the button', async () => {
    const { hub, panel } = await openTask((m) => m === 'task.get' ? detail('t-one', { status: 'needs_human', last_error: 'tests failed' }) : m === 'task.control' ? new Error('down') : undefined);
    const decision = within(panel).getByRole('region', { name: 'Decision' });
    await userEvent.type(within(decision).getByRole('textbox', { name: 'Retry note (optional)' }), 'Keep the old format');
    await userEvent.click(within(decision).getByRole('button', { name: 'Try again' }));
    expect((await within(decision).findByRole('alert')).textContent).toBe('It could not be added again. Cannot reach your hub. Start it with ym hub start, or run ym doctor.');
    expect((within(decision).getByRole('textbox', { name: 'Retry note (optional)' }) as HTMLTextAreaElement).value).toBe('Keep the old format');
    expect(hub.controls()).toEqual([['t-one', 'retry', 'Keep the old format']]);
  });

  test('guidance that fails says so beside its button and how to fix it', async () => {
    const { hub, panel } = await openTask((m) => m === 'task.get' ? detail('t-one', { status: 'queued' }) : m === 'task.control' ? new Error('down') : undefined);
    await userEvent.type(within(panel).getByRole('textbox', { name: 'Guidance for this task' }), 'Keep the old format');
    await userEvent.click(within(panel).getByRole('button', { name: 'Save guidance' }));
    expect((await within(panel).findByRole('alert')).textContent).toBe('The guidance was not sent. Cannot reach your hub. Start it with ym hub start, or run ym doctor.');
    expect((within(panel).getByRole('textbox', { name: 'Guidance for this task' }) as HTMLTextAreaElement).value).toBe('Keep the old format');
    expect(hub.controls()).toEqual([['t-one', 'redirect', 'Keep the old format']]);
  });

  test('on a phone the task opens as a sheet, and crossing the width keeps it open', async () => {
    setMedia('(max-width: 639px)', true);
    const { panel } = await openTask((m) => m === 'task.get' ? detail('t-one') : undefined);
    expect(within(panel).getByRole('button', { name: /Expand sheet|Collapse sheet/ })).toBeTruthy();
    act(() => setMedia('(max-width: 639px)', false));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('button', { name: 'Close drawer' })).toBeTruthy();
    expect(within(drawer).getByRole('heading', { name: 'Exact t-one' })).toBeTruthy();
  });
});

describe('device evidence', () => {
  const evidence = { requirement: 'physical', commit: 'c'.repeat(40),
    status: { code: 'passed', simulator: 'passed', physical: 'untested', overall: 'unknown' },
    artifact: { path: '/w/build/Smoke.app', sha256: 'a1b2c3d4e5f6'.padEnd(64, '0'), source: 'reused', builtFromCommit: 'd'.repeat(40) },
    device: { kind: 'simulator', model: 'iPhone 17', runtime: 'iOS 26.5', createdByYardmaster: true },
    checks: [{ name: 'launch', status: 'passed' }, { name: 'smoke', status: 'passed' }],
    lease: { cleanup: 'released' }, summary: 'Simulator passed; physical device untested. A simulator pass does not satisfy this physical-device requirement.' };

  test('code, simulator and physical device are three separate answers', async () => {
    const { panel } = await openTask((m) => m === 'task.get' ? detail('t-one', { status: 'needs_human', branch: 'yardmaster/t-one', base_sha: 'b'.repeat(40), head_sha: 'c'.repeat(40) }, { label: 'Needs you', devices: [{ evidence, receiptPath: '/home/.yardmaster/service-runs/r/result.json' }] }) : undefined);
    await userEvent.click(within(panel).getByRole('tab', { name: 'Details' }));
    const levels = within(panel).getByRole('list', { name: 'Verification levels' });
    expect([...levels.querySelectorAll('li')].map((li) => `${li.textContent}=${li.getAttribute('data-s')}`)).toEqual(['Code passed=passed', 'Simulator passed=passed', 'Physical device untested=untested']);
    const view = panel.querySelector('#d-devices')!.textContent!;
    expect(view).toMatch(/DeviceiPhone 17 · iOS 26\.5 · simulator \(created and removed by Yardmaster\)RequirementPhysical deviceCommitcccccccccccc/);
    expect(view).toMatch(/ArtifactSmoke\.app · sha256 a1b2c3d4e5f6 · reused from dddddddddddd/);
    expect(view).toMatch(/Checkslaunch passed · smoke passed/);
    expect(view).toMatch(/does not satisfy this physical-device requirement/);
  });

  test('a physical pass names the device, keeps its identity out of view, and labels an app already installed', async () => {
    const physical = { ...evidence, status: { code: 'not-run', simulator: 'not-run', physical: 'passed', overall: 'passed' }, artifact: null,
      device: { kind: 'physical', model: 'iPhone 17', runtime: 'iOS 27.0', createdByYardmaster: false, udid: 'd-0123456789abcdef0123' },
      deviceApp: { bundleId: 'com.example.app', name: 'Example', version: '1.0.0', build: '20', installedByRun: false }, summary: 'Physical device passed on iPhone 17 (iOS 27.0).' };
    const { panel } = await openTask((m) => m === 'task.get' ? detail('t-one', { branch: 'yardmaster/t-one' }, { devices: [{ evidence: physical, receiptPath: null }] }) : undefined);
    await userEvent.click(within(panel).getByRole('tab', { name: 'Details' }));
    const view = panel.querySelector('#d-devices')!.textContent!;
    expect(view).toMatch(/DeviceiPhone 17 · iOS 27\.0 · physicalRequirementPhysical device/);
    expect(view).toMatch(/App on deviceExample 1\.0\.0 \(20\) · already installed, not built from this commit/);
    expect(view).not.toMatch(/d-0123456789abcdef0123/);
  });

  test('no evidence shows nothing, not an empty pass', async () => {
    const { panel } = await openTask((m) => m === 'task.get' ? detail('t-one', { branch: 'yardmaster/t-one' }) : undefined);
    await userEvent.click(within(panel).getByRole('tab', { name: 'Details' }));
    expect(panel.querySelector('#d-devices')).toBeNull();
  });

  test('a long request can be expanded in full and copied without truncation', async () => {
    const tail = 'FINAL ACCEPTANCE CRITERION: verify export checksums.';
    const longPrompt = 'Implement reporting export. ' + 'x'.repeat(4200) + ' ' + tail;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { panel } = await openTask((m) => m === 'task.get' ? detail('t-one', { title: 'Implement reporting export', prompt: longPrompt }) : undefined);
    await userEvent.click(within(panel).getByRole('tab', { name: 'Details' }));
    const section = within(await within(panel).findByRole('region', { name: 'Full request' }));
    expect(section.queryByText(new RegExp(tail))).toBeNull();
    await userEvent.click(section.getByRole('button', { name: 'Copy full request' }));
    expect(writeText).toHaveBeenCalledWith(longPrompt);
    await userEvent.click(section.getByRole('button', { name: /Show full request/ }));
    expect(section.getByText(new RegExp(tail))).toBeTruthy();
    await userEvent.click(section.getByRole('button', { name: 'Show less' }));
    expect(section.queryByText(new RegExp(tail))).toBeNull();
  });
});

describe('agent connections', () => {
  const entries = [entry(), entry({ id: 'session:s-one', source: 'session', state: 'observed', pid: null, taskId: null, capabilities: { inspect: true, requestStop: false } }),
    entry({ id: 'old', state: 'stale', capabilities: { inspect: true, requestStop: false } }),
    entry({ id: 'installed', source: 'machine-advertisement', agent: 'codex', state: 'unconnected', taskId: null, capabilities: { inspect: false, requestStop: false } })];

  async function hubView(list = entries) {
    const hub = fakeHub((m) => m === 'board.status' ? board() : m === 'registry.list' ? registry(list) : m === 'events.since' ? [] : m === 'task.get' ? detail() : m === 'task.control' ? {} : null);
    const r = renderApp(); cleanupApp = r.unmount;
    act(() => { location.hash = '#/hub'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    const region = await screen.findByRole('region', { name: 'Agent connections' });
    return { hub, region, store: r.store };
  }

  test('each record says its state literally; only a stoppable record offers stop', async () => {
    const { region } = await hubView();
    await within(region).findAllByRole('button', { name: /^Open .+ on / });
    expect(within(region).getAllByRole('listitem').map((li) => li.getAttribute('data-state'))).toEqual(['managed', 'observed', 'stale', 'unconnected']);
    expect(within(region).getAllByRole('button', { name: 'Request stop' })).toHaveLength(1);
  });

  test('names and activity from agents are shown as text, never as markup, and nothing asks for a pairing secret', async () => {
    const { hub, region } = await hubView([entry({ agent: '<img src=x onerror=alert(1)>', lastActivity: 'says <script>secret</script>' })]);
    expect(await within(region).findByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(region.querySelector('img, script')).toBeNull();
    expect(hub.calls.some((c) => c.method === 'fleet.invite')).toBe(false);
  });

  test('a record opens with Unknown said plainly, links to its exact task, and loses its actions when it disappears', async () => {
    const { hub, store } = await hubView();
    act(() => { location.hash = '#/hub/agent/session%3As-one'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    const panel = await screen.findByRole('dialog');
    expect(panel.textContent).toMatch(/ModelUnknown.*PhaseUnknown.*EffortUnknown.*PIDUnknown/);
    expect(within(panel).queryByRole('button', { name: /stop|Open exact task/ })).toBeNull();
    act(() => { location.hash = '#/hub/agent/run%3Ar-one'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await userEvent.click(await within(panel).findByRole('button', { name: 'Open exact task' }));
    await waitFor(() => expect(hub.calls.filter((c) => c.method === 'task.get').at(-1)?.params).toEqual({ id: 't-one' }));
    act(() => { location.hash = '#/hub/agent/run%3Ar-one'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    hub.respond((m) => m === 'registry.list' ? registry([]) : board());
    await act(() => store.refresh());
    expect(await screen.findByText(/no longer in the latest report/)).toBeTruthy();
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: /Open exact task|Request task stop/ })).toBeNull();
  });

  test('records kept by default include unconfirmed exits, without an unsafe stop', async () => {
    const rows = ['lost', 'cleanup_failed', 'succeeded'].map((status, i) => entry({ id: `held-${i}`, status, state: 'stale', exitUnconfirmed: true,
      utilityChildren: i === 2 ? [{ token: 'held', state: 'spawning', pid: null }] : [], capabilities: { inspect: true, requestStop: false } }));
    rows.push(entry({ id: 'finished', status: 'succeeded', exitUnconfirmed: false, capabilities: { inspect: true, requestStop: false } }));
    const { region } = await hubView(rows);
    await within(region).findAllByRole('button', { name: /^Open .+ on / });
    expect(within(region).getAllByRole('listitem')).toHaveLength(3);
    expect(within(region).queryByRole('button', { name: 'Request stop' })).toBeNull();
    await userEvent.click(within(region).getByRole('switch', { name: 'Include recent runs' }));
    expect(within(region).getAllByRole('listitem')).toHaveLength(4);
  });
});
