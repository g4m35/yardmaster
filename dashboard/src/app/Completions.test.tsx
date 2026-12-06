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
beforeEach(() => { location.hash = '#/work'; });
afterEach(() => { cleanupApp?.(); cleanupApp = null; vi.unstubAllGlobals(); });

/** A promise the test settles when it chooses. */
function later() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => { resolve = r; });
  return { promise, resolve };
}

const route = (hash: string) => act(() => { location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
const question = { id: 't-ask', title: 'Add a schema field', status: 'needs_human' as const, kind: 'question' as const, question: 'Should I also update the schema?', why: 'The agent stopped to ask a question.' };

/** A hub with `b` as its board; `respond` answers first, anything it leaves undefined gets a plain answer. */
const hubWith = (b: () => Board, respond: Respond = () => undefined) => fakeHub((m, p) => {
  const answer = respond(m, p);
  if (answer !== undefined) return answer;
  return m === 'board.status' ? b() : m === 'registry.list' ? registry([]) : m === 'events.since' ? [] : m === 'task.logs' ? '' : m === 'task.diff' ? null : m === 'task.control' ? {} : null;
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

  test('work typed into New AI task while it was being queued is still there for the next task', async () => {
    const queued = later();
    hubWith(() => board(), (m) => m === 'task.add' ? queued.promise : undefined);
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'New AI task' }));
    const dialog = await screen.findByRole('dialog', { name: 'New AI task' });
    const box = within(dialog).getByRole('textbox', { name: /What should the coding agent do/ }) as HTMLTextAreaElement;
    await userEvent.type(box, 'Add a dark mode toggle');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Queue task' }));
    await userEvent.clear(box);
    await userEvent.type(box, 'Then remember the choice');
    await act(async () => { queued.resolve({ created: [{ id: 't-new', title: 'Add a dark mode toggle' }], duplicates: [] }); await settle(); });
    expect(await within(dialog).findByText('Task queued')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add another task' }));
    expect((within(dialog).getByRole('textbox', { name: /What should the coding agent do/ }) as HTMLTextAreaElement).value).toBe('Then remember the choice');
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
      const band = (await screen.findByText(/You can change work once the hub responds/)).textContent ?? '';
      expect(band.match(/ym doctor/g)).toHaveLength(1);
    }
  });
});
