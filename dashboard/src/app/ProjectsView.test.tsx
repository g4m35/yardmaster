import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { board, connections, deployment, fakeHub, github, now, overview, overviewRow, portfolioAnswers, project, projectDetail, renewal } from '@/test/fixtures';
import { renderApp } from '@/test/render';

let cleanupApp: (() => void) | null = null;
const page = (options?: Parameters<typeof renderApp>[0]) => {
  const r = renderApp(options);
  cleanupApp = r.unmount;
  return r;
};

beforeEach(() => { location.hash = '#/projects/project/pp-000000000001'; });
afterEach(() => { cleanupApp?.(); cleanupApp = null; vi.unstubAllGlobals(); });

describe('Unified ProjectWorkspace, StackMap, Subscriptions, Connections, and Capacity', () => {
  test('renders full-screen ProjectWorkspace with live StackMap overlays, Uptime badge, PR merge, and Settings', async () => {
    const id = 'pp-000000000001';
    const detail = projectDetail(id, {
      project: project(id, {
        name: 'AcmeApp',
        repo: 'acme-org/acme-app',
        path: '/Users/owner/dev/acme-app',
        pathLabel: '~/dev/acme-app',
        yardProjectId: 'p-one',
        stack: {
          services: [
            { name: 'GitHub', role: 'Source + issues', kind: 'source', evidence: ['git remote'] },
            { name: 'Vercel', role: 'Hosting', kind: 'deploy', evidence: ['vercel.json'] },
            { name: 'Next.js', role: 'Web + API', kind: 'app', evidence: ['package.json'] },
            { name: 'PostgreSQL', role: 'Database', kind: 'data', evidence: ['package.json'] },
          ],
          files: ['package.json'],
          unreadable: [],
          truncated: false,
          scannedAt: now,
        },
      }),
      github: github({
        openPullRequestCount: 1,
        pullRequests: [{
          number: 42,
          title: 'Ship unified dashboard',
          url: 'https://github.com/acme-org/acme-app/pull/42',
          createdAt: new Date(now - 3600_000).toISOString(),
          updatedAt: new Date(now).toISOString(),
          draft: false,
          reviewDecision: 'approved',
          checks: 'passing',
          waitingForReview: false,
        }],
      }),
      renewals: [renewal('rn-000000000001', { name: 'Vercel Pro', amount: 20, projectId: id })],
      health: 'on_track',
      why: 'Nothing needs you right now.',
    });

    const hub = fakeHub((method, params) => {
      if (method === 'portfolio.uptime') {
        return [{
          projectId: id,
          projectName: 'AcmeApp',
          check: { host: 'acme.ai', url: 'https://acme.ai', ok: true, status: 200, latencyMs: 120, sslExpiresOn: '2027-07-17', sslDaysLeft: 180, error: null, checkedAt: now },
        }];
      }
      if (method === 'portfolio.mergePullRequest') return { merged: true, message: 'Merged' };
      if (method === 'portfolio.capacity') {
        return {
          checkedAt: now,
          machines: [
            { id: 'local', name: 'MacBook (local)', online: true, cpuPct: 24, memPct: 61, load1: 2.1, cores: 10, atLimit: false, activeJobs: null, note: null },
            { id: 'remote-ci', name: 'build-box (remote CI)', online: true, cpuPct: 12, memPct: 40, load1: 0.2, cores: 2, atLimit: false, activeJobs: 1, note: '4.8 GB available of 8 GB' },
          ],
        };
      }
      return portfolioAnswers({
        overview: overview([overviewRow(id, { project: detail.project, health: 'on_track' })]),
        project: detail,
        connections: connections(),
        renewals: { renewals: detail.renewals, monthlyTotals: [{ currency: 'USD', perMonth: 20 }] },
      }, (m) => m === 'board.status' ? board() : m === 'events.since' ? [] : null)(method, params);
    });

    page();

    // Full-screen project workspace header + live uptime badge
    expect(await screen.findByRole('heading', { level: 1, name: 'AcmeApp' })).toBeTruthy();
    expect(hub.calls.some((c) => c.method === 'portfolio.project')).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: 'Show code, releases and settings' }));
    expect(await screen.findByText(/acme\.ai · 200 · 120ms · SSL 180d/)).toBeTruthy();

    // StackMap shows live overlays and monthly cost on Vercel node
    const map = screen.getByLabelText('Architecture stack map for AcmeApp');
    expect(within(map).getByText('Next.js')).toBeTruthy();
    expect(within(map).getByText('200 OK · 120ms')).toBeTruthy();
    expect(within(map).getByText('$20/mo')).toBeTruthy();

    // Clicking a node reveals manifest evidence & jump button
    await userEvent.click(within(map).getByRole('button', { name: /GitHub/ }));
    expect(screen.getByText(/Found in: git remote/)).toBeTruthy();

    // Switch to Issues & PRs and merge a passing PR with confirmation
    await userEvent.click(screen.getByRole('tab', { name: /Issues & PRs/ }));
    expect(await screen.findByText('#42 Ship unified dashboard')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Squash & merge' }));
    await new Promise((r) => setTimeout(r, 320));
    await userEvent.click(screen.getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(hub.calls.find((c) => c.method === 'portfolio.mergePullRequest')?.params).toEqual({ projectId: id, number: 42, method: 'squash' }));

    // Check Connections and System & Hub capacity monitor via sidebar
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }));
    await userEvent.click(await screen.findByRole('button', { name: /Agents and connections/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Agents and connections' })).toBeTruthy();
    expect(screen.getByText('Connected with your GitHub login.')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Back to Settings' }));
    await userEvent.click(await screen.findByRole('button', { name: /Computers, spending and history/ }));
    expect(await screen.findByText('Machine load (warns at 95%)')).toBeTruthy();
    expect(await screen.findByText('build-box (remote CI)')).toBeTruthy();
  });

  test('a folder that could not be scanned says why, and a scan that fails again gives its own reason', async () => {
    const id = 'pp-000000000001';
    const detail = projectDetail(id, { project: project(id, { name: 'AcmeApp', path: '/Users/owner/dev/acme-app', pathLabel: '~/dev/acme-app', stack: null, stackProblem: 'Yardmaster is not allowed to read that folder.' }) });
    const hub = fakeHub((method, params) => method === 'portfolio.rescan' ? { hubError: 'That folder is no longer there.' }
      : portfolioAnswers({ overview: overview([overviewRow(id, { project: detail.project })]), project: detail },
        (m) => m === 'board.status' ? board() : m === 'events.since' ? [] : null)(method, params));
    page();
    await userEvent.click(await screen.findByRole('button', { name: 'Show code, releases and settings' }));
    expect(await screen.findByText('This folder could not be scanned')).toBeTruthy();
    expect(screen.getByText('Yardmaster is not allowed to read that folder.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Scan folder' }));
    expect(await screen.findByText('That folder is no longer there.')).toBeTruthy();
    expect(hub.calls.filter((c) => c.method === 'portfolio.rescan').map((c) => c.params)).toEqual([{ id }]);
  });

  test('Projects says how each project is in plain words, the ones that need the owner first', async () => {
    const calm = overviewRow('pp-000000000001', { project: project('pp-000000000001', { name: 'AcmeApp' }) });
    const broken = overviewRow('pp-000000000002', { project: project('pp-000000000002', { name: 'CopilotApp' }), health: 'needs_you', why: 'x', build: { state: 'ready', fetchedAt: now, tone: 'bad', label: 'Failing', branch: 'main' } });
    location.hash = '#/projects';
    fakeHub(portfolioAnswers({ overview: overview([calm, broken]) }, (m) => m === 'board.status' ? board() : m === 'events.since' ? [] : null));
    page();
    const rows = within(await screen.findByRole('main'));
    await rows.findByText('CopilotApp');
    expect([...document.querySelectorAll('main [data-project]')].map((n) => n.textContent)).toEqual(['CopilotApp1 thing needs you', 'AcmeAppNothing needs you']);
  });
});
