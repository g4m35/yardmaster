import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { board, detail, entry, fakeHub, registry, settle, type Respond } from '@/test/fixtures';
import { renderApp } from '@/test/render';
import type { Board, TaskDetail } from '@/lib/types';
import { useAction } from './action';

/**
 * A request that finishes may change only what it was started for. Each test lets requests answer in the order the
 * owner could meet in practice, slower and older ones last, and checks what the owner then sees and what the hub got.
 */

let cleanupApp: (() => void) | null = null;
const page = () => { const r = renderApp(); cleanupApp = r.unmount; return r; };
beforeEach(() => { location.hash = ''; });
afterEach(() => { cleanupApp?.(); cleanupApp = null; vi.unstubAllGlobals(); });

/** A promise the test settles when it chooses. */
function later() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => { resolve = r; });
  return { promise, resolve };
}

const route = (hash: string) => act(() => { location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
const question = { id: 't-ask', title: 'Add a schema field', status: 'needs_human' as const, kind: 'question' as const, question: 'Should I also update the schema?', why: 'The agent stopped to ask a question.' };
const failure = { id: 't-fail', title: 'Connect to the database', status: 'failed' as const, kind: 'failure' as const, why: 'Gave up after 3 attempts. The agent exited with an error: cannot connect to the database' };
const failedDetail = () => detail('t-fail', { status: 'failed', title: failure.title, last_error: failure.why }, { label: 'Failed' });

/** A hub with `b` as its board; `respond` answers first, anything it leaves undefined gets a plain answer. */
const hubWith = (b: () => Board, respond: Respond = () => undefined) => fakeHub((m, p) => {
  const answer = respond(m, p);
  if (answer !== undefined) return answer;
  return m === 'board.status' ? b() : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : m === 'task.logs' ? '' : m === 'task.diff' ? null : m === 'task.control' ? {} : null;
});

/** The alerts that show a kept note, in the band and in the open task. */
const noteAlerts = (text: string) => screen.queryAllByText(new RegExp(text)).map((n) => n.closest<HTMLElement>('[role="alert"], [role="status"]')).filter((n): n is HTMLElement => !!n);

const stopped = () => board({ attention: [failure] });
const queuedAgain = () => board({ active: [{ id: 't-fail', title: failure.title, status: 'queued' }] });
const retryNote = async (text: string) => {
  await userEvent.click(await screen.findByRole('button', { name: 'Add a note' }));
  await userEvent.type(screen.getByRole('textbox', { name: 'Note for the next attempt' }), text);
  await userEvent.click(screen.getByRole('button', { name: 'Try again with this note' }));
};

/**
 * A page where trying the stopped task again works and its note `text` does not. The board then shows the task queued,
 * as the hub reports it after a retry.
 */
async function keepANote(text = 'The database runs on port 5433', respond: Respond = () => undefined) {
  let current = stopped;
  let noteFails = true;
  const hub = hubWith(() => current(), (m, p) => respond(m, p) ?? (m === 'task.control' && p.action === 'redirect' && noteFails ? new Error('down') : undefined));
  const r = page();
  await retryNote(text);
  current = queuedAgain;
  await act(() => r.store.refresh());
  noteFails = false;
  await waitFor(() => expect(noteAlerts(text).length).toBeGreaterThan(0));
  const setBoard = async (next: () => Board) => { current = next; await act(() => r.store.refresh()); };
  return { hub, store: r.store, setBoard };
}
const kept = () => JSON.parse(sessionStorage.getItem('ym-unsent-notes:*') ?? '[]') as { taskId: string; note: string }[];

describe('a kept note is one note, kept only while it can still apply', () => {
  test('an old resend that succeeds never marks a newer note for the same task as sent', async () => {
    const resendA = later();
    let redirects = 0;
    let current = stopped;
    // 1: note A misses after the retry. 2: sending note A again waits. 3: note B misses after the next retry.
    hubWith(() => current(), (m, p) => m === 'task.control' && p.action === 'redirect' ? (++redirects === 2 ? resendA.promise : new Error('down')) : undefined);
    const { store } = page();
    await retryNote('note A');
    current = queuedAgain;
    await act(() => store.refresh());
    const [alertA] = await waitFor(() => { const found = noteAlerts('note A'); expect(found).toHaveLength(1); return found; });
    await userEvent.click(within(alertA!).getByRole('button', { name: 'Send the note again' }));
    await waitFor(() => expect(redirects).toBe(2));
    // While note A is on its way, the task stops again and the owner tries it again with note B, which misses too.
    current = stopped;
    await act(() => store.refresh());
    await retryNote('note B');
    await waitFor(() => expect(redirects).toBe(3));
    current = queuedAgain;
    await act(() => store.refresh());
    // Note A reaches the hub only now.
    await act(async () => { resendA.resolve({}); await settle(); });
    expect(screen.queryByText(/Your note reached/)).toBeNull();
    const [alertB] = noteAlerts('note B');
    expect(alertB!.textContent).toMatch(/tried again without your note/);
    expect(within(alertB!).getByRole('button', { name: 'Send the note again' })).toBeTruthy();
    expect(kept().map((n) => n.note)).toEqual(['note B']);
  });

  test('Discard note takes it away here and after a reload, and sends nothing', async () => {
    const { hub } = await keepANote();
    expect(kept()).toEqual([expect.objectContaining({ taskId: 't-fail', note: 'The database runs on port 5433' })]);
    // Text only: never the access key.
    expect(sessionStorage.getItem('ym-unsent-notes:*')).not.toMatch(/disposable-test-token/);
    const sent = hub.controls().length;
    await userEvent.click(within(noteAlerts('port 5433')[0]!).getByRole('button', { name: 'Discard note' }));
    await waitFor(() => expect(noteAlerts('port 5433')).toEqual([]));
    expect(kept()).toEqual([]);
    expect(hub.controls()).toHaveLength(sent);
  });

  test('a canceled task takes its note with it', async () => {
    const { setBoard } = await keepANote();
    await setBoard(() => board());
    await waitFor(() => expect(noteAlerts('port 5433')).toEqual([]));
    expect(kept()).toEqual([]);
  });

  test('a finished task takes its note with it', async () => {
    const { setBoard } = await keepANote();
    await setBoard(() => board({ recentDone: [{ id: 't-fail', title: failure.title, summary: 'Merged.', cost: 0.1, finishedAt: Date.now() }] }));
    await waitFor(() => expect(noteAlerts('port 5433')).toEqual([]));
  });

  test('a newer note that reaches the task retires the one that missed', async () => {
    const { hub } = await keepANote('The database runs on port 5433', (m) => m === 'task.get' ? detail('t-fail', { status: 'queued', title: failure.title }, { label: 'Queued' }) : undefined);
    route('#/work/task/t-fail');
    const panel = await screen.findByRole('dialog');
    await userEvent.type(await within(panel).findByRole('textbox', { name: 'Guidance for this task' }), 'Use port 6543 instead');
    await userEvent.click(within(panel).getByRole('button', { name: 'Save guidance' }));
    await waitFor(() => expect(hub.controls().at(-1)).toEqual(['t-fail', 'redirect', 'Use port 6543 instead']));
    await waitFor(() => expect(noteAlerts('port 5433')).toEqual([]));
    expect(kept()).toEqual([]);
  });

  test('a note is not sent to a task that can no longer take it, and the page says why', async () => {
    const { hub, setBoard } = await keepANote();
    await setBoard(stopped);
    const [alert] = noteAlerts('port 5433');
    expect(alert!.textContent).toMatch(/stopped again, so it cannot take a note now/);
    expect(within(alert!).queryByRole('button', { name: 'Send the note again' })).toBeNull();
    expect(within(alert!).getByRole('button', { name: 'Discard note' })).toBeTruthy();
    expect(hub.controls().filter((c) => c[1] === 'redirect')).toHaveLength(1);
  });

  test('kept notes come back after a reload, except for tasks that are gone', async () => {
    sessionStorage.setItem('ym-unsent-notes:*', JSON.stringify([
      { taskId: 't-fail', title: failure.title, note: 'The database runs on port 5433', error: 'Cannot reach your hub.' },
      { taskId: 't-gone', title: 'Canceled since', note: 'Never mind this one', error: 'Cannot reach your hub.' },
    ]));
    const hub = hubWith(queuedAgain);
    page();
    // The board says which tasks still exist; a note for one that does not is dropped, here and in storage.
    await waitFor(() => expect(kept().map((n) => n.taskId)).toEqual(['t-fail']));
    expect(noteAlerts('Never mind this one')).toEqual([]);
    const [alert] = noteAlerts('port 5433');
    await userEvent.click(within(alert!).getByRole('button', { name: 'Send the note again' }));
    expect(await screen.findByText(/Your note reached/)).toBeTruthy();
    expect(hub.controls()).toEqual([['t-fail', 'redirect', 'The database runs on port 5433']]);
    expect(kept()).toEqual([]);
  });
});

describe('finishing a send keeps what was typed since', () => {
  test('an answer edited while it was being sent keeps the new text; an answer left alone is cleared', async () => {
    const sent = later();
    let calls = 0;
    const hub = hubWith(() => board({ attention: [question] }), (m) => m === 'task.control' ? (++calls === 1 ? sent.promise : {}) : undefined);
    page();
    const box = await screen.findByRole('textbox', { name: 'Your answer' }) as HTMLTextAreaElement;
    await userEvent.type(box, 'first answer');
    await userEvent.click(screen.getByRole('button', { name: 'Answer and restart' }));
    await userEvent.clear(box);
    await userEvent.type(box, 'new unsent answer');
    await act(async () => { sent.resolve({}); await settle(); });
    expect(box.value).toBe('new unsent answer');
    expect(hub.controls()).toEqual([['t-ask', 'redirect', 'first answer']]);
    // The button says it was sent only while nothing newer waits in the box.
    expect(screen.queryByRole('button', { name: 'Answer sent' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Answer and restart' }));
    await waitFor(() => expect(box.value).toBe(''));
    expect(hub.controls()).toEqual([['t-ask', 'redirect', 'first answer'], ['t-ask', 'redirect', 'new unsent answer']]);
  });

  test('a note sent from the row and edited in the task detail while it was sent keeps the edit on both surfaces', async () => {
    const retry = later();
    hubWith(() => board({ attention: [failure] }), (m, p) => m === 'task.get' ? failedDetail() : m === 'task.control' && p.action === 'retry' ? retry.promise : undefined);
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Add a note' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Note for the next attempt' }), 'first note');
    await userEvent.click(screen.getByRole('button', { name: 'Try again with this note' }));
    await userEvent.click(screen.getByRole('button', { name: 'Connect to the database' }));
    const panel = await screen.findByRole('dialog');
    const inPanel = await within(panel).findByRole('textbox', { name: 'Note for the next attempt' }) as HTMLTextAreaElement;
    expect(inPanel.value).toBe('first note');
    await userEvent.clear(inPanel);
    await userEvent.type(inPanel, 'second note');
    await act(async () => { retry.resolve({}); await settle(); });
    expect(inPanel.value).toBe('second note');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((screen.getByRole('textbox', { name: 'Note for the next attempt' }) as HTMLTextAreaElement).value).toBe('second note');
  });

  test('guidance edited while it was being sent keeps the new text', async () => {
    const sent = later();
    const hub = hubWith(() => board(), (m) => m === 'task.get' ? detail('t-one') : m === 'task.control' ? sent.promise : undefined);
    page();
    await screen.findByRole('heading', { level: 1 });
    route('#/work/task/t-one');
    const panel = await screen.findByRole('dialog');
    const box = await within(panel).findByRole('textbox', { name: 'Redirect the agent' }) as HTMLTextAreaElement;
    await userEvent.type(box, 'Use the date helper');
    await userEvent.click(within(panel).getByRole('button', { name: 'Redirect now' }));
    await userEvent.type(box, ' and keep the old format');
    await act(async () => { sent.resolve({}); await settle(); });
    expect(box.value).toBe('Use the date helper and keep the old format');
    expect(hub.controls()).toEqual([['t-one', 'redirect', 'Use the date helper']]);
  });

  test('work typed into Add work while it was being queued is still there for the next task', async () => {
    const queued = later();
    hubWith(() => board(), (m) => m === 'task.add' ? queued.promise : undefined);
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Add work' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add work' });
    const box = within(dialog).getByRole('textbox', { name: /What should be done/ }) as HTMLTextAreaElement;
    await userEvent.type(box, 'Add a dark mode toggle');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Queue work' }));
    await userEvent.clear(box);
    await userEvent.type(box, 'Then remember the choice');
    await act(async () => { queued.resolve({ created: [{ title: 'Add a dark mode toggle' }], duplicates: [] }); await settle(); });
    expect(await within(dialog).findByText('Queued: Add a dark mode toggle')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add another task' }));
    expect((within(dialog).getByRole('textbox', { name: /What should be done/ }) as HTMLTextAreaElement).value).toBe('Then remember the choice');
  });
});

describe('a read answers only for the version it asked about', () => {
  const ready = (): TaskDetail => detail('t-one', { status: 'ready', attention: 'Waiting.', base_sha: 'b'.repeat(40), head_sha: 'c'.repeat(40), attempts: 2, branch: 'yardmaster/t-one' }, { label: 'Ready to merge' });
  const merging = (): TaskDetail => detail('t-one', { status: 'merging', base_sha: 'b'.repeat(40), head_sha: 'c'.repeat(40), attempts: 2, branch: 'yardmaster/t-one' }, { label: 'Merging' });
  const file = (line: string) => ({ source: 'artifact', files: [{ path: 'src/a.ts', added: 1, removed: 0 }], patch: `diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n${line}\n`, truncated: false, note: null });

  test('returning to a version already read shows it, and a late answer for the version left behind changes nothing', async () => {
    let version = ready();
    const reads: ReturnType<typeof later>[] = [];
    hubWith(() => board(), (m) => m === 'task.get' ? version : m === 'task.diff' ? (reads.push(later()), reads.at(-1)!.promise) : undefined);
    const { store } = page();
    await screen.findByRole('heading', { level: 1 });
    route('#/work/task/t-one');
    const panel = await screen.findByRole('dialog');
    await waitFor(() => expect(reads).toHaveLength(1));
    await act(async () => { reads[0]!.resolve(file('+ready version')); await settle(); });
    expect(await within(panel).findByText('+ready version')).toBeTruthy();
    // The merge train takes it, then returns it to ready after a failed merge.
    version = merging();
    await act(() => store.refresh());
    await waitFor(() => expect(reads).toHaveLength(2));
    version = ready();
    await act(() => store.refresh());
    expect(await within(panel).findByText('+ready version')).toBeTruthy();
    await act(async () => { reads[1]!.resolve(file('+merging version')); await settle(); });
    expect(within(panel).getByText('+ready version')).toBeTruthy();
    expect(within(panel).queryByText('+merging version')).toBeNull();
    expect(within(panel).queryByLabelText('Loading the change')).toBeNull();
    expect(reads).toHaveLength(2);
  });
});

describe('every other completion', () => {
  test('an action started twice reports only the latest start', async () => {
    const first = later();
    const second = later();
    const { result } = renderHook(() => useAction());
    act(() => { void result.current[1](() => first.promise); });
    act(() => { void result.current[1](() => second.promise); });
    await act(async () => { first.resolve(null); await settle(); });
    expect(result.current[0].status).toBe('pending');
    await act(async () => { second.resolve(null); await settle(); });
    expect(result.current[0].status).toBe('done');
  });

  test('a stop requested for one agent record is not reported on the next record opened', async () => {
    const stop = later();
    const two = [entry({ id: 'run:r-one', taskId: 't-one' }), entry({ id: 'run:r-two', runId: 'r-two', taskId: 't-two', agent: 'codex' })];
    const hub = hubWith(() => board(), (m) => m === 'registry.list' ? registry(two) : m === 'task.control' ? stop.promise : undefined);
    page();
    await screen.findByRole('heading', { level: 1 });
    route('#/hub/agent/' + encodeURIComponent('run:r-one'));
    const panel = await screen.findByRole('dialog');
    await userEvent.click(await within(panel).findByRole('button', { name: 'Request task stop' }));
    await waitFor(() => expect(hub.controls()).toEqual([['t-one', 'stop']]));
    route('#/hub/agent/' + encodeURIComponent('run:r-two'));
    await waitFor(() => expect(within(panel).getByText('codex, managed')).toBeTruthy());
    await act(async () => { stop.resolve({}); await settle(); });
    expect(within(panel).queryByRole('button', { name: 'Stop requested' })).toBeNull();
    expect(within(panel).getByRole('button', { name: 'Request task stop' })).toBeTruthy();
  });

  test('the board-error band names ym doctor once, whatever the error says', async () => {
    const hub = hubWith(() => board());
    const { store } = page();
    await screen.findByRole('heading', { level: 1 });
    // A hub that cannot be reached, and one that answers with a server error: both errors already name ym doctor.
    for (const failing of [() => new Error('down'), () => ({ httpStatus: 500 })]) {
      hub.respond((m) => m === 'board.status' ? failing() : m === 'registry.list' ? registry([]) : null);
      await act(() => store.refresh());
      const band = (await screen.findByText(/Buttons that change work are off/)).textContent ?? '';
      expect(band.match(/ym doctor/g)).toHaveLength(1);
    }
  });
});
