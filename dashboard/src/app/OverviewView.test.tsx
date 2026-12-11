import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { board, chat, chatSection, defaults, deployment, fakeHub, now, overview, overviewRow, portfolioAnswers, project, projectDetail, renewal } from '@/test/fixtures';
import { renderApp } from '@/test/render';

let cleanupApp: (() => void) | null = null;
const page = (options?: Parameters<typeof renderApp>[0]) => {
  const r = renderApp(options);
  cleanupApp = r.unmount;
  return r;
};

beforeEach(() => {
  location.hash = '#/overview';
});
afterEach(() => {
  cleanupApp?.();
  cleanupApp = null;
  vi.unstubAllGlobals();
});

describe('Overview command center', () => {
  test('shows real live metrics, prioritized blockers, active chats, and hides unconnected folders by default', async () => {
    const failedBuild = overviewRow('pp-000000000001', {
      project: project('pp-000000000001', { name: 'AcmeApp', repo: 'acme-org/acme-app' }),
      health: 'needs_you',
      why: 'The latest build on the main branch failed.',
      build: { state: 'ready', fetchedAt: now, tone: 'bad', label: 'Build needs attention', branch: 'main', url: 'https://github.com/acme-org/acme-app/actions/runs/99', runTitle: 'CI' },
      github: { state: 'ready', fetchedAt: now, openIssues: 5, openPullRequests: 4, waitingForReview: 0 },
      chats: { working: 1, needsYou: 0 },
    });
    const failedDeploy = overviewRow('pp-000000000002', {
      project: project('pp-000000000002', { name: 'LearningApp', repo: 'acme-org/learning-app' }),
      health: 'needs_you',
      why: 'The latest deployment to Production failed.',
      deployment: {
        state: 'ready',
        fetchedAt: now,
        source: 'github',
        latestProduction: deployment({ state: 'failed', providerState: 'FAILURE', title: 'Fix quiz sync', url: 'https://vercel.com/deploy/fail' }),
        latest: deployment({ state: 'failed', providerState: 'FAILURE', title: 'Fix quiz sync' }),
      },
      github: { state: 'ready', fetchedAt: now, openIssues: 0, openPullRequests: 0, waitingForReview: 0 },
    });
    const healthy = overviewRow('pp-000000000003', {
      project: project('pp-000000000003', { name: 'CopilotApp', repo: 'acme-org/copilot-app' }),
      health: 'on_track',
      github: { state: 'ready', fetchedAt: now, openIssues: 3, openPullRequests: 1, waitingForReview: 1 },
    });
    const unconnected = overviewRow('pp-000000000004', {
      project: project('pp-000000000004', { name: 'School', repo: null }),
      health: 'unknown',
      build: { state: 'off', reason: 'No repo' },
      github: { state: 'off', reason: 'No repo' },
      deployment: { state: 'off', reason: 'No repo' },
      why: 'Nothing is connected for this project yet.',
    });

    fakeHub(portfolioAnswers({
      overview: overview([failedBuild, failedDeploy, healthy, unconnected]),
      chats: chatSection([
        chat('c-live', { app: 't3', title: 'Check AcmeApp database', state: 'working', projectId: 'pp-000000000001' }),
      ]),
      project: projectDetail('pp-000000000001', { project: project('pp-000000000001', { name: 'AcmeApp', repo: 'acme-org/acme-app' }) }),
    }, (m) => m === 'board.status' ? board() : m === 'events.since' ? [] : null));

    page();

    // Honest H1 reflecting real blockers
    expect(await screen.findByRole('heading', { level: 1, name: '2 projects need attention' })).toBeTruthy();

    // Never shows bogus Yardmaster-only scorecard tiles
    expect(screen.queryByText('How work is going')).toBeNull();
    expect(screen.queryByText('Finished in the last 7 days')).toBeNull();
    expect(screen.queryByText('Typical time to finish')).toBeNull();

    // Live 4-stat summary strip
    const summary = screen.getByRole('list', { name: 'Live summary' });
    expect(within(summary).getByText('1 / 3')).toBeTruthy();
    expect(within(summary).getByText('5')).toBeTruthy(); // 4 + 1 open PRs

    // Attention queue lists deploy failure before build failure, with direct external links
    const attention = screen.getByRole('region', { name: /Needs attention/ });
    const links = within(attention).getAllByRole('link');
    expect(links.map((l) => l.textContent)).toEqual(['View deploy', 'View build']);

    // Running now shows live agent chat
    const running = screen.getByRole('region', { name: /Running now/ });
    expect(within(running).getByText('Check AcmeApp database')).toBeTruthy();

    // Unconnected folder is collapsed by default and can be revealed
    expect(screen.queryByText('School')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Show 1 unconnected folder' }));
    expect(screen.getByText('School')).toBeTruthy();

    // Clicking Inspect opens the full-screen Project Workspace with Stack map & tabs
    await userEvent.click(within(attention).getAllByRole('button', { name: 'Inspect' })[1]!);
    expect(await screen.findByRole('heading', { level: 1, name: 'AcmeApp' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Stack map/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Issues & PRs/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Deployments/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Chats & Tasks/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Subscriptions/ })).toBeTruthy();
  });

  test('filters connected projects by status', async () => {
    const broken = overviewRow('pp-000000000001', {
      project: project('pp-000000000001', { name: 'AcmeApp' }),
      health: 'needs_you',
      build: { state: 'ready', fetchedAt: now, tone: 'bad', label: 'Build needs attention', branch: 'main' },
    });
    const healthy = overviewRow('pp-000000000002', {
      project: project('pp-000000000002', { name: 'StudioApp' }),
      health: 'on_track',
    });

    fakeHub(portfolioAnswers({
      overview: overview([broken, healthy]),
      chats: chatSection([]),
    }, (m) => m === 'board.status' ? board() : m === 'events.since' ? [] : null));

    page();
    const projectsRegion = await screen.findByRole('region', { name: /^Projects/ });
    expect(within(projectsRegion).getByText('AcmeApp')).toBeTruthy();
    expect(within(projectsRegion).getByText('StudioApp')).toBeTruthy();

    await userEvent.click(within(projectsRegion).getByRole('button', { name: 'On track (1)' }));
    expect(within(projectsRegion).queryByText('AcmeApp')).toBeNull();
    expect(within(projectsRegion).getByText('StudioApp')).toBeTruthy();
  });

  test.each([true, false])('editing a service preserves only explicitly saved links (inferred %s)', async (urlInferred) => {
    const url = 'https://dashboard.stripe.com/settings/billing';
    const item = renewal('rn-000000000001', { name: 'Stripe', url, urlInferred });
    const hub = fakeHub(portfolioAnswers({
      overview: overview([overviewRow('pp-000000000001')]),
      renewals: { renewals: [item], monthlyTotals: [] },
    }, (m, p) => m === 'portfolio.saveRenewal' ? { ...item, ...p } : defaults(m, p)));
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Subscriptions' }));
    const link = await screen.findByRole('link', { name: 'Open Stripe dashboard' });
    expect(link.getAttribute('href')).toBe(url);
    await userEvent.click(screen.getByRole('button', { name: 'Change Stripe' }));
    const editor = within(await screen.findByRole('dialog', { name: 'Change Stripe' }));
    const urlField = editor.getByRole<HTMLInputElement>('textbox', { name: 'Dashboard / billing URL' });
    expect(urlField.value).toBe(urlInferred ? '' : url);
    const name = editor.getByRole('textbox', { name: 'Service name' });
    await userEvent.clear(name);
    await userEvent.type(name, 'Lawson');
    await userEvent.click(editor.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(hub.calls.find(c => c.method === 'portfolio.saveRenewal')?.params)
      .toMatchObject({ id: item.id, name: 'Lawson', url: urlInferred ? '' : url, amount: item.amount }));
  });

  test('supports 1-click Rerun, Fix with AI, live Uptime alerts, and Subscriptions auto-detect + ignore', async () => {
    const failedBuild = overviewRow('pp-000000000001', {
      project: project('pp-000000000001', { name: 'AcmeApp', repo: 'acme-org/acme-app', yardProjectId: 'p-one' }),
      health: 'needs_you',
      why: 'The latest build on the main branch failed.',
      build: { state: 'ready', fetchedAt: now, tone: 'bad', label: 'Build needs attention', branch: 'main', url: 'https://github.com/acme-org/acme-app/actions/runs/55', runTitle: 'CI', runId: 55 },
    });

    let savedRenewals: {
      id: string; name: string; amount: number; currency: 'USD'; nextDue: string; lastDue: null;
      interval: 'monthly' | 'yearly' | 'one-time'; projectId: string | null; notes: string; url: string; updatedAt: number; dueInDays: number;
    }[] = [];

    const hub = fakeHub((method, params) => {
      if (method === 'portfolio.uptime') {
        return [{
          projectId: 'pp-000000000001',
          projectName: 'AcmeApp',
          check: { host: 'acme.ai', url: 'https://acme.ai', ok: false, status: 502, latencyMs: 180, sslExpiresOn: '2027-07-17', sslDaysLeft: 200, error: 'HTTP 502', checkedAt: now },
        }];
      }
      if (method === 'portfolio.rerunWorkflow') return { rerun: true };
      if (method === 'portfolio.renewals') {
        return { renewals: savedRenewals, monthlyTotals: savedRenewals.length ? [{ currency: 'USD', perMonth: 20 }] : [] };
      }
      if (method === 'portfolio.saveRenewal') {
        const p = params as { name: string; amount: number; nextDue: string; interval: 'monthly' | 'yearly' | 'one-time'; projectId: string | null; notes?: string; url?: string };
        const rec = {
          id: `rn-00000000000${savedRenewals.length + 1}`,
          name: p.name,
          amount: p.amount,
          currency: 'USD' as const,
          nextDue: p.nextDue,
          lastDue: null,
          interval: p.interval,
          projectId: p.projectId,
          notes: p.notes ?? '',
          // Model the hub's read-time suggestion separately from the saved form.
          url: p.url || (p.name === 'Vercel' ? 'https://vercel.com/account/billing' : ''),
          urlInferred: !p.url && p.name === 'Vercel',
          updatedAt: now,
          dueInDays: 30,
        };
        savedRenewals = [...savedRenewals, rec];
        return rec;
      }
      if (method === 'portfolio.detectRenewals') {
        return {
          skippedCount: 0,
          dismissedCount: 0,
          suggestions: [
            {
              id: 'vercel',
              name: 'Vercel',
              category: 'Hosting',
              suggestedAmount: 20,
              currency: 'USD',
              interval: 'monthly',
              nextDue: '2027-01-01',
              dateSource: 'estimated',
              projectId: 'pp-000000000001',
              projectNames: ['AcmeApp'],
              evidence: 'Found in AcmeApp',
              pricingNote: 'Pro $20/mo',
              billingUrl: 'https://vercel.com/account/billing',
            },
            {
              id: 'domain:acme.ai',
              name: 'Domain: acme.ai',
              category: 'Domain',
              suggestedAmount: 70,
              currency: 'USD',
              interval: 'yearly',
              nextDue: '2029-07-17',
              dateSource: 'rdap',
              projectId: 'pp-000000000001',
              projectNames: ['AcmeApp'],
              evidence: 'Found in AcmeApp · Registrar: GoDaddy.com, LLC',
              pricingNote: 'Real expiration date from public RDAP',
              billingUrl: 'https://lookup.icann.org/en/lookup?name=acme.ai',
            },
          ],
        };
      }
      if (method === 'portfolio.dismissDetected') return { dismissed: true };
      return portfolioAnswers({ overview: overview([failedBuild]), chats: chatSection([]) }, (m) => m === 'board.status' ? board() : m === 'events.since' ? [] : null)(method, params);
    });

    page();
    const attention = await screen.findByRole('region', { name: /Needs attention/ });
    expect(await within(attention).findByText('Site down')).toBeTruthy();

    await userEvent.click(within(attention).getByRole('button', { name: 'Rerun' }));
    expect(hub.calls.find((c) => c.method === 'portfolio.rerunWorkflow')?.params).toEqual({ projectId: 'pp-000000000001', runId: 55 });

    await userEvent.click(within(attention).getByRole('button', { name: 'Fix with AI' }));
    const dialog = await screen.findByRole('dialog', { name: 'New AI task' });
    const promptBox = within(dialog).getByRole<HTMLTextAreaElement>('textbox', { name: /What should the coding agent do/ });
    expect(promptBox.value).toContain('Fix the failing "CI" workflow');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await userEvent.click(screen.getByRole('button', { name: 'Subscriptions' }));
    // Auto-detects when empty, displays the suggested link and tracks without storing it.
    expect(await screen.findByText('Domain: acme.ai')).toBeTruthy();
    expect(screen.getByText('Real expiry')).toBeTruthy();
    await userEvent.click(screen.getAllByRole('button', { name: 'Track' })[0]!);
    expect(hub.calls.find(c => c.method === 'portfolio.saveRenewal')?.params)
      .toMatchObject({ name: 'Vercel', amount: 20, url: '' });
    const dashLink = await screen.findByRole('link', { name: 'Open Vercel dashboard' });
    expect(dashLink.getAttribute('href')).toBe('https://vercel.com/account/billing');
    await userEvent.click(screen.getByRole('button', { name: 'Ignore' }));
    expect(hub.calls.find((c) => c.method === 'portfolio.dismissDetected')?.params).toEqual({ vendorId: 'domain:acme.ai' });
  });
});
