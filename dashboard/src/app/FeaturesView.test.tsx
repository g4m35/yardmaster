import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { board, chat, chatSection, defaults, detail, digest, feature, featureAnswers, featureList, fakeHub, now, overview, overviewRow, pid, piece, portfolioAnswers, project, registry, renewal, scorecard, settle, type Respond } from '@/test/fixtures';
import { renderApp } from '@/test/render';
import { featuresOf } from '@/lib/features';
import { setMedia } from '@/test/setup';
import type { FeatureList, FeatureRow } from '../../../src/features-types';

let cleanupApp: (() => void) | null = null;
const page = () => { const r = renderApp(); cleanupApp = r.unmount; return r; };
beforeEach(() => { location.hash = ''; });
afterEach(() => { cleanupApp?.(); cleanupApp = null; vi.unstubAllGlobals(); vi.restoreAllMocks(); watching?.disconnect(); watching = null; });

/** A browser drops focus to the page body when the focused button turns disabled; jsdom does not, so these tests do. */
let watching: MutationObserver | null = null;
const dropFocusOnDisable = () => {
  watching = new MutationObserver(() => { const active = document.activeElement; if (active instanceof HTMLButtonElement && active.disabled) active.blur(); });
  watching.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['disabled'] });
};

const route = (hash: string) => act(() => { location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
const primaries = () => [...document.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.className.split(/\s+/).some((c) => /(^|_)primary(_|$)/.test(c))).map((b) => b.textContent);
const region = (name: string | RegExp) => screen.getByRole('region', { name });
const tile = (label: string) => screen.getByRole('heading', { level: 3, name: label }).closest('li')!;
const rest: Respond = (method, params) => method === 'task.control' || method === 'features.rename' || method === 'features.assign' || method === 'task.add' ? {} : defaults(method, params);
/** A hub whose feature list is answered by `list` each time it is read. */
const hubWith = (list: (params: Record<string, unknown>) => unknown, more: Respond = rest) =>
  fakeHub((m, p) => m === 'features.list' ? list(p) : featureAnswers({}, more)(m, p));

const waiting = piece('t-wait', { title: 'Approve the toggle', stage: 'ready', wait: 'approval', waitingSince: now - 6 * 3600_000 });
const needs = feature('dark', { name: 'Dark mode', stage: 'ready', flags: ['needs_you'], why: 'One piece is ready for your OK.', waitingSince: now - 6 * 3600_000,
  pieces: [piece('t-done-1', { stage: 'finished' }), piece('t-done-2', { stage: 'finished' }), waiting], cost: 2.5 });
const stuck = feature('login', { name: 'Sign in with email', flags: ['stuck'], why: 'The checks keep failing on the login form.', waitingSince: now - 2 * 3600_000,
  pieces: [piece('t-login', { wait: 'failure', waitingSince: now - 2 * 3600_000 })] });
const building = feature('search', { name: 'Search the catalog', outcome: 'You can find any product by typing its name.',
  pieces: Array.from({ length: 5 }, (_, i) => piece('t-s' + i, { stage: i < 3 ? 'finished' : 'building', step: i === 3 ? 'Running checks' : null })) });
const big = feature('export', { name: 'Export reports', stage: 'checking', pieces: Array.from({ length: 13 }, (_, i) => piece('t-x' + i, { stage: 'checking' })) });
const planned = feature('task:t-lone', { name: 'Fix the footer link', named: false, stage: 'planned', pieces: [piece('t-lone', { stage: 'planned' })] });
const finished = feature('receipts', { name: 'Email receipts', stage: 'finished', finishedAt: now - 2 * 3600_000, pieces: [piece('t-r', { stage: 'finished' })] });
const all = featureList([needs, stuck, building, big, planned, finished]);
const approvalNeed = { id: 't-wait', title: 'Approve the toggle', status: 'ready' as const, kind: 'approval' as const, why: 'Checks and review passed. Waiting for your approval to merge.' };
const failureNeed = { id: 't-login', title: 'Fix the login form', status: 'failed' as const, kind: 'failure' as const, why: 'Gave up after 3 attempts. The checks failed the same way twice.' };

describe('the features home', () => {
  test('an empty address opens Features first, and the one heading speaks in features', async () => {
    fakeHub(featureAnswers({ list: all }, rest));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: '2 features need you. 2 in progress. 1 planned. 1 finished recently' })).toBeTruthy();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Features', 'Projects', 'Work', 'Activity', 'Hub', 'T3 overview']);
    expect(screen.getByRole('tab', { name: 'Features', selected: true })).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  test('features sit under their headings in the hub\'s order, with flags beside the stage', async () => {
    fakeHub(featureAnswers({ list: all }, rest));
    page();
    const needsYou = await screen.findByRole('region', { name: /Needs you/ });
    expect(within(needsYou).getByRole('heading', { level: 2 }).textContent).toBe('Needs you 2');
    const rows = within(needsYou).getAllByRole('button', { name: /Dark mode|Sign in with email/ });
    expect(rows.map((r) => r.getAttribute('data-feature'))).toEqual(['dark', 'login']);
    const login = rows[1]!;
    expect(within(login).getByText('Being built')).toBeTruthy();
    expect(within(login).getByText('Stuck')).toBeTruthy();
    expect(within(login).getByText('The checks keep failing on the login form.')).toBeTruthy();
    expect(within(login).getByText('Stuck for 2 hours')).toBeTruthy();
    const dark = rows[0]!;
    expect(within(dark).getByText('Ready for your OK')).toBeTruthy();
    expect(within(dark).getByText('Needs you')).toBeTruthy();
    expect(within(dark).getByText('Waiting on you for 6 hours')).toBeTruthy();
    expect(within(dark).getByText('2 of 3 pieces done')).toBeTruthy();
    expect(within(dark).getByText('$2.50')).toBeTruthy();
    expect(within(region(/In progress/)).getAllByRole('button').map((b) => b.getAttribute('data-feature'))).toEqual(['search', 'export']);
    expect(within(region(/Planned/)).getByText('Fix the footer link')).toBeTruthy();
    expect(within(region(/Finished recently/)).getByText('Finished 2 hours ago')).toBeTruthy();
    // No progress bars or percent complete anywhere on the list.
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(document.querySelector('main')!.textContent).not.toMatch(/\d+%\s*(complete|done)/);
  });

  test('one dot per piece, filled when finished, and only words past twelve pieces', async () => {
    fakeHub(featureAnswers({ list: all }, rest));
    page();
    const search = await screen.findByRole('button', { name: /Search the catalog/ });
    expect(within(search).getByText('3 of 5 pieces done')).toBeTruthy();
    const pips = within(search).getByTestId('pips');
    expect(pips.children).toHaveLength(5);
    expect(pips.querySelectorAll('[data-done]')).toHaveLength(3);
    // With nothing flagged, the second line is the outcome.
    expect(within(search).getByText('You can find any product by typing its name.')).toBeTruthy();
    const exportRow = screen.getByRole('button', { name: /Export reports/ });
    expect(within(exportRow).getByText('0 of 13 pieces done')).toBeTruthy();
    expect(within(exportRow).queryByTestId('pips')).toBeNull();
  });

  test('a waiting piece\'s controls sit under its feature, in plain words, and the first one is the page\'s one primary action', async () => {
    const hub = fakeHub(featureAnswers({ list: all }, (m, p) => m === 'board.status' ? board({ attention: [approvalNeed, failureNeed] })
      : m === 'task.get' ? detail(p.id as string, { status: 'ready', summary: 'Added a dark mode switch to Settings.' }) : rest(m, p)));
    page();
    const dark = (await screen.findByRole('button', { name: /Dark mode/ })).closest('li')!;
    const approve = await within(dark).findByRole('button', { name: 'Approve' });
    expect(approve.getAttribute('data-approve')).toBe('t-wait');
    expect(within(dark).getByText('Approving adds this finished work to your project.')).toBeTruthy();
    expect(await within(dark).findByText('Added a dark mode switch to Settings.')).toBeTruthy();
    expect(within(dark).queryByText(/merge/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
    expect(primaries()).toEqual(['Approve']);
    // Stopped work offers what Work offers, in place.
    const login = screen.getByRole('button', { name: /Sign in with email/ }).closest('li')!;
    expect(within(login).getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(within(login).getByRole('button', { name: 'Add a note' })).toBeTruthy();
    expect(within(login).getByRole('button', { name: 'Cancel task' })).toBeTruthy();
    await userEvent.click(within(dark).getByRole('button', { name: 'See the code changes' }));
    expect(location.hash).toBe('#/features/task/t-wait');
    expect(hub.controls()).toEqual([]);
  });

  test('approving in place keeps the two-press keyboard rule, and a held key never approves', async () => {
    const hub = fakeHub(featureAnswers({ list: all }, (m, p) => m === 'board.status' ? board({ attention: [approvalNeed, failureNeed] }) : rest(m, p)));
    page();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    approve.focus();
    fireEvent.keyDown(approve, { key: 'a' });
    expect(await screen.findByText('Press A again, or Enter, to approve.')).toBeTruthy();
    fireEvent.keyDown(approve, { key: 'a', repeat: true });
    expect(hub.controls()).toEqual([]);
    fireEvent.keyDown(approve, { key: 'a' });
    await waitFor(() => expect(hub.controls()).toEqual([['t-wait', 'approve']]));
    expect(await screen.findByRole('button', { name: 'Approved' })).toBeTruthy();
  });

  test('a question is answered from its feature\'s row, and a retry note is the same draft in the feature\'s panel', async () => {
    const asking = feature('ask', { name: 'Pick a palette', flags: ['needs_you'], why: 'The agent working on "Palette" has a question for you.',
      pieces: [piece('t-ask', { wait: 'question', why: 'Which blue?', waitingSince: now - 600_000 })] });
    const hub = fakeHub(featureAnswers({ list: featureList([asking, stuck]) }, (m, p) => m === 'board.status'
      ? board({ attention: [{ id: 't-ask', title: 'Palette', status: 'needs_human', kind: 'question', question: 'Which blue?', why: '' }, failureNeed] }) : rest(m, p)));
    page();
    const row = (await screen.findByRole('button', { name: /Pick a palette/ })).closest('li')!;
    expect(within(row).getByText('Which blue?')).toBeTruthy();
    await userEvent.type(within(row).getByRole('textbox', { name: 'Your answer' }), 'The darker one');
    expect(primaries()).toEqual(['Answer and restart']);
    await userEvent.click(within(row).getByRole('button', { name: 'Answer and restart' }));
    await waitFor(() => expect(hub.controls()).toEqual([['t-ask', 'redirect', 'The darker one']]));
    const login = screen.getByRole('button', { name: /Sign in with email/ }).closest('li')!;
    await userEvent.click(within(login).getByRole('button', { name: 'Add a note' }));
    await userEvent.type(within(login).getByRole('textbox', { name: 'Retry note (optional)' }), 'Use the staging keys');
    await userEvent.click(within(login).getByRole('button', { name: /Sign in with email/ }));
    const panel = await screen.findByRole('dialog', { name: 'Sign in with email' });
    expect((within(panel).getByRole('textbox', { name: 'Retry note (optional)' }) as HTMLTextAreaElement).value).toBe('Use the staging keys');
    expect(within(panel).getByText('Stopped after a problem')).toBeTruthy();
  });

  test('with nothing waiting, Add work stays the primary action', async () => {
    fakeHub(featureAnswers({ list: featureList([building]) }, rest));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: '1 feature in progress. Nothing needs you' })).toBeTruthy();
    expect(primaries()).toEqual(['New AI task']);
  });

  test('a lone task offers to be named; the name and the sentence become a feature', async () => {
    let list = all;
    const named = feature('f-footer', { name: 'Footer links', outcome: 'Every footer link opens the right page.', stage: 'planned', pieces: [piece('t-lone', { stage: 'planned' })] });
    const hub = hubWith(() => list, (m, p) => {
      if (m === 'features.assign') { list = featureList([needs, named]); return {}; }
      return rest(m, p);
    });
    page();
    const row = (await screen.findByRole('button', { name: /Fix the footer link/ })).closest('li')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Name this feature' }));
    const panel = await screen.findByRole('dialog', { name: 'Fix the footer link' });
    const name = within(panel).getByRole('textbox', { name: 'Feature name' });
    expect(document.activeElement).toBe(name);
    await userEvent.type(name, 'Footer links');
    await userEvent.type(within(panel).getByRole('textbox', { name: 'What you will be able to do' }), 'Every footer link opens the right page.');
    await userEvent.click(within(panel).getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(location.hash).toBe('#/features/feature/f-footer'));
    expect(hub.calls.find((c) => c.method === 'features.assign')!.params).toEqual({ taskIds: ['t-lone'], feature: { name: 'Footer links', outcome: 'Every footer link opens the right page.' } });
    const renamed = await screen.findByRole('dialog', { name: 'Footer links' });
    expect(within(renamed).getByText('Feature named')).toBeTruthy();
  });
});

describe('states', () => {
  test('a skeleton while the first read is out, then the empty state', async () => {
    let answer!: (value: FeatureList) => void;
    hubWith(() => new Promise((resolve) => { answer = resolve; }));
    page();
    await waitFor(() => expect(screen.getByLabelText('Loading your features')).toBeTruthy());
    await act(async () => { answer(featureList([])); await settle(); });
    expect(await screen.findByText('Add work to see it here as a feature')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'No features yet' })).toBeTruthy();
  });

  test('a failed read keeps the last good list and offers Read again', async () => {
    let fail = false;
    const hub = hubWith(() => fail ? new Error('down') : featureList([building]));
    const { store } = page();
    expect(await screen.findByRole('button', { name: /Search the catalog/ })).toBeTruthy();
    fail = true;
    await act(async () => { await store.refresh(); });
    const alert = await screen.findByText('Your features could not be read');
    expect(alert).toBeTruthy();
    expect(screen.getByText(/Showing what was read last/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Search the catalog/ })).toBeTruthy();
    fail = false;
    const reads = hub.calls.filter((c) => c.method === 'features.list').length;
    const cards = hub.calls.filter((c) => c.method === 'features.scorecard').length;
    await userEvent.click(screen.getByRole('button', { name: 'Read again' }));
    await waitFor(() => expect(screen.queryByText('Your features could not be read')).toBeNull());
    expect(hub.calls.filter((c) => c.method === 'features.list').length).toBeGreaterThan(reads);
    expect(hub.calls.filter((c) => c.method === 'features.scorecard').length, 'Read again reads every number').toBeGreaterThan(cards);
  });

  test('a hub older than this page gets one calm note, and Work still works', async () => {
    fakeHub(featureAnswers({ list: { hubError: 'Unknown method features.list' }, scorecard: { hubError: 'Unknown method features.scorecard' } },
      (m, p) => m === 'board.status' ? board({ active: [{ id: 't-run', title: 'Running fixture', status: 'running', startedAt: now }] }) : rest(m, p)));
    page();
    expect(await screen.findByText('Update Yardmaster on the hub to see features')).toBeTruthy();
    // The heading falls back to tasks rather than waiting for features that will not come.
    expect(screen.getByRole('heading', { level: 1, name: /1 task working/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Open Work' }));
    expect(await screen.findByRole('button', { name: /Running fixture/ })).toBeTruthy();
  });

  test('steady board changes never starve the list, and the scorecard is read at most once a minute', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      let version = 0;
      // Each answer takes longer than the pause between board changes.
      const hub = hubWith(() => { const v = ++version; return new Promise((resolve) => { setTimeout(() => resolve(featureList([feature('f' + v, { name: 'Answer ' + v })])), 1000); }); });
      const { store } = page();
      await waitFor(() => expect(hub.calls.some((c) => c.method === 'features.list')).toBe(true));
      for (let i = 0; i < 12; i++) await act(async () => { await store.refresh(); await vi.advanceTimersByTimeAsync(300); });
      expect(screen.getByRole('button', { name: /Answer \d/ })).toBeTruthy();
      const reads = hub.calls.filter((c) => c.method === 'features.list').length;
      expect(reads).toBeLessThanOrEqual(5);
      expect(hub.calls.filter((c) => c.method === 'features.scorecard')).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); await store.refresh(); await vi.advanceTimersByTimeAsync(2000); });
      expect(hub.calls.filter((c) => c.method === 'features.scorecard')).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  test('reads follow the chosen project and drop answers for one the owner has left', async () => {
    let late!: (value: FeatureList) => void;
    const projects = [{ id: 'p-one', name: 'One' }, { id: 'p-two', name: 'Two' }];
    const hub = hubWith((p) => p.project === 'p-one' ? new Promise((resolve) => { late = resolve; }) : featureList([feature('two', { name: 'Only in two' })]),
      (m, p) => m === 'board.status' ? board({ projects }) : rest(m, p));
    localStorage.setItem('ym-project', 'p-one');
    const { store } = page();
    await waitFor(() => expect(hub.calls.some((c) => c.method === 'features.list' && c.params.project === 'p-one')).toBe(true));
    act(() => store.setProject('p-two'));
    expect(await screen.findByRole('button', { name: /Only in two/ })).toBeTruthy();
    await act(async () => { late(featureList([feature('one', { name: 'Only in one' })])); await settle(); });
    expect(screen.queryByRole('button', { name: /Only in one/ })).toBeNull();
    expect(hub.calls.filter((c) => c.method === 'features.scorecard').map((c) => c.params)).toContainEqual({ project: 'p-two' });
  });
});

describe('since you last looked', () => {
  test('a first visit says nothing and only records the time', async () => {
    const hub = fakeHub(featureAnswers({ list: all }, rest));
    page();
    await screen.findByRole('button', { name: /Dark mode/ });
    expect(hub.calls.some((c) => c.method === 'features.digest')).toBe(false);
    expect(screen.queryByRole('region', { name: 'Since you last looked' })).toBeNull();
    expect(Number(localStorage.getItem('ym-last-looked'))).toBeGreaterThan(0);
  });

  test('facts since the mark, in sentences, each linked to its feature; Mark as read starts again from now', async () => {
    const since = now - 3600_000;
    localStorage.setItem('ym-last-looked', String(since));
    const item = (featureId: string, name: string, why?: string) => ({ featureId, name, projectName: 'Fixture', at: now - 60_000, why });
    const hub = fakeHub(featureAnswers({ list: all, digest: digest({ since,
      finished: [item('receipts', 'Email receipts'), item('search', 'Search the catalog')],
      needsYou: [item('dark', 'Dark mode', 'One piece is ready for your OK.')],
      stuck: [item('login', 'Sign in with email')] }) }, rest));
    page();
    const band = await screen.findByRole('region', { name: 'Since you last looked' });
    expect(within(band).getByText(/: 2 features finished, 1 needs you, 1 got stuck\.$/)).toBeTruthy();
    const links = within(band).getAllByRole('link');
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['Dark mode', '#/features/feature/dark'], ['Sign in with email', '#/features/feature/login'],
      ['Email receipts', '#/features/feature/receipts'], ['Search the catalog', '#/features/feature/search']]);
    expect(within(band).getByText(/needs you: One piece is ready for your OK\./)).toBeTruthy();
    expect(hub.calls.find((c) => c.method === 'features.digest')!.params).toEqual({ since });
    await userEvent.click(within(band).getByRole('button', { name: 'Mark as read' }));
    expect(screen.queryByRole('region', { name: 'Since you last looked' })).toBeNull();
    expect(Number(localStorage.getItem('ym-last-looked'))).toBeGreaterThan(since);
  });

  test('a page hidden for over a minute moves the mark to when the owner left', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    localStorage.setItem('ym-last-looked', String(now - 3600_000));
    const hub = fakeHub(featureAnswers({ list: all }, rest));
    page();
    await screen.findByRole('button', { name: /Dark mode/ });
    const hidden = (value: boolean) => { Object.defineProperty(document, 'hidden', { configurable: true, value }); document.dispatchEvent(new Event('visibilitychange')); };
    act(() => hidden(true));
    const left = Number(localStorage.getItem('ym-left-at'));
    expect(left).toBeGreaterThan(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60_000); });
    act(() => hidden(false));
    await waitFor(() => expect(hub.calls.filter((c) => c.method === 'features.digest').at(-1)!.params.since).toBe(left));
    expect(Number(localStorage.getItem('ym-last-looked'))).toBe(left);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });
});

test('an unread digest keeps its mark through a long tab switch, until Mark as read', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  try {
    const since = now - 3600_000;
    localStorage.setItem('ym-last-looked', String(since));
    const item = { featureId: 'receipts', name: 'Email receipts', projectName: 'Fixture', at: now - 60_000 };
    const hub = fakeHub(featureAnswers({ list: all, digest: digest({ since, finished: [item] }) }, rest));
    page();
    await screen.findByRole('region', { name: 'Since you last looked' });
    const hidden = (value: boolean) => { Object.defineProperty(document, 'hidden', { configurable: true, value }); document.dispatchEvent(new Event('visibilitychange')); };
    act(() => hidden(true));
    expect(localStorage.getItem('ym-left-at'), 'a page closed now would not skip the unread digest').toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60_000); });
    const digests = hub.calls.filter((c) => c.method === 'features.digest').length;
    act(() => hidden(false));
    await waitFor(() => expect(hub.calls.filter((c) => c.method === 'features.digest').length).toBeGreaterThan(digests));
    expect(hub.calls.filter((c) => c.method === 'features.digest').at(-1)!.params.since).toBe(since);
    expect(Number(localStorage.getItem('ym-last-looked'))).toBe(since);
    const band = screen.getByRole('region', { name: 'Since you last looked' });
    await userEvent.click(within(band).getByRole('button', { name: 'Mark as read' }));
    expect(Number(localStorage.getItem('ym-last-looked'))).toBeGreaterThan(since);
  } finally {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    vi.useRealTimers();
  }
});

describe('the scorecard', () => {
  test('five tiles in plain words, and a count instead of a bare percent', async () => {
    fakeHub(featureAnswers({ list: all, scorecard: scorecard({ estimated: true }) }, rest));
    page();
    await screen.findByRole('region', { name: 'How work is going' });
    const finishedTile = within(tile('Finished in the last 7 days'));
    expect(finishedTile.getByText('4')).toBeTruthy();
    expect(finishedTile.getByText('2 the week before')).toBeTruthy();
    expect(finishedTile.getByRole('img').getAttribute('aria-label')).toBe('Finished each week, oldest first: 1, 3, 2, 4');
    expect(finishedTile.getByRole('img').children).toHaveLength(4);
    expect(within(tile('Typical time to finish')).getByText('2 days')).toBeTruthy();
    expect(within(tile('Typical time to finish')).getByText('Most take 5 hours to 4 days')).toBeTruthy();
    expect(within(tile('Features waiting on you')).getByText('Oldest for 6 hours')).toBeTruthy();
    expect(within(tile('Worked first try')).getByText('3 of 5')).toBeTruthy();
    expect(tile('Worked first try').textContent).not.toMatch(/%/);
    const cost = within(tile('Cost per finished feature'));
    expect(cost.getByText('$1.25')).toBeTruthy();
    expect(cost.getByText(/estimated/)).toBeTruthy();
    expect(cost.getByText('$0.80 spent on work that was thrown away (16%)')).toBeTruthy();
  });

  test('a scorecard read that failed is tried again with the next list read, not a minute later', async () => {
    let fail = true;
    const hub = fakeHub((m, p) => m === 'features.scorecard' ? (fail ? { hubError: 'The hub was busy.' } : scorecard()) : featureAnswers({ list: all }, rest)(m, p));
    const { store } = page();
    await waitFor(() => expect(featuresOf(store).getState().error).toBe('The hub was busy.'));
    const cards = () => hub.calls.filter((c) => c.method === 'features.scorecard').length;
    await act(async () => { await settle(); });
    const failedReads = cards();
    fail = false;
    await act(async () => { await featuresOf(store).read(); });
    expect(cards()).toBe(failedReads + 1);
    expect(await within(tile('Worked first try')).findByText('3 of 5')).toBeTruthy();
    // Once it answered, it waits its minute again.
    await act(async () => { await featuresOf(store).read(); });
    expect(cards()).toBe(failedReads + 1);
  });

  test('a tile without numbers yet says so calmly', async () => {
    fakeHub(featureAnswers({ list: all, scorecard: scorecard({
      weeks: [], startToFinish: { median: null, low: null, high: null, sample: 0 }, waitingOnYou: { count: 0, oldestSince: null },
      firstTry: { rate: null, sample: 0 }, costPerFinished: null, thrownAway: { usd: 0, share: null } }) }, rest));
    page();
    await screen.findByRole('region', { name: 'How work is going' });
    for (const label of ['Finished in the last 7 days', 'Typical time to finish', 'Worked first try', 'Cost per finished feature']) {
      expect(within(tile(label)).getByText('Not enough finished work yet'), label).toBeTruthy();
    }
    expect(within(tile('Features waiting on you')).getByText('Nothing is waiting')).toBeTruthy();
  });
});

describe('a feature in view', () => {
  test('reload keeps a feature open; its stages, pieces and screenshot show, and closing returns to its row', async () => {
    location.hash = '#/features/feature/search';
    const shot = { state: 'ready', dataUri: 'data:image/png;base64,AAAA', capturedAt: now, label: 'Search page' };
    const withShot = feature('search', { ...building, screenshotTaskId: 't-s0' });
    fakeHub(featureAnswers({ list: featureList([withShot]), screenshot: shot }, rest));
    page();
    const panel = await screen.findByRole('dialog', { name: 'Search the catalog' });
    expect(within(panel).getByText('You can find any product by typing its name.')).toBeTruthy();
    expect(within(panel).getByRole('group', { name: 'Stages' })).toBeTruthy();
    expect(within(panel).getByRole('group', { name: 'Stages' }).querySelector('[aria-current="step"]')!.textContent).toMatch(/Being built/);
    expect(within(panel).getAllByRole('button').filter((b) => b.hasAttribute('data-piece'))).toHaveLength(5);
    expect((await within(panel).findByRole('img', { name: 'Screenshot of Search the catalog' })).getAttribute('src')).toBe(shot.dataUri);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement?.getAttribute('data-feature')).toBe('search');
    expect(location.hash).toBe('#/features');
  });

  test('a long-lived feature says how many earlier finished pieces are not listed', async () => {
    location.hash = '#/features/feature/search';
    fakeHub(featureAnswers({ list: featureList([feature('search', { ...building, piecesDone: 33, piecesTotal: 35, piecesOmitted: 30 })]) }, rest));
    page();
    const panel = await screen.findByRole('dialog', { name: 'Search the catalog' });
    expect(within(panel).getByText('And 30 earlier finished pieces.')).toBeTruthy();
    expect(within(panel).getByRole('heading', { level: 3, name: 'Pieces 35' })).toBeTruthy();
    expect(within(panel).getAllByRole('button').filter((b) => b.hasAttribute('data-piece'))).toHaveLength(5);
  });

  test('rename saves the name and the sentence together and confirms in place; a refusal is said in place', async () => {
    let refuse = true;
    const hub = fakeHub(featureAnswers({ list: featureList([building]) }, (m, p) => m === 'features.rename' ? (refuse ? { hubError: 'Name already used' } : {}) : rest(m, p)));
    page();
    await userEvent.click(await screen.findByRole('button', { name: /Search the catalog/ }));
    const panel = await screen.findByRole('dialog', { name: 'Search the catalog' });
    await userEvent.click(within(panel).getByRole('button', { name: 'Rename' }));
    const name = within(panel).getByRole('textbox', { name: 'Feature name' });
    await userEvent.clear(name);
    await userEvent.type(name, '  Product   search ');
    await userEvent.click(within(panel).getByRole('button', { name: 'Save name' }));
    expect((await within(panel).findByRole('alert')).textContent).toBe('The name was not saved. Name already used');
    expect((within(panel).getByRole('textbox', { name: 'Feature name' }) as HTMLInputElement).value).toBe('  Product   search ');
    refuse = false;
    await userEvent.click(within(panel).getByRole('button', { name: 'Save name' }));
    expect(await within(panel).findByText('Name saved')).toBeTruthy();
    expect(hub.calls.filter((c) => c.method === 'features.rename').at(-1)!.params).toEqual({ id: 'search', name: 'Product search', outcome: 'You can find any product by typing its name.' });
  });

  test('a piece moves to a new feature through one call', async () => {
    const hub = fakeHub(featureAnswers({ list: featureList([building, needs]) }, rest));
    page();
    await userEvent.click(await screen.findByRole('button', { name: /Search the catalog/ }));
    const panel = await screen.findByRole('dialog', { name: 'Search the catalog' });
    const moveTo = within(panel).getByRole('combobox', { name: 'Move to' });
    moveTo.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(await screen.findByRole('option', { name: 'A new feature' }));
    await userEvent.type(await within(panel).findByRole('textbox', { name: 'New feature name' }), 'Search filters');
    await userEvent.click(within(panel).getByRole('button', { name: 'Move piece' }));
    expect(await within(panel).findByText('Piece moved to Search filters')).toBeTruthy();
    expect(hub.calls.find((c) => c.method === 'features.assign')!.params).toEqual({ taskIds: ['t-s0'], feature: { name: 'Search filters' } });
  });

  test('a piece opens the task drawer, whose details link back to its feature', async () => {
    fakeHub(featureAnswers({ list: featureList([building]) }, (m, p) => m === 'board.status'
      ? board({ active: [{ id: 't-s3', title: 'Piece t-s3', status: 'running', featureId: 'search' }] })
      : m === 'task.get' ? detail(p.id as string, { status: 'running' }) : rest(m, p)));
    page();
    await userEvent.click(await screen.findByRole('button', { name: /Search the catalog/ }));
    const panel = await screen.findByRole('dialog', { name: 'Search the catalog' });
    await userEvent.click(within(panel).getAllByRole('button').find((b) => b.getAttribute('data-piece') === 't-s3')!);
    expect(location.hash).toBe('#/features/task/t-s3');
    const task = await screen.findByRole('dialog', { name: 'Exact t-s3' });
    await userEvent.click(within(task).getByRole('tab', { name: 'Details' }));
    const link = within(task).getByRole('link', { name: 'Search the catalog' });
    expect(link.closest('div')!.textContent).toBe('Part ofSearch the catalog');
    expect(link.getAttribute('href')).toBe('#/features/feature/search');
  });

  test('with a piece open, J and K move to the next and previous piece of its feature', async () => {
    location.hash = '#/features/task/t-s3';
    fakeHub(featureAnswers({ list: featureList([building]) }, (m, p) => m === 'task.get' ? detail(p.id as string, { status: 'running' }) : rest(m, p)));
    page();
    await screen.findByRole('dialog', { name: 'Exact t-s3' });
    await screen.findByRole('button', { name: /Search the catalog/, hidden: true });
    fireEvent.keyDown(document.body, { key: 'j' });
    expect(location.hash).toBe('#/features/task/t-s4');
    fireEvent.keyDown(document.body, { key: 'j' });
    expect(location.hash, 'the last piece stays put').toBe('#/features/task/t-s4');
    fireEvent.keyDown(document.body, { key: 'k' });
    fireEvent.keyDown(document.body, { key: 'k' });
    expect(location.hash).toBe('#/features/task/t-s2');
    expect(await screen.findByRole('dialog', { name: 'Exact t-s2' })).toBeTruthy();
  });

  test('J and K move through feature rows and Enter opens one', async () => {
    fakeHub(featureAnswers({ list: all }, rest));
    page();
    await screen.findByRole('button', { name: /Dark mode/ });
    fireEvent.keyDown(document.body, { key: 'j' });
    expect(document.activeElement?.getAttribute('data-feature')).toBe('dark');
    fireEvent.keyDown(document.activeElement!, { key: 'j' });
    expect(document.activeElement?.getAttribute('data-feature')).toBe('login');
    fireEvent.keyDown(document.activeElement!, { key: 'k' });
    expect(document.activeElement?.getAttribute('data-feature')).toBe('dark');
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Dark mode' })).toBeTruthy();
  });
});

describe('plain words', () => {
  test('a technical word opens its meaning from the keyboard and closes on Escape', async () => {
    fakeHub(featureAnswers({ list: all }, rest));
    page();
    const word = (await within(await screen.findByRole('region', { name: 'How work is going' })).findByRole('button', { name: 'attempt' }));
    word.focus();
    await userEvent.keyboard('{Enter}');
    const meaning = await screen.findByRole('dialog', { name: 'What attempt means' });
    expect(meaning.textContent).toMatch(/one try by a coding agent/);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'What attempt means' })).toBeNull());
    expect(document.activeElement).toBe(word);
  });

  test('Work keeps its labels and wraps the technical ones', async () => {
    location.hash = '#/work';
    fakeHub(featureAnswers({}, (m, p) => m === 'board.status' ? board({
      active: [{ id: 'q1', title: 'First queued', status: 'queued' }, { id: 't-ready', title: 'Approval fixture', status: 'ready', needsApproval: true }],
      attention: [{ id: 't-ready', title: 'Approval fixture', status: 'ready', kind: 'approval', why: 'Waiting for your approval.' }],
    }) : m === 'registry.list' ? registry([]) : rest(m, p)));
    page();
    const queued = await screen.findByRole('region', { name: /Queued/ });
    expect(within(queued).getByRole('heading', { level: 2 }).textContent).toBe('Queued 1');
    expect(within(queued).getByRole('button', { name: 'Queued' })).toBeTruthy();
    const row = screen.getByRole('button', { name: 'Approval fixture' }).closest('li')!;
    expect(within(row).getByText(/Ready to/).textContent).toBe('Ready to merge');
    expect(within(row).getByRole('button', { name: 'merge' })).toBeTruthy();
  });
});

describe('adding work to a feature', () => {
  test('Add work sends the chosen feature and the outcome sentence', async () => {
    const hub = fakeHub(featureAnswers({ list: all }, (m, p) => m === 'task.add' ? { created: [{ id: 't-new', title: 'Add a filter' }], duplicates: [] } : rest(m, p)));
    page();
    await screen.findByRole('button', { name: /Dark mode/ });
    await userEvent.click(screen.getByRole('button', { name: 'New AI task' }));
    const dialog = await screen.findByRole('dialog', { name: 'New AI task' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: /What should the coding agent do/ }), 'Add a filter for price');
    const choose = within(dialog).getByRole('combobox', { name: 'Feature' });
    choose.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['None yet', 'Dark mode', 'Sign in with email', 'Search the catalog', 'Export reports', 'Email receipts', 'A new feature']);
    await userEvent.click(screen.getByRole('option', { name: 'Dark mode' }));
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'What you will be able to do' }), 'You can narrow results by price.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Queue task' }));
    expect(await within(dialog).findByText('Task queued')).toBeTruthy();
    const sent = hub.calls.find((c) => c.method === 'task.add')!.params as { tasks: Record<string, unknown>[] };
    expect(sent.tasks[0]).toMatchObject({ prompt: 'Add a filter for price', feature: 'Dark mode', outcome: 'You can narrow results by price.' });
  });

  test('joining a feature that already has an outcome shows it instead of asking again', async () => {
    const hub = fakeHub(featureAnswers({ list: all }, (m, p) => m === 'task.add' ? { created: [{ id: 't-new', title: 'Add a filter' }], duplicates: [] } : rest(m, p)));
    page();
    await screen.findByRole('button', { name: /Dark mode/ });
    await userEvent.click(screen.getByRole('button', { name: 'New AI task' }));
    const dialog = await screen.findByRole('dialog', { name: 'New AI task' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: /What should the coding agent do/ }), 'Add a filter for price');
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'What you will be able to do' }), 'Typed before choosing.');
    const choose = within(dialog).getByRole('combobox', { name: 'Feature' });
    choose.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(screen.getByRole('option', { name: 'Search the catalog' }));
    const fixed = within(dialog).getByRole('textbox', { name: 'What you will be able to do' }) as HTMLInputElement;
    expect(fixed.value).toBe('You can find any product by typing its name.');
    expect(fixed.readOnly).toBe(true);
    expect(within(dialog).getByText('Set on this feature. You can change it from the feature.')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Queue task' }));
    await within(dialog).findByText('Task queued');
    const task = (hub.calls.find((c) => c.method === 'task.add')!.params as { tasks: Record<string, unknown>[] }).tasks[0]!;
    expect(task).toMatchObject({ feature: 'Search the catalog' });
    expect('outcome' in task).toBe(false);
  });

  test('with no features yet, the feature is typed in, and nothing is sent when left empty', async () => {
    const hub = fakeHub(featureAnswers({ list: featureList([]) }, (m, p) => m === 'task.add' ? { created: [{ id: 't-new', title: 'x' }], duplicates: [] } : rest(m, p)));
    page();
    await screen.findByText('Add work to see it here as a feature');
    await userEvent.click(screen.getByRole('button', { name: 'New AI task' }));
    const dialog = await screen.findByRole('dialog', { name: 'New AI task' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: /What should the coding agent do/ }), 'Fix the footer');
    expect(within(dialog).queryByRole('combobox', { name: 'Feature' })).toBeNull();
    expect(within(dialog).getByRole('textbox', { name: 'Feature' })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Queue task' }));
    await within(dialog).findByText('Task queued');
    const task = (hub.calls.find((c) => c.method === 'task.add')!.params as { tasks: Record<string, unknown>[] }).tasks[0]!;
    expect('feature' in task || 'outcome' in task).toBe(false);
  });
});

describe('projects and chats on the home screen', () => {
  const broken = overviewRow(pid(1), { project: project(pid(1), { name: 'Shop' }), health: 'needs_you', why: 'The latest build on the main branch failed.' });
  const soon = overviewRow(pid(2), { project: project(pid(2), { name: 'Docs' }), health: 'at_risk', why: '"Vercel Pro" renews tomorrow.' });
  const fine = overviewRow(pid(3), { project: project(pid(3), { name: 'Blog' }), health: 'on_track' });
  const chats = chatSection([
    chat('old', { title: 'Tidy the footer', updatedAt: now - 3 * 3600_000, projectId: pid(3) }),
    chat('idle', { title: 'Old idea', state: 'idle', projectId: pid(3) }),
    chat('ask', { title: 'Pick a font', state: 'needs_you', app: 't3', updatedAt: now - 2 * 86_400_000, projectId: pid(1), goal: 'Ship the new type scale' }),
    chat('new', { title: 'Fix the build', updatedAt: now - 5 * 60_000, projectId: pid(1), openUrl: 'codex://threads/new' }),
    ...Array.from({ length: 12 }, (_, i) => chat('more' + i, { title: 'More ' + i, updatedAt: now - (10 + i) * 3600_000 })),
  ]);
  const home = (answers: Parameters<typeof portfolioAnswers>[0], list = all) => fakeHub(portfolioAnswers(answers, featureAnswers({ list }, rest)));

  test('projects that need you sit under Needs you as plain lines, each linking to its project; at-risk ones are worth a look', async () => {
    home({ overview: overview([fine, soon, broken]) });
    page();
    const needsYou = await screen.findByRole('region', { name: /Needs you/ });
    const lines = await within(needsYou).findByRole('list', { name: 'Projects that need you' });
    expect([...lines.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Shop: The latest build on the main branch failed.']);
    expect(within(lines).getByRole('link', { name: 'Shop' }).getAttribute('href')).toBe(`#/projects/project/${pid(1)}`);
    expect(within(needsYou).getByRole('heading', { level: 2 }).textContent).toBe('Needs you 3');
    const worth = screen.getByRole('region', { name: /Worth a look/ });
    expect([...within(worth).getByRole('list', { name: 'Projects worth a look' }).querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Docs: "Vercel Pro" renews tomorrow.']);
    const headings = [...document.querySelectorAll('section h2')].map((h) => h.textContent?.replace(/\s*\d+$/, ''));
    expect(headings.indexOf('Worth a look')).toBeGreaterThan(headings.indexOf('In progress'));
    // One heading, counting the project with the features.
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['2 features need you. 1 project needs you. 2 features in progress. 1 planned. 1 finished recently']);
  });

  test('the heading never says nothing needs you while a project does', async () => {
    home({ overview: overview([fine, broken]) }, featureList([building, planned]));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: '1 project needs you. 1 feature in progress. 1 planned' })).toBeTruthy();
    await screen.findByRole('list', { name: 'Projects that need you' });
  });

  test('with nothing needing the owner the heading says so, and an at-risk project alone is only worth a look', async () => {
    home({ overview: overview([fine, soon]) }, featureList([building]));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: '1 feature in progress. Nothing needs you' })).toBeTruthy();
    expect(await screen.findByRole('list', { name: 'Projects worth a look' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: /Needs you/ })).toBeNull();
  });

  test('In agent chats follows In progress: waiting first, then newest, at most twelve', async () => {
    home({ overview: overview([fine, broken]), chats });
    page();
    const group = await screen.findByRole('region', { name: /In agent chats/ });
    const headings = [...document.querySelectorAll('section h2')].map((h) => h.textContent?.replace(/\s*\d+$/, ''));
    expect(headings.indexOf('In agent chats')).toBe(headings.indexOf('In progress') + 1);
    const rows = within(group).getAllByRole('listitem');
    expect(rows).toHaveLength(12);
    expect(rows.slice(0, 3).map((r) => r.querySelector('span')!.textContent)).toEqual(['Pick a fontNeeds you', 'Fix the buildWorking', 'Tidy the footerWorking']);
    expect(within(rows[0]!).getByText('Ship the new type scale')).toBeTruthy();
    expect(within(rows[0]!).getByText('T3 Code')).toBeTruthy();
    expect(within(rows[1]!).getByText('active 5 minutes ago')).toBeTruthy();
    expect(within(rows[1]!).getByRole('link', { name: 'Shop' }).getAttribute('href')).toBe(`#/projects/project/${pid(1)}`);
    expect(within(rows[1]!).getByRole('link', { name: 'Open' }).getAttribute('href')).toBe('codex://threads/new');
    expect(within(group).queryByText('Old idea')).toBeNull();
  });

  test('nothing from Projects when chat reading is off, the read failed, or the hub is old; features still show', async () => {
    home({ overview: { hubError: 'GitHub is slow today.' }, chats: { state: 'off', reason: 'Chat reading is off.' } });
    page();
    await screen.findByRole('button', { name: /Dark mode/ });
    await settle();
    expect(screen.queryByRole('list', { name: 'Projects that need you' })).toBeNull();
    expect(screen.queryByRole('region', { name: /In agent chats/ })).toBeNull();
    expect(screen.queryByText(/Chat reading is off/)).toBeNull();
    expect(screen.queryByText(/GitHub is slow today/)).toBeNull();
  });

  test('an old hub answers Projects with an unknown method and the home screen stays quiet', async () => {
    fakeHub((m, p) => m.startsWith('portfolio.') ? { hubError: `Unknown method ${m}` } : featureAnswers({ list: all }, rest)(m, p));
    page();
    await screen.findByRole('button', { name: /Dark mode/ });
    await settle();
    expect(screen.queryByRole('list', { name: 'Projects that need you' })).toBeNull();
    expect(screen.queryByRole('region', { name: /In agent chats/ })).toBeNull();
    expect(screen.queryByText(/Update Yardmaster on the hub to see projects/)).toBeNull();
  });

  test('a slow Projects read does not hold up the features', async () => {
    fakeHub(portfolioAnswers({ overview: new Promise(() => {}), chats: new Promise(() => {}) }, featureAnswers({ list: all }, rest)));
    page();
    expect(await screen.findByRole('button', { name: /Dark mode/ })).toBeTruthy();
  });
});

describe('what needs you comes first, counted once', () => {
  const broken = overviewRow(pid(1), { project: project(pid(1), { name: 'Shop' }), health: 'needs_you', why: 'The latest build on the main branch failed.' });
  const soon = overviewRow(pid(2), { project: project(pid(2), { name: 'Docs' }), health: 'at_risk', why: '"Vercel Pro" renews tomorrow.' });
  const shared = (id: string, name: string, dueInDays: number) => renewal(id, { name, dueInDays, projectId: null });

  test('the home reads in order: Needs you, Since you last looked, In progress, chats, Worth a look, Planned, Finished recently, then the numbers', async () => {
    localStorage.setItem('ym-last-looked', String(now - 3600_000));
    fakeHub(portfolioAnswers({ overview: overview([broken, soon]), chats: chatSection([chat('c1', { title: 'Fix the build' })]) },
      featureAnswers({ list: all, digest: digest({ finished: [{ featureId: 'receipts', name: 'Email receipts', projectName: 'Fixture', at: now }] }) }, rest)));
    page();
    await screen.findByRole('region', { name: /In agent chats/ });
    const order = [...document.querySelectorAll('main section')].map((s) => s.getAttribute('aria-label') ?? s.querySelector('h2')?.textContent?.replace(/\s*\d+$/, ''));
    expect(order).toEqual(['Needs you', 'Since you last looked', 'In progress', 'In agent chats', 'Worth a look', 'Planned', 'Finished recently', 'How work is going']);
  });

  test('one number: the heading, the Needs you count and the tab title agree, and at-risk projects are not in it', async () => {
    const tasks = Array.from({ length: 5 }, (_, i) => ({ id: 't-other' + i, title: 'Other ' + i, status: 'needs_human' as const, kind: 'failure' as const, why: 'Stopped.' }));
    fakeHub(portfolioAnswers({ overview: overview([broken, soon]) }, featureAnswers({ list: all }, (m, p) => m === 'board.status' ? board({ attention: tasks }) : rest(m, p))));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: '2 features need you. 1 project needs you. 2 features in progress. 1 planned. 1 finished recently' })).toBeTruthy();
    await waitFor(() => expect(within(region(/Needs you/)).getByRole('heading', { level: 2 }).textContent).toBe('Needs you 3'));
    expect(document.title).toBe('(3) Yardmaster');
    route('#/work');
    await waitFor(() => expect(document.title).toBe('(5) Yardmaster'));
  });

  test('with nothing needing the owner there is no empty Needs you group', async () => {
    fakeHub(portfolioAnswers({ overview: overview([soon]) }, featureAnswers({ list: featureList([building]) }, rest)));
    page();
    await screen.findByRole('region', { name: /Worth a look/ });
    expect(screen.queryByRole('region', { name: /Needs you/ })).toBeNull();
    expect(document.title).toBe('Yardmaster');
  });

  test('an overdue shared renewal needs the owner like a project\'s, and one due within 3 days is worth a look', async () => {
    // The hub decides which is which; the page does not read the due dates itself.
    fakeHub(portfolioAnswers({ overview: overview([], { overdue: [shared('r1', 'Domain', -4)], soon: [shared('r2', 'Fonts', 2)] }) },
      featureAnswers({ list: featureList([building]) }, rest)));
    page();
    const overdue = await screen.findByRole('list', { name: 'Shared renewals that are overdue' });
    expect([...overdue.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Domain: $20, overdue by 4 days. Shared by every project.']);
    expect(within(region(/Needs you/)).getByRole('heading', { level: 2 }).textContent).toBe('Needs you 1');
    const soonLines = screen.getByRole('list', { name: 'Shared renewals due soon' });
    expect([...soonLines.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Fonts: $20, due in 2 days. Shared by every project.']);
    expect(within(region(/Worth a look/)).getByRole('heading', { level: 2 }).textContent).toBe('Worth a look 1');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('1 renewal is overdue. 1 feature in progress');
    await waitFor(() => expect(document.title).toBe('(1) Yardmaster'));
  });

  test('a managed project whose own features wait is not repeated or counted twice; its other news still shows', async () => {
    const waitingOnly = overviewRow(pid(3), { project: project(pid(3), { name: 'Shop', yardProjectId: 'p-shop' }), health: 'needs_you', why: '1 feature is waiting for you.',
      withoutFeatures: { health: 'on_track', why: 'Nothing needs you right now.' } });
    const alsoRisky = overviewRow(pid(4), { project: project(pid(4), { name: 'Docs', yardProjectId: 'p-docs' }), health: 'needs_you', why: '1 feature is waiting for you.',
      withoutFeatures: { health: 'at_risk', why: '"Domain" renews tomorrow.' } });
    fakeHub(portfolioAnswers({ overview: overview([waitingOnly, alsoRisky]) }, featureAnswers({ list: featureList([needs, building]) }, rest)));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: '1 feature needs you. 1 in progress' })).toBeTruthy();
    expect(within(region(/Needs you/)).getByRole('heading', { level: 2 }).textContent).toBe('Needs you 1');
    expect(screen.queryByRole('list', { name: 'Projects that need you' })).toBeNull();
    const worth = await screen.findByRole('list', { name: 'Projects worth a look' });
    expect(worth.textContent).toBe('Docs: "Domain" renews tomorrow.');
    await waitFor(() => expect(document.title).toBe('(1) Yardmaster'));
  });

  test('a managed project counts in full while the features shown are another project\'s', async () => {
    localStorage.setItem('ym-project', 'p-two');
    const waitingOnly = overviewRow(pid(3), { project: project(pid(3), { name: 'Shop', yardProjectId: 'p-one' }), health: 'needs_you', why: '1 feature is waiting for you.',
      withoutFeatures: { health: 'on_track', why: 'Nothing needs you right now.' } });
    fakeHub(portfolioAnswers({ overview: overview([waitingOnly]) }, featureAnswers({ list: featureList([building]) }, (m, p) => m === 'board.status'
      ? board({ projects: [{ id: 'p-one', name: 'Shop' }, { id: 'p-two', name: 'Other' }] }) : rest(m, p))));
    page();
    const lines = await screen.findByRole('list', { name: 'Projects that need you' });
    expect(lines.textContent).toBe('Shop: 1 feature is waiting for you.');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/^1 project needs you\./);
    await waitFor(() => expect(document.title).toBe('(1) Yardmaster'));
  });

  test('when the first features read fails, the tab keeps the task count the heading shows', async () => {
    const tasks = Array.from({ length: 2 }, (_, i) => ({ id: 't-other' + i, title: 'Other ' + i, status: 'needs_human' as const, kind: 'failure' as const, why: 'Stopped.' }));
    fakeHub(portfolioAnswers({ overview: overview([]) }, featureAnswers({ list: { hubError: 'The features could not be read.' } },
      (m, p) => m === 'board.status' ? board({ attention: tasks }) : rest(m, p))));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: '2 tasks need you' })).toBeTruthy();
    await waitFor(() => expect(document.title).toBe('(2) Yardmaster'));
  });

  test('a stuck row with its control in place gives the stopped piece\'s reason once', async () => {
    const reason = failureNeed.why;
    const failing = feature('login', { name: 'Sign in with email', flags: ['stuck'], why: '"Fix the login form" stopped after a problem it could not fix.', waitingSince: now - 3600_000,
      pieces: [piece('t-login', { title: 'Fix the login form', wait: 'failure', why: reason, waitingSince: now - 3600_000 })] });
    fakeHub(featureAnswers({ list: featureList([failing]) }, (m, p) => m === 'board.status' ? board({ attention: [failureNeed] }) : rest(m, p)));
    page();
    const row = (await screen.findByRole('button', { name: /Sign in with email/ })).closest('li')!;
    await within(row).findByRole('button', { name: 'Try again' });
    expect(within(row).getAllByText(reason, { exact: false })).toHaveLength(1);
    expect(within(row).getByText('"Fix the login form" stopped after a problem it could not fix.')).toBeTruthy();
  });

  test('an answer box left empty leaves no filled button on the page; typing an answer makes it the one', async () => {
    const asking = feature('ask', { name: 'Pick a palette', flags: ['needs_you'], why: 'The agent working on "Palette" has a question for you.',
      pieces: [piece('t-ask', { wait: 'question', why: 'Which blue?', waitingSince: now - 600_000 })] });
    fakeHub(featureAnswers({ list: featureList([asking, building]) }, (m, p) => m === 'board.status'
      ? board({ attention: [{ id: 't-ask', title: 'Palette', status: 'needs_human', kind: 'question', question: 'Which blue?', why: '' }] }) : rest(m, p)));
    page();
    const send = await screen.findByRole('button', { name: 'Answer and restart' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(primaries()).toEqual([]);
    await userEvent.type(screen.getByRole('textbox', { name: 'Your answer' }), 'The darker one');
    expect(primaries()).toEqual(['Answer and restart']);
  });

  test('Projects titles the tab with the same one number, and no number shows until features and projects have answered', async () => {
    let answerOverview = () => {};
    const overviewAnswered = new Promise<void>((resolve) => { answerOverview = resolve; });
    const tasks = Array.from({ length: 5 }, (_, i) => ({ id: 't-other' + i, title: 'Other ' + i, status: 'needs_human' as const, kind: 'failure' as const, why: 'Stopped.' }));
    fakeHub(async (m, p) => {
      if (m === 'portfolio.overview') { await overviewAnswered; return overview([broken, soon]); }
      return portfolioAnswers({}, featureAnswers({ list: all }, (mm, pp) => mm === 'board.status' ? board({ attention: tasks }) : rest(mm, pp)))(m, p);
    });
    location.hash = '#/projects';
    page();
    await screen.findByRole('tab', { name: 'Projects', selected: true });
    await waitFor(() => expect(screen.getAllByRole('tab').length).toBe(6));
    await settle();
    // The board's five tasks are known, but the one number waits for the projects: never a task count first.
    expect(document.title).toBe('Yardmaster');
    answerOverview();
    await waitFor(() => expect(document.title).toBe('(3) Yardmaster'));
    route('#/features');
    await screen.findByRole('heading', { level: 1, name: /^2 features need you\. 1 project needs you/ });
    expect(document.title).toBe('(3) Yardmaster');
  });

  test('a stuck feature\'s row gives the stopped piece\'s own reason, clipped, and its panel gives it in full', async () => {
    const reason = 'The checks failed the same way twice: the login form test cannot find the submit button.';
    const failing = feature('fail', { name: 'Password reset', flags: ['stuck'], why: '"Reset form" stopped after a problem it could not fix.', waitingSince: now - 3600_000,
      pieces: [piece('t-reset', { title: 'Reset form', wait: 'failure', why: reason, waitingSince: now - 3600_000 })] });
    fakeHub(featureAnswers({ list: featureList([failing]) }, rest));
    page();
    const row = await screen.findByRole('button', { name: /Password reset/ });
    const line = within(row).getByText(`"Reset form" stopped after a problem it could not fix. ${reason}`);
    expect(line.className).toMatch(/lineClamped/);
    await userEvent.click(row);
    const panel = await screen.findByRole('dialog', { name: 'Password reset' });
    const pieceRow = within(panel).getAllByRole('button').find((b) => b.getAttribute('data-piece') === 't-reset')!;
    expect(within(pieceRow).getByText(reason)).toBeTruthy();
    expect(within(pieceRow).getByText('Stopped after a problem')).toBeTruthy();
    expect(within(pieceRow).queryByText('Stopped')).toBeNull();
  });
});

describe('offline on the home', () => {
  test('every action that changes work is off, and one plain band says why with the detail folded away', async () => {
    const hub = fakeHub(featureAnswers({ list: all }, (m, p) => m === 'board.status' ? board({ attention: [approvalNeed, failureNeed] }) : rest(m, p)));
    page();
    await screen.findByRole('button', { name: 'Approve' });
    await act(async () => { hub.streams[0]!.push(': keepalive\n\n'); await settle(); });
    hub.respond(() => new Error('down'));
    hub.setStream(503);
    await act(async () => { hub.streams[0]!.fail(); await settle(); });
    expect(await screen.findByText('Yardmaster on this computer is not answering')).toBeTruthy();
    expect(screen.getByText(/Showing what was last read/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Details' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Your features could not be read')).toBeNull();
    // The hub's own words stay folded inside Details until asked for.
    const technical = screen.getByText(/ym doctor/);
    expect(technical.closest('[data-state="closed"]')).not.toBeNull();
    for (const name of ['New AI task', 'Approve', 'Try again']) expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled, name).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Details' }));
    await waitFor(() => expect(screen.getByText(/ym doctor/).closest('[data-state="closed"]')).toBeNull());
  });
});

describe('moving a piece', () => {
  const pieces = (ids: string[]) => ids.map((id) => piece(id, { title: 'Piece ' + id }));
  const alpha = (ids: string[]) => feature('alpha', { name: 'Alpha', pieces: pieces(ids) });
  const beta = (ids: string[]) => feature('beta', { name: 'Beta', pieces: pieces(ids) });
  const gamma = (ids: string[]) => feature('gamma', { name: 'Gamma', pieces: pieces(ids) });
  /** A hub that answers the list as it stands after each move, and remembers what React reported as an error. */
  function moving(before: FeatureRow[], after: FeatureRow[]) {
    let list = featureList(before);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
    const hub = hubWith(() => list, (m, p) => { if (m === 'features.assign') { list = featureList(after); return {}; } return rest(m, p); });
    return { hub, errors };
  }
  const choose = async (panel: HTMLElement, label: string, option: string) => {
    await userEvent.click(within(panel).getByRole('combobox', { name: label }));
    await userEvent.click(await screen.findByRole('option', { name: option }));
  };
  const pieceIds = (panel: HTMLElement) => within(panel).getAllByRole('button').flatMap((b) => b.getAttribute('data-piece') ?? []);

  test('to an existing feature and back: the panel shows the new pieces, the form starts fresh, and nothing throws', async () => {
    const { hub, errors } = moving([alpha(['t1', 't2']), beta(['t3'])], [alpha(['t2']), beta(['t3', 't1'])]);
    location.hash = '#/features/feature/alpha';
    page();
    let panel = await screen.findByRole('dialog', { name: 'Alpha' });
    await choose(panel, 'Piece', 'Piece t1');
    await choose(panel, 'Move to', 'Beta');
    await userEvent.click(within(panel).getByRole('button', { name: 'Move piece' }));
    expect(await within(panel).findByText('Piece moved to Beta')).toBeTruthy();
    await waitFor(() => expect(pieceIds(panel)).toEqual(['t2']));
    expect(hub.calls.find((c) => c.method === 'features.assign')!.params).toEqual({ taskIds: ['t1'], feature: { id: 'beta' } });
    // One piece left: no piece to choose, and the destination is a feature that exists.
    expect(within(panel).queryByRole('combobox', { name: 'Piece' })).toBeNull();
    expect(within(panel).getByRole('combobox', { name: 'Move to' }).textContent).toMatch(/Beta/);
    // Back the other way, from Beta's panel, its last-but-one piece.
    route('#/features/feature/beta');
    panel = await screen.findByRole('dialog', { name: 'Beta' });
    await choose(panel, 'Piece', 'Piece t1');
    // Only now does the hub answer with the result of the move back: answering sooner lets a refresh on the way to
    // Beta's panel take t1 out of the list before it can be chosen.
    hub.respond((m, p) => m === 'features.list' ? featureList([alpha(['t2', 't1']), beta(['t3'])]) : m === 'features.assign' ? {} : featureAnswers({}, rest)(m, p));
    await userEvent.click(within(panel).getByRole('button', { name: 'Move piece' }));
    await waitFor(() => expect(pieceIds(panel)).toEqual(['t3']));
    expect(errors.filter((e) => /error|Error/.test(e))).toEqual([]);
    expect(screen.queryByText('This page hit a problem')).toBeNull();
  });

  test('the last piece to an existing feature: the panel follows it there and says so', async () => {
    const { errors } = moving([alpha(['t1']), beta(['t3'])], [beta(['t3', 't1'])]);
    location.hash = '#/features/feature/alpha';
    page();
    const panel = await screen.findByRole('dialog', { name: 'Alpha' });
    await choose(panel, 'Move to', 'Beta');
    await userEvent.click(within(panel).getByRole('button', { name: 'Move piece' }));
    await waitFor(() => expect(location.hash).toBe('#/features/feature/beta'));
    const beta2 = await screen.findByRole('dialog', { name: 'Beta' });
    expect(await within(beta2).findByText('Piece moved here')).toBeTruthy();
    expect(pieceIds(beta2)).toEqual(['t3', 't1']);
    expect(errors).toEqual([]);
  });

  test('after following a piece, a later move replaces "Piece moved here", so only the latest confirmation shows', async () => {
    const steps = [[alpha(['t1']), beta(['t3'])], [beta(['t3', 't1'])], [beta(['t3']), gamma(['t1'])]];
    let at = 0;
    hubWith(() => featureList(steps[at]!), (m, p) => { if (m === 'features.assign') { at++; return {}; } return rest(m, p); });
    location.hash = '#/features/feature/alpha';
    page();
    const panel = await screen.findByRole('dialog', { name: 'Alpha' });
    await choose(panel, 'Move to', 'Beta');
    await userEvent.click(within(panel).getByRole('button', { name: 'Move piece' }));
    const beta2 = await screen.findByRole('dialog', { name: 'Beta' });
    expect(await within(beta2).findByText('Piece moved here')).toBeTruthy();
    await choose(beta2, 'Piece', 'Piece t1');
    await choose(beta2, 'Move to', 'A new feature');
    await userEvent.type(await within(beta2).findByRole('textbox', { name: 'New feature name' }), 'Gamma');
    await userEvent.click(within(beta2).getByRole('button', { name: 'Move piece' }));
    await waitFor(() => expect(pieceIds(beta2)).toEqual(['t3']));
    expect(within(beta2).getByText('Piece moved to Gamma')).toBeTruthy();
    expect(within(beta2).queryByText('Piece moved here')).toBeNull();
  });

  test('to a new feature, and the last piece to a new feature', async () => {
    const first = moving([alpha(['t1', 't2']), beta(['t3'])], [alpha(['t2']), beta(['t3']), gamma(['t1'])]);
    location.hash = '#/features/feature/alpha';
    const view = page();
    let panel = await screen.findByRole('dialog', { name: 'Alpha' });
    await choose(panel, 'Move to', 'A new feature');
    await userEvent.type(await within(panel).findByRole('textbox', { name: 'New feature name' }), 'Gamma');
    await userEvent.click(within(panel).getByRole('button', { name: 'Move piece' }));
    await waitFor(() => expect(pieceIds(panel)).toEqual(['t2']));
    expect(within(panel).getByText('Piece moved to Gamma')).toBeTruthy();
    // The form started again: the new name is gone and the new feature is one of the choices.
    expect(within(panel).queryByRole('textbox', { name: 'New feature name' })).toBeNull();
    await userEvent.click(within(panel).getByRole('combobox', { name: 'Move to' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Beta', 'Gamma', 'A new feature']);
    await userEvent.keyboard('{Escape}');
    expect(first.errors).toEqual([]);
    view.unmount(); cleanupApp = null;
    vi.restoreAllMocks();

    const last = moving([alpha(['t1']), beta(['t3'])], [beta(['t3']), gamma(['t1'])]);
    location.hash = '#/features/feature/alpha';
    page();
    panel = await screen.findByRole('dialog', { name: 'Alpha' });
    await choose(panel, 'Move to', 'A new feature');
    await userEvent.type(await within(panel).findByRole('textbox', { name: 'New feature name' }), 'Gamma');
    await userEvent.click(within(panel).getByRole('button', { name: 'Move piece' }));
    await waitFor(() => expect(location.hash).toBe('#/features/feature/gamma'));
    expect(pieceIds(await screen.findByRole('dialog', { name: 'Gamma' }))).toEqual(['t1']);
    expect(last.errors).toEqual([]);
  });
});

describe('a drawing error', () => {
  test('shows a calm message with Reload under the top bar instead of a blank page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { ...building, pieces: null } as unknown as FeatureRow;
    fakeHub(featureAnswers({ list: featureList([broken]) }, rest));
    page();
    expect(await screen.findByText('This page hit a problem')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(screen.getByText('Yardmaster')).toBeTruthy();
  });

  test('another address draws the page again, and Reload lands on plain Features rather than the address that failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { ...building, pieces: null } as unknown as FeatureRow;
    fakeHub(featureAnswers({ list: featureList([broken]) }, rest));
    location.hash = '#/features/feature/search';
    page();
    expect(await screen.findByText('This page hit a problem')).toBeTruthy();
    route('#/hub');
    await waitFor(() => expect(screen.queryByText('This page hit a problem')).toBeNull());
    expect(screen.getByRole('tab', { name: 'Hub', selected: true })).toBeTruthy();
    route('#/features/feature/search');
    await userEvent.click(await screen.findByRole('button', { name: 'Reload' }));
    expect(location.hash).toBe('#/features');
  });

  test('a dialog that fails to draw shows the same calm message, with the top bar still there', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeHub(portfolioAnswers({ overview: overview([]), discover: { folders: null, repos: { state: 'off', reason: 'GitHub is not connected.' } } }, featureAnswers({ list: all }, rest)));
    location.hash = '#/projects';
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Add project' }));
    expect(await screen.findByText('This page hit a problem')).toBeTruthy();
    expect(screen.getByText('Yardmaster')).toBeTruthy();
  });
});

describe('acting from Needs you', () => {
  test('after approving with the keyboard, focus moves to the next row instead of the top of the page', async () => {
    let approved = false;
    fakeHub(featureAnswers({ list: all }, (m, p) => {
      if (m === 'task.control') { approved = true; return {}; }
      return m === 'board.status' ? board({ attention: approved ? [failureNeed] : [approvalNeed, failureNeed] }) : rest(m, p);
    }));
    page();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    approve.focus();
    fireEvent.keyDown(approve, { key: 'a' });
    fireEvent.keyDown(approve, { key: 'a' });
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull());
    await waitFor(() => expect(document.activeElement?.getAttribute('data-feature')).toBe('login'));
  });

  test('when the last row leaves, focus goes to its group heading', async () => {
    let approved = false;
    fakeHub(featureAnswers({ list: featureList([needs]) }, (m, p) => {
      if (m === 'task.control') { approved = true; return {}; }
      return m === 'board.status' ? board({ attention: approved ? [] : [approvalNeed] }) : rest(m, p);
    }));
    page();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    approve.focus();
    fireEvent.keyDown(approve, { key: 'a' });
    fireEvent.keyDown(approve, { key: 'a' });
    await waitFor(() => expect(document.activeElement?.textContent).toMatch(/^Needs you/));
    expect(document.activeElement?.tagName).toBe('H2');
  });

  test('after a keyboard approval focus moves to the next row, even though the browser dropped it when the button turned off', async () => {
    let approved = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    fakeHub(featureAnswers({ list: all }, async (m, p) => {
      if (m === 'task.control') { approved = true; return {}; }
      if (m === 'board.status' && approved) { await held; return board({ attention: [failureNeed] }); }
      return m === 'board.status' ? board({ attention: [approvalNeed, failureNeed] }) : rest(m, p);
    }));
    dropFocusOnDisable();
    page();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    approve.focus();
    fireEvent.keyDown(approve, { key: 'a' });
    fireEvent.keyDown(approve, { key: 'a' });
    await screen.findByRole('button', { name: 'Approved' });
    await waitFor(() => expect(document.activeElement).toBe(document.body));
    await act(async () => { release(); await settle(); });
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull());
    await waitFor(() => expect(document.activeElement?.getAttribute('data-feature')).toBe('login'));
  });

  test('when Needs you empties and goes away, focus goes to the In progress heading', async () => {
    let approved = false;
    const moved = { ...needs, flags: [] };
    hubWith(() => featureList([approved ? moved : needs, building]), (m, p) => {
      if (m === 'task.control') { approved = true; return {}; }
      return m === 'board.status' ? board({ attention: approved ? [] : [approvalNeed] }) : rest(m, p);
    });
    dropFocusOnDisable();
    page();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    approve.focus();
    fireEvent.keyDown(approve, { key: 'a' });
    fireEvent.keyDown(approve, { key: 'a' });
    await waitFor(() => expect(screen.queryByRole('region', { name: /Needs you/ })).toBeNull(), { timeout: 3000 });
    await waitFor(() => expect(document.activeElement?.id).toBe('f-progress-h'));
  });

  test('after Try again by click the same holds: Needs you is gone, so focus goes to the In progress heading', async () => {
    fakeHub(featureAnswers({ list: featureList([stuck, building]) }, (m, p) => m === 'board.status' ? board({ attention: [failureNeed] }) : rest(m, p)));
    dropFocusOnDisable();
    page();
    const login = (await screen.findByRole('button', { name: /Sign in with email/ })).closest('li')!;
    await userEvent.click(within(login).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: /Needs you/ })).toBeNull());
    await waitFor(() => expect(document.activeElement?.id).toBe('f-progress-h'));
  });

  test('after Try again succeeds the feature leaves Needs you at once, before the list is read again', async () => {
    const hub = fakeHub(featureAnswers({ list: featureList([stuck, building]) }, (m, p) => m === 'board.status' ? board({ attention: [failureNeed] }) : rest(m, p)));
    page();
    const login = (await screen.findByRole('button', { name: /Sign in with email/ })).closest('li')!;
    const reads = () => hub.calls.filter((c) => c.method === 'features.list').length;
    const before = reads();
    await userEvent.click(within(login).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: /Needs you/ })).toBeNull());
    expect(reads()).toBe(before);
    const moved = within(region(/In progress/)).getByRole('button', { name: /Sign in with email/ });
    // Sent back is no longer stuck, before the next read of the list says so.
    expect(within(moved).queryByText('Stuck')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('2 features in progress. Nothing needs you');
  });

  test('what the agent did is read once per task, at most four at a time, and shared with the panel and later visits', async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `t-ok${i}`);
    const rows = ids.map((id, i) => feature('f' + i, { name: 'Feature ' + i, stage: 'ready', flags: ['needs_you'], why: 'Ready.', waitingSince: now - 1000 * (i + 1),
      pieces: [piece(id, { stage: 'ready', wait: 'approval', waitingSince: now - 1000 * (i + 1) })] }));
    const attention = ids.map((id) => ({ id, title: 'Piece ' + id, status: 'ready' as const, kind: 'approval' as const, why: 'Waiting for your approval to merge.', headSha: 'abc' }));
    let out = 0;
    let most = 0;
    const releases: (() => void)[] = [];
    const hub = fakeHub(featureAnswers({ list: featureList(rows) }, async (m, p) => {
      if (m === 'board.status') return board({ attention });
      if (m !== 'task.get') return rest(m, p);
      out++;
      most = Math.max(most, out);
      await new Promise<void>((resolve) => releases.push(resolve));
      out--;
      return detail(p.id as string, { status: 'ready', summary: 'Did ' + String(p.id) });
    }));
    page();
    await screen.findByRole('button', { name: /Feature 5/ });
    await waitFor(() => expect(releases.length).toBe(4));
    await settle();
    expect(most).toBe(4);
    while (releases.length) { await act(async () => { releases.shift()!(); await settle(); }); }
    await waitFor(() => expect(hub.calls.filter((c) => c.method === 'task.get').length).toBe(6));
    expect(await screen.findByText('Did t-ok5')).toBeTruthy();
    const gets = () => hub.calls.filter((c) => c.method === 'task.get').length;
    await userEvent.click(screen.getByRole('button', { name: /Feature 0/ }));
    const panel = await screen.findByRole('dialog', { name: 'Feature 0' });
    expect(await within(panel).findByText('Did t-ok0')).toBeTruthy();
    route('#/work');
    route('#/features');
    expect(await screen.findByText('Did t-ok3')).toBeTruthy();
    expect(gets()).toBe(6);
  });
});

describe('keyboard and small screens', () => {
  test('after J moves an open panel to another feature, Escape returns to that feature\'s row', async () => {
    fakeHub(featureAnswers({ list: all }, rest));
    page();
    await userEvent.click(await screen.findByRole('button', { name: /Dark mode/ }));
    await screen.findByRole('dialog', { name: 'Dark mode' });
    fireEvent.keyDown(document.body, { key: 'j' });
    await screen.findByRole('dialog', { name: 'Sign in with email' });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement?.getAttribute('data-feature')).toBe('login');
  });

  test('help lists Enter and Escape', async () => {
    fakeHub(featureAnswers({ list: all }, rest));
    page();
    await screen.findByRole('button', { name: /Dark mode/ });
    fireEvent.keyDown(document.body, { key: '?' });
    const help = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(within(help).getByText('Open the focused row')).toBeTruthy();
    expect(within(help).getByText('Close the open panel or dialog, back to its row')).toBeTruthy();
  });

  test('on a phone the small actions take the 40px size, and the CSS gives tabs, words and close buttons the same', async () => {
    setMedia('(max-width: 639px)', true);
    localStorage.setItem('ym-last-looked', String(now - 3600_000));
    fakeHub(featureAnswers({ list: all, digest: digest({ finished: [{ featureId: 'receipts', name: 'Email receipts', projectName: 'Fixture', at: now }] }) }, rest));
    page();
    const size = (b: HTMLElement) => b.className.split(/\s+/).find((c) => /(^|_)(sm|md)(_|$)/.test(c)) ?? '';
    expect(size(await screen.findByRole('button', { name: 'Mark as read' }))).toMatch(/md/);
    expect(size(screen.getByRole('button', { name: 'Pause' }))).toMatch(/md/);
    expect(size(screen.getByRole('button', { name: 'Name this feature' }))).toMatch(/md/);
    // Vitest stands in for CSS imports, so the style sheets are read as files to check the phone rules exist.
    const fs = await import(/* @vite-ignore */ 'node:fs' as string) as { readFileSync: (path: URL, encoding: 'utf8') => string };
    const css = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    expect(css('./App.module.css')).toMatch(/\.tabs \.sectionTab \{[^}]*min-height: var\(--control-height-md\)/);
    // A link that leads its own line makes that line a 40px row; a glossary word inside a sentence keeps its text size,
    // and one that is a whole label takes 40px. Nothing reaches over the line above or below with a negative margin.
    const features = css('./FeaturesView.module.css');
    expect(features).toMatch(/@media \(max-width: 639px\) \{\s*\.digestLines > li, \.projectLines > li \{ min-height: 40px; \}\s*\.link \{ display: inline-flex; align-items: center; min-height: 40px;/);
    expect(css('./Term.module.css')).toMatch(/@media \(max-width: 639px\) \{\s*\.standalone \{ display: inline-flex; align-items: center; min-width: 40px; min-height: 40px; \}/);
    for (const file of ['./FeaturesView.module.css', './Term.module.css']) expect(css(file)).not.toMatch(/margin-block: -|::(before|after)/);
    // Arc controls without a size option: close buttons, the code block's copy button, tab arrows, the sheet's handle,
    // the skip link, the confirm controls and the theme switch.
    const app = css('../styles/app.css');
    expect(app).toMatch(/\[role="dialog"\] button\[aria-label\^="Close"\] \{[^}]*min-height: var\(--control-height-md\)/);
    expect(app).toMatch(/section\[aria-label\$="source code"\] \{ --control-height-sm: var\(--control-height-md\); \}/);
    expect(app).toMatch(/button\[aria-label\^="Scroll tabs"\] \{ width: var\(--control-height-md\); \}/);
    // The sheet's title starts below the handle, so all of the handle's height stays tappable.
    expect(app).toMatch(/\[role="dialog"\] \[data-grabber\] \{ height: var\(--control-height-md\);[^}]*margin-bottom: 0; \}/);
    expect(app).toMatch(/\.skip \{[^}]*min-height: var\(--control-height-md\)/);
    for (const [file, cls] of [['./NeedRow.module.css', 'cancel'], ['./ProjectPanel.module.css', 'remove']] as const) {
      expect(css(file)).toMatch(new RegExp(`@media \\(max-width: 639px\\) \\{ \\.${cls} \\{ --control-height-sm: var\\(--control-height-md\\); \\} \\}`));
    }
    expect(css('./TopBar.module.css')).toMatch(/@media \(max-width: 639px\) \{\s*\.theme > button \{ width: var\(--control-height-md\);[^}]*height: var\(--control-height-md\)/);
    // Every one of these sits inside a phone-only rule, so wide screens keep their sizes.
    expect(app.split('@media (max-width: 639px) {')[0]).not.toMatch(/data-grabber|Scroll tabs|source code/);
  });

  test('In agent chats explains "agent" in place', async () => {
    fakeHub(portfolioAnswers({ overview: overview([]), chats: chatSection([chat('c1', { title: 'Fix the build' })]) }, featureAnswers({ list: all }, rest)));
    page();
    const group = await screen.findByRole('region', { name: /In agent chats/ });
    expect(within(group).getByRole('button', { name: 'agent' })).toBeTruthy();
  });
});
