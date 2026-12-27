import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { board, fakeHub, registry, settle } from '@/test/fixtures';
import { renderApp } from '@/test/render';
import type { Machine } from '@/lib/types';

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

const machines: Machine[] = [
  { id: 'm-hub', name: 'studio (hub)', online: true, isHub: true, agents: ['claude'], running: 0, maxParallel: 3, platform: 'darwin', version: '1.2.0', outdated: false, holding: null, lastSeenAt: Date.now() },
  { id: 'm-vps', name: 'vps', online: true, agents: ['codex'], running: 1, maxParallel: 2, platform: 'linux', version: '1.1.0', outdated: true, may: ['work', 'agents'], elsewhere: false, holding: 'only 2.0 GB free on the worktree disk (minimum 5 GB)', lastSeenAt: Date.now() },
  { id: 'm-box', name: 'sandbox', online: true, agents: [], running: 0, maxParallel: 0, platform: 'linux', version: '1.2.0', outdated: false, may: ['agents'], elsewhere: false, holding: null, lastSeenAt: Date.now() },
  { id: 'm-old', name: 'laptop', online: false, agents: [], running: 0, maxParallel: 1, platform: 'linux', version: '1.2.0', outdated: false, holding: null, lastSeenAt: Date.now() - 3 * 3_600_000 },
  { id: 'm-gone', name: 'old-vps', online: false, agents: ['codex'], running: 0, maxParallel: 1, platform: 'linux', version: '1.2.0', outdated: false, may: [], elsewhere: false, holding: null, lastSeenAt: Date.now() - 3 * 3_600_000 },
];

test('each machine shows its system, version, agents, and why it is not starting work', async () => {
  fakeHub((m) => m === 'board.status' ? board({ machines }) : m === 'events.since' ? [] : m === 'registry.list' ? registry([]) : { hubError: 'Unknown method' });
  location.hash = '#/system';
  const view = renderApp();
  try {
    const section = (await screen.findByRole('heading', { name: 'Machines' })).closest('section')!;
    const [hub, vps, box, laptop, gone] = within(section).getAllByRole('listitem');
    expect(hub!.textContent).toMatch(/Online.*Idle.*macOS · Yardmaster 1\.2\.0.*claude · 3 tasks/);
    expect(gone!.textContent).toMatch(/Access ended/);
    expect(gone!.textContent).not.toMatch(/May |codex/);
    expect(hub!.textContent).not.toMatch(/Older than this hub/);
    expect(vps!.textContent).toMatch(/Not starting work.*Linux · Yardmaster 1\.1\.0/);
    expect(vps!.textContent).toMatch(/New work waits: only 2\.0 GB free/);
    expect(vps!.textContent).toMatch(/Older than this hub.*ym worker restart/);
    expect(vps!.textContent).toMatch(/May run queued work and let its agents use Yardmaster/);
    expect(box!.textContent).toMatch(/Runs no tasks/);
    expect(box!.textContent).not.toMatch(/No coding agents found|Idle/);
    expect(within(hub!).queryByRole('switch')).toBeNull();
    expect(laptop!.textContent).toMatch(/Offline.*Last seen 3 hours ago.*No coding agents found/);
  } finally { view.unmount(); location.hash = ''; }
});

test('the hub computer creates a join link; a problem says what to do instead', async () => {
  const link = 'https://relay.example/h/hub-0123456789abcdef#ymi_code.key';
  let answer: object = { link: null, linkProblem: 'Remote access is off.', projects: [], invitation: { expiresAt: Date.now() + 600_000 } };
  const asked: unknown[] = [];
  fakeHub((m, params) => { if (m === 'fleet.invite') { asked.push(params); return answer; } return m === 'board.status' ? board({ machines }) : m === 'events.since' ? [] : m === 'registry.list' ? registry([]) : { hubError: 'Unknown method' }; });
  location.hash = '#/system';
  const view = renderApp();
  try {
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create join link' }));
    expect(await screen.findByText('Remote access is off.')).toBeTruthy();
    answer = { link, linkProblem: null, projects: [{ id: 'p-one', name: 'Fixture' }], invitation: { expiresAt: Date.now() + 600_000 } };
    await user.click(screen.getByRole('button', { name: 'Create join link' }));
    expect(await screen.findByRole('button', { name: 'Create another link' })).toBeTruthy();
    const card = screen.getByRole('heading', { name: 'Add a machine' }).parentElement!;
    expect(card.textContent).toContain(`start --join '${link}'`);
    expect(card.textContent).toMatch(/Keep the link private.*works once.*covers Fixture/);
    expect(asked).toEqual([{}, {}]);
  } finally { view.unmount(); location.hash = ''; }
});

test('the owner decides for each computer whether its agents may use the others, and a link can allow less', async () => {
  const asked: { method: string; params: unknown }[] = [];
  let answer: object = { id: 'm-vps', name: 'vps', elsewhere: true };
  fakeHub((m, params) => {
    if (m === 'machine.elsewhere' || m === 'fleet.invite') { asked.push({ method: m, params }); return answer; }
    return m === 'board.status' ? board({ machines }) : m === 'events.since' ? [] : m === 'registry.list' ? registry([]) : { hubError: 'Unknown method' };
  });
  location.hash = '#/system';
  const view = renderApp();
  try {
    const user = userEvent.setup();
    const section = (await screen.findByRole('heading', { name: 'Machines' })).closest('section')!;
    const vps = within(section).getAllByRole('listitem')[1]!;
    await user.click(within(vps).getByRole('switch', { name: 'Let its agents use your other computers without asking you' }));
    expect(asked).toEqual([{ method: 'machine.elsewhere', params: { machineId: 'm-vps', allow: true } }]);
    answer = { link: 'https://relay.example/h/hub-0123456789abcdef#ymi_code.key', linkProblem: null, projects: [{ id: 'p-one', name: 'Fixture' }], invitation: { expiresAt: Date.now() + 600_000, may: ['agents'] } };
    await user.click(within(section).getByRole('radio', { name: /Only let its agents use Yardmaster/ }));
    await user.click(within(section).getByRole('button', { name: 'Create join link' }));
    expect(await within(section).findByText(/That computer may let its agents use Yardmaster/)).toBeTruthy();
    expect(asked[1]).toEqual({ method: 'fleet.invite', params: { may: ['agents'] } });
  } finally { view.unmount(); location.hash = ''; }
});
