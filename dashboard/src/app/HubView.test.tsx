import { act, screen, within } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { board, fakeHub, registry, settle } from '@/test/fixtures';
import { renderApp } from '@/test/render';

const cloud = { enabled: true, connected: true, url: 'https://relay.example', hubId: 'hub-1', hasAccessCode: true, lastConnectedAt: 1, lastError: null };

test('remote access says what the link needs, and never claims to be on while the hub is away', async () => {
  const hub = fakeHub((m) => m === 'cloud.status' ? cloud : m === 'board.status' ? board() : m === 'events.since' ? [] : m === 'registry.list' ? registry([]) : { hubError: 'Unknown method' });
  location.hash = '#/system';
  const view = renderApp();
  try {
    expect(await screen.findByRole('heading', { name: 'Remote access' })).toBeTruthy();
    const section = screen.getByRole('heading', { name: 'Remote access' }).closest('section')!;
    await vi.waitFor(() => expect(section.textContent).toContain('https://relay.example'));
    expect(await within(section).findByText('On')).toBeTruthy();
    await vi.waitFor(() => expect(section.textContent).not.toContain('Checking'));
    expect(section.textContent).toMatch(/need your hub computer to be awake/);
    expect(section.textContent).toMatch(/computer that stays on/);
    expect(section.textContent).toMatch(/does not sign out paired devices/);
    await act(async () => { hub.streams[0]!.push(': keepalive\n\n'); await settle(); });
    hub.respond(() => new Error('down'));
    hub.setStream(503);
    await act(async () => { hub.streams[0]!.fail(); await settle(); });
    expect(await within(section).findByText('Unknown while offline')).toBeTruthy();
    await vi.waitFor(() => expect(within(section).queryByText('On')).toBeNull());
  } finally { view.unmount(); location.hash = ''; }
});

test('a hub without a relay is told how to connect one', async () => {
  fakeHub((m) => m === 'cloud.status' ? { ...cloud, enabled: false, connected: false, url: null } : m === 'board.status' ? board() : m === 'events.since' ? [] : m === 'registry.list' ? registry([]) : { hubError: 'Unknown method' });
  location.hash = '#/system';
  const view = renderApp();
  try {
    expect(await screen.findByText('Only this computer can open the dashboard')).toBeTruthy();
    expect(screen.getByText('ym cloud setup --url https://YOUR-RELAY')).toBeTruthy();
  } finally { view.unmount(); location.hash = ''; }
});
