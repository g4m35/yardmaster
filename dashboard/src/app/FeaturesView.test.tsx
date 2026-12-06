import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { board, chat, chatSection, defaults, detail, digest, feature, featureAnswers, featureList, fakeHub, now, overview, overviewRow, pid, piece, portfolioAnswers, project, registry, scorecard, settle, type Respond } from '@/test/fixtures';
import { renderApp } from '@/test/render';
import type { FeatureList } from '../../../src/features-types';

let cleanupApp: (() => void) | null = null;
const page = () => { const r = renderApp(); cleanupApp = r.unmount; return r; };
beforeEach(() => { location.hash = ''; });
afterEach(() => { cleanupApp?.(); cleanupApp = null; vi.unstubAllGlobals(); });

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

  test('the first feature that needs you offers Review, the one primary action, which opens the waiting piece', async () => {
    fakeHub(featureAnswers({ list: all }, (m, p) => m === 'task.get' ? detail(p.id as string, { status: 'ready', attention: 'Waiting.' }, { label: 'Ready' }) : rest(m, p)));
    page();
    const review = await screen.findByRole('button', { name: 'Review' });
    expect(screen.getAllByRole('button', { name: 'Review' })).toHaveLength(1);
    expect(review.closest('li')!.querySelector('[data-feature]')!.getAttribute('data-feature')).toBe('dark');
    expect(primaries()).toEqual(['Review']);
    await userEvent.click(review);
    expect(location.hash).toBe('#/features/task/t-wait');
    expect(await screen.findByRole('dialog', { name: 'Exact t-wait' })).toBeTruthy();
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
    expect(within(tile('Waiting on you')).getByText('Oldest for 6 hours')).toBeTruthy();
    expect(within(tile('Worked first try')).getByText('3 of 5')).toBeTruthy();
    expect(tile('Worked first try').textContent).not.toMatch(/%/);
    const cost = within(tile('Cost per finished feature'));
    expect(cost.getByText('$1.25')).toBeTruthy();
    expect(cost.getByText(/estimated/)).toBeTruthy();
    expect(cost.getByText('$0.80 spent on work that was thrown away (16%)')).toBeTruthy();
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
    expect(within(tile('Waiting on you')).getByText('Nothing is waiting')).toBeTruthy();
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
    expect(await within(panel).findByText('Piece moved')).toBeTruthy();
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
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['1 project needs you. 2 features need you. 2 in progress. 1 planned. 1 finished recently']);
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
