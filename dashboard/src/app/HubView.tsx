import { useEffect, useState, type ReactNode } from 'react';
import { Accordion } from '@/components/arc/accordion/accordion';
import { Alert } from '@/components/arc/alert/alert';
import { Badge, type BadgeTone } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { CodeBlock } from '@/components/arc/code-block/code-block';
import { ConfirmMorph } from '@/components/arc/confirm-morph/confirm-morph';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { RadioGroup } from '@/components/arc/radio-group/radio-group';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { Switch } from '@/components/arc/switch/switch';
import { ago, agoWords, clip, plural, shortTitle, tidyActivity, unknown, usd, when } from '@/lib/format';
import { go } from '@/lib/route';
import { canStop, HubError, linkOf } from '@/lib/store';
import type { Board, CleanItem, CleanPlan, Machine, MachineInvite, RegistryEntry } from '@/lib/types';
import { describeUses, type MachineUse } from '../../../src/machine-uses';
import { joinCommand, joinPrompt, UPDATE_JOINED } from '../../../src/onboarding-text';
import { useAction } from './action';
import { useHub, useNow, useStore } from './hub';
import styles from './HubView.module.css';

/** Machines, agent connections, spend and cleanup: housekeeping, kept off the work. */
export function HubView() {
  const board = useHub((s) => s.board);
  if (!board) return <Skeleton lines={8} label="Loading the hub" />;
  return (
    <div className={styles.hub}>
      <Spend />
      <Machines machines={board.machines} />
      <RemoteAccess />
      <LocalModels />
      <Connections />
      <Cleanup />
      <Licenses />
    </div>
  );
}

function Section({ id, title, children, description }: { id: string; title: string; description?: string; children: ReactNode }) {
  return (
    <section className={styles.section} aria-labelledby={id}>
      <div className={styles.sectionHead}>
        <h2 id={id} className={styles.heading}>{title}</h2>
        {description && <p className={styles.description}>{description}</p>}
      </div>
      {children}
    </section>
  );
}

function usageBreakdown(cost: Board['usageToday']) {
  if (!cost) return 'This hub does not provide a cost breakdown.';
  const { reported, estimated, mixed, local, unknown } = cost;
  const parts = [
    reported.runs && `${usd(reported.usd)} reported`,
    estimated.runs && `${usd(estimated.usd)} estimated`,
    mixed.runs && `${usd(mixed.usd)} from mixed sources`,
    local.runs && `${plural(local.runs, 'local run', 'local runs')} (compute unmetered)`,
    unknown.runs && (unknown.usd
      ? `${plural(unknown.runs, 'run', 'runs')} with incomplete data (${usd(unknown.usd)} tracked)`
      : plural(unknown.runs, 'unmeasured run', 'unmeasured runs')),
  ];
  return parts.filter(Boolean).join(' · ') || 'No runs or usage recorded today.';
}

function Spend() {
  const board = useHub((s) => s.board)!;
  const choice = useHub((s) => s.choice);
  const now = useNow(60_000);
  const out = board.budgetRunsOutAt;
  const budgetProject = board.dailyBudgetProject?.name
    ?? (choice ? board.projects.find((p) => p.id === choice)?.name : board.projects[0]?.name)
    ?? null;
  return (
    <Section id="spend-h" title="AI usage today">
      <div className={styles.card}>
        <p>
          <strong>{board.spentToday ? `${usd(board.spentToday)} tracked` : 'No spend recorded'}</strong>
          {' across the hub'}
          {board.dailyBudget != null && ` · ${usd(board.dailyBudget)} daily budget${budgetProject ? ` for ${budgetProject}` : ''}`}
        </p>
        <p className={styles.note}>{usageBreakdown(board.usageToday)}</p>
        <p className={styles.note}>
          {board.dailyBudget != null && `The daily budget shown applies to ${budgetProject ?? 'this project'} and controls when new tasks can start. `}
          Your provider handles billing separately.
        </p>
        {out && <p className={styles.note}>At the current pace, the budget may run out around {when(out, now)}.</p>}
      </div>
    </Section>
  );
}

interface CloudStatusView {
  enabled: boolean;
  connected: boolean;
  url: string | null;
  hubId: string | null;
  hasAccessCode: boolean;
  lastConnectedAt: number | null;
  lastError: string | null;
}

function RemoteAccess() {
  const store = useStore();
  const offline = useHub((s) => linkOf(s) === 'offline');
  const [cloud, setCloud] = useState<CloudStatusView | null | undefined>(undefined);
  const isLocal = typeof window !== 'undefined' && (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost');

  useEffect(() => {
    if (offline) return;
    let live = true;
    store.rpc<CloudStatusView>('cloud.status', {}).then(
      (res) => { if (live && res && typeof res === 'object') setCloud(res); },
      () => { if (live) setCloud((last) => last ?? null); /* Older hubs cannot say; the steps below still apply. */ },
    );
    return () => { live = false; };
  }, [store, offline]);

  return (
    <Section
      id="remote-h"
      title="Remote access"
      description="Open this dashboard on your phone or another computer."
    >
      <div className={styles.card}>
        <div className={styles.itemHead}>
          <span className={styles.name}>{cloud === undefined || (cloud?.url && cloud.enabled) ? 'Your dashboard link' : isLocal ? 'Only this computer can open the dashboard' : 'This device is paired'}</span>
          <RemoteState cloud={cloud} offline={offline} isLocal={isLocal} />
        </div>
        {cloud?.url && cloud.enabled && (
          <p><a className={styles.link} href={cloud.url} target="_blank" rel="noreferrer noopener">{cloud.url}</a></p>
        )}
        {cloud?.enabled && !cloud.connected && !offline && cloud.lastError && <p className={styles.note}>{cloud.lastError}</p>}
        <p className={styles.note}>
          The link opens at any time. Live data and work need your hub computer to be awake with Yardmaster running.
          To have both around the clock, run the hub on a computer that stays on, such as a home server or a VPS.
        </p>
        {cloud !== undefined && !cloud?.enabled && (cloud?.url
          ? <Command text="Turn it on again:" command="ym cloud setup" label="Copy setup command" />
          : <Command text="Connect your hub to your relay:" command="ym cloud setup --url https://YOUR-RELAY" label="Copy setup command" />)}
        <Command text="Add a phone or computer with a QR code and a link that work once:" command="ym cloud invite" label="Copy invite command" />
        <Command text="Choose or change an access code you can use again (12 characters or more):" command={'ym cloud code "..."'} label="Copy access code command" />
        <p className={styles.note}>
          Run these on your hub computer. A new access code does not sign out paired devices: see them with <code>ym dashboard devices</code> and
          remove one with <code>ym dashboard revoke</code>.
        </p>
      </div>
    </Section>
  );
}

function Command({ text, command, label }: { text: string; command: string; label: string }) {
  return (
    <div className={styles.connect}>
      <p>{text}</p>
      <span className={styles.command}><code>{command}</code><CopyButton value={command} label={label} iconOnly /></span>
    </div>
  );
}

/** What was read before the hub went away is history, so nothing here says On while the page is offline. */
function RemoteState({ cloud, offline, isLocal }: { cloud: CloudStatusView | null | undefined; offline: boolean; isLocal: boolean }) {
  const [tone, text]: [BadgeTone, string] = offline ? ['neutral', 'Unknown while offline']
    : cloud === undefined ? ['neutral', 'Checking']
      : cloud?.connected ? ['success', 'On']
        : cloud?.enabled ? ['warning', 'Reconnecting']
          : isLocal ? ['neutral', 'Off'] : ['success', 'On'];
  return <Badge size="sm" dot={!offline} tone={tone}>{text}</Badge>;
}

const PLATFORMS: Record<string, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };

function Machines({ machines }: { machines: Machine[] }) {
  return (
    <Section id="machines-h" title="Machines" description="Computers that run tasks for this hub.">
      {machines.length > 0
        ? <ul className={styles.group}>{machines.map((m) => <MachineRow key={m.id ?? m.name} machine={m} />)}</ul>
        : <p className={styles.description}>No machine has checked in yet. Run ym doctor on your hub computer.</p>}
      <AddMachine />
    </Section>
  );
}

function MachineRow({ machine: m }: { machine: Machine }) {
  const onlyAgents = !!m.may && !m.may.includes('work');
  const offline = useHub((s) => linkOf(s) === 'offline');
  const now = useNow(30_000);
  const low = m.diskFreeGb !== null && m.diskFreeGb !== undefined && m.diskFreeGb < 5;
  const used = m.worktreesGb ?? 0;
  const live = m.online && !offline;
  // While the hub is unreachable, a machine's last state is history, not a reading.
  const state: { tone: BadgeTone; text: string } = offline ? { tone: 'neutral', text: m.online ? 'Last reported online' : 'Last reported offline' }
    : m.may?.length === 0 ? { tone: 'neutral', text: 'Access ended' }
    : onlyAgents ? { tone: 'neutral', text: 'Runs no tasks' }
    : !m.online ? { tone: 'neutral', text: 'Offline' }
      : m.holding ? { tone: 'warning', text: 'Not starting work' } : { tone: 'success', text: 'Online' };
  const about = [m.platform && (PLATFORMS[m.platform] ?? m.platform), m.version && `Yardmaster ${m.version}`].filter(Boolean).join(' · ');
  return (
    <li className={styles.item}>
      <div className={styles.itemHead}>
        <span className={styles.name}>{m.name}</span>
        <Badge size="sm" dot={!offline} tone={state.tone}>{state.text}</Badge>
        {live && !onlyAgents && <span className={styles.meta}>{m.running ? `${m.running} of ${m.maxParallel} busy` : 'Idle'}</span>}
        {!m.online && !offline && m.lastSeenAt && <span className={styles.meta}>Last seen {agoWords(m.lastSeenAt, now)}</span>}
      </div>
      {about && <p className={styles.meta}>{about}</p>}
      {!onlyAgents && <p className={styles.meta}>{m.agents.length ? `${m.agents.join(', ')} · ${plural(m.maxParallel, 'task', 'tasks')} at a time` : 'No coding agents found. Install one there, such as Claude Code or Codex, and sign in to it.'}</p>}
      {!!m.may?.length && <p className={styles.meta}>May {describeUses(m.may)}.</p>}
      {m.may?.includes('agents') && <Elsewhere machine={m} />}
      {live && m.holding && <p className={styles.meta} data-low>New work waits: {m.holding}.</p>}
      {m.diskFreeGb !== null && m.diskFreeGb !== undefined && (
        <p className={styles.meta} data-low={(low && !m.holding) || undefined}>
          {m.diskFreeGb.toFixed(1)} GB free · worktrees use {used < 1 ? Math.round(used * 1000) + ' MB' : used.toFixed(1) + ' GB'}{low && m.holding === undefined ? ' · new work is on hold until more space is free' : ''}
        </p>
      )}
      {m.outdated && <Command text="Older than this hub. To update it, run this on that machine:" command={UPDATE_JOINED} label={`Copy update command for ${m.name}`} />}
    </li>
  );
}

/** Whether the owner is asked before work that an agent there adds runs on another computer. Changed only on the hub computer. */
function Elsewhere({ machine: m }: { machine: Machine }) {
  const store = useStore();
  const offline = useHub((s) => linkOf(s) === 'offline');
  const [set, run] = useAction();
  if (store.mode === 'device') return <p className={styles.meta}>{m.elsewhere ? 'Tasks its agents add may run on your other computers.' : 'Tasks its agents add run there, or wait for you.'}</p>;
  return (
    <>
      <Switch label="Let its agents use your other computers without asking you" checked={m.elsewhere === true} disabled={offline || set.status === 'pending'}
        onCheckedChange={(allow) => { void run(() => store.act('machine.elsewhere', { machineId: m.id, allow })); }} />
      {set.status === 'error' && <p className={styles.error} role="alert">{set.error}</p>}
    </>
  );
}

const USES: { value: string; label: string; description: string; may?: MachineUse[] }[] = [
  { value: 'both', label: 'Both', description: 'Runs queued work, and its agents use Yardmaster' },
  { value: 'work', label: 'Only run queued work', description: 'Its agents get no access', may: ['work'] },
  { value: 'agents', label: 'Only let its agents use Yardmaster', description: 'It runs no queued tasks', may: ['agents'] },
];

/** Joining lets a computer run code for this hub, so only the hub computer's own page can start it. */
function AddMachine() {
  const store = useStore();
  const offline = useHub((s) => linkOf(s) === 'offline');
  const now = useNow(5_000);
  const [invite, setInvite] = useState<MachineInvite | null>(null);
  const [use, setUse] = useState('both');
  const [create, runCreate] = useAction();
  const expired = invite !== null && now >= invite.invitation.expiresAt;
  const link = expired ? null : invite?.link;
  return (
    <div className={styles.card}>
      <h3 className={styles.name}>Add a machine</h3>
      <p className={styles.note}>
        Let another laptop, desktop, server or cloud sandbox run tasks for this hub, and let the coding agents on it use Yardmaster. It connects through your relay, so nothing needs an open port or a VPN.
      </p>
      {store.mode === 'device'
        ? <Command text="Only the hub computer can add machines. Run this there:" command="ym pair invite" label="Copy invite command" />
        : (
          <>
            {link && invite && (
              <div className={styles.cleanup}>
                <p>Paste this into a coding agent on the other machine:</p>
                <CodeBlock code={joinPrompt(link)} filename="Join prompt" language="text" />
                <p>Or run this there yourself, in your copy of the project:</p>
                <CodeBlock code={joinCommand(link)} filename="Run in a terminal" language="text" />
                <p className={styles.note}>
                  Keep the link private: whoever uses it first gets this access. It works once, until {new Date(invite.invitation.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}, and covers {invite.projects.map((p) => p.name).join(', ')}.{invite.invitation.may && ` That computer may ${describeUses(invite.invitation.may)}.`}
                </p>
              </div>
            )}
            {expired && <p className={styles.note} role="status">That link expired. Create a new one.</p>}
            {invite?.linkProblem && <Alert tone="warning" title="No join link yet">{invite.linkProblem}</Alert>}
            {create.status === 'error' && <p className={styles.error} role="alert">{create.error}</p>}
            <RadioGroup label="What may that computer do?" name="machine-use" options={USES} value={use} onValueChange={setUse} />
            <div className={styles.actions}>
              <Button variant="secondary" disabled={offline} loading={create.status === 'pending'}
                onClick={() => runCreate(async () => { const may = USES.find((u) => u.value === use)?.may; setInvite(await store.rpc<MachineInvite>('fleet.invite', may ? { may } : {})); })}>
                {link ? 'Create another link' : 'Create join link'}
              </Button>
            </div>
          </>
        )}
    </div>
  );
}

const STATE_TONE: Record<string, BadgeTone> = { stale: 'warning' };

/** Records the default view keeps: live work, and exits the hub could not confirm. */
const current = (e: RegistryEntry) => e.source !== 'run' || e.status === 'running' || e.exitUnconfirmed === true || ['lost', 'cleanup_failed'].includes(e.status ?? '') || (e.utilityChildren ?? []).length > 0;

function Connections() {
  const registry = useHub((s) => s.registry);
  const registryError = useHub((s) => s.registryError);
  const registryAt = useHub((s) => s.registryAt);
  const board = useHub((s) => s.board);
  const [all, setAll] = useState(false);
  const now = useNow(5000);
  const entries = (registry?.entries ?? []).filter((e) => all || current(e));
  const names = new Map([...(board?.active ?? []), ...(board?.attention ?? []), ...(board?.recentDone ?? []), ...(board?.recentCanceled ?? [])].map((t) => [t.id, shortTitle(t.title)]));
  const c = registry?.coverage ?? {};
  return (
    <Section id="agents-h" title="Agent connections">
      {registryError && (
        <Alert tone="warning" title="Connections could not refresh">
          {registry ? `Showing the list from ${ago(registryAt, now)}. ` : ''}{registryError} The page tries again with the next update.
        </Alert>
      )}
      <div className={styles.connect}>
        <p>Connect Claude Code, Codex, and other coding agents from your project folder:</p>
        <span className={styles.command}><code>ym connect all</code><CopyButton value="ym connect all" label="Copy command" iconOnly /></span>
        <Button size="sm" variant="secondary" onClick={() => go({ view: 'connections', project: null, task: null, entry: null, feature: null })}>
          Open setup guide
        </Button>
      </div>
      <Switch label="Include recent runs" checked={all} onCheckedChange={setAll} />
      {!registry && !registryError ? <Skeleton lines={3} label="Loading connections" />
        : entries.length === 0 ? <p className={styles.description}>No coding agents are connected yet. Run ym connect all in your project folder. Installing an agent does not connect it by itself.</p>
          : (
            <ul className={styles.group}>
              {entries.map((e) => <EntryRow key={e.id} entry={e} task={e.taskId ? names.get(e.taskId) ?? e.taskId : null} now={now} />)}
            </ul>
          )}
      <Accordion defaultOpen={-1} items={[{
        title: 'What this view can see',
        content: (
          <div className={styles.coverage}>
            <p>Managed: tasks started by Yardmaster. Observed: connected coding agent sessions. Stale: the last update is old. Unconnected: installed on a machine, but not connected to the hub. A recent check-in does not prove a process is still running.</p>
            <p>Unavailable signals: {(c.unknownSignals ?? []).join(', ') || 'none reported'}.{c.sessionsTruncated || c.machinesTruncated ? ' The inventory is truncated; this is not a complete list.' : ''} Recent run history is limited to {unknown(c.historyLimit)} records.</p>
          </div>
        ),
      }]} />
    </Section>
  );
}

function EntryRow({ entry: e, task, now }: { entry: RegistryEntry; task: string | null; now: number }) {
  const store = useStore();
  const state = useHub((s) => s);
  const offline = linkOf(state) === 'offline';
  const [stop, runStop] = useAction();
  const stoppable = !!e.taskId && e.capabilities?.requestStop === true && canStop(state, e.taskId) && !offline;
  return (
    <li className={styles.item} data-state={e.state}>
      <div className={styles.itemHead}>
        <span className={styles.name}>{unknown(e.agent)}</span>
        <Badge size="sm" tone={STATE_TONE[e.state] ?? 'neutral'}>{e.state}</Badge>
      </div>
      <p className={styles.meta}>{[unknown(e.machineName || e.machineId), e.model, e.role].filter(Boolean).join(' · ')}</p>
      <p className={styles.meta}>{unknown(e.status)} · {unknown(e.freshness)} · {offline ? 'last reported' : 'last seen'} {ago(e.lastSeenAt, now)}</p>
      {task && <p className={styles.meta}>{clip(task, 120)}</p>}
      {e.lastActivity && <p className={styles.meta}>{clip(tidyActivity(e.lastActivity), 150)}</p>}
      {stop.status === 'error' && <p className={styles.error} role="alert">{stop.error}</p>}
      <div className={styles.actions}>
        <Button size="sm" variant="secondary" aria-label={`Open ${unknown(e.agent)} on ${unknown(e.machineName || e.machineId)}`} onClick={() => go({ view: 'system', task: null, entry: e.id })}>Open</Button>
        {stoppable && <Button size="sm" variant="secondary" loading={stop.status === 'pending'} onClick={() => runStop(() => store.requestStop(e.taskId!))}>{stop.status === 'done' ? 'Stop requested' : 'Request stop'}</Button>}
      </div>
    </li>
  );
}

interface LocalModelStatusView {
  enabled: boolean;
  provider?: string;
  endpoint?: string;
  reachable?: boolean;
  models?: string[];
  settings?: { models?: { cheap?: string; standard?: string; strong?: string } };
  error?: string | null;
}

function LocalModels() {
  const store = useStore();
  const offline = useHub((s) => linkOf(s) === 'offline');
  const [status, setStatus] = useState<LocalModelStatusView | null>(null);
  useEffect(() => {
    if (offline) return;
    let live = true;
    store.rpc<LocalModelStatusView>('local.status', {}).then(
      (res) => { if (live && res && typeof res === 'object') setStatus(res); },
      () => { /* Older hubs or hubs without local.status simply omit this section. */ },
    );
    return () => { live = false; };
  }, [store, offline]);
  if (!status) return null;
  const tone: BadgeTone = !status.enabled ? 'neutral' : status.reachable ? 'success' : 'warning';
  const badgeText = !status.enabled ? 'Off' : status.reachable ? 'Ready' : 'Unreachable';
  const configuredModel = status.settings?.models?.standard || status.settings?.models?.strong || status.settings?.models?.cheap || null;
  return (
    <Section id="local-models-h" title="Local models" description="Run tasks with zero API spend using a local OpenAI-compatible or Ollama server.">
      <div className={styles.card}>
        <div className={styles.itemHead}>
          <span className={styles.name}>{configuredModel || (status.enabled ? 'Auto-detect model' : 'Not configured')}</span>
          <Badge size="sm" dot tone={tone}>{badgeText}</Badge>
          {status.provider && <span className={styles.meta}>{status.provider}</span>}
        </div>
        {status.enabled ? (
          <p className={styles.note}>
            {status.endpoint ? `Endpoint: ${status.endpoint}. ` : ''}
            {status.error ? status.error : status.models?.length ? `${plural(status.models.length, 'model', 'models')} available.` : 'Configure with ym local configure.'}
          </p>
        ) : (
          <p className={styles.note}>Opt-in. Run <code>ym local configure</code> on the hub to connect Ollama or a local OpenAI-compatible server.</p>
        )}
      </div>
    </Section>
  );
}

/** The notices the bundled code's licenses ask to travel with it, served by this hub. */
function Licenses() {
  return (
    <Section id="licenses-h" title="Licenses">
      <p className={styles.description}>
        This page is built with open source code and fonts, each under its own license.{' '}
        <a className={styles.link} href="/licenses" target="_blank" rel="noreferrer">Read the third-party notices</a>{' '}
        here, or print them with ym licenses.
      </p>
    </Section>
  );
}

function formatBytes(bytes: number): string {
  return bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + ' GB' : Math.round(bytes / 1e6) + ' MB';
}

function cleanTargetLabel(item: CleanItem): string | null {
  if (item.kind === 'events') return item.project ? `${item.project} events` : 'Hub events';
  const raw = item.target?.trim();
  if (!raw) return item.kind ?? null;
  if (item.kind === 'branch') return raw;
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  const leaf = parts.at(-1) ?? raw;
  if (item.kind === 'artifacts') {
    if (item.worktree && raw.startsWith(item.worktree)) {
      const wtLeaf = item.worktree.split(/[\\/]+/).filter(Boolean).at(-1);
      const rel = raw.slice(item.worktree.length).replace(/^[\\/]+/, '');
      if (wtLeaf && rel) return `${wtLeaf}/${rel}`;
    }
    return parts.length >= 2 ? `${parts.at(-2)}/${leaf}` : leaf;
  }
  if (item.kind === 'prune') return item.project ? `${item.project} worktree records` : leaf;
  if (item.project && leaf !== item.project) return `${item.project} / ${leaf}`;
  return leaf;
}

/** Disambiguate colliding short labels with their full target so every row names what will be touched. */
function cleanItemLabels(items: CleanItem[]): (string | null)[] {
  const short = items.map(cleanTargetLabel);
  const counts = new Map<string, number>();
  for (const label of short) if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  return items.map((item, i) => {
    const label = short[i] ?? null;
    if (label && (counts.get(label) ?? 0) > 1 && item.target?.trim()) return item.target.trim();
    return label;
  });
}

function Cleanup() {
  const store = useStore();
  const scope = useHub((s) => s.choice) || null;
  const offline = useHub((s) => linkOf(s) === 'offline');
  const [checked, setChecked] = useState<{ plan: CleanPlan; scope: string | null } | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [check, runCheck] = useAction();
  // No new check while a clean-up is out: the clean-up's result would hide the newer plan.
  const [cleaning, setCleaning] = useState(false);
  useEffect(() => { setChecked(null); setResult(null); setRunError(null); }, [scope]);
  const plan = checked?.scope === scope ? checked.plan : null;
  const read = () => runCheck(async () => {
    setResult(null);
    setRunError(null);
    const next = await store.rpc<CleanPlan>('clean.plan', scope ? { projectId: scope } : {});
    setChecked({ plan: next, scope });
  });
  const freed = plan ? plan.remove.reduce((n, i) => n + (i.bytes || 0), 0) : 0;
  const removeLabels = plan ? cleanItemLabels(plan.remove) : [];
  const keepLabels = plan ? cleanItemLabels(plan.keep) : [];
  return (
    <Section id="clean-h" title="Cleanup" description="Old copies of your code, merged branches, and expired reserved files can be removed. Copies with uncommitted changes and work that was never merged are always kept.">
      <div className={styles.cleanup}>
        {check.status === 'error' && <p className={styles.error} role="alert">{check.error}</p>}
        {runError && <p className={styles.error} role="alert">{runError}</p>}
        {result && <p role="status">{result}</p>}
        {plan && !result && (
          <div className={styles.plan}>
            <p>{plan.remove.length ? `${plural(plan.remove.length, 'item', 'items')} can be removed${freed > 1e6 ? `, freeing about ${formatBytes(freed)}` : ''}.` : 'Nothing to remove.'}</p>
            {plan.remove.length > 0 && (
              <ul>
                {plan.remove.map((i, n) => (
                  <li key={`${i.kind ?? ''}:${i.target ?? ''}:${n}`}>
                    {removeLabels[n] && <strong className={styles.cleanTarget} title={i.target}>{removeLabels[n]}</strong>}
                    {removeLabels[n] ? ': ' : ''}
                    {i.reason}
                    {i.bytes != null && i.bytes >= 1e6 ? ` (${formatBytes(i.bytes)})` : ''}
                  </li>
                ))}
              </ul>
            )}
            {plan.keep.length > 0 && (
              <>
                <p>Kept on purpose ({plan.keep.length}):</p>
                <ul>
                  {plan.keep.map((i, n) => (
                    <li key={`${i.kind ?? ''}:${i.target ?? ''}:${n}`}>
                      {keepLabels[n] && <strong className={styles.cleanTarget} title={i.target}>{keepLabels[n]}</strong>}
                      {keepLabels[n] ? ': ' : ''}
                      {i.reason}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
        <div className={styles.actions}>
          <Button variant="secondary" disabled={offline || cleaning} loading={check.status === 'pending'} onClick={read}>{plan ? 'Check again' : 'Check what can be removed'}</Button>
          {plan && plan.remove.length > 0 && !result && (
            <ConfirmMorph label="Clean up now" prompt={`Remove ${plural(plan.remove.length, 'item', 'items')}?`} confirmLabel="Remove" cancelLabel="Keep them" pendingLabel="Removing" doneLabel="Removed" disabled={offline}
              onConfirm={async () => {
                setRunError(null);
                setCleaning(true);
                try {
                  const params: { projectId?: string; planId?: string } = {};
                  if (checked?.scope) params.projectId = checked.scope;
                  if (plan.planId) params.planId = plan.planId;
                  const r = await store.rpc<{ removed: unknown[]; failed: unknown[] }>('clean.run', params);
                  setResult(`Removed ${plural(r.removed.length, 'item', 'items')}${r.failed.length ? `; kept ${r.failed.length} that changed since the check` : ''}.`);
                } catch (err) {
                  setRunError((err as Error).message);
                  if (!(err instanceof HubError && err.network)) setChecked(null);
                  throw err;
                } finally {
                  setCleaning(false);
                }
              }} />
          )}
        </div>
      </div>
    </Section>
  );
}
