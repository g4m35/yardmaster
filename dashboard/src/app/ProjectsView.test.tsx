import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  board, connections, defaults, deployment, fakeHub, feature, now, overview, overviewRow, pid, portfolioAnswers, project, projectDetail, renewal, settle, type Respond,
} from '@/test/fixtures';
import { renderApp } from '@/test/render';
import { featureGroups, featureSentence } from '@/lib/derive';
import { deploymentSentence, deploymentWords, dueWords, money, portfolioOf, projectSentence, refusal, safeLink, splitSetting } from '@/lib/portfolio';
import type { FeatureRow } from '../../../src/features-types';
import type { DeploymentData, PortfolioOverview } from '../../../src/portfolio-types';

let cleanupApp: (() => void) | null = null;
const page = () => { const r = renderApp(); cleanupApp = r.unmount; return r; };
beforeEach(() => { location.hash = '#/projects'; });
afterEach(() => { cleanupApp?.(); cleanupApp = null; vi.unstubAllGlobals(); });

const primaries = () => [...document.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.className.split(/\s+/).some((c) => /(^|_)primary(_|$)/.test(c))).map((b) => b.textContent);
const changes: Respond = (m, p) => m.startsWith('portfolio.') ? {} : defaults(m, p);
const rowOf = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) }).closest('li')!;

const site = overviewRow(pid(1), { project: project(pid(1), { name: 'Site', repo: 'fixture/site' }), health: 'on_track' });
const shop = overviewRow(pid(2), { project: project(pid(2), { name: 'Shop', repo: 'fixture/shop' }), health: 'needs_you', why: 'The latest build on the main branch failed.',
  build: { state: 'ready', fetchedAt: now, tone: 'bad', label: 'Build needs attention', branch: 'main' },
  deployment: { state: 'ready', fetchedAt: now, source: 'vercel', latestProduction: deployment({ state: 'failed', providerState: 'ERROR' }), latest: null } });
const blog = overviewRow(pid(3), { project: project(pid(3), { name: 'Blog' }), health: 'unknown', why: 'Nothing is connected for this project yet.',
  build: { state: 'off', reason: 'Link a GitHub repository to see this.' }, github: { state: 'off', reason: 'Link a GitHub repository to see this.' },
  deployment: { state: 'off', reason: 'Link a GitHub repository to see deployments.' }, chats: null });
const docs = overviewRow(pid(4), { project: project(pid(4), { name: 'Docs', repo: 'fixture/docs' }), health: 'at_risk', why: '"Vercel Pro" renews in 2 days.',
  github: { state: 'error', message: 'GitHub refused the token.' }, build: { state: 'error', message: 'GitHub refused the token.' },
  deployment: { state: 'error', message: 'Vercel did not answer.' }, chats: { working: 0, needsYou: 2 },
  nextRenewal: renewal('rn-000000000009', { name: 'Vercel Pro', nextDue: '2030-12-12', dueInDays: 2 }) });
const four = overview([site, shop, blog, docs]);

describe('the projects list', () => {
  test('Projects is the second tab; its one heading is a sentence in projects and Add project is the one primary action', async () => {
    fakeHub(portfolioAnswers({ overview: four }));
    page();
    expect(await screen.findByRole('heading', { level: 1, name: '1 project needs you. 1 at risk. 1 on track. 1 not connected' })).toBeTruthy();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Features', 'Projects', 'Work', 'Activity', 'Hub', 'T3 overview']);
    expect(screen.getByRole('tab', { name: 'Projects', selected: true })).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(primaries()).toEqual(['Add project']);
  });

  test('rows go needs you, at risk, on track, not connected, each with its health word and the hub\'s reason', async () => {
    fakeHub(portfolioAnswers({ overview: four }));
    page();
    await screen.findByRole('button', { name: /^Shop/ });
    const order = [...document.querySelectorAll('[data-project]')].map((n) => n.getAttribute('data-project'));
    expect(order).toEqual([pid(2), pid(4), pid(1), pid(3)]);
    expect(within(rowOf('Shop')).getByText('Needs you')).toBeTruthy();
    expect(within(rowOf('Shop')).getByText('The latest build on the main branch failed.')).toBeTruthy();
    expect(within(rowOf('Docs')).getByText('At risk')).toBeTruthy();
    expect(within(rowOf('Site')).getByText('On track')).toBeTruthy();
    expect(within(rowOf('Blog')).getByText('Not connected')).toBeTruthy();
    expect(within(rowOf('Blog')).getByText('Nothing is connected for this project yet.')).toBeTruthy();
  });

  test('each signal shows only when its section answered; a turned-off one shows nothing', async () => {
    fakeHub(portfolioAnswers({ overview: four }));
    page();
    await screen.findByRole('button', { name: /^Site/ });
    const signals = (name: string) => [...rowOf(name).querySelectorAll('[data-signal]')].map((n) => [n.getAttribute('data-signal'), n.textContent]);
    expect(signals('Site')).toEqual([
      ['build', 'Build passing'], ['issues', '3 open issues'], ['pulls', 'Pull requests: 4 open, 1 waiting for review'],
      ['deployment', 'Live 2 hours ago on Vercel (Production): Ship the pricing page'], ['chats', '2 chats working, 1 needs you'],
    ]);
    expect(signals('Shop').slice(0, 1)).toEqual([['build', 'Build failing']]);
    expect(signals('Shop').find(([k]) => k === 'deployment')).toEqual(['deployment', 'Failed 2 hours ago on Vercel (Production): Ship the pricing page']);
    // Nothing connected: no signals at all, not a row of "unknown".
    expect(signals('Blog')).toEqual([]);
    expect(rowOf('Blog').querySelector('[data-signal]')).toBeNull();
  });

  test('a failed section says so quietly, once, with the hub\'s words in a popover', async () => {
    fakeHub(portfolioAnswers({ overview: four }));
    page();
    await screen.findByRole('button', { name: /^Docs/ });
    const docsRow = rowOf('Docs');
    // GitHub and its build failed with the same message, so it is said once.
    expect(within(docsRow).getAllByRole('button', { name: /^Could not read/ }).map((b) => b.textContent)).toEqual(['Could not read GitHub', 'Could not read deployments']);
    expect(within(docsRow).getByText('2 chats need you')).toBeTruthy();
    expect(within(docsRow).getByText(/^Vercel Pro: \$20 due Dec 12/)).toBeTruthy();
    await userEvent.click(within(docsRow).getByRole('button', { name: 'Could not read GitHub' }));
    const why = await screen.findByRole('dialog', { name: 'Why GitHub could not be read' });
    expect(why.textContent).toBe('GitHub refused the token.');
    // The popover opened instead of the project.
    expect(location.hash).toBe('#/projects');
  });

  test('J and K move through rows and Enter opens one', async () => {
    fakeHub(portfolioAnswers({ overview: four }));
    page();
    await screen.findByRole('button', { name: /^Shop/ });
    fireEvent.keyDown(document.body, { key: 'j' });
    expect(document.activeElement?.getAttribute('data-project')).toBe(pid(2));
    fireEvent.keyDown(document.activeElement!, { key: 'j' });
    expect(document.activeElement?.getAttribute('data-project')).toBe(pid(4));
    fireEvent.keyDown(document.activeElement!, { key: 'k' });
    expect(document.activeElement?.getAttribute('data-project')).toBe(pid(2));
    await userEvent.keyboard('{Enter}');
    expect(location.hash).toBe(`#/projects/project/${pid(2)}`);
  });

  test('Read again asks the hub to fetch fresh answers', async () => {
    const hub = fakeHub(portfolioAnswers({ overview: four }));
    page();
    await screen.findByRole('button', { name: /^Shop/ });
    await userEvent.click(screen.getByRole('button', { name: 'Read again' }));
    await waitFor(() => expect(hub.calls.filter((c) => c.method === 'portfolio.overview').at(-1)!.params).toEqual({ refresh: true }));
  });

  test('a change the hub reports reads the list again', async () => {
    let rows = [site];
    const hub = fakeHub((m, p) => m === 'portfolio.overview' ? overview(rows) : portfolioAnswers({})(m, p));
    const { store } = page();
    await screen.findByRole('button', { name: /^Site/ });
    rows = [site, shop];
    act(() => store.pushEvents([{ id: 41, ts: now, level: 'info', kind: 'portfolio.changed', message: '"Shop" was added to Projects.', project_id: null }]));
    expect(await screen.findByRole('button', { name: /^Shop/ }, { timeout: 2000 })).toBeTruthy();
    // Other events leave it alone.
    const reads = hub.calls.filter((c) => c.method === 'portfolio.overview').length;
    act(() => store.pushEvents([{ id: 42, ts: now, level: 'info', kind: 'task.created', message: 'New task', project_id: null }]));
    await new Promise((r) => setTimeout(r, 600));
    expect(hub.calls.filter((c) => c.method === 'portfolio.overview').length).toBe(reads);
  });

  test('read every five minutes while the page is visible, never while it is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const hub = fakeHub(portfolioAnswers({ overview: four }));
    page();
    await screen.findByRole('button', { name: /^Shop/ });
    const reads = () => hub.calls.filter((c) => c.method === 'portfolio.overview').length;
    const first = reads();
    await act(async () => { await vi.advanceTimersByTimeAsync(299_000); });
    expect(reads()).toBe(first);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(reads()).toBe(first + 1);
    const hidden = (value: boolean) => { Object.defineProperty(document, 'hidden', { configurable: true, value }); document.dispatchEvent(new Event('visibilitychange')); };
    act(() => hidden(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    expect(reads()).toBe(first + 1);
    act(() => hidden(false));
    await waitFor(() => expect(reads()).toBe(first + 2));
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });
});

describe('states', () => {
  test('a skeleton while the first read is out, then the empty state', async () => {
    let answer!: (value: PortfolioOverview) => void;
    fakeHub(portfolioAnswers({ overview: new Promise((resolve) => { answer = resolve; }) }));
    page();
    await waitFor(() => expect(screen.getByLabelText('Loading your projects')).toBeTruthy());
    await act(async () => { answer(overview([])); await settle(); });
    expect(await screen.findByText('Add a project to watch its build, issues and deployments')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'No projects yet' })).toBeTruthy();
  });

  test('a failed read keeps the last good list and offers Read again', async () => {
    let fail = false;
    fakeHub((m, p) => m === 'portfolio.overview' ? (fail ? { hubError: 'GitHub is slow today.' } : four) : portfolioAnswers({})(m, p));
    page();
    await screen.findByRole('button', { name: /^Shop/ });
    fail = true;
    await userEvent.click(screen.getByRole('button', { name: 'Read again' }));
    expect(await screen.findByText('Your projects could not be read')).toBeTruthy();
    expect(screen.getByText(/GitHub is slow today\. Showing what was read last\./)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Shop/ })).toBeTruthy();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Read again' }));
    await waitFor(() => expect(screen.queryByText('Your projects could not be read')).toBeNull());
  });

  test('a hub older than this page gets one calm note and nothing else', async () => {
    fakeHub((m, p) => m.startsWith('portfolio.') ? { hubError: `Unknown method ${m}` } : defaults(m, p));
    page();
    expect(await screen.findByText('Update Yardmaster on the hub to see projects')).toBeTruthy();
    expect(screen.queryByRole('region', { name: /Renewals/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Connections' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add project' })).toBeNull();
    // The heading falls back to tasks rather than waiting for projects that will not come.
    expect(screen.getByRole('heading', { level: 1 }).textContent).not.toBe('');
  });

  test('offline, Add project is off', async () => {
    let down = false;
    fakeHub(portfolioAnswers({ overview: four }, (m, p) => m === 'board.status' && down ? new Error('down') : defaults(m, p)));
    const { store } = page();
    await screen.findByRole('button', { name: /^Shop/ });
    down = true;
    await act(async () => { await store.refresh(); });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Add project' }) as HTMLButtonElement).disabled).toBe(true));
  });
});

describe('a project in view', () => {
  test('reload keeps it open; each section shows what the hub read, and links only where the address is safe', async () => {
    location.hash = `#/projects/project/${pid(1)}`;
    fakeHub(portfolioAnswers({ overview: overview([site]) }));
    page();
    const panel = await screen.findByRole('dialog', { name: 'Site' });
    const p = within(panel);
    expect(await p.findByText('A pull request has waited 4 days for a review.')).toBeTruthy();
    expect(p.getByText('At risk')).toBeTruthy();
    // The folder from the home folder, never the absolute path with the owner's name in it.
    expect(p.getByText('Folder ~/dev/site')).toBeTruthy();
    expect(panel.textContent).not.toContain('/Users/');
    expect(p.getByRole('link', { name: 'fixture/site' }).getAttribute('href')).toBe('https://github.com/fixture/site');
    // Build: the hub's reason, and recent runs with results in words.
    expect(p.getByText('Build passing')).toBeTruthy();
    expect(p.getByText('Recent builds passed on the main branch.')).toBeTruthy();
    const runs = within(p.getByRole('list', { name: 'Recent runs' }));
    expect(runs.getByRole('link', { name: 'CI' }).getAttribute('href')).toBe('https://github.com/fixture/site/actions/runs/1');
    expect(runs.getByText('Failed')).toBeTruthy();
    // A run address that is not https is text, not a link.
    expect(runs.queryByRole('link', { name: 'Deploy preview' })).toBeNull();
    expect(runs.getByText('Deploy preview')).toBeTruthy();
    // Pull requests: draft, review and checks in plain words.
    const pricing = p.getByRole('link', { name: 'Add a pricing page' });
    expect(pricing.getAttribute('target')).toBe('_blank');
    expect(pricing.getAttribute('rel')).toBe('noreferrer noopener');
    const pricingItem = within(pricing.closest('li')!);
    expect(pricingItem.getByText('Waiting for review')).toBeTruthy();
    expect(pricingItem.getByText('Checks passing')).toBeTruthy();
    expect(pricingItem.getByText('Opened 4 days ago')).toBeTruthy();
    const pulls = within(p.getByRole('region', { name: /^Pull requests/ }));
    expect(pulls.queryByRole('link', { name: 'Try a new font' })).toBeNull();
    const draft = within(pulls.getByText('Try a new font').closest('li')!);
    expect(draft.getByText('Draft')).toBeTruthy();
    expect(draft.getByText('Checks failing')).toBeTruthy();
    // Issues with labels.
    expect(within(p.getByRole('link', { name: 'Footer link is broken' }).closest('li')!).getByText('bug')).toBeTruthy();
    // Deployments: the live one first, then recent ones, and where they were read.
    const deploys = within(p.getByRole('region', { name: /^Deployments/ }));
    expect(deploys.getAllByRole('link', { name: 'Ship the pricing page' })[0]!.getAttribute('href')).toBe('https://vercel.com/fixture/site/dpl_1');
    expect(deploys.getByRole('link', { name: 'Open the site' }).getAttribute('href')).toBe('https://site-fixture.vercel.app');
    expect(within(deploys.getByRole('list', { name: 'Recent deployments' })).getByText('Failed')).toBeTruthy();
    expect(deploys.getByText('From Vercel.')).toBeTruthy();
    // Chats: states, app, how each was matched, the caveat once, and Open only for a thread address.
    expect(p.getAllByText('Working means active recently.')).toHaveLength(1);
    const c1 = within(p.getByText('Chat c1').closest('li')!);
    expect(c1.getByText('Working')).toBeTruthy();
    expect(c1.getByText('Codex')).toBeTruthy();
    expect(c1.getByText('Matched by repository')).toBeTruthy();
    expect(c1.getByText('Goal: Ship pricing')).toBeTruthy();
    expect(c1.getByText('Next step: Wait for review')).toBeTruthy();
    expect(c1.getByRole('link', { name: 'Open' }).getAttribute('href')).toBe('codex://threads/c1');
    const c2 = within(p.getByText('Chat c2').closest('li')!);
    expect(c2.getByText('Needs you')).toBeTruthy();
    expect(c2.getByText('T3 Code')).toBeTruthy();
    expect(c2.getByText('Matched by folder')).toBeTruthy();
    expect(c2.queryByRole('link', { name: 'Open' })).toBeNull();
    // Stack as a list with the file that proved each service; renewals of this project.
    expect(within(p.getByText('Stripe').closest('li')!).getByText('Found in package.json')).toBeTruthy();
    expect(p.getByText('Vercel Pro')).toBeTruthy();
  });

  test('a section turned off says how to turn it on; a failed one gives the hub\'s reason', async () => {
    location.hash = `#/projects/project/${pid(1)}`;
    fakeHub(portfolioAnswers({ overview: overview([site]), project: projectDetail(pid(1), {
      github: { state: 'off', reason: 'Connect GitHub to see this.' },
      deployments: { state: 'error', message: 'Vercel did not answer in time.' },
      chats: { state: 'off', reason: 'Chat reading is off. Turn it on in the Yardmaster settings to see chat titles and activity. Setting name: portfolio.chats.enabled' },
    }) }));
    page();
    const panel = within(await screen.findByRole('dialog', { name: 'Site' }));
    const section = (name: string) => within(panel.getByRole('region', { name: new RegExp(`^${name}`) }));
    expect(await section('Build').findByText('Connect GitHub to see this.')).toBeTruthy();
    expect(section('Pull requests').getByText('Connect GitHub to see this.')).toBeTruthy();
    expect(section('Issues').getByText('Connect GitHub to see this.')).toBeTruthy();
    expect(section('Deployments').getByText('Could not read deployments. Vercel did not answer in time.')).toBeTruthy();
    // The plain sentence leads; the setting's name waits behind Details, as under Connections.
    expect(section('Chats').getByText('Chat reading is off. Turn it on in the Yardmaster settings to see chat titles and activity.')).toBeTruthy();
    const chats = panel.getByRole('region', { name: /^Chats/ });
    expect(within(chats).getByRole('button', { name: 'Details' }).getAttribute('aria-expanded')).toBe('false');
    expect(chats.textContent).toContain('portfolio.chats.enabled');
  });

  test('a row opens the panel, and closing it returns focus to the row', async () => {
    fakeHub(portfolioAnswers({ overview: four }));
    page();
    await userEvent.click(await screen.findByRole('button', { name: /^Site/ }));
    expect(location.hash).toBe(`#/projects/project/${pid(1)}`);
    await screen.findByRole('dialog', { name: 'Site' });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement?.getAttribute('data-project')).toBe(pid(1));
    expect(location.hash).toBe('#/projects');
  });

  test('rename, link Vercel and remove with a confirmation, each confirmed in place', async () => {
    location.hash = `#/projects/project/${pid(1)}`;
    const hub = fakeHub(portfolioAnswers({ overview: overview([site]),
      vercelProjects: { state: 'ready', fetchedAt: now, projects: [{ id: 'prj_site', name: 'site', teamId: null, repo: 'fixture/site' }, { id: 'prj_blog', name: 'blog', teamId: 'team_a', repo: null }] } },
    (m, p) => m === 'portfolio.updateProject' || m === 'portfolio.removeProject' ? { removed: true, hidden: false } : defaults(m, p)));
    page();
    const panel = within(await screen.findByRole('dialog', { name: 'Site' }));
    const name = await panel.findByRole('textbox', { name: 'Project name' });
    await userEvent.clear(name);
    await userEvent.type(name, 'Marketing site');
    await userEvent.click(panel.getByRole('button', { name: 'Save name' }));
    expect(await panel.findByText('Name saved')).toBeTruthy();
    expect(hub.calls.find((c) => c.method === 'portfolio.updateProject')!.params).toEqual({ id: pid(1), name: 'Marketing site' });

    const vercel = await panel.findByRole('combobox', { name: 'Vercel project' });
    vercel.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(await screen.findByRole('option', { name: 'blog' }));
    await userEvent.click(panel.getByRole('button', { name: 'Link Vercel project' }));
    expect(await panel.findByText('Vercel project linked')).toBeTruthy();
    expect(hub.calls.filter((c) => c.method === 'portfolio.updateProject').at(-1)!.params).toEqual({ id: pid(1), vercel: { projectId: 'prj_blog', teamId: 'team_a', name: 'blog' } });

    await userEvent.click(panel.getByRole('button', { name: 'Remove project' }));
    expect(await panel.findByRole('group', { name: 'Remove Site?' })).toBeTruthy();
    expect(hub.calls.some((c) => c.method === 'portfolio.removeProject')).toBe(false);
    await new Promise((r) => setTimeout(r, 320));
    await userEvent.click(panel.getByRole('button', { name: 'Remove' }));
    expect(await panel.findByText('Site was removed from Projects')).toBeTruthy();
    expect(hub.calls.find((c) => c.method === 'portfolio.removeProject')!.params).toEqual({ id: pid(1) });
  });

  test('a managed project is only hidden, and the panel says so', async () => {
    location.hash = `#/projects/project/${pid(1)}`;
    fakeHub(portfolioAnswers({ overview: overview([site]) }, (m, p) => m === 'portfolio.removeProject' ? { removed: true, hidden: true } : defaults(m, p)));
    page();
    const panel = within(await screen.findByRole('dialog', { name: 'Site' }));
    await userEvent.click(await panel.findByRole('button', { name: 'Remove project' }));
    await new Promise((r) => setTimeout(r, 320));
    await userEvent.click(panel.getByRole('button', { name: 'Remove' }));
    expect(await panel.findByText('Hidden. Add its folder again to bring it back. Its renewals stay with it.')).toBeTruthy();
    expect(panel.queryByText(/marked as shared/)).toBeNull();
  });

  test('chats the hub is still reading are asked for again a few seconds later', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    location.hash = `#/projects/project/${pid(1)}`;
    let loading = true;
    const hub = fakeHub((m, p) => m === 'portfolio.project' ? projectDetail(pid(1), loading ? { chats: { state: 'loading' } } : {}) : portfolioAnswers({ overview: overview([site]) })(m, p));
    page();
    const panel = within(await screen.findByRole('dialog', { name: 'Site' }));
    expect(await panel.findByLabelText('Reading chats')).toBeTruthy();
    const reads = () => hub.calls.filter((c) => c.method === 'portfolio.project').length;
    const first = reads();
    loading = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(reads()).toBe(first + 1);
    expect(await panel.findByText('Chat c1')).toBeTruthy();
  });

  test('a refused rename is said beside the field in the hub\'s words', async () => {
    location.hash = `#/projects/project/${pid(1)}`;
    fakeHub(portfolioAnswers({ overview: overview([site]) }, (m, p) => m === 'portfolio.updateProject'
      ? { hubError: 'Invalid input for portfolio.updateProject: ✖ Keep the name under 100 characters.\n  → at name' } : defaults(m, p)));
    page();
    const panel = within(await screen.findByRole('dialog', { name: 'Site' }));
    const name = await panel.findByRole('textbox', { name: 'Project name' });
    await userEvent.type(name, ' again');
    await userEvent.click(panel.getByRole('button', { name: 'Save name' }));
    expect(await panel.findByText('Keep the name under 100 characters.')).toBeTruthy();
  });
});

describe('adding a project', () => {
  test('by folder: a suggestion fills the path, and the hub\'s refusal stays in the dialog', async () => {
    let refuse = true;
    const hub = fakeHub(portfolioAnswers({ overview: overview([site]),
      discover: { folders: [{ path: '/Users/owner/dev/shop', label: '~/dev/shop', name: 'shop', modifiedAt: now }, { path: '/Users/owner/Desktop/notes', label: '~/Desktop/notes', name: 'notes', modifiedAt: now }],
        repos: { state: 'off', reason: 'GitHub is not connected. Run "gh auth login" in Terminal, then restart Yardmaster. Setting name: GH_TOKEN' } } },
    (m, p) => m === 'portfolio.addProject' ? (refuse ? { hubError: 'That folder is outside the places projects can be added from.' } : project(pid(9), { name: 'Shop', path: '/Users/owner/dev/shop' })) : defaults(m, p)));
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Add project' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add project' }));
    expect(dialog.getByRole('radio', { name: /A folder on this computer/ })).toBeTruthy();
    await userEvent.click(await dialog.findByRole('button', { name: /shop/ }));
    // Suggestions and the field show the folder from the home folder; the hub reads "~" as the home folder.
    expect((dialog.getByRole('textbox', { name: 'Folder path' }) as HTMLInputElement).value).toBe('~/dev/shop');
    expect(dialog.getByText('~/Desktop/notes')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Add project' }).textContent).not.toContain('/Users/');
    await userEvent.click(dialog.getByRole('button', { name: 'Add project' }));
    expect(await dialog.findByText('That folder is outside the places projects can be added from.')).toBeTruthy();
    refuse = false;
    await userEvent.click(dialog.getByRole('button', { name: 'Add project' }));
    expect(await dialog.findByText('Shop added')).toBeTruthy();
    expect(hub.calls.filter((c) => c.method === 'portfolio.addProject').map((c) => c.params)).toEqual([{ path: '~/dev/shop' }, { path: '~/dev/shop' }]);
    await userEvent.click(dialog.getByRole('button', { name: 'Open project' }));
    expect(location.hash).toBe(`#/projects/project/${pid(9)}`);
  });

  test('by repository: recent repositories when GitHub is connected, already listed ones left out', async () => {
    const hub = fakeHub(portfolioAnswers({ overview: overview([site]),
      discover: { folders: [], repos: { state: 'ready', fetchedAt: now, repos: [
        { repo: 'fixture/site', name: 'site', private: false, pushedAt: null }, { repo: 'fixture/api', name: 'api', private: true, pushedAt: null }] } } },
    (m, p) => m === 'portfolio.addProject' ? project(pid(8), { name: 'Api', repo: 'fixture/api' }) : defaults(m, p)));
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Add project' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add project' }));
    await userEvent.click(dialog.getByRole('radio', { name: /A GitHub repository/ }));
    expect(await dialog.findByRole('button', { name: /fixture\/api/ })).toBeTruthy();
    expect(dialog.queryByRole('button', { name: /fixture\/site/ })).toBeNull();
    await userEvent.type(dialog.getByRole('textbox', { name: 'GitHub repository' }), 'fixture/api');
    await userEvent.click(dialog.getByRole('button', { name: 'Add project' }));
    expect(await dialog.findByText('Api added')).toBeTruthy();
    expect(hub.calls.find((c) => c.method === 'portfolio.addProject')!.params).toEqual({ repo: 'fixture/api' });
  });
});

describe('renewals', () => {
  const renewals = {
    renewals: [
      renewal('rn-000000000002', { name: 'Domain', amount: 12.5, interval: 'yearly', nextDue: '2030-12-20', dueInDays: 11, projectId: pid(1) }),
      renewal('rn-000000000001', { name: 'Hosting', amount: 20, nextDue: '2030-12-12', dueInDays: 3 }),
      renewal('rn-000000000003', { name: 'Launch ad', amount: 99, interval: 'one-time', nextDue: '2030-12-07', dueInDays: -2 }),
    ],
    monthlyTotals: [{ currency: 'USD', perMonth: 21.0416666 }, { currency: 'EUR', perMonth: 9 }],
  };

  test('in due order with amount, due date in words, how often and project; totals per currency', async () => {
    fakeHub(portfolioAnswers({ overview: overview([site]), renewals }));
    page();
    const section = within(await screen.findByRole('region', { name: /Renewals/ }));
    const rows = await section.findAllByRole('button', { name: /^Change / });
    expect(rows.map((r) => r.getAttribute('aria-label'))).toEqual(['Change Launch ad', 'Change Hosting', 'Change Domain']);
    expect(within(rows[0]!).getByText(/overdue by 2 days$/)).toBeTruthy();
    expect(within(rows[0]!).getByText('One time')).toBeTruthy();
    expect(within(rows[1]!).getByText(/in 3 days$/)).toBeTruthy();
    expect(within(rows[1]!).getByText('Shared')).toBeTruthy();
    expect(within(rows[2]!).getByText('Site')).toBeTruthy();
    expect(within(rows[2]!).getByText('Yearly')).toBeTruthy();
    expect(section.getByText(`Each month: ${money(21.04, 'USD')} and ${money(9, 'EUR')}.`, { exact: false })).toBeTruthy();
  });

  test('empty, it says what to add', async () => {
    fakeHub(portfolioAnswers({ overview: overview([site]) }));
    page();
    expect(await screen.findByText('Add a subscription to see when it renews')).toBeTruthy();
  });

  test('add through a dialog; the hub\'s validation message shows beside its field, then it saves', async () => {
    let refuse = true;
    const hub = fakeHub(portfolioAnswers({ overview: overview([site]) }, (m, p) => m === 'portfolio.saveRenewal'
      ? (refuse ? { hubError: 'Invalid input for portfolio.saveRenewal: ✖ Enter a service name.\n  → at name' } : renewal('rn-000000000004', { name: 'Hosting', amount: 12 }))
      : defaults(m, p)));
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Add a renewal' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add a renewal' }));
    await userEvent.click(dialog.getByRole('button', { name: 'Save renewal' }));
    expect(await dialog.findByText('Choose the next due date.')).toBeTruthy();
    expect(hub.calls.some((c) => c.method === 'portfolio.saveRenewal')).toBe(false);
    await userEvent.click(dialog.getByRole('button', { name: /Next due date/ }));
    await userEvent.click(await dialog.findByRole('button', { name: /^Today/ }));
    await waitFor(() => expect(dialog.queryByText('Choose the next due date.')).toBeNull());
    await userEvent.type(dialog.getByRole('spinbutton', { name: /Amount/ }), '12');
    await userEvent.click(dialog.getByRole('button', { name: 'Save renewal' }));
    expect(await dialog.findByText('Enter a service name.')).toBeTruthy();
    refuse = false;
    await userEvent.type(dialog.getByRole('textbox', { name: 'Service name' }), 'Hosting');
    await userEvent.click(dialog.getByRole('button', { name: 'Save renewal' }));
    expect(await dialog.findByText('Hosting saved')).toBeTruthy();
    const sent = hub.calls.filter((c) => c.method === 'portfolio.saveRenewal').at(-1)!.params;
    expect(sent).toMatchObject({ name: 'Hosting', amount: 12, currency: 'USD', interval: 'monthly', projectId: null });
    expect(sent.nextDue).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('the renewal dialog', () => {
  const open = async (renewals: object = { renewals: [], monthlyTotals: [] }) => {
    const hub = fakeHub(portfolioAnswers({ overview: overview([site]), renewals }, (m, p) => m === 'portfolio.saveRenewal' ? renewal('rn-000000000005', { name: 'Domain' }) : defaults(m, p)));
    page();
    return hub;
  };
  const dialogShown = () => screen.queryByRole('dialog', { name: 'Add a renewal' });
  /** Radix marks a closing dialog at once, while its exit animation can keep it in the page a little longer. */
  const stillOpen = async () => {
    await new Promise((r) => setTimeout(r, 300));
    expect(dialogShown()?.getAttribute('data-state')).toBe('open');
  };

  test('Escape in the open calendar closes only the calendar; the next Escape closes the dialog', async () => {
    await open();
    await userEvent.click(await screen.findByRole('button', { name: 'Add a renewal' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add a renewal' }));
    await userEvent.type(dialog.getByRole('textbox', { name: 'Service name' }), 'Hosting');
    await userEvent.click(dialog.getByRole('button', { name: /Next due date/ }));
    expect(await screen.findByRole('dialog', { name: 'Next due date calendar' })).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Next due date calendar' })).toBeNull());
    await stillOpen();
    expect((dialog.getByRole('textbox', { name: 'Service name' }) as HTMLInputElement).value).toBe('Hosting');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(dialogShown()).toBeNull());
  });

  test('Escape in the open currency list closes only the list; the next Escape closes the dialog', async () => {
    await open();
    await userEvent.click(await screen.findByRole('button', { name: 'Add a renewal' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add a renewal' }));
    await userEvent.type(dialog.getByRole('textbox', { name: 'Service name' }), 'Hosting');
    await userEvent.click(dialog.getByRole('button', { name: /^Currency/ }));
    expect(await dialog.findByRole('listbox', { name: 'Currency' })).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(dialog.queryByRole('listbox', { name: 'Currency' })).toBeNull());
    await stillOpen();
    expect((dialog.getByRole('textbox', { name: 'Service name' }) as HTMLInputElement).value).toBe('Hosting');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(dialogShown()).toBeNull());
  });

  test('a renewal of a hidden project keeps that project through an edit', async () => {
    const hub = await open({ renewals: [renewal('rn-000000000005', { name: 'Domain', projectId: pid(7) })], monthlyTotals: [] });
    const row = await screen.findByRole('button', { name: 'Change Domain' });
    expect(within(row).getByText('A hidden project')).toBeTruthy();
    await userEvent.click(row);
    const dialog = within(await screen.findByRole('dialog', { name: 'Change Domain' }));
    expect(dialog.getByRole('combobox', { name: 'Project' }).textContent).toContain('A hidden project');
    await userEvent.click(dialog.getByRole('button', { name: 'Save changes' }));
    expect(await dialog.findByText('Domain saved')).toBeTruthy();
    expect(hub.calls.find((c) => c.method === 'portfolio.saveRenewal')!.params).toMatchObject({ id: 'rn-000000000005', projectId: pid(7) });
  });
});

describe('connections', () => {
  test('folded while something is connected', async () => {
    fakeHub(portfolioAnswers({ overview: overview([site]) }));
    page();
    const trigger = await screen.findByRole('button', { name: 'Connections' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  test('open by itself when nothing is connected, with the hub\'s how-to and what chat reading reads', async () => {
    fakeHub(portfolioAnswers({ overview: overview([blog]), connections: connections({
      github: { connected: false, detail: 'GitHub is not connected. Run "gh auth login" in Terminal (or set GH_TOKEN), then restart Yardmaster.' },
      vercel: { connected: false, detail: 'Adds build detail for projects hosted on Vercel. Deployments already come from GitHub.' },
      chats: { connected: false, detail: 'Chat reading is off. Set portfolio.chats.enabled to true in the Yardmaster config to see chat titles and activity.' },
    }) }));
    page();
    const trigger = await screen.findByRole('button', { name: 'Connections: nothing is connected yet' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const region = within(screen.getByRole('region', { name: 'Connections' }));
    expect(region.getByText(/gh auth login/)).toBeTruthy();
    expect(region.getByText(/see chat titles and activity/)).toBeTruthy();
    // A missing Vercel token is not a gap: deployments come from GitHub without it.
    expect(region.getAllByText('Not connected')).toHaveLength(1);
    expect(within(region.getByText('Vercel').closest('li')!).getByText('Optional')).toBeTruthy();
    expect(within(region.getByText('Vercel').closest('li')!).queryAllByText(/Optional/)).toHaveLength(1);
    expect(region.getByText('Off')).toBeTruthy();
  });
});

describe('deployments from any host', () => {
  const failedCloudflare = deployment({ id: 'gh-7', source: 'github', host: 'Cloudflare', environment: 'cloudflare-production', state: 'failed', providerState: 'FAILURE',
    title: 'Fix the header', createdAt: now - 3 * 3600_000, url: 'https://github.com/fixture/worker/actions/runs/7', siteUrl: null });
  const worker = overviewRow(pid(5), { project: project(pid(5), { name: 'Worker', repo: 'fixture/worker' }), health: 'needs_you',
    why: 'The latest deployment to cloudflare-production failed.',
    deployment: { state: 'ready', fetchedAt: now, source: 'github', latestProduction: failedCloudflare, latest: failedCloudflare } });
  const fromGitHub = (over: Partial<DeploymentData>): DeploymentData & { state: 'ready'; fetchedAt: number } => ({
    state: 'ready', fetchedAt: now, source: 'github', latestProduction: null, production: [], latest: null, deployments: [], productionEnvironments: [], note: null, ...over });
  const workerDetail = (deployments: ReturnType<typeof projectDetail>['deployments'], over: Parameters<typeof projectDetail>[1] = {}) => projectDetail(pid(5), {
    project: project(pid(5), { name: 'Worker', repo: 'fixture/worker' }), deployments, health: 'needs_you', why: 'The latest deployment to cloudflare-production failed.', ...over });
  /** The row behind an open panel: the panel hides the page from the accessibility tree, so it is found by its project id. */
  const rowBehind = async () => {
    await waitFor(() => expect(document.querySelector(`[data-project="${pid(5)}"]`)).not.toBeNull());
    return document.querySelector(`[data-project="${pid(5)}"]`)!.closest('li')!;
  };
  const panelSection = async () => {
    const panel = within(await screen.findByRole('dialog', { name: 'Worker' }));
    return within(await panel.findByRole('region', { name: /^Deployments/ }));
  };

  test('a failed Cloudflare deployment from GitHub\'s records shows in the row with its state, host, environment, title, time and link', async () => {
    fakeHub(portfolioAnswers({ overview: overview([site, worker]) }));
    page();
    await screen.findByRole('button', { name: /^Worker/ });
    const row = rowOf('Worker');
    expect(within(row).getByText('Needs you')).toBeTruthy();
    expect(within(row).getByText('The latest deployment to cloudflare-production failed.')).toBeTruthy();
    const signal = row.querySelector('[data-signal="deployment"]')!;
    expect(signal.textContent).toBe('Failed 3 hours ago on Cloudflare (cloudflare-production): Fix the header');
    expect(within(signal as HTMLElement).getByRole('link', { name: 'Fix the header' }).getAttribute('href')).toBe('https://github.com/fixture/worker/actions/runs/7');
  });

  test('the panel shows the same deployment and says it came from GitHub\'s records', async () => {
    location.hash = `#/projects/project/${pid(5)}`;
    const preview = deployment({ id: 'gh-8', source: 'github', host: null, environment: 'staging', production: false, state: 'replaced', providerState: 'INACTIVE',
      title: 'Try the new menu', branch: 'menu', url: null, siteUrl: null, createdAt: now - 26 * 3600_000 });
    fakeHub(portfolioAnswers({ overview: overview([worker]),
      project: workerDetail(fromGitHub({ latestProduction: failedCloudflare, production: [failedCloudflare], latest: failedCloudflare, deployments: [failedCloudflare, preview] })) }));
    page();
    const deploys = await panelSection();
    expect(deploys.getAllByText('Failed').length).toBeGreaterThan(0);
    expect(deploys.getAllByRole('link', { name: 'Fix the header' })[0]!.getAttribute('href')).toBe('https://github.com/fixture/worker/actions/runs/7');
    expect(deploys.getAllByText('Cloudflare (cloudflare-production)').length).toBeGreaterThan(0);
    expect(deploys.getAllByText('3 hours ago').length).toBeGreaterThan(0);
    expect(deploys.queryByRole('link', { name: 'Open the site' })).toBeNull();
    // An address the page does not expect is text, not a link; a state like INACTIVE is said in words.
    const recent = within(deploys.getByRole('list', { name: 'Recent deployments' }));
    expect(recent.queryByRole('link', { name: 'Try the new menu' })).toBeNull();
    expect(within(recent.getByText('Try the new menu').closest('li')!).getByText('Replaced by a newer one')).toBeTruthy();
    expect(deploys.getByText('From GitHub\'s deployment records.')).toBeTruthy();
  });

  test('with several production environments the deciding one shows once at the top, the others are listed, and history follows', async () => {
    location.hash = `#/projects/project/${pid(5)}`;
    const docsLive = deployment({ id: 'gh-9', source: 'github', host: null, environment: 'Production – docs', state: 'live', providerState: 'ACTIVE', title: 'Update the guide' });
    const apiLive = deployment({ id: 'gh-11', source: 'github', host: null, environment: 'Production – api', state: 'live', providerState: 'ACTIVE', title: 'Speed up search' });
    fakeHub(portfolioAnswers({ overview: overview([worker]), project: workerDetail(fromGitHub({ latestProduction: failedCloudflare,
      production: [failedCloudflare, docsLive, apiLive], latest: docsLive, deployments: [docsLive, failedCloudflare, apiLive] })) }));
    page();
    const deploys = await panelSection();
    const list = within(deploys.getByRole('list', { name: 'Other production environments' }));
    expect(list.getAllByRole('listitem').map((li) => li.querySelector('a')?.textContent)).toEqual(['Update the guide', 'Speed up search']);
    expect(list.getByText('Production – docs')).toBeTruthy();
    // The status at the top and the history: twice, not three times.
    expect(deploys.getAllByRole('link', { name: 'Fix the header' })).toHaveLength(2);
    expect(within(deploys.getByRole('list', { name: 'Recent deployments' })).getByRole('link', { name: 'Fix the header' })).toBeTruthy();
    // Each list has a visible heading one level below the region's, and is named by it.
    const regionLevel = Number(deploys.getAllByRole('heading')[0]!.tagName.slice(1));
    for (const name of ['Other production environments', 'Recent deployments']) {
      const heading = deploys.getByRole('heading', { name });
      expect(heading.tagName).toBe(`H${regionLevel + 1}`);
      expect(deploys.getByRole('list', { name }).getAttribute('aria-labelledby')).toBe(heading.id);
      expect(deploys.getByRole('list', { name }).getAttribute('aria-label')).toBeNull();
    }
    // The history stays whole; the deployment shown at the top is marked there, and only that one.
    const recent = within(deploys.getByRole('list', { name: 'Recent deployments' }));
    expect(recent.getAllByRole('listitem')).toHaveLength(3);
    expect(recent.getAllByText('Shown above')).toHaveLength(1);
    expect(within(recent.getByText('Shown above').closest('li')!).getByRole('link', { name: 'Fix the header' })).toBeTruthy();
  });

  test('one production environment is not listed again under its status', async () => {
    location.hash = `#/projects/project/${pid(5)}`;
    fakeHub(portfolioAnswers({ overview: overview([worker]),
      project: workerDetail(fromGitHub({ latestProduction: failedCloudflare, production: [failedCloudflare], latest: failedCloudflare, deployments: [failedCloudflare] })) }));
    page();
    const deploys = await panelSection();
    expect(deploys.queryByRole('list', { name: /production environments/i })).toBeNull();
    expect(deploys.queryByRole('list', { name: 'Recent deployments' })).toBeNull();
    expect(deploys.getAllByRole('link', { name: 'Fix the header' })).toHaveLength(1);
  });

  test('with no production environment the latest deployment shows with its environment, and a working preview is ready, not live', async () => {
    location.hash = `#/projects/project/${pid(5)}`;
    const preview = deployment({ id: 'gh-10', source: 'github', environment: 'Preview', production: false, title: 'Try the new menu', createdAt: now - 3600_000 });
    const row = overviewRow(pid(5), { project: project(pid(5), { name: 'Worker', repo: 'fixture/worker' }), deployment: { state: 'ready', fetchedAt: now, source: 'github', latestProduction: null, latest: preview } });
    fakeHub(portfolioAnswers({ overview: overview([row]), project: workerDetail(fromGitHub({ latest: preview, deployments: [preview] }), { health: 'on_track', why: 'Nothing needs you right now.' }) }));
    page();
    const deploys = await panelSection();
    expect(deploys.getByText('No production environment is recorded, so this is the latest deployment.')).toBeTruthy();
    expect(deploys.getByText('Vercel (Preview)')).toBeTruthy();
    expect(deploys.queryByRole('list', { name: 'Recent deployments' })).toBeNull();
    expect(within(deploys.getByText('Try the new menu').closest('div')!.parentElement!).getByText('Ready')).toBeTruthy();
    expect(deploys.queryByText('Live')).toBeNull();
    expect((await rowBehind()).querySelector('[data-signal="deployment"]')!.textContent).toBe('Ready 1 hour ago on Vercel (Preview): Try the new menu');
  });

  test('when production environments exist but none of their deployments was read, the panel never says there is none', async () => {
    location.hash = `#/projects/project/${pid(5)}`;
    const preview = deployment({ id: 'gh-10', source: 'github', environment: 'Preview', production: false, title: 'Try the new menu', createdAt: now - 3600_000 });
    const row = overviewRow(pid(5), { project: project(pid(5), { name: 'Worker', repo: 'fixture/worker' }), deployment: { state: 'ready', fetchedAt: now, source: 'github', latestProduction: null, latest: preview } });
    fakeHub(portfolioAnswers({ overview: overview([row]), project: workerDetail(fromGitHub({ latest: preview, deployments: [preview], productionEnvironments: ['Production'],
      note: 'Older production deployments could not be read from GitHub, so the latest one may be missing.' }), { health: 'on_track', why: 'Nothing needs you right now.' }) }));
    page();
    const deploys = await panelSection();
    expect(deploys.getByText('No production deployment was found in GitHub\'s recent records. This is the latest deployment.')).toBeTruthy();
    expect(deploys.queryByText(/No production environment/)).toBeNull();
    expect(deploys.getByText('Older production deployments could not be read from GitHub, so the latest one may be missing.')).toBeTruthy();
  });

  test('when GitHub has more environments than Yardmaster reads, the panel says production could not be confirmed, never that there is none', async () => {
    location.hash = `#/projects/project/${pid(5)}`;
    const preview = deployment({ id: 'gh-10', source: 'github', environment: 'pr-7', production: false, title: 'Try the new menu', createdAt: now - 3600_000 });
    const row = overviewRow(pid(5), { project: project(pid(5), { name: 'Worker', repo: 'fixture/worker' }), deployment: { state: 'ready', fetchedAt: now, source: 'github', latestProduction: null, latest: preview } });
    const cutOff = 'This repository has more environments than Yardmaster reads, so production could not be confirmed.';
    fakeHub(portfolioAnswers({ overview: overview([row]), project: workerDetail(fromGitHub({ latest: preview, deployments: [preview], productionEnvironments: null, note: cutOff }),
      { health: 'on_track', why: `Nothing needs you in what could be checked. ${cutOff}` }) }));
    page();
    const deploys = await panelSection();
    expect(deploys.getByText(cutOff)).toBeTruthy();
    expect(deploys.queryByText(/No production environment/)).toBeNull();
    expect(deploys.getByText('No production deployment was found in GitHub\'s recent records. This is the latest deployment.')).toBeTruthy();
  });

  test('on a phone the project panel never scrolls sideways: every grid track may shrink, so a long setting scrolls in its own box', async () => {
    const fs = await import(/* @vite-ignore */ 'node:fs' as string) as { readFileSync: (path: URL, encoding: 'utf8') => string };
    const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const grids = (css: string) => [...css.matchAll(/^\.([\w]+) \{([^}]*display: grid[^}]*)\}/gm)];
    for (const [file, names] of [
      ['./ProjectPanel.module.css', ['detail', 'status', 'block', 'deployments', 'subBlock', 'item', 'form']],
      ['./ProjectsView.module.css', ['section', 'connections', 'connection']],
    ] as const) {
      const css = read(file);
      const found = grids(css);
      for (const name of names) {
        const rule = found.find((m) => m[1] === name);
        expect(rule, `${file} .${name}`).toBeTruthy();
        expect(rule![2], `${file} .${name}`).toMatch(/grid-template-columns: minmax\(0, 1fr\);/);
      }
    }
  });

  test('on a phone a deployment link in the panel is a 40px target grown in flow, and desktop keeps its density', async () => {
    const fs = await import(/* @vite-ignore */ 'node:fs' as string) as { readFileSync: (path: URL, encoding: 'utf8') => string };
    const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const css = read('./ProjectPanel.module.css');
    expect(css).toMatch(/@media \(max-width: 639px\) \{\s*\.deployments \.itemHead > a, \.deployments \.buildHead > a \{ display: inline-flex; align-items: center; min-width: 0; min-height: 40px; padding-block: var\(--space-1\); \}\s*\}/);
    // Only inside the phone rule, never as negative margins or an overlay.
    expect(css.match(/min-height: 40px/g)).toHaveLength(2);
    expect(css).not.toMatch(/margin(-block|-top|-bottom)?: -|::before|::after|position: absolute/);
    location.hash = `#/projects/project/${pid(5)}`;
    fakeHub(portfolioAnswers({ overview: overview([worker]),
      project: workerDetail(fromGitHub({ latestProduction: failedCloudflare, production: [failedCloudflare], latest: failedCloudflare, deployments: [failedCloudflare] })) }));
    page();
    const deploys = await panelSection();
    // The link the rule reaches: inside the deployments wrapper, directly in the status line.
    const link = deploys.getByRole('link', { name: 'Fix the header' });
    expect(link.parentElement!.parentElement!.parentElement!.className).toMatch(/deployments/);
  });

  test('a failed Vercel read is said beside GitHub\'s records, with the setting to fix kept behind Details', async () => {
    location.hash = `#/projects/project/${pid(5)}`;
    const note = 'Vercel could not be read, so deployments come from GitHub\'s records. Vercel did not accept the token. Setting name: YARDMASTER_VERCEL_TOKEN (or portfolio.vercelToken)';
    fakeHub(portfolioAnswers({ overview: overview([worker]), project: workerDetail(fromGitHub({ latestProduction: failedCloudflare, production: [failedCloudflare],
      latest: failedCloudflare, deployments: [failedCloudflare], note })) }));
    page();
    const deploys = await panelSection();
    expect(deploys.getByText('Vercel could not be read, so deployments come from GitHub\'s records. Vercel did not accept the token.')).toBeTruthy();
    expect(deploys.queryByText(/Setting name/)).toBeNull();
    expect(deploys.getByText('From GitHub\'s deployment records.')).toBeTruthy();
  });

  test('on a phone the deployment link in a row is a 40px line of its own height, reaching over nothing', async () => {
    // Vitest stands in for CSS imports, so the style sheet is read as a file to check the phone rule exists.
    const fs = await import(/* @vite-ignore */ 'node:fs' as string) as { readFileSync: (path: URL, encoding: 'utf8') => string };
    // Read through a variable: Vite rewrites a literal new URL(path, import.meta.url) into a served address.
    const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const css = read('./ProjectsView.module.css');
    expect(css).toMatch(/@media \(max-width: 639px\) \{\s*\.signal\[data-signal="deployment"\] a \{ display: inline-flex; align-items: center; min-height: 40px; padding-block: var\(--space-1\); \}/);
    expect(css).toMatch(/\.signal button, \.signal a \{ position: relative; z-index: 1; \}/);
    // No negative margins and no enlarged overlays on the link: the row's own button is the only stretched area.
    expect(css).not.toMatch(/margin(-block|-top|-bottom)?: -/);
    expect(css.match(/::(before|after)/g)).toEqual(['::after']);
    expect(css).toMatch(/\.rowButton::after \{ content: ""; position: absolute; inset: 0; \}/);
  });

  test('a repository with no deployment records, and a project with nothing to read deployments from, each say so', async () => {
    const quiet = overviewRow(pid(5), { project: project(pid(5), { name: 'Worker', repo: 'fixture/worker' }),
      deployment: { state: 'ready', fetchedAt: now, source: 'github', latestProduction: null, latest: null } });
    const cases: [ReturnType<typeof projectDetail>['deployments'], string][] = [
      [fromGitHub({}), 'No deployments are recorded on GitHub for this project.'],
      [{ state: 'off', reason: 'Link a GitHub repository to see deployments.' }, 'Link a GitHub repository to see deployments.'],
    ];
    for (const [deployments, text] of cases) {
      location.hash = `#/projects/project/${pid(5)}`;
      fakeHub(portfolioAnswers({ overview: overview([quiet]), project: workerDetail(deployments, { health: 'on_track', why: 'Nothing needs you right now.' }) }));
      const view = page();
      const deploys = await panelSection();
      expect(await deploys.findByText(text)).toBeTruthy();
      expect(deploys.queryByText(/token/i)).toBeNull();
      // Many repositories never deploy, so a row says nothing about deployments rather than a gap.
      expect((await rowBehind()).querySelector('[data-signal="deployment"]')).toBeNull();
      view.unmount(); cleanupApp = null;
    }
  });

  test('every state reads as plain words; only production is live, and a state the page does not know is never called live', () => {
    const words = (state: Parameters<typeof deployment>[0]) => deploymentWords(deployment(state)).text;
    expect(words({ state: 'live' })).toBe('Live');
    expect(words({ state: 'failed' })).toBe('Failed');
    expect(words({ state: 'building' })).toBe('Deploying');
    expect(words({ state: 'waiting' })).toBe('Waiting for approval');
    expect(words({ state: 'replaced' })).toBe('Replaced by a newer one');
    expect(words({ state: 'removed' })).toBe('Removed');
    // The provider's own word exactly as received, as the project's reason shows it.
    expect(words({ state: 'unknown', providerState: 'MYSTERY' })).toBe('Unrecognized state (MYSTERY)');
    expect(words({ state: 'unknown', providerState: 'Something_New' })).toBe('Unrecognized state (Something_New)');
    expect(words({ state: 'unfinished', providerState: 'PENDING' })).toBe('Never finished');
    expect(words({ state: 'live', production: false })).toBe('Ready');
    expect(words({ state: 'failed', production: false })).toBe('Failed');
    expect(deploymentWords(deployment({ state: 'unknown' })).tone).toBe('neutral');
    // A newer hub could send a state this page has never heard of.
    expect(deploymentWords({ state: 'paused' as 'live', providerState: 'PAUSED', production: true })).toEqual({ text: 'Unrecognized state (PAUSED)', tone: 'neutral' });
    expect(deploymentSentence(deployment({ host: null, environment: 'prod-eu', createdAt: null }), now)).toBe('Live on prod-eu');
    expect(deploymentSentence(deployment({ host: null, environment: 'staging-prod', production: false, createdAt: null }), now)).toBe('Ready on staging-prod');
  });
});

describe('plain words', () => {
  test('the sentence counts each health once and says nothing needs you only when nothing does', () => {
    expect(projectSentence([])).toBe('No projects yet');
    expect(projectSentence([site, site])).toBe('2 projects on track. Nothing needs you');
    expect(projectSentence([shop, shop, site])).toBe('2 projects need you. 1 on track');
    expect(projectSentence([docs, blog])).toBe('1 project at risk. 1 not connected');
    // An overdue shared renewal needs the owner, so the sentence never says nothing does.
    expect(projectSentence([site, site], 1)).toBe('2 projects on track. 1 renewal is overdue');
    expect(projectSentence([shop, site], 2)).toBe('1 project needs you. 1 on track. 2 renewals are overdue');
    expect(projectSentence([], 1)).toBe('No projects yet. 1 renewal is overdue');
  });

  test('the heading and the screen reader status say the same sentence, overdue shared renewals included', async () => {
    const tasks = Array.from({ length: 3 }, (_, i) => ({ id: 't-other' + i, title: 'Other ' + i, status: 'needs_human' as const, kind: 'failure' as const, why: 'Stopped.' }));
    fakeHub(portfolioAnswers({ overview: overview([site], { overdue: [renewal('rn-000000000001', { name: 'Domain', dueInDays: -2, projectId: null })], soon: [] }) },
      (m, p) => m === 'board.status' ? board({ attention: tasks }) : defaults(m, p)));
    page();
    const sentence = '1 project on track. 1 renewal is overdue';
    expect(await screen.findByRole('heading', { level: 1, name: sentence })).toBeTruthy();
    expect(document.querySelector('main [role="status"].sr-only')?.textContent).toBe(sentence);
  });

  test('the home heading counts features that need you, then projects, and drops "Nothing needs you" when one does', () => {
    const groups = (list: FeatureRow[]) => featureGroups(list);
    expect(featureSentence(groups([feature('a')]), null, 0)).toBe('1 feature in progress. Nothing needs you');
    expect(featureSentence(groups([feature('a')]), null, 1)).toBe('1 project needs you. 1 feature in progress');
    expect(featureSentence(groups([feature('a', { flags: ['needs_you'] }), feature('b', { flags: ['stuck'] }), feature('c')]), null, 3)).toBe('2 features need you. 3 projects need you. 1 feature in progress');
    expect(featureSentence(groups([]), null, 1)).toBe('1 project needs you');
  });

  test('a refusal that a setting can lift keeps the setting\'s name apart from the plain words', () => {
    expect(splitSetting('Choose a folder inside dev. You can allow more places in the Yardmaster settings. Setting name: portfolio.roots'))
      .toEqual({ text: 'Choose a folder inside dev. You can allow more places in the Yardmaster settings.', setting: 'portfolio.roots' });
    expect(splitSetting('That folder is already listed.')).toEqual({ text: 'That folder is already listed.', setting: null });
    expect(splitSetting('Vercel did not accept the token. Setting name: YARDMASTER_VERCEL_TOKEN (or portfolio.vercelToken)'))
      .toEqual({ text: 'Vercel did not accept the token.', setting: 'YARDMASTER_VERCEL_TOKEN (or portfolio.vercelToken)' });
  });

  test('due dates, money and refusals in words', () => {
    expect([0, 1, 3, -1, -2].map(dueWords)).toEqual(['today', 'tomorrow', 'in 3 days', 'overdue by 1 day', 'overdue by 2 days']);
    expect(money(20, 'USD')).toBe('$20');
    expect(money(4.5, 'USD')).toBe('$4.50');
    expect(refusal('Invalid input for portfolio.saveRenewal: ✖ Enter an amount.\n  → at amount\n✖ Choose a valid due date.\n  → at nextDue'))
      .toEqual({ text: 'Enter an amount. Choose a valid due date.', fields: { amount: 'Enter an amount.', nextDue: 'Choose a valid due date.' } });
    expect(refusal('That renewal no longer exists.')).toEqual({ text: 'That renewal no longer exists.', fields: {} });
  });

  test('only expected addresses become links', () => {
    expect(safeLink('https://github.com/a/b')).toBe('https://github.com/a/b');
    expect(safeLink('http://github.com/a/b')).toBeNull();
    expect(safeLink('javascript:alert(1)')).toBeNull();
    expect(safeLink('codex://threads/x')).toBeNull();
    expect(safeLink('codex://threads/x', ['https://', 'codex://threads/'])).toBe('codex://threads/x');
    expect(safeLink(null)).toBeNull();
  });
});


describe('plain words and small fixes on Projects', () => {
  test('the subtitle says what the page is for in plain words', async () => {
    fakeHub(portfolioAnswers({ overview: overview([site]) }));
    page();
    expect(await screen.findByText('See which project needs you. Yardmaster only reads from your projects and never changes them.')).toBeTruthy();
  });

  test('an overdue renewal is labeled Overdue in the project panel, not Next', async () => {
    location.hash = `#/projects/project/${pid(1)}`;
    fakeHub(portfolioAnswers({ overview: overview([site]), project: projectDetail(pid(1), {
      renewals: [renewal('rn-000000000001', { name: 'Audit', projectId: pid(1), interval: 'one-time', nextDue: '2026-12-01', dueInDays: -4 }),
        renewal('rn-000000000002', { name: 'Vercel Pro', projectId: pid(1), dueInDays: 5 })],
      health: 'needs_you', why: '"Audit" was due 4 days ago.' }) }));
    page();
    const panel = within(await screen.findByRole('dialog', { name: 'Site' }));
    const audit = within(panel.getByText('Audit').closest('li')!);
    expect(audit.getByText('Overdue')).toBeTruthy();
    expect(audit.getByText(/overdue by 4 days/)).toBeTruthy();
    expect(audit.queryByText(/^Next/)).toBeNull();
    expect(within(panel.getByText('Vercel Pro').closest('li')!).getByText(/^Next .*in 5 days$/)).toBeTruthy();
  });

  test('the stack says what it knows: nothing detected in a folder, a folder not scanned yet, or a repository only', async () => {
    const withStack = (overrides: Parameters<typeof project>[1]) => projectDetail(pid(1), { project: project(pid(1), { name: 'Site', ...overrides }) });
    const cases: [Parameters<typeof project>[1], string, boolean][] = [
      [{ path: '/Users/owner/dev/site', stack: { services: [], files: [], unreadable: [], truncated: false, scannedAt: now } }, 'Nothing was detected in this folder.', true],
      [{ path: '/Users/owner/dev/site', stack: null }, 'This folder has not been scanned yet.', true],
      [{ path: null, repo: 'fixture/site', stack: null }, 'The stack is read from a project folder. This project was added by its GitHub repository only.', false],
    ];
    for (const [overrides, text, scan] of cases) {
      location.hash = `#/projects/project/${pid(1)}`;
      const hub = fakeHub(portfolioAnswers({ overview: overview([site]), project: withStack(overrides) }, changes));
      const view = page();
      const panel = within(await screen.findByRole('dialog', { name: 'Site' }));
      const stack = within(panel.getByRole('region', { name: /^Stack/ }));
      expect(await stack.findByText(text)).toBeTruthy();
      expect(stack.getByRole('button', { name: 'Stack' })).toBeTruthy();
      if (scan) {
        await userEvent.click(stack.getByRole('button', { name: 'Scan again' }));
        await waitFor(() => expect(hub.calls.some((c) => c.method === 'portfolio.rescan')).toBe(true));
      } else expect(stack.queryByRole('button', { name: 'Scan again' })).toBeNull();
      view.unmount(); cleanupApp = null;
    }
  });

  test('Add project has Cancel, and a refused folder says where folders may come from with the setting behind Details', async () => {
    const refused = 'Choose a folder inside dev, Developer, Desktop or Documents in your home folder, or inside a project Yardmaster manages. You can allow more places in the Yardmaster settings. Setting name: portfolio.roots';
    fakeHub(portfolioAnswers({ overview: overview([site]) }, (m, p) => m === 'portfolio.addProject' ? { hubError: refused } : changes(m, p)));
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Add project' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add project' }));
    await userEvent.type(dialog.getByRole('textbox', { name: 'Folder path' }), '/tmp/elsewhere');
    const buttons = dialog.getAllByRole('button').map((b) => b.textContent);
    expect(buttons).toContain('Cancel');
    await userEvent.click(dialog.getAllByRole('button', { name: 'Add project' }).at(-1)!);
    const said = await dialog.findAllByText(/Choose a folder inside dev, Developer, Desktop or Documents.*You can allow more places in the Yardmaster settings\.$/);
    expect(said.length).toBeGreaterThan(0);
    expect(said.every((node) => !/portfolio\.roots/.test(node.textContent ?? ''))).toBe(true);
    const details = dialog.getByRole('button', { name: 'Details' });
    expect(details.getAttribute('aria-expanded')).toBe('false');
    const setting = screen.getByRole('dialog', { name: 'Add project' }).querySelector('[aria-label="Setting source code"]')!;
    expect(setting.textContent).toMatch(/portfolio\.roots/);
    expect(setting.closest('[data-state="closed"]')).not.toBeNull();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add project' })).toBeNull());
  });

  test('a connection leads with a plain sentence, its command is copyable, and the setting name waits behind Details', async () => {
    fakeHub(portfolioAnswers({ overview: overview([blog]), connections: connections({
      github: { connected: false, detail: 'GitHub is not connected. Sign in to GitHub from Terminal with this command, then restart Yardmaster.', command: 'gh auth login', setting: 'GH_TOKEN' },
      vercel: { connected: false, detail: 'Vercel is not connected.', setting: 'YARDMASTER_VERCEL_TOKEN' },
      chats: { connected: false, detail: 'Chat reading is off. Turn it on in the Yardmaster settings to see chat titles and activity.', setting: 'portfolio.chats.enabled: true' },
    }) }));
    page();
    await screen.findByRole('button', { name: 'Connections: nothing is connected yet' });
    const region = within(screen.getByRole('region', { name: 'Connections' }));
    const github = within(region.getByText(/^GitHub is not connected/).closest('li')!);
    expect(github.getByRole('region', { name: 'Run in Terminal source code' }).textContent).toMatch(/gh auth login/);
    expect(github.getByRole('button', { name: /copy/i })).toBeTruthy();
    expect(github.getByText('GH_TOKEN').closest('[data-state="closed"]')).not.toBeNull();
    const chats = within(region.getByText(/^Chat reading is off/).closest('li')!);
    expect(chats.getByText(/^Chat reading is off\. Turn it on in the Yardmaster settings/).textContent).not.toMatch(/portfolio\./);
  });

  test('offline, Projects shows one plain band and no second notice', async () => {
    const hub = fakeHub(portfolioAnswers({ overview: overview([site]) }, (m, p) => m === 'board.status' ? board() : changes(m, p)));
    page();
    await screen.findByRole('button', { name: /^Site/ });
    await act(async () => { hub.streams[0]!.push(': keepalive\n\n'); await settle(); });
    hub.respond(() => new Error('down'));
    hub.setStream(503);
    await act(async () => { hub.streams[0]!.fail(); await settle(); });
    expect(await screen.findByText('Yardmaster on this computer is not answering')).toBeTruthy();
    expect(screen.queryByText('Your projects could not be read')).toBeNull();
    expect(screen.queryByText('The hub stopped answering')).toBeNull();
    expect((screen.getByRole('button', { name: 'Add project' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('offline, a section whose read fails says nothing more; the band at the top already says it', async () => {
    const hub = fakeHub(portfolioAnswers({ overview: overview([site]), renewals: { renewals: [renewal('rn-000000000001', { name: 'Domain' })], monthlyTotals: [] } },
      (m, p) => m === 'board.status' ? board() : changes(m, p)));
    location.hash = `#/projects/project/${pid(1)}`;
    const { store } = page();
    await screen.findByRole('dialog', { name: 'Site' });
    expect(await screen.findByText('Domain')).toBeTruthy();
    await act(async () => { hub.streams[0]!.push(': keepalive\n\n'); await settle(); });
    hub.respond(() => ({ httpStatus: 502 }));
    hub.setStream(503);
    await act(async () => { hub.streams[0]!.fail(); await settle(); });
    expect(await screen.findByText('Yardmaster on this computer is not answering')).toBeTruthy();
    await act(async () => { await portfolioOf(store).readAll(); });
    expect(portfolioOf(store).getState().renewalsError).not.toBeNull();
    // Only the band names the failure; no section repeats it.
    expect(document.body.textContent).not.toMatch(/could not be read|Could not read/);
    const said = [...document.querySelectorAll('p, span')].filter((n) => /HTTP 502/.test(n.textContent ?? '') && !n.querySelector('p, span'));
    expect(said).toHaveLength(1);
  });
});

