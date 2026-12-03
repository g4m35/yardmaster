import { afterEach, expect, test, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { board, fakeHub, registry } from '@/test/fixtures';
import { renderApp } from '@/test/render';
import type { T3Overview } from '../../../src/t3-overview-types';

const at = new Date().toISOString();
const link = 'https://app.t3.codes/threads/env/mcp%3Alaunch%3Afixture';
const data: T3Overview = {
  version: 1, state: 'ready', source: 'import', generatedAt: at,
  projects: [{ id: 'p-one', title: 'Fixture project' }, { id: 'p-two', title: 'Second project' }],
  threads: [
    { id: 'mcp:launch:fixture', projectId: 'p-one', title: 'Release thread', link, runState: 'completed',
      settled: true, pinned: false, updatedAt: at, openPullRequestCount: 1 },
    { id: 'unknown-thread', projectId: 'p-two', title: 'Unassessed thread', link: null, runState: 'waiting',
      settled: false, pinned: false, updatedAt: at, openPullRequestCount: 0 },
    { id: 'complete-thread', projectId: 'p-two', title: 'Maintenance thread', link: null, runState: 'completed',
      settled: true, pinned: false, updatedAt: at, openPullRequestCount: 0 },
  ],
  nextActions: [{ threadId: 'mcp:launch:fixture', state: 'blocked', goal: 'Ship the release', nextAction: 'Review the device run',
    owner: 'Release owner', blocker: 'Simulator CI pending', recommendation: 'Finish the check in T3', verifiedAt: at },
    { threadId: 'complete-thread', state: 'done', nextAction: 'Review annually', verifiedAt: at }],
};

afterEach(() => { vi.unstubAllGlobals(); location.hash = ''; });

test('T3 Overview shows settled work with an open gate as follow-up and preserves the official link', async () => {
  const hub = fakeHub(method => method === 'board.status' ? board() : method === 'registry.list' ? registry([]) : method === 'owner.t3Overview' ? data : []);
  const page = renderApp();
  try {
    expect(hub.calls.some(c => c.method === 'owner.t3Overview')).toBe(false);
    await userEvent.click(screen.getByRole('tab', { name: 'T3 overview' }));
    const goal = await screen.findByRole('heading', { name: 'Ship the release' });
    const row = within(goal.closest('li')!);
    expect(row.getByText('Follow-up')).toBeTruthy();
    expect(row.getByText(/Settled/)).toBeTruthy();
    expect(row.getByText('Release owner', { exact: false })).toBeTruthy();
    expect(row.getByText('Simulator CI pending', { exact: false })).toBeTruthy();
    expect(row.getByRole('link', { name: 'Open in T3' }).getAttribute('href')).toBe(link);
    const unassessed = within(screen.getByRole('heading', { name: 'Unassessed thread' }).closest('li')!);
    expect(unassessed.getByText('Unknown')).toBeTruthy();
    expect(unassessed.getByText('Waiting reason unrecorded.')).toBeTruthy();
    expect(unassessed.queryByRole('link')).toBeNull();
    const complete = within(screen.getByRole('heading', { name: 'Maintenance thread' }).closest('li')!);
    expect(complete.getByText('Done')).toBeTruthy();
    expect(complete.getByText(/Review annually/)).toBeTruthy();
    expect(complete.queryByText('Follow-up')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add work' })).toBeNull();
    await userEvent.click(screen.getByRole('link', { name: 'Skip to overview' }));
    expect(document.activeElement).toBe(screen.getByRole('main'));
    expect(location.hash).toBe('#/t3');
    const state = screen.getByRole('combobox', { name: 'State' });
    state.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(await screen.findByRole('option', { name: 'Follow-up' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Unassessed thread' })).toBeNull());
    expect(screen.getByRole('heading', { name: 'Ship the release' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Maintenance thread' })).toBeNull();
  } finally {
    page.unmount();
  }
});

test('a failed live refresh labels the imported rows as last known', async () => {
  location.hash = '#/t3';
  const hub = fakeHub((method, params) => method === 'board.status' ? board() : method === 'registry.list' ? registry([]) : method === 'owner.t3Overview'
    ? ((params as { refresh: boolean }).refresh ? { ...data, state: 'stale', reason: 'unreachable' } : data) : []);
  const page = renderApp();
  try {
    await userEvent.click(await screen.findByRole('button', { name: 'Refresh from T3' }));
    expect(await screen.findByText('T3 could not refresh')).toBeTruthy();
    const release = within(screen.getByRole('heading', { name: 'Ship the release' }).closest('li')!);
    expect(release.getByText(/Last known T3 status.*Settled/)).toBeTruthy();
    expect(hub.calls.filter(c => c.method === 'owner.t3Overview').map(c => c.params)).toEqual([{ refresh: false }, { refresh: true }]);
  } finally {
    page.unmount();
  }
});
