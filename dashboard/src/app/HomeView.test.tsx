import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { board, chat, chatSection, detail, fakeHub, now, overview, overviewRow, pid, portfolioAnswers, project, settle } from '@/test/fixtures';
import { renderApp } from '@/test/render';
import { runAllNow, UNDO_MS } from '@/lib/later';
import type { Board } from '@/lib/types';
import type { FinishedWork } from '../../../src/deliver-types';
import { YOU_DECIDE } from './TurnRow';

let unmount: (() => void) | null = null;
const page = () => { const r = renderApp(); unmount = r.unmount; return r; };
beforeEach(() => { location.hash = '#/overview'; });
afterEach(() => { runAllNow(); unmount?.(); unmount = null; vi.unstubAllGlobals(); });

const head = 'a'.repeat(40);
const approval = { id: 't-ok', projectId: 'p-one', title: 'Show the stock', status: 'ready' as const, kind: 'approval' as const, why: 'Waiting for your approval to merge', headSha: head, since: now, blocks: 0, summary: 'Pages say how many are left.', proof: { checks: true, review: false } };
const question = { id: 't-ask', projectId: 'p-one', title: 'Take deposits', status: 'needs_human' as const, kind: 'question' as const, why: 'x', question: 'Refundable?', since: now, blocks: 2 };
const failure = { id: 't-fail', projectId: 'p-one', title: 'Speed up the gallery', status: 'needs_human' as const, kind: 'failure' as const, why: 'The checks failed twice.', since: now, blocks: 0 };
const hubWith = (b: Partial<Board>, answers: Record<string, unknown> = {}, portfolio: Parameters<typeof portfolioAnswers>[0] = {}) => {
  let current = board(b);
  const hub = fakeHub((method, params) => method === 'board.status' ? current : method in answers ? answers[method]
    : portfolioAnswers(portfolio, (m) => m === 'events.since' || m === 'work.finished' || m === 'portfolio.uptime' ? [] : m === 'registry.list' ? { entries: [] } : {})(method, params));
  return { ...hub, set(next: Partial<Board>) { current = board(next); }, sent: (method: string) => hub.calls.filter((c) => c.method === method).map((c) => c.params) };
};
const rowOf = async (title: string) => (await screen.findByRole('heading', { level: 3, name: title })).closest('li')!;

describe('your turn', () => {
  test('one count in the heading, the section, the menu and the tab; each row has its project, its proof and one main button', async () => {
    hubWith({ attention: [approval, question] });
    page();
    expect(await screen.findByRole('heading', { level: 1, name: '2 things need you' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: /^Your turn\s*2$/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Home, 2 need you$/ })).toBeTruthy();
    await waitFor(() => expect(document.title).toBe('(2) Yardmaster'));
    const row = await rowOf('Show the stock');
    expect(within(row).getByText('Fixture')).toBeTruthy();
    expect(within(row).getByText('Pages say how many are left.')).toBeTruthy();
    expect(within(row).getByText('Checks passed')).toBeTruthy();
    expect(within(row).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['Show the stock', 'Approve', 'More for Show the stock']);
    expect(within(await rowOf('Refundable?')).getByText(/Holding up 2 more tasks/)).toBeTruthy();
  });

  test('work that nothing checked says so instead of looking proven', async () => {
    hubWith({ attention: [{ ...approval, proof: { checks: false, review: false } }] });
    page();
    expect(within(await rowOf('Show the stock')).getByText('Only the agent itself checked this')).toBeTruthy();
  });

  test('an approval can be undone for a few seconds, and is sent for the version that was shown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const hub = hubWith({ attention: [approval] });
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS + 100); });
    expect(hub.sent('task.control')).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(hub.sent('task.control')).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS + 100); await settle(); });
    expect(hub.sent('task.control')).toEqual([{ id: 't-ok', by: 'dashboard', action: 'approve', expectedCommit: head }]);
  });

  test.each(['hidden', 'closed'])('leaving the page (%s) sends an approval that still waits, in a request that outlives the page', async (how) => {
    const hub = hubWith({ attention: [approval] });
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(how === 'hidden');
    if (how === 'hidden') document.dispatchEvent(new Event('visibilitychange')); else dispatchEvent(new Event('pagehide'));
    await waitFor(() => expect(hub.sent('task.control')).toHaveLength(1));
    const call = (hub.fetch.mock.calls as unknown as [string, RequestInit][]).find(([url]) => url.endsWith('task.control'))!;
    expect(call[1].keepalive).toBe(true);
    hidden.mockRestore();
    dispatchEvent(new Event('pageshow'));
  });

  test('the keyboard reaches everything: J to the row, A twice to approve, and Undo has the focus', async () => {
    const hub = hubWith({ attention: [approval] });
    page();
    await screen.findByRole('button', { name: 'Approve' });
    const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });
    press('j');
    expect(document.activeElement?.textContent).toBe('Approve');
    press('a');
    expect(await screen.findByText('Press A again, or Enter, to approve.')).toBeTruthy();
    expect(hub.sent('task.control')).toEqual([]);
    press('a');
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Undo'));
  });

  test('a question takes an answer, or leaves the choice to the agent with one press', async () => {
    const hub = hubWith({ attention: [question] });
    page();
    await userEvent.click(within(await rowOf('Refundable?')).getByRole('button', { name: 'Answer' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Your answer' }), 'Only before the viewing');
    await userEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    expect(await screen.findByText('Answer sent')).toBeTruthy();
    expect(hub.sent('task.control')).toEqual([{ id: 't-ask', by: 'dashboard', action: 'redirect', note: 'Only before the viewing' }]);
    unmount!();
    page();
    await userEvent.click(within(await rowOf('Refundable?')).getByRole('button', { name: 'Answer' }));
    await userEvent.click(await screen.findByRole('button', { name: 'You decide' }));
    await waitFor(() => expect(hub.sent('task.control').at(-1)).toMatchObject({ action: 'redirect', note: YOU_DECIDE }));
  });

  test('finished work goes back with plain words, and a stopped task gets a hint', async () => {
    const hub = hubWith({ attention: [approval, failure] });
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'More for Show the stock' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Ask for a change' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'What should be different?' }), 'Only below 3');
    await userEvent.click(screen.getByRole('button', { name: 'Send it back' }));
    await waitFor(() => expect(hub.sent('task.requestChanges')).toEqual([{ id: 't-ok', commit: head, note: 'Only below 3' }]));
    await userEvent.click(screen.getByRole('button', { name: 'More for Speed up the gallery' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Give it a hint' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'What should it do differently?' }), 'Load them later');
    await userEvent.click(screen.getByRole('button', { name: 'Try again with this' }));
    await waitFor(() => expect(hub.sent('task.control')).toEqual([{ id: 't-fail', by: 'dashboard', action: 'retry', note: 'Load them later' }]));
  });

  test('a refused action says why in its row and can be pressed again', async () => {
    hubWith({ attention: [failure] }, { 'task.control': { hubError: 'This task is already running.' } });
    page();
    await userEvent.click(within(await rowOf('Speed up the gallery')).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('This task is already running.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Try again' }) as HTMLButtonElement).disabled).toBe(false);
  });

  test('Fix it starts the work with one press', async () => {
    const broken = overviewRow(pid(1), { project: project(pid(1), { name: 'Shop', yardProjectId: 'p-one' }), chats: null, health: 'needs_you', why: 'x', build: { state: 'ready', fetchedAt: now, tone: 'bad', label: 'Failing', branch: 'main', runTitle: 'CI' } });
    const hub = hubWith({}, { 'task.add': { created: [{ id: 't-new' }], duplicates: [] } }, { overview: overview([broken]) });
    page();
    await userEvent.click(within(await rowOf('The checks fail')).getByRole('button', { name: 'Fix with an agent' }));
    expect(await screen.findByRole('button', { name: 'View progress' })).toBeTruthy();
    const [sent] = hub.sent('task.add') as [{ projectId: string; tasks: { title: string; prompt: string }[] }];
    expect([sent.projectId, sent.tasks[0]!.title]).toEqual(['p-one', 'Fix the failing checks of Shop']);
    expect(sent.tasks[0]!.prompt).toMatch(/The CI workflow fails on main\..*change nothing and say what the owner has to do/s);
  });
});

describe('finished work', () => {
  const done = { id: 't-1', projectId: 'p-one', title: 'Dark mode', summary: 'Settings has a switch.', finishedAt: now, landedAt: null };
  const waiting: FinishedWork = { projectId: 'p-one', name: 'Fixture', way: 'pull_request', branch: 'main', count: 1, tasks: [{ id: 't-1', title: 'Dark mode' }], sending: false, problem: null };

  test('is sent to its project from the page, and until then its row says it is not there yet', async () => {
    const hub = hubWith({ recentDone: [done] }, { 'work.finished': [waiting], 'work.deliver': { state: 'delivered', way: 'pull_request', count: 1, url: 'https://github.com/example/shop/pull/7' } });
    const { store } = page();
    const row = await rowOf('1 finished change can go to GitHub');
    expect(screen.getByText(/not in the project yet/)).toBeTruthy();
    await userEvent.click(within(row).getByRole('button', { name: 'Send to GitHub' }));
    expect(hub.sent('work.deliver')).toEqual([{ projectId: 'p-one' }]);
    hub.set({ recentDone: [{ ...done, landedAt: now, sentUrl: 'https://github.com/example/shop/pull/7' }] });
    await act(async () => { await store.refresh(); await settle(); });
    expect(screen.getByRole('link', { name: 'Open on GitHub: Dark mode' }).getAttribute('href')).toBe('https://github.com/example/shop/pull/7');
  });

  test('sending that takes long shows as work, and comes back with the reason when it fails', async () => {
    let list: unknown = [waiting];
    const hub = hubWith({ recentDone: [done] }, { 'work.deliver': { state: 'sending', way: null, count: 0, url: null } });
    const answer = hub.fetch.getMockImplementation()!;
    hub.fetch.mockImplementation(async (url: string, init?: object) => url.endsWith('work.finished') ? { status: 200, ok: true, json: async () => ({ ok: true, result: list }) } as never : answer(url, init));
    page();
    const row = await rowOf('1 finished change can go to GitHub');
    list = [{ ...waiting, sending: true }];
    await userEvent.click(within(row).getByRole('button', { name: 'Send to GitHub' }));
    expect(await screen.findByText('Sending 1 finished change to GitHub')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send to GitHub' })).toBeNull();
    list = [{ ...waiting, problem: 'GitHub refused the push.' }];
    expect(await screen.findByText('GitHub refused the push.', undefined, { timeout: 7000 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  }, 12_000);

  test('an older hub that cannot send it shows the page without it, and is asked once', async () => {
    const hub = hubWith({ recentDone: [done] }, { 'work.finished': { hubError: 'Unknown method work.finished' } });
    const { store } = page();
    expect(await screen.findByRole('heading', { level: 1, name: 'Nothing needs you' })).toBeTruthy();
    hub.set({ recentDone: [{ ...done, id: 't-2' }] });
    await act(async () => { await store.refresh(); await settle(); });
    expect(hub.sent('work.finished')).toHaveLength(1);
  });
});

test('with a task open, J goes to the next task and not to another kind of row', async () => {
  const waiting: FinishedWork = { projectId: 'p-one', name: 'Fixture', way: 'branch', branch: 'main', count: 1, tasks: [{ id: 't-1', title: 'Dark mode' }], sending: false, problem: null };
  hubWith({ attention: [approval, failure] }, { 'work.finished': [waiting], 'task.get': detail('t-ok'), 'task.logs': '', 'task.diff': null });
  location.hash = '#/overview/task/t-ok';
  page();
  await screen.findByRole('dialog');
  await waitFor(() => expect(document.querySelector('[data-item="deliver:p-one"]')).toBeTruthy());
  (document.activeElement as HTMLElement | null)?.blur();
  for (let i = 0; i < 4; i++) { fireEvent.keyDown(document.body, { key: 'j' }); expect(location.hash).toMatch(/^#\/overview\/task\/t-/); }
});

test('with nothing to do Home says so, and what is being worked on keeps counting', async () => {
  hubWith({ active: [{ id: 't-run', projectId: 'p-one', title: 'Add a map', status: 'running', phase: 'agent', startedAt: now - 14 * 60_000 }] }, {}, { chats: chatSection([chat('a', { title: 'Launch list' }), chat('b', { state: 'needs_you', title: 'Pick one' })]) });
  page();
  expect(await screen.findByRole('heading', { level: 1, name: '1 thing needs you' })).toBeTruthy();
  const working = within(await screen.findByRole('region', { name: /Being worked on/ }));
  expect(working.getByText('Add a map')).toBeTruthy();
  expect(working.getByRole('img', { name: 'Step 1 of 3: Writing' })).toBeTruthy();
  expect(working.getByText('Launch list')).toBeTruthy();
  expect(working.queryByText('Pick one')).toBeNull();
  expect(screen.getByText(/2 being worked on/)).toBeTruthy();
});

test('a project chosen in the list of all work does not hide the others on Home', async () => {
  localStorage.setItem('ym-project', 'p-one');
  const hub = hubWith({ attention: [approval] });
  page();
  await rowOf('Show the stock');
  expect(hub.calls.filter((c) => c.method === 'board.status').at(-1)!.params.projectId).toBeNull();
});

test('a request that names one project picks it', async () => {
  const hub = hubWith({ projects: [{ id: 'p-one', name: 'Harbor Homes' }, { id: 'p-two', name: 'Class Notes' }] }, { 'task.add': { created: [{ id: 't-n', title: 'x' }], duplicates: [] } });
  page();
  await userEvent.click((await screen.findAllByRole('button', { name: 'Ask an agent' }))[0]!);
  const dialog = await screen.findByRole('dialog', { name: 'Ask an agent' });
  const box = within(dialog).getByRole('textbox', { name: /What should be done/ });
  await userEvent.type(box, 'Add a print button');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
  expect(within(dialog).getByText('Choose the project for this task.')).toBeTruthy();
  await userEvent.type(box, ' to class notes');
  expect(within(dialog).getByRole('button', { name: 'Class Notes' }).getAttribute('aria-pressed')).toBe('true');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(hub.sent('task.add')).toMatchObject([{ projectId: 'p-two' }]));
});
