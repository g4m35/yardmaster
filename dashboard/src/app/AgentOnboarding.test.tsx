import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { board, connections, fakeHub, now, overview, overviewRow, portfolioAnswers, project, projectDetail } from '@/test/fixtures';
import { renderApp } from '@/test/render';
import type { OnboardingSnapshot } from '../../../src/onboarding-types';

let cleanupApp: (() => void) | null = null;
const page = (options?: Parameters<typeof renderApp>[0]) => {
  const r = renderApp(options);
  cleanupApp = r.unmount;
  return r;
};

const onboardingSnap = (overrides: Partial<OnboardingSnapshot> = {}): OnboardingSnapshot => ({
  version: '0.12.0',
  skillInstalled: false,
  projectsCount: 1,
  machinesOnline: 1,
  availableRunners: ['claude', 'codex'],
  localModelReady: false,
  localModelName: null,
  agents: [
    {
      id: 'claude',
      name: 'Claude Code',
      installed: true,
      mcpConfigured: false,
      hooksSupported: true,
      hooksConfigured: false,
      canRunTasks: true,
      configPath: '~/.claude.json & ~/.claude/settings.json',
      cliCommand: 'ym connect claude',
      setupHint: 'npm i -g @anthropic-ai/claude-code && claude',
      mcpSnippet: 'claude mcp add yardmaster -s user -- ym mcp',
      mcpSnippetFile: 'Terminal (Claude Code)',
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      installed: true,
      mcpConfigured: true,
      hooksSupported: true,
      hooksConfigured: true,
      canRunTasks: true,
      configPath: '~/.codex/config.toml & ~/.codex/hooks.json',
      cliCommand: 'ym connect codex',
      setupHint: 'npm i -g @openai/codex && codex login',
      mcpSnippet: 'codex mcp add yardmaster -- ym mcp',
      mcpSnippetFile: 'Terminal (Codex CLI)',
    },
    {
      id: 'cursor',
      name: 'Cursor',
      installed: true,
      mcpConfigured: false,
      hooksSupported: false,
      hooksConfigured: false,
      canRunTasks: false,
      configPath: '~/.cursor/mcp.json',
      cliCommand: 'ym connect cursor',
      setupHint: 'curl https://cursor.com/install -fsS | bash',
      mcpSnippet: JSON.stringify({ mcpServers: { yardmaster: { command: 'ym', args: ['mcp'] } } }, null, 2),
      mcpSnippetFile: '~/.cursor/mcp.json',
      cursorDeeplink: 'cursor://anysphere.cursor-deeplink/mcp/install?name=yardmaster&config=e30%3D',
    },
  ],
  snippets: {
    agentPrompt: 'Set up Yardmaster (ym) for this repository:\n4. Connect my installed coding agents (MCP tools, skill, and file-lock hooks): `ym connect all`',
    quickCli: 'ym init && ym connect all && ym doctor',
    installCli: 'curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh | sh',
    mcpJson: JSON.stringify({ mcpServers: { yardmaster: { command: 'ym', args: ['mcp'] } } }, null, 2),
    repoConfigJson: JSON.stringify({ preset: 'balanced', verify: ['npm test'] }, null, 2),
    agentsMd: '## Yardmaster multi-agent coordination\n- Use `yard_add_tasks`',
    ciWorkflow: 'ym ci init',
  },
  ...overrides,
});

beforeEach(() => { location.hash = '#/connections'; });
afterEach(() => { cleanupApp?.(); cleanupApp = null; vi.unstubAllGlobals(); });

describe('Agent onboarding, code onboarding, and AI task improvements', () => {
  test('renders readiness cards, prompt onboarding, 1-click connect, and code onboarding snippets', async () => {
    const snap = onboardingSnap();
    const updatedSnap = onboardingSnap({
      skillInstalled: true,
      agents: snap.agents.map((a) => (a.id === 'claude' ? { ...a, mcpConfigured: true, hooksConfigured: true } : a)),
    });
    const hub = fakeHub((method, params) => {
      if (method === 'onboarding.status') return snap;
      if (method === 'onboarding.connect') {
        return {
          results: [{ agent: 'claude', ok: true, detail: 'Connected' }],
          snapshot: updatedSnap,
        };
      }
      return portfolioAnswers({ connections: connections() }, (m) => m === 'board.status' ? board() : m === 'events.since' ? [] : null)(method, params);
    });

    page();

    // Readiness strip shows live runners and repo count
    const readiness = await screen.findByRole('region', { name: 'Yardmaster setup readiness' });
    expect(within(readiness).getByText('claude, codex')).toBeTruthy();
    expect(within(readiness).getByText('1 repo registered')).toBeTruthy();

    // Default tab is Prompt your agent, with client switcher
    expect(screen.getByText(/Paste this prompt into your coding agent/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'T3 Code' }));
    expect(screen.getByText(/ym connect claude,codex/)).toBeTruthy();

    // 1-click & CLI tab connects Claude Code directly from the dashboard
    await userEvent.click(screen.getByRole('tab', { name: /1-click & CLI/ }));
    const connectButtons = await screen.findAllByRole('button', { name: 'Connect' });
    await userEvent.click(connectButtons[0]!);
    await waitFor(() => expect(hub.calls.find((c) => c.method === 'onboarding.connect')?.params).toEqual({
      agent: 'claude',
      hooks: true,
      skill: true,
    }));
    expect(await screen.findByText('Agent setup updated')).toBeTruthy();

    // Code onboarding tab switches between MCP JSON, yardmaster.json, AGENTS.md, and CLI
    await userEvent.click(screen.getByRole('tab', { name: /Code onboarding/ }));
    expect((await screen.findAllByText('~/.cursor/mcp.json')).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /Install in Cursor/ }).getAttribute('href')).toContain('cursor://anysphere.cursor-deeplink/mcp/install');

    await userEvent.click(screen.getByRole('button', { name: 'yardmaster.json' }));
    expect(await screen.findByText(/"preset"/)).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'AGENTS.md' }));
    expect(await screen.findByText(/yard_add_tasks/)).toBeTruthy();
  });

  test('AddWork lets users pick a coding agent and use quick starter templates', async () => {
    location.hash = '#/work';
    const hub = fakeHub((method) => {
      if (method === 'board.status') {
        return board({
          machines: [{ name: 'MacBook (hub)', online: true, agents: ['claude', 'codex'], running: 0, maxParallel: 3 }],
        });
      }
      if (method === 'task.add') return { created: [{ id: 't-42', title: 'Investigate the failing tests' }], duplicates: [] };
      if (method === 'events.since') return [];
      return null;
    });

    page();

    // Runner readiness bar is shown on AI tasks
    const bar = await screen.findByRole('region', { name: 'Task runner readiness' });
    expect(within(bar).getByText('2 runners ready')).toBeTruthy();
    expect(within(bar).getByText(/claude, codex · 0 of 3 slots busy/)).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'New AI task' }));
    const dialog = await screen.findByRole('dialog', { name: 'New AI task' });

    // Clicking a template chip fills the request box
    await userEvent.click(within(dialog).getByRole('button', { name: 'Fix failing tests' }));
    const promptBox = within(dialog).getByRole<HTMLTextAreaElement>('textbox', { name: /What should the coding agent do/ });
    expect(promptBox.value).toContain('Investigate the failing tests');

    // Coding agent selector is directly visible in the dialog
    const agentSelect = within(dialog).getByRole('combobox', { name: 'Coding agent' });
    await userEvent.click(agentSelect);
    await userEvent.click(await screen.findByRole('option', { name: 'Codex CLI' }));

    await userEvent.click(within(dialog).getByRole('button', { name: 'Queue task' }));
    await waitFor(() => expect(hub.calls.find((c) => c.method === 'task.add')).toBeTruthy());
    const sent = hub.calls.find((c) => c.method === 'task.add')!.params as { tasks: { agent?: string }[] };
    expect(sent.tasks[0]?.agent).toBe('codex');
  });

  test('ProjectWorkspace shows project tasks by projectId even on multi-project hubs and offers 1-click Enable AI tasks', async () => {
    const id = 'pp-000000000002';
    location.hash = `#/projects/project/${id}`;
    const detail = projectDetail(id, {
      project: project(id, {
        name: 'BetaApp',
        repo: 'acme-org/beta-app',
        path: '/Users/owner/dev/beta-app',
        pathLabel: '~/dev/beta-app',
        yardProjectId: 'p-two',
      }),
      health: 'on_track',
    });

    fakeHub((method, params) => {
      if (method === 'board.status') {
        return board({
          projects: [{ id: 'p-one', name: 'AlphaApp' }, { id: 'p-two', name: 'BetaApp' }],
          active: [
            { id: 't-alpha', projectId: 'p-one', title: 'Alpha task', status: 'running', startedAt: now },
            { id: 't-beta', projectId: 'p-two', title: 'Beta task', status: 'running', startedAt: now },
          ],
        });
      }
      return portfolioAnswers({
        overview: overview([overviewRow(id, { project: detail.project, health: 'on_track' })]),
        project: detail,
        renewals: { renewals: [], monthlyTotals: [] },
      }, (m) => m === 'events.since' ? [] : null)(method, params);
    });

    page();
    expect(await screen.findByRole('heading', { level: 1, name: 'BetaApp' })).toBeTruthy();
    await userEvent.click(screen.getByRole('tab', { name: /Chats & Tasks/ }));
    expect(await screen.findByText('Beta task')).toBeTruthy();
    expect(screen.queryByText('Alpha task')).toBeNull();
  });
});
