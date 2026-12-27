import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, CheckCircle2, Code2, Plug, Sparkles } from 'lucide-react';
import { Alert } from '@/components/arc/alert/alert';
import { Badge } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { CodeBlock } from '@/components/arc/code-block/code-block';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/arc/tabs/tabs';
import { plural } from '@/lib/format';
import { AGENTS_MD, INSTALL_CLI, QUICK_CLI, agentPrompt } from '../../../src/onboarding-text';
import type { ConnectActionResult, OnboardingAgentId, OnboardingSnapshot } from '../../../src/onboarding-types';
import { useHub, useStore } from './hub';
import styles from './AgentOnboarding.module.css';

type Mode = 'prompt' | 'connect' | 'code';
type CodeFormat = 'mcp' | 'repo' | 'agents_md' | 'cli';

const FALLBACK_SNAPSHOT: OnboardingSnapshot = {
  version: '',
  skillInstalled: false,
  projectsCount: 0,
  machinesOnline: 0,
  availableRunners: [],
  localModelReady: false,
  localModelName: null,
  agents: [
    {
      id: 'claude', name: 'Claude Code', installed: false, mcpConfigured: false, hooksSupported: true, hooksConfigured: false, canRunTasks: false,
      configPath: '~/.claude.json & ~/.claude/settings.json', cliCommand: 'ym connect claude',
      setupHint: 'npm i -g @anthropic-ai/claude-code && claude',
      mcpSnippet: 'claude mcp add yardmaster -s user -- ym mcp', mcpSnippetFile: 'Terminal (Claude Code)',
    },
    {
      id: 'codex', name: 'Codex CLI', installed: false, mcpConfigured: false, hooksSupported: true, hooksConfigured: false, canRunTasks: false,
      configPath: '~/.codex/config.toml & ~/.codex/hooks.json', cliCommand: 'ym connect codex',
      setupHint: 'npm i -g @openai/codex && codex login',
      mcpSnippet: 'codex mcp add yardmaster -- ym mcp', mcpSnippetFile: 'Terminal (Codex CLI)',
    },
    {
      id: 'cursor', name: 'Cursor', installed: false, mcpConfigured: false, hooksSupported: false, hooksConfigured: false, canRunTasks: false,
      configPath: '~/.cursor/mcp.json', cliCommand: 'ym connect cursor',
      setupHint: 'curl https://cursor.com/install -fsS | bash && cursor-agent login',
      mcpSnippet: JSON.stringify({ mcpServers: { yardmaster: { command: 'ym', args: ['mcp'] } } }, null, 2),
      mcpSnippetFile: '~/.cursor/mcp.json',
    },
    {
      id: 'gemini', name: 'Gemini CLI', installed: false, mcpConfigured: false, hooksSupported: false, hooksConfigured: false, canRunTasks: false,
      configPath: '~/.gemini/settings.json', cliCommand: 'ym connect gemini',
      setupHint: 'npm i -g @google/gemini-cli && gemini',
      mcpSnippet: JSON.stringify({ mcpServers: { yardmaster: { command: 'ym', args: ['mcp'] } } }, null, 2),
      mcpSnippetFile: '~/.gemini/settings.json',
    },
    {
      id: 'opencode', name: 'OpenCode', installed: false, mcpConfigured: false, hooksSupported: false, hooksConfigured: false, canRunTasks: false,
      configPath: '~/.config/opencode/opencode.json', cliCommand: 'ym connect opencode',
      setupHint: 'Install from https://opencode.ai and run opencode auth login',
      mcpSnippet: JSON.stringify({ $schema: 'https://opencode.ai/config.json', mcp: { yardmaster: { type: 'local', command: ['ym', 'mcp'], enabled: true } } }, null, 2),
      mcpSnippetFile: '~/.config/opencode/opencode.json',
    },
  ],
  snippets: {
    agentPrompt: agentPrompt(),
    quickCli: QUICK_CLI,
    installCli: INSTALL_CLI,
    mcpJson: JSON.stringify({ mcpServers: { yardmaster: { command: 'ym', args: ['mcp'] } } }, null, 2),
    repoConfigJson: JSON.stringify({ preset: 'balanced', verify: ['npm test'], integration: { requireApproval: true } }, null, 2),
    agentsMd: AGENTS_MD,
    ciWorkflow: '# Run local checks once per tree before every git push:\nym ci init\n\n# Check CI gate health:\nym ci status',
  },
};

export function AgentOnboarding({ offline, onAddProject }: { offline: boolean; onAddProject?: () => void }) {
  const store = useStore();
  const board = useHub((s) => s.board);
  const [snapshot, setSnapshot] = useState<OnboardingSnapshot | null>(null);
  const [liveRpc, setLiveRpc] = useState(false);
  const [mode, setMode] = useState<Mode>('prompt');
  const [codeFormat, setCodeFormat] = useState<CodeFormat>('mcp');
  const [codeClient, setCodeClient] = useState<OnboardingAgentId>('cursor');
  const [busyTarget, setBusyTarget] = useState<string | null>(null);
  const [connectFeedback, setConnectFeedback] = useState<{ ok: boolean; results: ConnectActionResult[]; error?: string } | null>(null);

  useEffect(() => {
    if (offline) return;
    let alive = true;
    store.rpc<OnboardingSnapshot>('onboarding.status', {}).then(
      (res) => {
        if (alive && res && Array.isArray(res.agents)) {
          setSnapshot(res);
          setLiveRpc(true);
        }
      },
      () => {
        if (alive) setLiveRpc(false);
      },
    );
    return () => { alive = false; };
  }, [store, offline]);

  const data = useMemo<OnboardingSnapshot>(() => {
    if (snapshot) return snapshot;
    const onlineMachines = (board?.machines ?? []).filter((m) => m.online);
    const runners = [...new Set(onlineMachines.flatMap((m) => m.agents))];
    return {
      ...FALLBACK_SNAPSHOT,
      projectsCount: board?.projects.length ?? 0,
      machinesOnline: onlineMachines.length,
      availableRunners: runners,
      agents: FALLBACK_SNAPSHOT.agents.map((a) => ({
        ...a,
        installed: runners.includes(a.id),
        canRunTasks: runners.includes(a.id),
      })),
    };
  }, [snapshot, board]);

  const connectedClients = data.agents.filter((a) => a.mcpConfigured);
  const installedClients = data.agents.filter((a) => a.installed);
  const selectedCodeAgent = data.agents.find((a) => a.id === codeClient) ?? data.agents[0]!;
  const cursorAgent = data.agents.find((a) => a.id === 'cursor');

  const runConnect = async (agent: OnboardingAgentId | 'all') => {
    if (offline || busyTarget || !liveRpc) return;
    setBusyTarget(agent);
    setConnectFeedback(null);
    try {
      const res = await store.rpc<{ results: ConnectActionResult[]; snapshot: OnboardingSnapshot }>('onboarding.connect', {
        agent,
        hooks: true,
        skill: true,
      });
      if (res?.snapshot) setSnapshot(res.snapshot);
      setConnectFeedback({
        ok: res.results.some((r) => r.ok),
        results: res.results,
      });
      void store.refresh();
    } catch (err) {
      setConnectFeedback({ ok: false, results: [], error: (err as Error).message });
    } finally {
      setBusyTarget(null);
    }
  };

  return (
    <div className={styles.wrap}>
      <div className={styles.readiness} role="region" aria-label="Yardmaster setup readiness">
        <div className={styles.checkCard}>
          <div className={styles.checkHead}>
            <span className={styles.checkLabel}>Hub</span>
            <Badge size="sm" dot tone={offline ? 'danger' : 'success'}>{offline ? 'Offline' : 'Running'}</Badge>
          </div>
          <span className={styles.checkValue}>{data.version ? `v${data.version}` : 'Local hub'}</span>
          <span className={styles.checkDetail}>{plural(data.machinesOnline, 'machine', 'machines')} online</span>
        </div>

        <div className={styles.checkCard}>
          <div className={styles.checkHead}>
            <span className={styles.checkLabel}>Task runners</span>
            <Badge size="sm" dot tone={data.availableRunners.length > 0 ? 'success' : 'warning'}>
              {data.availableRunners.length > 0 ? 'Ready' : 'Needed'}
            </Badge>
          </div>
          <span className={styles.checkValue}>
            {data.availableRunners.length > 0 ? data.availableRunners.join(', ') : 'None detected'}
          </span>
          <span className={styles.checkDetail}>Execute background AI tasks in worktrees</span>
        </div>

        <div className={styles.checkCard}>
          <div className={styles.checkHead}>
            <span className={styles.checkLabel}>Editor MCP & hooks</span>
            <Badge size="sm" dot tone={connectedClients.length > 0 ? 'success' : 'neutral'}>
              {connectedClients.length > 0 ? `${connectedClients.length} connected` : 'Optional'}
            </Badge>
          </div>
          <span className={styles.checkValue}>
            {connectedClients.length > 0 ? connectedClients.map((a) => a.name).join(', ') : 'Not wired yet'}
          </span>
          <span className={styles.checkDetail}>
            {data.skillInstalled ? 'Agent skill installed' : 'Install MCP + file-lock hooks below'}
          </span>
        </div>

        <div className={styles.checkCard}>
          <div className={styles.checkHead}>
            <span className={styles.checkLabel}>Task repos</span>
            <Badge size="sm" dot tone={data.projectsCount > 0 ? 'success' : 'warning'}>
              {data.projectsCount > 0 ? 'Ready' : 'Add one'}
            </Badge>
          </div>
          <span className={styles.checkValue}>{plural(data.projectsCount, 'repo', 'repos')} registered</span>
          <span className={styles.checkDetail}>
            {data.projectsCount > 0 ? 'Ready for isolated worktree tasks' : 'Register any local git repo'}
          </span>
        </div>
      </div>

      <section className={styles.panel} aria-labelledby="agent-onboarding-h">
        <div className={styles.panelHead}>
          <div className={styles.panelCopy}>
            <h2 id="agent-onboarding-h" className={styles.panelTitle}>Agent & Yardmaster onboarding</h2>
            <p className={styles.panelDesc}>
              Choose the fastest way to wire your coding agents: paste one prompt into your agent, connect detected clients in one click, or copy exact config files.
            </p>
          </div>
          {liveRpc && installedClients.length > 0 && (
            <Button
              size="sm"
              variant="primary"
              loading={busyTarget === 'all'}
              disabled={offline || busyTarget !== null}
              onClick={() => { void runConnect('all'); }}
            >
              <Plug size={14} aria-hidden="true" />
              Connect all installed ({installedClients.length})
            </Button>
          )}
        </div>

        {connectFeedback && (
          <Alert
            tone={connectFeedback.error || !connectFeedback.ok ? 'warning' : 'success'}
            title={connectFeedback.error ? 'Connection failed' : 'Agent setup updated'}
            onDismiss={() => setConnectFeedback(null)}
          >
            {connectFeedback.error ? connectFeedback.error : (
              <>
                Restart open agent sessions to load the tools. In Codex, type /hooks and approve Yardmaster.
                <span className={styles.resultList} role="list">
                  {connectFeedback.results.map((r) => (
                    <span key={`${r.agent}:${r.detail}`} role="listitem" className={styles.resultItem}>
                      <strong>{r.agent}</strong>: {r.detail}
                    </span>
                  ))}
                </span>
              </>
            )}
          </Alert>
        )}

        <Tabs value={mode} onValueChange={(v) => setMode(v as Mode)}>
          <TabsList aria-label="Onboarding methods">
            <TabsTrigger value="prompt">
              <span className={styles.tabLabel}><Sparkles size={14} aria-hidden="true" />Prompt your agent</span>
            </TabsTrigger>
            <TabsTrigger value="connect">
              <span className={styles.tabLabel}><CheckCircle2 size={14} aria-hidden="true" />1-click & CLI</span>
            </TabsTrigger>
            <TabsTrigger value="code">
              <span className={styles.tabLabel}><Code2 size={14} aria-hidden="true" />Code onboarding</span>
            </TabsTrigger>
          </TabsList>

          <TabsContent value="prompt" className={styles.tabBody}>
            <p className={styles.note}>
              Paste this into any coding agent, in the folder of your project. It installs Yardmaster, connects the agents on this computer, and tells you what is left to do.
            </p>
            <CodeBlock code={data.snippets.agentPrompt} filename="Setup prompt" language="markdown" />
            {onAddProject && data.projectsCount === 0 && (
              <div className={styles.inlineActionRow}>
                <span>Want to register a folder from the dashboard right now?</span>
                <Button size="sm" variant="secondary" disabled={offline} onClick={onAddProject}>Add project</Button>
              </div>
            )}
          </TabsContent>

          <TabsContent value="connect" className={styles.tabBody}>
            <p className={styles.note}>
              Background AI tasks run automatically with any installed CLI runner. Connecting MCP and hooks also lets your interactive editor sessions fan out tasks and avoid file collisions.
            </p>
            <ul className={styles.agentList}>
              {data.agents.map((agent) => {
                const statusBadge = agent.mcpConfigured
                  ? { tone: 'success' as const, label: agent.hooksConfigured ? 'Connected + hooks' : 'MCP connected' }
                  : agent.installed
                    ? { tone: 'info' as const, label: 'Installed' }
                    : { tone: 'neutral' as const, label: 'Not installed' };
                return (
                  <li key={agent.id} className={styles.agentRow}>
                    <div className={styles.agentMain}>
                      <div className={styles.agentHead}>
                        <span className={styles.agentName}>{agent.name}</span>
                        <Badge size="sm" dot tone={statusBadge.tone}>{statusBadge.label}</Badge>
                        {agent.canRunTasks && <Badge size="sm" tone="neutral">Task runner</Badge>}
                      </div>
                      <span className={styles.agentMeta}>
                        {agent.installed ? agent.configPath : `Install: ${agent.setupHint}`}
                      </span>
                    </div>
                    <div className={styles.agentActions}>
                      {agent.cursorDeeplink && (
                        <a className={styles.deeplink} href={agent.cursorDeeplink}>
                          Open in Cursor
                          <ArrowUpRight size={13} aria-hidden="true" />
                        </a>
                      )}
                      <CopyButton value={agent.cliCommand} label={`Copy ${agent.cliCommand}`} />
                      {liveRpc && agent.installed && (
                        <Button
                          size="sm"
                          variant={agent.mcpConfigured ? 'ghost' : 'secondary'}
                          loading={busyTarget === agent.id}
                          disabled={offline || busyTarget !== null}
                          onClick={() => { void runConnect(agent.id); }}
                        >
                          {agent.mcpConfigured ? 'Reconnect' : 'Connect'}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
              <li className={styles.agentRow}>
                <div className={styles.agentMain}>
                  <div className={styles.agentHead}>
                    <span className={styles.agentName}>Local models (Ollama / OpenAI-compatible)</span>
                    <Badge size="sm" dot tone={data.localModelReady ? 'success' : 'neutral'}>
                      {data.localModelReady ? 'Ready' : 'Optional'}
                    </Badge>
                  </div>
                  <span className={styles.agentMeta}>
                    {data.localModelReady && data.localModelName
                      ? `Running with ${data.localModelName} ($0 API spend)`
                      : 'Run background AI tasks locally with zero API spend.'}
                  </span>
                </div>
                <div className={styles.agentActions}>
                  <CopyButton value="ym local configure" label="Copy ym local configure" />
                </div>
              </li>
            </ul>
            <CodeBlock code={data.snippets.quickCli} filename="One-line repo setup" language="bash" />
          </TabsContent>

          <TabsContent value="code" className={styles.tabBody}>
            <p className={styles.note}>
              Configure MCP servers, repository verification rules, or agent instructions directly in code so your team and CI share the exact same setup.
            </p>
            <div className={styles.pills} role="group" aria-label="Code onboarding snippets">
              <button type="button" className={styles.pill} aria-pressed={codeFormat === 'mcp'} onClick={() => setCodeFormat('mcp')}>
                MCP config
              </button>
              <button type="button" className={styles.pill} aria-pressed={codeFormat === 'repo'} onClick={() => setCodeFormat('repo')}>
                yardmaster.json
              </button>
              <button type="button" className={styles.pill} aria-pressed={codeFormat === 'agents_md'} onClick={() => setCodeFormat('agents_md')}>
                AGENTS.md
              </button>
              <button type="button" className={styles.pill} aria-pressed={codeFormat === 'cli'} onClick={() => setCodeFormat('cli')}>
                CLI & CI gate
              </button>
            </div>

            {codeFormat === 'mcp' && (
              <>
                <div className={styles.pills} role="group" aria-label="MCP client config">
                  {data.agents.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      className={styles.pill}
                      aria-pressed={codeClient === a.id}
                      onClick={() => setCodeClient(a.id)}
                    >
                      {a.name}
                    </button>
                  ))}
                </div>
                <CodeBlock
                  code={selectedCodeAgent.mcpSnippet}
                  filename={selectedCodeAgent.mcpSnippetFile}
                  language={selectedCodeAgent.mcpSnippet.trimStart().startsWith('{') ? 'json' : 'bash'}
                />
                {codeClient === 'cursor' && cursorAgent?.cursorDeeplink && (
                  <div className={styles.inlineActionRow}>
                    <span>Skip editing JSON manually — install the Yardmaster MCP server directly into Cursor:</span>
                    <a className={styles.deeplink} href={cursorAgent.cursorDeeplink}>
                      Install in Cursor
                      <ArrowUpRight size={13} aria-hidden="true" />
                    </a>
                  </div>
                )}
              </>
            )}

            {codeFormat === 'repo' && (
              <CodeBlock
                code={data.snippets.repoConfigJson}
                filename="yardmaster.json"
                language="json"
              />
            )}

            {codeFormat === 'agents_md' && (
              <CodeBlock
                code={data.snippets.agentsMd}
                filename="AGENTS.md (or CLAUDE.md)"
                language="markdown"
              />
            )}

            {codeFormat === 'cli' && (
              <>
                <CodeBlock
                  code={`# 1. Install Yardmaster CLI\n${data.snippets.installCli}\n\n# 2. Set up this computer and the project you are in\n${data.snippets.quickCli}`}
                  filename="Terminal"
                  language="bash"
                />
                <CodeBlock
                  code={data.snippets.ciWorkflow}
                  filename="Pre-push CI gate"
                  language="bash"
                />
              </>
            )}
          </TabsContent>
        </Tabs>
      </section>
    </div>
  );
}
