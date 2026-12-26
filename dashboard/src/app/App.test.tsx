import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { board, detail, entry, fakeHub, nativeHandoff, now, registry, settle } from '@/test/fixtures';
import { renderApp } from '@/test/render';
import type { Board } from '@/lib/types';

let cleanupApp: (() => void) | null = null;
const page = (options?: Parameters<typeof renderApp>[0]) => { const r = renderApp(options); cleanupApp = r.unmount; return r; };
beforeEach(() => { location.hash = '#/work'; document.documentElement.removeAttribute('data-theme'); });
afterEach(() => { cleanupApp?.(); cleanupApp = null; vi.unstubAllGlobals(); });

const withBoard = (b: Board, reg = registry([])) => fakeHub((m) => m === 'board.status' ? b : m === 'registry.list' ? reg : m === 'events.since' ? [] : m === 'task.control' || m === 'fleet.pause' || m === 'fleet.resume' ? {} : null);
/** Text a person can perceive: copies fading out after a change are hidden from assistive tech and do not count. */
/** Fakes timers and the clock but not animation frames: Motion's frame loop must keep running for later tests. */
const useClock = () => vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
const shown = (text: string) => screen.queryAllByText(text).filter((n) => !n.closest('[aria-hidden="true"]'));
/** Labels of the buttons drawn as the primary action. */
const primaries = () => [...document.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.className.split(/\s+/).some((c) => /(^|_)primary(_|$)/.test(c))).map((b) => b.textContent);
const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });

const openRetryNote = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Add a note' }));
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Retry note (optional)' });
};

const question = { id: 't-ask', title: 'Add a schema field', status: 'needs_human' as const, kind: 'question' as const, question: 'Should I also update the schema?', why: 'The agent stopped to ask a question: "Should I also update the schema?". Answer it by adding details to the task and retrying.' };
const approval = { id: 't-ready', title: 'Approval fixture', status: 'ready' as const, kind: 'approval' as const, why: 'Checks and review passed. Waiting for your approval to merge.' };
const stuck = { id: 't-stuck', title: 'Watch the build', status: 'needs_human' as const, kind: 'stuck' as const, why: 'The agent has been silent for 10 minutes.' };
const failure = { id: 't-fail', title: 'Connect to the database', status: 'failed' as const, kind: 'failure' as const, why: 'Gave up after 3 attempts. The agent exited with an error: cannot connect to the database' };

describe('the owner\'s real situation', () => {
  test('one project, paused, nothing queued: the band says who paused it and when, and Pause is not offered', async () => {
    const hub = withBoard(board({ pausedProjects: [{ id: 'p-one', name: 'my-app', by: 'you', since: now - 60_000 }], projects: [{ id: 'p-one', name: 'my-app' }] }));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: 'Paused. Nothing is running' })).toBeTruthy();
    expect(screen.getByText('my-app is paused')).toBeTruthy();
    expect(screen.getByText(/Paused by you at .*New tasks wait until you resume/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    expect(screen.getByText('Connect a coding agent')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Resume project' }));
    expect(hub.calls.find((c) => c.method === 'fleet.resume')?.params).toEqual({ projectId: 'p-one', by: 'dashboard' });
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  test('Pause asks beside its button and pauses the project in view', async () => {
    const hub = withBoard(board());
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Pause' }));
    expect(await screen.findByText('Pause new work on Fixture?')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Pause, let them finish' }));
    expect(hub.calls.find((c) => c.method === 'fleet.pause')?.params).toEqual({ projectId: 'p-one', stopRunning: false, by: 'dashboard' });
  });

  test('a first run says how to start a project', async () => {
    withBoard(board({ projects: [] }));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: 'No project yet' })).toBeTruthy();
    expect(screen.getByText('Run ym start in your project folder on the hub computer.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New AI task' })).toBeNull();
    press('n');
    expect(screen.queryByRole('dialog', { name: 'New AI task' })).toBeNull();
  });

  test('without a key the page shows only how to open it', async () => {
    const hub = fakeHub();
    page({ token: null });
    expect(screen.getByRole('heading', { name: 'Open this page from Yardmaster' })).toBeTruthy();
    expect(screen.getByText(/needs the access key/)).toBeTruthy();
    expect(hub.fetch).not.toHaveBeenCalled();
  });

  test('an expired key replaces the page with a fresh-link path', async () => {
    fakeHub(() => ({ httpStatus: 401 }));
    page();
    expect(await screen.findByText(/This link expired or is not valid/)).toBeTruthy();
    expect(localStorage.getItem('ym-token')).toBeNull();
  });
});

describe('one list of what needs the owner', () => {
  test('one count everywhere: the sentence, the section and the page title', async () => {
    withBoard(board({ attention: [question, approval, failure], active: [{ id: 't-ready', title: 'Approval fixture', status: 'ready', needsApproval: true }, { id: 't-run', title: 'Running fixture', status: 'running', startedAt: now }] }));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: '3 tasks need you. 1 task working' })).toBeTruthy();
    const needs = screen.getByRole('region', { name: /Needs you/ });
    expect(within(needs).getByRole('heading', { level: 2 }).textContent).toBe('Needs you 3');
    expect(within(needs).getAllByRole('listitem')).toHaveLength(3);
    await waitFor(() => expect(document.title).toBe('(3) Yardmaster'));
    const create = screen.getByRole('button', { name: 'New AI task' });
    expect(create).toBeTruthy();
    expect(create.compareDocumentPosition(needs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('a question is answered right under it, and the task restarts with the answer', async () => {
    const hub = withBoard(board({ attention: [question] }));
    page();
    const box = await screen.findByRole('textbox', { name: 'Your answer' });
    expect(screen.getByText('Should I also update the schema?')).toBeTruthy();
    const send = screen.getByRole('button', { name: 'Answer and restart' });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(box, 'Yes, add a migration too');
    await userEvent.click(send);
    expect(hub.controls()).toEqual([['t-ask', 'redirect', 'Yes, add a migration too']]);
    expect(await screen.findByRole('button', { name: 'Answer sent' })).toBeTruthy();
  });

  test.each(['attention', 'active'] as const)('a native question from the %s list points to the native client', async (source) => {
    const native = { ...question, native: true };
    const asking = { ...native, status: 'running' as const, asking: native.question };
    withBoard(source === 'attention' ? board({ attention: [native] }) : board({ active: [asking] }));
    page();
    const row = (await screen.findByRole('button', { name: question.title })).closest('li')!;
    expect(within(row).queryByRole('textbox', { name: 'Your answer' })).toBeNull();
    expect(within(row).getByText(question.question)).toBeTruthy();
    expect(within(row).getByText(/take the task again by its id, and submit it again/i)).toBeTruthy();
    expect(within(row).queryByText(/answer it by adding details/i)).toBeNull();
  });

  test('an active native question leaves the first available primary action visible', async () => {
    const active = [{ id: question.id, title: question.title, status: 'running' as const, native: true, asking: question.question }];
    const hub = withBoard(board({ active }));
    const { store } = page();
    await screen.findByRole('button', { name: question.title });
    expect(primaries()).toEqual(['New AI task']);
    hub.respond((m) => m === 'board.status' ? board({ active, attention: [approval] }) : registry([]));
    await act(() => store.refresh());
    expect(primaries()).toEqual(['Approve and merge']);
  });

  test('a stopped task and a failed task start folded and offer one primary action in the list', async () => {
    const hub = withBoard(board({ attention: [failure, stuck] }));
    page();
    for (const title of ['Connect to the database', 'Watch the build']) {
      const row = (await screen.findByRole('button', { name: title })).closest('li')!;
      expect(within(row).getAllByRole('button').map((b) => b.textContent)).toEqual([title, 'Try again', 'Add a note', 'Cancel task']);
      expect(row.querySelector('textarea')).toBeNull();
      expect(within(row).getByRole('button', { name: 'Add a note', expanded: false })).toBeTruthy();
    }
    // Only the first item's Try again is primary within the list.
    expect(primaries()).toEqual(['Try again']);
    expect(hub.controls()).toEqual([]);
  });

  test('Add a note opens and focuses the box and Remove note clears it', async () => {
    const hub = withBoard(board({ attention: [failure] }));
    page();
    const box = await openRetryNote();
    expect(document.activeElement).toBe(box);
    expect(box.getAttribute('aria-describedby')).toBeNull();
    await userEvent.type(box, 'Start the database first');
    await userEvent.click(screen.getByRole('button', { name: 'Remove note', expanded: true }));
    expect(box.isConnected).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add a note', expanded: false }));
    expect((await openRetryNote()).value).toBe('');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(hub.controls()).toEqual([['t-fail', 'retry']]);
  });

  test('Try again is one call to the hub, and the button says it worked in place', async () => {
    const hub = withBoard(board({ attention: [failure] }));
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Waiting again' })).toBeTruthy();
    await settle();
    expect(hub.controls()).toEqual([['t-fail', 'retry']]);
  });

  test('Try again with a note is still one call, carrying the note, and empties the box it sent', async () => {
    const hub = withBoard(board({ attention: [failure] }));
    page();
    const box = await openRetryNote();
    await userEvent.type(box, '  Start the database container first ');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Waiting again' })).toBeTruthy();
    await settle();
    expect(hub.controls()).toEqual([['t-fail', 'retry', 'Start the database container first']]);
    expect(hub.calls.filter((c) => c.method === 'task.control')[0]!.params).toEqual({ id: 't-fail', action: 'retry', by: 'dashboard', note: 'Start the database container first' });
    expect(box.value).toBe('');
  });

  test('words typed while Try again is out are kept; only the sent revision is cleared', async () => {
    let answer: (() => void) | null = null;
    const hub = fakeHub((m) => m === 'board.status' ? board({ attention: [failure] }) : m === 'registry.list' ? registry([]) : m === 'events.since' ? []
      : m === 'task.control' ? new Promise((resolve) => { answer = () => resolve({}); }) : null);
    page();
    const box = await openRetryNote();
    await userEvent.type(box, 'Use port 5433');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await userEvent.type(box, ' and seed it');
    await act(async () => { answer!(); await settle(); });
    expect(await screen.findByRole('button', { name: 'Waiting again' })).toBeTruthy();
    expect(box.value).toBe('Use port 5433 and seed it');
    expect(hub.controls()).toEqual([['t-fail', 'retry', 'Use port 5433']]);
  });

  test('pressing Try again twice while it is out makes one call', async () => {
    let answer: (() => void) | null = null;
    const hub = fakeHub((m) => m === 'board.status' ? board({ attention: [failure] }) : m === 'registry.list' ? registry([]) : m === 'events.since' ? []
      : m === 'task.control' ? new Promise((resolve) => { answer = () => resolve({}); }) : null);
    page();
    const button = await screen.findByRole('button', { name: 'Try again' });
    await userEvent.click(button);
    await userEvent.click(button);
    fireEvent.click(button);
    await settle();
    expect(hub.controls()).toEqual([['t-fail', 'retry']]);
    await act(async () => { answer!(); await settle(); });
    expect(await screen.findByRole('button', { name: 'Waiting again' })).toBeTruthy();
    expect(hub.controls()).toEqual([['t-fail', 'retry']]);
  });

  test('after Try again works it stays off until the board shows the task queued', async () => {
    const hub = withBoard(board({ attention: [failure] }));
    const { store } = page();
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    const done = await screen.findByRole('button', { name: 'Waiting again' }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    await userEvent.click(done);
    expect(hub.controls()).toEqual([['t-fail', 'retry']]);
    hub.respond((m) => m === 'board.status' ? board({ active: [{ id: 't-fail', title: 'Connect to the database', status: 'queued' }] }) : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : {});
    await act(() => store.refresh());
    expect(screen.queryByRole('button', { name: /Waiting again|Try again/ })).toBeNull();
    expect(hub.controls()).toEqual([['t-fail', 'retry']]);
  });

  test('Try again is off while the hub is offline, and the typed note is kept', async () => {
    const hub = withBoard(board({ attention: [failure] }));
    page();
    const box = await openRetryNote();
    await userEvent.type(box, 'Check the credentials');
    await act(async () => { hub.streams[0]!.push(': keepalive\n\n'); await settle(); });
    hub.respond(() => new Error('down'));
    hub.setStream(503);
    await act(async () => { hub.streams[0]!.fail(); await settle(); });
    expect(await screen.findByText('Your hub has stopped answering')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Try again' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await userEvent.click(button);
    expect(hub.controls()).toEqual([]);
    expect(box.value).toBe('Check the credentials');
  });

  test('a Try again that fails says so beside the button, with how to fix it, keeps the note, and can be pressed again', async () => {
    let down = true;
    const hub = fakeHub((m) => m === 'board.status' ? board({ attention: [failure] }) : m === 'registry.list' ? registry([]) : m === 'events.since' ? []
      : m === 'task.control' ? (down ? new Error('down') : {}) : null);
    page();
    const button = await screen.findByRole('button', { name: 'Try again' });
    const box = await openRetryNote();
    await userEvent.type(box, 'Retry on the staging database');
    await userEvent.click(button);
    const error = await screen.findByRole('alert');
    expect(error.textContent).toBe('It could not be added again. Cannot reach your hub. Start it with ym hub start, or run ym doctor.');
    expect(error.closest('li')).toBe(button.closest('li'));
    expect(box.value).toBe('Retry on the staging database');
    expect(hub.controls()).toEqual([['t-fail', 'retry', 'Retry on the staging database']]);
    down = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Waiting again' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(hub.controls()).toEqual([['t-fail', 'retry', 'Retry on the staging database'], ['t-fail', 'retry', 'Retry on the staging database']]);
  });

  test('a task that failed with a question is tried again, with the same optional note', async () => {
    withBoard(board({ attention: [{ ...question, status: 'failed' as const }] }));
    page();
    const row = (await screen.findByRole('button', { name: 'Add a schema field' })).closest('li')!;
    expect(row.querySelector('textarea')).toBeNull();
    expect(within(row).getAllByRole('button').map((b) => b.textContent)).toEqual(['Add a schema field', 'Try again', 'Add a note', 'Cancel task']);
    expect(await openRetryNote()).toBeTruthy();
    expect(within(row).queryByRole('textbox', { name: 'Your answer' })).toBeNull();
  });

  test('a native handoff that stopped offers Try again with no note box', async () => {
    const hub = withBoard(board({ attention: [{ ...failure, native: true }] }));
    page();
    const row = (await screen.findByRole('button', { name: 'Connect to the database' })).closest('li')!;
    expect(within(row).queryByRole('textbox')).toBeNull();
    await userEvent.click(within(row).getByRole('button', { name: 'Try again' }));
    await settle();
    expect(hub.controls()).toEqual([['t-fail', 'retry']]);
  });

  test('approving sends one approval; cancel takes a second press to confirm', async () => {
    const hub = withBoard(board({ attention: [approval], active: [{ id: 't-ready', title: 'Approval fixture', status: 'ready', needsApproval: true }] }));
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve and merge' }));
    expect(hub.controls()).toEqual([['t-ready', 'approve']]);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel task' }));
    expect(hub.controls()).toHaveLength(1);
    // Arc ignores a confirm that lands within a moment of the question, so a double click cannot cancel.
    await new Promise((r) => setTimeout(r, 320));
    const confirm = await screen.findByRole('button', { name: 'Cancel it' });
    await userEvent.click(confirm);
    await waitFor(() => expect(hub.controls()).toEqual([['t-ready', 'approve'], ['t-ready', 'cancel']]));
  });

  /** A pretend hub that also answers task.get for the items in `b`, so a row can open its task. */
  const withTask = (b: Board, task: Parameters<typeof detail>[1]) => fakeHub((m, p) => m === 'board.status' ? b : m === 'registry.list' ? registry([]) : m === 'events.since' ? []
    : m === 'task.get' ? detail(p.id as string, task, { label: 'Needs you' }) : m === 'task.logs' ? '' : m === 'task.diff' ? null : m === 'task.control' ? {} : null);
  const openFromRow = async (title: string) => {
    await userEvent.click(screen.getByRole('button', { name: title }));
    return screen.findByRole('dialog');
  };
  const closePanel = async () => {
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  };

  test('an answer changed in the task detail is the one the row sends', async () => {
    const hub = withTask(board({ attention: [question] }), { status: 'needs_human', title: question.title });
    page();
    await userEvent.type(await screen.findByRole('textbox', { name: 'Your answer' }), 'old answer');
    const panel = await openFromRow('Add a schema field');
    const inPanel = await within(panel).findByRole('textbox', { name: 'Your answer' }) as HTMLTextAreaElement;
    expect(inPanel.value).toBe('old answer');
    await userEvent.clear(inPanel);
    await userEvent.type(inPanel, 'correct answer');
    await closePanel();
    const row = screen.getByRole('textbox', { name: 'Your answer' }) as HTMLTextAreaElement;
    expect(row.value).toBe('correct answer');
    await userEvent.click(screen.getByRole('button', { name: 'Answer and restart' }));
    expect(hub.controls()).toEqual([['t-ask', 'redirect', 'correct answer']]);
  });

  test('the task detail hides the answer box when the task has a native handoff', async () => {
    const task = { status: 'needs_human' as const, title: question.title, native_handoff: nativeHandoff };
    withTask(board({ attention: [question] }), task);
    page();
    await screen.findByRole('button', { name: question.title });
    const panel = await openFromRow(question.title);
    await within(panel).findByRole('tab', { name: 'Details' });
    expect(within(panel).queryByRole('textbox')).toBeNull();
    expect(within(panel).getByText(question.question)).toBeTruthy();
    expect(within(panel).getByText(/take the task again by its id, and submit it again/i)).toBeTruthy();
    expect(within(panel).queryByText(/answer it by adding details/i)).toBeNull();
  });

  test('R leaves focus in the native task detail even when an older board row still has an answer box', async () => {
    const task = { status: 'needs_human' as const, title: question.title, native_handoff: nativeHandoff };
    const hub = withTask(board({ attention: [question] }), task);
    page();
    await screen.findByRole('textbox', { name: 'Your answer' });
    const panel = await openFromRow(question.title);
    const details = await within(panel).findByRole('tab', { name: 'Details' });
    details.focus();
    press('r');
    expect(hub.controls()).toEqual([]);
    expect(document.activeElement).toBe(details);
  });

  test('typed text, its caret and focus survive a live update', async () => {
    const hub = withBoard(board({ attention: [question] }));
    const { store } = page();
    const box = await screen.findByRole('textbox', { name: 'Your answer' }) as HTMLTextAreaElement;
    await userEvent.type(box, 'Keep my unsent answer');
    box.setSelectionRange(5, 12);
    hub.respond((m) => m === 'board.status' ? board({ attention: [{ ...question, question: 'Which schema should change?' }] }) : registry([]));
    await act(() => store.refresh());
    expect(await screen.findByText('Which schema should change?')).toBeTruthy();
    const after = screen.getByRole('textbox', { name: 'Your answer' }) as HTMLTextAreaElement;
    expect(after).toBe(box);
    expect(after.value).toBe('Keep my unsent answer');
    expect(document.activeElement).toBe(box);
    expect([after.selectionStart, after.selectionEnd]).toEqual([5, 12]);
  });
});

describe('the rest of the work', () => {
  test('warnings fold by kind with a count instead of a sentence per task', async () => {
    withBoard(board({
      active: [{ id: 'a', title: 'A', status: 'running', startedAt: now }, { id: 'b', title: 'B', status: 'running', startedAt: now }],
      warnings: [
        { taskId: 'a', kind: 'slow_progress', message: '"A" has run 25 min without changing any files ($0.40 so far). Check its activity, redirect it, or stop it.' },
        { taskId: 'b', kind: 'slow_progress', message: '"B" has run 30 min without changing any files ($0.50 so far). Check its activity, redirect it, or stop it.' },
      ],
    }));
    page();
    const heads = await screen.findByRole('region', { name: /Heads up/ });
    expect(within(heads).getByRole('button', { name: '2 tasks are running without changing any files' }).getAttribute('aria-expanded')).toBe('false');
  });

  test('a long queue is one line with the reason, and the full list folds open in place', async () => {
    const common = 'Every agent slot is busy. It will start when one frees up, or raise maxParallel.';
    const queued = Array.from({ length: 22 }, (_, i) => ({ id: 'q' + i, title: 'Queued task ' + i, status: 'queued' as const,
      waiting: i === 21 ? 'Waiting for task 20.' : common }));
    withBoard(board({ active: queued, warnings: queued.map((t) => ({ taskId: t.id, kind: 'queue_stall' as const, detail: common, message: `"${t.title}" is ready but hasn't started: every agent slot is busy.` })) }));
    page();
    const queue = await screen.findByRole('region', { name: /Waiting/ });
    expect(within(queue).getByText(/Every agent slot is busy\. It will start when one frees up/)).toBeTruthy();
    // Stalls are told once, by the queue, not in Heads up.
    expect(screen.queryByRole('region', { name: /Heads up/ })).toBeNull();
    const fold = within(queue).getByRole('button', { name: 'Show waiting list' });
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(fold);
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(within(queue).getAllByRole('button', { name: /Queued task/ }).length).toBeGreaterThanOrEqual(22));
    expect(within(queue).getAllByText(common)).toHaveLength(1);
    expect(within(queue).getByText('Waiting for task 20.')).toBeTruthy();
  });

  test('a paged queue keeps the real total and loads the next page only on request', async () => {
    const first = { id: 'q1', title: 'First queued work', status: 'queued' as const };
    const cursor = { createdAt: 1, id: 'q1' };
    const hub = fakeHub((method) => method === 'board.status' ? board({ active: [first], queuedTotal: 2, queueAfter: cursor })
      : method === 'registry.list' ? registry([]) : method === 'board.queue'
        ? { items: [{ id: 'q2', title: 'More queued work', status: 'queued' }], next: null } : []);
    const { store } = page();
    expect(await screen.findByRole('heading', { level: 1, name: /2 tasks waiting/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Show waiting list' }));
    expect(hub.calls.some(call => call.method === 'board.queue')).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: 'Load more tasks' }));
    expect(await screen.findByRole('button', { name: 'More queued work' })).toBeTruthy();
    expect(hub.calls.find(call => call.method === 'board.queue')?.params).toEqual({ projectId: null, after: cursor });
    const started = { id: 'q2', title: 'More queued work', status: 'running' as const };
    hub.respond((method) => method === 'board.status' ? board({ active: [first, started], queuedTotal: 2, queueAfter: cursor })
      : method === 'board.queue' ? { httpStatus: 500 } : registry([]));
    await act(() => store.refresh());
    const queued = screen.getByRole('region', { name: /Waiting/ });
    expect(await within(queued).findByRole('alert')).toBeTruthy();
    expect(within(queued).queryByRole('button', { name: 'More queued work' })).toBeNull();
    expect(within(screen.getByRole('region', { name: /Working/ })).getByRole('button', { name: /More queued work/ })).toBeTruthy();
    expect(await within(queued).findByRole('button', { name: 'Retry loading queue' })).toBeTruthy();
    hub.respond((method) => method === 'board.status' ? board({ active: [first], queuedTotal: 2, queueAfter: cursor })
      : method === 'board.queue' ? { items: [{ id: 'q3', title: 'Replacement queued work', status: 'queued' }], next: null } : registry([]));
    await act(() => store.refresh());
    expect(await screen.findByRole('button', { name: 'Replacement queued work' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show waiting list' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('button', { name: 'More queued work' })).toBeNull();
  });

  test('elapsed times keep counting between hub events', async () => {
    useClock();
    withBoard(board({ active: [{ id: 't-run', title: 'Running fixture', status: 'running', agent: 'claude', model: 'opus', phase: 'agent', cost: 0.65, budget: 3, startedAt: Date.now() - 11 * 60_000 - 20_000, lastActivity: 'edit Write src/a.ts' }] }));
    page();
    const row = await screen.findByRole('button', { name: /Running fixture/ });
    expect(row.textContent).toMatch(/^Running fixtureWorking · Codingclaude · opusEditing src\/a\.ts1\dm\$0\.65 of \$3$/);
    const minutes = () => Number(/(\d+)m\$/.exec(row.textContent!)![1]);
    const before = minutes();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(minutes()).toBe(before + 1);
  });

  test('finished work stays listed with its summary, age and cost', async () => {
    withBoard(board({ recentDone: [{ id: 't-done', title: 'Finished fixture', summary: 'Merged cleanly.', cost: 0.2, finishedAt: now - 5 * 60_000 }] }));
    page();
    const row = await screen.findByRole('button', { name: /Finished fixture/ });
    expect(row.textContent).toBe('Finished fixtureMerged cleanly.5m ago$0.20');
  });

  test('work finished under a minute ago reads just now, never a stale count of seconds', async () => {
    useClock();
    withBoard(board({ recentDone: [{ id: 't-done', title: 'Finished fixture', summary: 'Merged cleanly.', cost: 0.2, finishedAt: Date.now() - 25_000 }] }));
    page();
    const row = await screen.findByRole('button', { name: /Finished fixture/ });
    expect(row.textContent).toBe('Finished fixtureMerged cleanly.just now$0.20');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(row.textContent).toBe('Finished fixtureMerged cleanly.just now$0.20');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(row.textContent).toBe('Finished fixtureMerged cleanly.1m ago$0.20');
  });

  test('a ready row says ready just now under a minute', async () => {
    withBoard(board({ active: [{ id: 't-ready', title: 'Ready fixture', status: 'ready', readyAt: Date.now() - 20_000 }] }));
    page();
    const row = await screen.findByRole('button', { name: /Ready fixture/ });
    expect(row.textContent).toMatch(/ready just now/);
  });

  test('a canceled task stays listed under Finished recently, said as canceled, newest first', async () => {
    withBoard(board({
      recentDone: [{ id: 't-done', title: 'Finished fixture', summary: 'Merged cleanly.', cost: 0.2, finishedAt: now - 5 * 60_000 }],
      recentCanceled: [{ id: 't-gone', title: 'Dropped fixture', cost: 0.1, finishedAt: now - 2 * 60_000 }],
    }));
    page();
    const section = (await screen.findByRole('heading', { name: /Finished recently/ })).closest('section')!;
    expect(within(section).getByRole('heading').textContent).toBe('Finished recently 2');
    expect(within(section).getAllByRole('button').map((b) => b.textContent)).toEqual(['Dropped fixtureCanceled2m ago$0.10', 'Finished fixtureMerged cleanly.5m ago$0.20']);
  });

  test('an older hub that sends no canceled list still shows finished work', async () => {
    const older = board({ recentDone: [{ id: 't-done', title: 'Finished fixture', summary: 'Merged cleanly.', cost: 0.2, finishedAt: now - 5 * 60_000 }] });
    delete (older as Partial<Board>).recentCanceled;
    withBoard(older);
    page();
    expect((await screen.findByRole('button', { name: /Finished fixture/ })).textContent).toBe('Finished fixtureMerged cleanly.5m ago$0.20');
  });
});

describe('live, stale and offline', () => {
  test('the live badge needs bytes; silence shows the data age, counting up', async () => {
    useClock();
    const hub = withBoard(board());
    page();
    await screen.findByRole('heading', { level: 1, name: 'All quiet. Nothing is running' });
    expect(screen.getByText(/^Checking every/)).toBeTruthy();
    await act(async () => { hub.streams[0]!.push(': keepalive\n\n'); await settle(); });
    expect(screen.getByText('Live')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); await settle(); });
    expect(screen.getByText(/^Checking every/)).toBeTruthy();
  });

  test('a stopped hub is not shown as fresh: an offline band, no green status, and actions off', async () => {
    const hub = withBoard(board({ attention: [question], machines: [{ name: 'Laptop (hub)', online: true, running: 0, maxParallel: 2, agents: ['claude'] }] }), registry([entry()]));
    const { store } = page();
    await screen.findByRole('textbox', { name: 'Your answer' });
    await act(async () => { hub.streams[0]!.push(': keepalive\n\n'); await settle(); });
    hub.respond(() => new Error('down'));
    hub.setStream(503);
    await act(async () => { hub.streams[0]!.fail(); await settle(); });
    expect(await screen.findByText('Your hub has stopped answering')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Cannot reach your hub');
    expect(screen.getByText(/Last update at .*1 task needs you/)).toBeTruthy();
    expect(screen.getByText('Offline')).toBeTruthy();
    expect(shown('Live')).toEqual([]);
    await userEvent.type(screen.getByRole('textbox', { name: 'Your answer' }), 'Yes');
    expect((screen.getByRole('button', { name: 'Answer and restart' }) as HTMLButtonElement).disabled).toBe(true);
    // Machines read as history, not as online now.
    location.hash = '#/hub';
    expect(await screen.findByText('Last reported online')).toBeTruthy();
    expect(shown('Online')).toEqual([]);
    expect(store.getState().board).not.toBeNull();
  });

  test('keepalives on the stream do not make failed board reads look live, and reads are retried until they work', async () => {
    useClock();
    const hub = withBoard(board({ attention: [question] }));
    page();
    const box = await screen.findByRole('textbox', { name: 'Your answer' });
    await userEvent.type(box, 'Yes');
    await act(async () => { hub.streams[0]!.push(': keepalive\n\n'); await settle(); });
    expect(screen.getByText('Live')).toBeTruthy();
    hub.respond((m) => m === 'board.status' ? { httpStatus: 500 } : m === 'registry.list' ? registry([]) : null);
    const reads = () => hub.calls.filter((c) => c.method === 'board.status').length;
    // An event arrives, the board read fails, and the stream keeps sending keepalives.
    await act(async () => { hub.streams[0]!.push('event: refresh\ndata: {}\n\n'); await vi.advanceTimersByTimeAsync(300); await settle(); });
    const failedAt = reads();
    expect(shown('Live')).toEqual([]);
    expect(screen.getByText('Offline')).toBeTruthy();
    expect(screen.getByText(/HTTP 500/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Answer and restart' }) as HTMLButtonElement).disabled).toBe(true);
    hub.respond((m) => m === 'board.status' ? board({ attention: [question] }) : m === 'registry.list' ? registry([]) : null);
    for (let i = 0; i < 11; i++) await act(async () => { hub.streams[0]!.push(': keepalive\n\n'); await vi.advanceTimersByTimeAsync(1000); await settle(); });
    expect(reads()).toBeGreaterThan(failedAt);
    expect(screen.getByText('Live')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Answer and restart' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('adding work', () => {
  const add = (result: unknown) => fakeHub((m) => m === 'board.status' ? board() : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : m === 'task.add' ? result
    : m === 'task.get' ? detail('t-new', { title: 'Add a dark mode toggle', status: 'queued', prompt: 'Add a dark mode toggle' }) : null);

  test('the form shows pending, then the result in place, and keeps nothing of a toast', async () => {
    let finish!: (v: unknown) => void;
    const hub = add(new Promise((r) => { finish = r; }));
    page();
    await screen.findByRole('button', { name: 'New AI task' });
    press('n');
    const dialog = await screen.findByRole('dialog', { name: 'New AI task' });
    expect(within(dialog).getByText('Fixture')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add task' }));
    expect(within(dialog).getByText('Describe the change in a few words.')).toBeTruthy();
    await userEvent.type(within(dialog).getByRole('textbox', { name: /What should the coding agent do/ }), 'Add a dark mode toggle. Remember the choice.');
    // Task options fold away; the request alone is enough.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Task options' }));
    await userEvent.click(await within(dialog).findByRole('radio', { name: /Cheapest/ }, { timeout: 4000 }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add task' }));
    expect(within(dialog).getByRole('button', { name: /Add task/ }).getAttribute('aria-busy')).toBe('true');
    finish({ created: [{ id: 't-new', title: 'Add a dark mode toggle' }], duplicates: [] });
    expect(await within(dialog).findByText('Task added')).toBeTruthy();
    const sent = hub.calls.find((c) => c.method === 'task.add')!.params as { projectId: string; tasks: { title: string; prompt: string; tier: string }[] };
    expect(sent.projectId).toBe('p-one');
    expect(sent.tasks[0]).toMatchObject({ title: 'Add a dark mode toggle', prompt: 'Add a dark mode toggle. Remember the choice.', tier: 'cheap' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add another task' }));
    expect((within(dialog).getByRole('textbox', { name: /What should the coding agent do/ }) as HTMLTextAreaElement).value).toBe('');
  });

  test('a task can be for one computer, once there is more than one that runs tasks', async () => {
    const machines = [
      { id: 'm-hub', name: 'studio (hub)', isHub: true, online: true, agents: ['claude'], running: 0, maxParallel: 1, may: null, hasProject: true },
      { id: 'm-vps', name: 'vps', online: false, agents: ['claude'], running: 0, maxParallel: 1, may: ['work', 'agents'], hasProject: true },
      { id: 'm-box', name: 'sandbox', online: true, agents: [], running: 0, maxParallel: 0, may: ['agents'], hasProject: true },
    ];
    const hub = fakeHub((m) => m === 'board.status' ? board({ machines } as never) : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : m === 'task.add' ? { created: [{ id: 't-new', title: 'x' }], duplicates: [] } : null);
    page();
    await screen.findByRole('button', { name: 'New AI task' });
    press('n');
    const dialog = await screen.findByRole('dialog', { name: 'New AI task' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: /What should the coding agent do/ }), 'Build on the server');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Task options' }));
    await userEvent.click(await within(dialog).findByRole('combobox', { name: 'Computer' }, { timeout: 4000 }));
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Any computer', 'studio (hub)', 'vps, away now']);
    await userEvent.click(screen.getByRole('option', { name: 'vps, away now' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add task' }));
    expect(await within(dialog).findByText('Task added')).toBeTruthy();
    expect((hub.calls.find((c) => c.method === 'task.add')!.params as { tasks: object[] }).tasks[0]).toMatchObject({ on: 'm-vps' });
  });

  test('work that an agent on another computer wants done elsewhere waits for the owner, with its whole request', async () => {
    // A name saved by an earlier version can still hold a character that reverses the rest of the sentence.
    const why = 'An agent on vps\u202e added this and wants it to run on studio. Read what it asks for. Approve it to let it run there, or cancel it.';
    const task = { title: 'Do it there', status: 'needs_human' as const, attention: why, place_pending: true, prompt: `Read the config. ${'x'.repeat(5000)} The end.\u{e0063}\u200b`, scope: ['docs/**', 'docs/run\u200b this'] };
    const hub = fakeHub((m) => m === 'board.status' ? board({ attention: [{ id: 't-ask', title: task.title, status: 'needs_human', why, kind: 'place', question: null }] } as never)
      : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : m === 'task.get' ? detail('t-ask', task) : m === 'task.control' ? {} : null);
    page();
    expect(await screen.findByText('Where it may run')).toBeTruthy();
    expect(screen.getByText(/^An agent on vps\\u202e added this and wants it to run on studio\./)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Read the request' }));
    const decision = await screen.findByRole('region', { name: 'Decision' });
    expect(decision.textContent).toMatch(/Read the config\..*The end\.\\u\{e0063\}\\u200b/);
    expect(decision.textContent).toContain('An agent on vps\\u202e added this');
    expect(decision.textContent).toContain('Files: docs/**, docs/run\\u200b this');
    await userEvent.click(within(decision).getByRole('button', { name: 'Let it run there' }));
    expect(hub.calls.find((c) => c.method === 'task.control')!.params).toEqual({ id: 't-ask', action: 'approve', place: true, by: 'dashboard' });
  });

  test('the receipt opens the queued task directly from another dashboard view', async () => {
    const hub = add({ created: [{ id: 't-new', title: 'Add a dark mode toggle' }], duplicates: [] });
    location.hash = '#/system';
    page();
    await screen.findByRole('heading', { level: 1, name: 'System' });
    press('n');
    const dialog = await screen.findByRole('dialog', { name: 'New AI task' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: /What should the coding agent do/ }), 'Add a dark mode toggle');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add task' }));
    const view = await within(dialog).findByRole('button', { name: 'View task' });
    expect(document.activeElement).toBe(view);
    await userEvent.click(view);
    expect(await screen.findByRole('dialog', { name: 'Add a dark mode toggle' })).toBeTruthy();
    expect(location.hash).toBe('#/work/task/t-new');
    expect(hub.calls.filter((c) => c.method === 'task.add')).toHaveLength(1);
  });

  test('closing the form returns focus to the button that opened it', async () => {
    add({});
    page();
    const opener = await screen.findByRole('button', { name: 'New AI task' });
    await userEvent.click(opener);
    await screen.findByRole('dialog', { name: 'New AI task' });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  test('a duplicate and a refusal are said in the form', async () => {
    const hub = add({ created: [], duplicates: [{ existingTitle: 'Add a dark mode toggle' }] });
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'New AI task' }));
    const dialog = await screen.findByRole('dialog', { name: 'New AI task' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: /What should the coding agent do/ }), 'Add a dark mode toggle');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add task' }));
    expect(await within(dialog).findByText('Task already exists')).toBeTruthy();
    hub.respond((m) => { if (m === 'task.add') throw new Error('x'); return board(); });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add task' }));
    expect(await within(dialog).findByText('The task could not be added')).toBeTruthy();
  });
});

describe('Hub usage', () => {
  test('Hub explains tracked usage across the hub and names the project whose budget is shown', async () => {
    withBoard(board({
      projects: [{ id: 'p-one', name: 'Fixture' }, { id: 'p-rep', name: 'Reporting' }],
      spentToday: 1.62,
      dailyBudget: 0,
      dailyBudgetProject: { id: 'p-rep', name: 'Reporting' },
    }));
    location.hash = '#/hub';
    page();
    const usage = within(await screen.findByRole('region', { name: 'AI usage today' }));
    expect(usage.getByText('$1.62 tracked')).toBeTruthy();
    expect(usage.getByText('This hub does not provide a cost breakdown.')).toBeTruthy();
    expect(usage.getByText(/across the hub/)).toBeTruthy();
    expect(usage.getByText(/\$0 daily budget for Reporting/)).toBeTruthy();
    expect(usage.getByText(/Your provider handles billing separately/)).toBeTruthy();
  });

  const empty = { runs: 0, usd: 0 };
  const missing = { reported: empty, estimated: empty, mixed: empty, local: empty, unknown: { runs: 1, usd: 0 } };
  test('separates reported costs, estimates, mixed sources and gaps on the Hub route', async () => {
    withBoard(board({ spentToday: 3.75, usageToday: {
      reported: { runs: 2, usd: 2.25 }, estimated: { runs: 1, usd: 1 }, mixed: { runs: 1, usd: .5 },
      local: { runs: 1, usd: 0 }, unknown: { runs: 2, usd: 0 },
    } }));
    location.hash = '#/hub';
    page();
    const usage = within(await screen.findByRole('region', { name: 'AI usage today' }));
    expect(usage.getByText('$3.75 tracked')).toBeTruthy();
    expect(usage.getByText('$2.25 reported · $1.00 estimated · $0.50 from mixed sources · 1 local run (compute unmetered) · 2 unmeasured runs')).toBeTruthy();
  });

  test.each([
    [missing, '1 unmeasured run'],
    [{ ...missing, unknown: empty }, 'No runs or usage recorded today.'],
    [undefined, 'This hub does not provide a cost breakdown.'],
  ] as const)('does not imply zero cost when no spend is recorded (%s)', async (usageToday, message) => {
    withBoard(board({ usageToday, dailyBudget: null }));
    location.hash = '#/hub';
    page();
    const usage = within(await screen.findByRole('region', { name: 'AI usage today' }));
    expect(usage.getByText('No spend recorded')).toBeTruthy();
    expect(usage.getByText(message)).toBeTruthy();
    expect(usage.queryByText(/\$0|free|savings/i)).toBeNull();
  });
});

describe('licenses', () => {
  test('Cleanup shows every target to be removed and confirms with the reviewed planId', async () => {
    const remove = Array.from({ length: 13 }, (_, i) => ({
      kind: 'worktree',
      target: `/tmp/worktrees/reporting/wt-${String(i + 1).padStart(2, '0')}`,
      project: 'Reporting',
      reason: 'Worktree belongs to a finished task',
    }));
    let finish!: (v: unknown) => void;
    const hub = fakeHub((m) =>
      m === 'board.status' ? board()
        : m === 'registry.list' ? registry([])
          : m === 'events.since' ? []
            : m === 'clean.plan' ? { planId: 'cp-test-13', remove, keep: [] }
              : m === 'clean.run' ? new Promise((r) => { finish = r; })
                : null,
    );
    location.hash = '#/hub';
    page();
    const section = within(await screen.findByRole('region', { name: 'Cleanup' }));
    await userEvent.click(section.getByRole('button', { name: 'Check what can be removed' }));
    expect(await section.findByText(/13 items can be removed/)).toBeTruthy();
    expect(section.getAllByRole('listitem')).toHaveLength(13);
    expect(section.getByText('Reporting / wt-01')).toBeTruthy();
    expect(section.getByText('Reporting / wt-13')).toBeTruthy();
    await userEvent.click(section.getByRole('button', { name: 'Clean up now' }));
    expect(await section.findByRole('group', { name: 'Remove 13 items?' })).toBeTruthy();
    // ConfirmMorph has a short arming guard after opening.
    await new Promise((r) => setTimeout(r, 320));
    await userEvent.click(section.getByRole('button', { name: 'Remove' }));
    // A new check now would be hidden by this clean-up's result.
    const again = section.getByRole<HTMLButtonElement>('button', { name: 'Check again' });
    await waitFor(() => expect(again.disabled).toBe(true));
    finish({ removed: remove, failed: [] });
    expect(await section.findByText('Removed 13 items.')).toBeTruthy();
    expect(again.disabled).toBe(false);
    expect(hub.calls.find((c) => c.method === 'clean.run')?.params).toEqual({ planId: 'cp-test-13' });
  });

  test('the Hub view links to the third-party notices this hub serves, and names the command', async () => {
    withBoard(board());
    page();
    act(() => { location.hash = '#/hub'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    const section = await screen.findByRole('region', { name: 'Licenses' });
    const link = within(section).getByRole('link', { name: 'Read the third-party notices' });
    // Same origin: the notices come from the hub, never from another site.
    expect(link.getAttribute('href')).toBe('/licenses');
    expect(section.textContent).toMatch(/ym licenses/);
  });
});

describe('navigation resilience', () => {
  test('a malformed task link keeps the dashboard open with a recoverable alert', async () => {
    withBoard(board());
    location.hash = '#/work/task/%ZZ';
    page();
    expect(await screen.findByRole('main')).toBeTruthy();
    expect(await screen.findByText('This link could not be opened')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Clear link' }));
    await waitFor(() => expect(location.hash).toBe('#/work'));
    await waitFor(() => expect(screen.queryByText('This link could not be opened')).toBeNull());
  });

  test('activating the skip link on System moves focus to main without switching views', async () => {
    withBoard(board());
    location.hash = '#/system';
    page();
    await screen.findByRole('heading', { level: 1, name: 'System' });
    await userEvent.click(screen.getByRole('link', { name: 'Skip to content' }));
    expect(location.hash).toBe('#/system');
    expect(document.activeElement?.id).toBe('main');
  });
});

describe('themes', () => {
  test('the switch changes the theme at once and remembers it', async () => {
    withBoard(board());
    document.documentElement.dataset.theme = 'light';
    page();
    const switches = await screen.findAllByRole('button', { name: 'Switch to dark mode' });
    await userEvent.click(switches[0]!);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem('ym-theme')).toBe('dark');
    expect(screen.getAllByRole('button', { name: 'Switch to light mode' }).length).toBeGreaterThan(0);
  });
});

describe('keyboard', () => {
  const twoTasks = () => withBoard(board({
    attention: [approval],
    active: [{ id: 't-ready', title: 'Approval fixture', status: 'ready', needsApproval: true }, { id: 't-run', title: 'Running fixture', status: 'running', startedAt: now }],
  }));

  test('J and K move through the work in page order; A approves only on a second, fresh press', async () => {
    const hub = twoTasks();
    page();
    await screen.findByRole('button', { name: 'Approve and merge' });
    press('j');
    expect(document.activeElement?.getAttribute('data-item')).toBe('t-ready');
    press('j');
    expect(document.activeElement?.getAttribute('data-item')).toBe('t-run');
    press('k');
    expect(document.activeElement?.getAttribute('data-item')).toBe('t-ready');
    press('a');
    expect(hub.controls()).toEqual([]);
    expect(await screen.findByText('Press A again, or Enter, to approve and merge.')).toBeTruthy();
    // A held key repeats: never a second press.
    press('a', { repeat: true }); press('a', { repeat: true });
    expect(hub.controls()).toEqual([]);
    press('a');
    await waitFor(() => expect(hub.controls()).toEqual([['t-ready', 'approve']]));
  });

  test('keys typed into a field stay in the field, and ? lists the shortcuts', async () => {
    withBoard(board({ attention: [question] }));
    page();
    const box = await screen.findByRole('textbox', { name: 'Your answer' });
    box.focus();
    press('n');
    expect(screen.queryByRole('dialog', { name: 'New AI task' })).toBeNull();
    (document.activeElement as HTMLElement).blur();
    press('?');
    const help = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(within(help).getByText('Approve and merge (press twice)')).toBeTruthy();
  });

  test('tab order follows the page: skip link, sidebar navigation, then the first decision', async () => {
    withBoard(board({ attention: [question] }));
    page();
    await screen.findByRole('textbox', { name: 'Your answer' });
    const order = [...document.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), textarea, input, [tabindex="0"]')].filter((n) => !n.closest('[aria-hidden="true"]'));
    const names = order.map((n) => n.getAttribute('aria-label') || n.textContent?.trim());
    expect(names[0]).toBe('Skip to content');
    expect(names.findIndex((n) => n?.startsWith('Overview'))).toBeGreaterThan(0);
    const firstDecision = names.indexOf('Add a schema field');
    expect(firstDecision).toBeGreaterThan(names.indexOf('New AI task'));
    expect(firstDecision).toBeGreaterThan(names.indexOf('System'));
  });
});
