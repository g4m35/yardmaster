import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Badge, type BadgeTone } from '@/components/arc/badge/badge';
import { Button } from '@/components/arc/button/button';
import { CodeBlock } from '@/components/arc/code-block/code-block';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/arc/tabs/tabs';
import { Textarea } from '@/components/arc/textarea/textarea';
import { hasNeedAction, NATIVE_GUIDANCE, takesGuidance, type NeedItem, type WorkLists } from '@/lib/derive';
import { clearSent, takeDraft, useDraft } from '@/lib/drafts';
import { featureOfTask } from '@/lib/features';
import { clip, clock, costOf, elapsed, LABEL, phaseOf, roughAgo, shortQuoted, shortTitle, tidyPaths, usd } from '@/lib/format';
import { chosenPanel, choosePanel, type Panel } from '@/lib/panels';
import { printable } from '@/lib/printable';
import { routeHash } from '@/lib/route';
import { canStop, linkOf } from '@/lib/store';
import type { TaskDetail, TaskRecord } from '@/lib/types';
import { useAction } from './action';
import { ChangeView, useChangeCount } from './ChangeView';
import { DeviceEvidenceView } from './DeviceEvidence';
import { useFeatures, useHub, useNow, useStore } from './hub';
import { AgreePlace, Answer, Approve, CancelTask, KIND, Retry } from './NeedRow';
import styles from './TaskDetail.module.css';

const TONE: Partial<Record<TaskRecord['status'], BadgeTone>> = { done: 'success', failed: 'danger', needs_human: 'warning', ready: 'info' };
const NATIVE_RETRY = 'Your coding agent session holds this task. Make the change there. Choose Try again, then take the task again by its id and submit it again.';

/** Where a task opens: where the owner left it, otherwise where its state makes the answer. */
export function defaultPanel(t: TaskRecord): Panel {
  if (t.status === 'running' || t.status === 'verifying') return 'happened';
  if (t.status === 'queued') return 'details';
  // Work stopped for changing other files is repaired in the change; anything else stopped is explained by what happened.
  if (t.status === 'needs_human' || t.status === 'failed') return /Changed files outside its (?:declared scope|allowed list)/.test(t.last_error ?? '') ? 'change' : 'happened';
  return 'change';
}

export function TaskDetailView({ id, lists }: { id: string; lists: WorkLists | null }) {
  const detail = useHub((s) => s.detail);
  const data = detail?.id === id ? detail.data : null;
  const error = detail?.id === id ? detail.error : null;
  if (!data) {
    return error ? <Alert tone="danger" title="This task could not load">{error}</Alert> : <Skeleton lines={6} label="Loading the task" />;
  }
  return <Loaded data={data} error={error} need={lists?.needs.find((n) => n.id === id) ?? null} />;
}

function Loaded({ data, error, need }: { data: TaskDetail; error: string | null; need: NeedItem | null }) {
  const t = data.task;
  const now = useNow(1000);
  const board = useHub((s) => s.board);
  const [panel, setPanel] = useState<Panel>(() => chosenPanel(t.id) ?? defaultPanel(t));
  // A different task in the same panel (J and K) opens where that task was left.
  const shownFor = useRef(t.id);
  if (shownFor.current !== t.id) { shownFor.current = t.id; setPanel(chosenPanel(t.id) ?? defaultPanel(t)); }
  const run = [...data.runs].reverse().find((r) => r.role !== 'review') ?? data.runs.at(-1);
  const phase = phaseOf({ ...t, phase: run?.phase, waiting: data.waiting });
  const project = board?.projects.find((p) => p.id === t.project_id)?.name;
  const live = t.status === 'running' || t.status === 'verifying';
  const touched = run?.touched ?? [];
  const count = useChangeCount(t, touched);
  const choose = (next: string) => { choosePanel(t.id, next as Panel); setPanel(next as Panel); };

  return (
    <div className={styles.detail}>
      <div className={styles.status}>
        <Badge tone={TONE[t.status] ?? 'neutral'} dot={live}>{t.status === 'ready' ? phase : LABEL[t.status]}</Badge>
        {phase && t.status !== 'ready' && <span>{phase}</span>}
        {live && t.started_at && <span className={styles.num}>{elapsed(t.started_at, now)} so far</span>}
        {t.status === 'ready' && t.ready_at && <span className={styles.num}>ready {roughAgo(t.ready_at, now)}</span>}
        <span className={styles.num}>{costOf(t.cost_usd, t.budget_usd) || usd(0) + (t.budget_usd ? ' of $' + t.budget_usd : '')}</span>
      </div>
      {shortTitle(t.title) !== t.title.replace(/\s+/g, ' ').trim() && <p className={styles.fullTitle}>{t.title}</p>}
      <p className={styles.crumb}>{[project, t.id].filter(Boolean).join(' / ')}</p>
      {error && <Alert tone="warning" title="This task could not refresh">{error} Showing what it reported last.</Alert>}
      {t.status === 'ready' && data.waiting && <Alert tone="warning" title={phase}>{data.waiting}</Alert>}
      <Decision data={data} need={need} onRead={() => choose('change')} />
      <Tabs value={panel} onValueChange={choose}>
        <TabsList aria-label="Task sections">
          <TabsTrigger value="change">Change{count ? <span className={styles.tabCount}>{count}</span> : null}</TabsTrigger>
          <TabsTrigger value="happened">What happened</TabsTrigger>
          <TabsTrigger value="details">Details</TabsTrigger>
        </TabsList>
        <TabsContent value="change"><ChangeView task={t} touched={touched} active={panel === 'change'} /></TabsContent>
        <TabsContent value="happened"><Happened data={data} active={panel === 'happened'} /></TabsContent>
        <TabsContent value="details"><Details data={data} /></TabsContent>
      </Tabs>
    </div>
  );
}

/**
 * The decision this task is waiting for, at the top: the same actions the Needs you list offers. A stopped task takes
 * new instructions as the note on Try again, one call; guidance as its own call is for work that is queued or running.
 */
function Decision({ data, need, onRead }: { data: TaskDetail; need: NeedItem | null; onRead: () => void }) {
  const t = data.task;
  const offline = useHub((s) => linkOf(s) === 'offline');
  const item: NeedItem | null = need ?? (t.status === 'needs_human' || t.status === 'failed' || t.status === 'canceled' || (t.status === 'ready' && t.attention)
    ? { id: t.id, title: t.title, status: t.status, kind: t.status === 'ready' ? 'approval' : t.place_pending && t.status === 'needs_human' ? 'place' : 'failure', why: t.attention ?? t.last_error ?? '', question: null }
    : null);
  if (!item) return t.status === 'done' ? null : <Steer task={t} />;
  const native = Boolean(t.native_handoff || item.native);
  const current = { ...item, status: t.status, native, headSha: t.head_sha };
  const answers = item.kind === 'question' && takesGuidance(current) && takesGuidance(item);
  const mustRetry = t.status === 'failed' || t.status === 'canceled';
  const note = native ? (mustRetry ? NATIVE_RETRY : takesGuidance({ status: t.status }) ? NATIVE_GUIDANCE : null) : null;
  return (
    <section className={styles.decision} aria-label="Decision">
      {!answers && item.kind !== 'approval' && <p className={styles.kind}>{item.status === 'failed' ? 'Failed' : KIND[item.kind].label}</p>}
      {answers ? <Answer item={item} primary disabled={offline} />
        : item.kind === 'approval' ? <Approve item={current} primary disabled={offline} />
        : item.kind === 'place' ? <AgreePlace item={current} primary disabled={offline} prompt={t.prompt} files={t.scope} />
          : !hasNeedAction(current)
            ? <p className={styles.prose}>{item.question}</p>
            : <Retry item={current} primary disabled={offline} onReview={onRead} />}
      {!answers && item.kind !== 'approval' && note && <p className={styles.note}>{note}</p>}
    </section>
  );
}

/** Work in progress: guidance while the hub acts on it, a stop when the hub can request one, and cancel. */
function Steer({ task: t }: { task: TaskRecord }) {
  const store = useStore();
  const state = useHub((s) => s);
  const offline = linkOf(state) === 'offline';
  const [stop, runStop] = useAction();
  const running = t.status === 'running' || t.status === 'verifying';
  const stoppable = running && canStop(state, t.id) && !offline;
  return (
    <section className={styles.decision} aria-label={takesGuidance(t) ? 'Guide this task' : 'Task actions'}>
      <Guidance task={t} disabled={offline}>
        {stoppable && <Button variant="secondary" loading={stop.status === 'pending'} onClick={() => runStop(() => store.requestStop(t.id))}>{stop.status === 'done' ? 'Stop requested' : 'Request stop'}</Button>}
        <CancelTask id={t.id} disabled={offline} />
      </Guidance>
      {stop.status === 'error' && <p className={styles.error} role="alert">{stop.error}</p>}
      {stop.status === 'done' && <p className={styles.note} role="status">Stop requested. Waiting for the coding agent to confirm it has stopped.</p>}
    </section>
  );
}

const GUIDANCE: Partial<Record<TaskRecord['status'], { label: string; help: string; send: string }>> = {
  queued: { label: 'Guidance for this task', help: 'The agent reads this when it starts.', send: 'Save guidance' },
  running: { label: 'Redirect the agent', help: 'The agent restarts now with this and keeps its work so far.', send: 'Redirect now' },
  verifying: { label: 'Redirect the agent', help: 'The agent restarts now with this and keeps its work so far.', send: 'Redirect now' },
};

/** One box and one call (task.control redirect). In a state the hub does not act on, only the other actions show. */
function Guidance({ task: t, disabled, children }: { task: TaskRecord; disabled: boolean; children?: ReactNode }) {
  const store = useStore();
  const key = 'guide:' + t.id;
  const [text, setText] = useDraft(key);
  const [send, runSend] = useAction();
  const copy = takesGuidance(t) ? GUIDANCE[t.status] : undefined;
  const submit = () => {
    const sent = takeDraft(key);
    return runSend(async () => {
      await store.act('task.control', { id: t.id, action: 'redirect', note: sent.text.trim(), by: 'dashboard' });
      clearSent(sent);
    });
  };
  return (
    <>
      {copy && (
        <Textarea label={copy.label} data-note={t.id} value={text} rows={2} maxLength={4000} description={copy.help}
          placeholder="For example: use the existing date helper instead of adding a library"
          onChange={(e) => setText(e.target.value)} />
      )}
      {t.native_handoff && takesGuidance({ status: t.status }) && <p className={styles.note}>{NATIVE_GUIDANCE}</p>}
      {copy && send.status === 'error' && <p className={styles.error} role="alert">{`The guidance was not sent. ${send.error}`}</p>}
      <div className={styles.actions}>
        {copy && (
          <Button variant="secondary" disabled={disabled || !text.trim()} loading={send.status === 'pending'} onClick={submit}>
            {send.status === 'done' && !text ? 'Guidance sent' : copy.send}
          </Button>
        )}
        {children}
      </div>
    </>
  );
}

/** What the agent says it did, its activity log, and the task's history, in one column. */
function Happened({ data, active }: { data: TaskDetail; active: boolean }) {
  const store = useStore();
  const t = data.task;
  const [log, setLog] = useState<string | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let inFlight = false;
    const read = async () => {
      if (document.hidden || inFlight) return;
      inFlight = true;
      try { const text = await store.rpc<string>('task.logs', { id: t.id, lines: 300 }); if (!stopped) { setLog(tidyPaths(text, t.worktree)); setLogError(null); } }
      catch (e) { if (!stopped) setLogError((e as Error).message); }
      finally { inFlight = false; }
    };
    void read();
    // A paired device spends its relay's daily allowance with every read.
    const timer = setInterval(read, store.mode === 'device' ? 4000 : 2000);
    return () => { stopped = true; clearInterval(timer); };
  }, [store, t.id, t.worktree, active]);
  const history = (data.events ?? []).slice(-12).reverse();
  return (
    <div className={styles.panel}>
      {t.summary && (
        <section className={styles.block} aria-labelledby="said-h">
          <h3 id="said-h" className={styles.blockTitle}>What the agent says it did</h3>
          <p className={styles.prose}>{t.summary}</p>
        </section>
      )}
      <section className={styles.block} aria-labelledby="log-h">
        <h3 id="log-h" className={styles.blockTitle}>Activity</h3>
        <p className={styles.logNote}>Times are from the computer that ran the task.</p>
        {logError && <p className={styles.error} role="alert">Activity could not load. {logError}</p>}
        {log === null && !logError ? <Skeleton lines={4} label="Loading activity" /> : <pre className={styles.log} aria-label="Activity log">{log || 'No activity yet.'}</pre>}
      </section>
      <section className={styles.block} aria-labelledby="history-h">
        <h3 id="history-h" className={styles.blockTitle}>History</h3>
        {history.length ? (
          <ol className={styles.history}>
            {history.map((e) => <li key={e.id}><time dateTime={new Date(e.ts).toISOString()} className={styles.num}>{clock(e.ts)}</time><span>{shortQuoted(e.message)}</span></li>)}
          </ol>
        ) : <p className={styles.note}>Nothing recorded yet.</p>}
      </section>
    </div>
  );
}

const REQUEST_PREVIEW_CHARS = 4000;

function FullRequest({ prompt }: { prompt: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = prompt.length > REQUEST_PREVIEW_CHARS;
  const shown = long && !expanded ? clip(prompt, REQUEST_PREVIEW_CHARS) : prompt;
  return (
    <section className={styles.block} aria-labelledby="request-h">
      <div className={styles.blockHead}>
        <h3 id="request-h" className={styles.blockTitle}>Full request</h3>
        <CopyButton value={prompt} label="Copy full request" />
      </div>
      <p className={styles.prose}>{shown}</p>
      {long && (
        <div className={styles.requestActions}>
          <Button size="sm" variant="secondary" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ? 'Show less' : `Show full request (${prompt.length.toLocaleString()} characters)`}
          </Button>
        </div>
      )}
    </section>
  );
}

/** The feature this task is a piece of, when the board links it and the feature list names it. */
function PartOf({ taskId }: { taskId: string }) {
  const board = useHub((s) => s.board);
  const list = useFeatures((s) => s.list);
  const row = board ? [...board.active, ...board.attention, ...board.recentDone, ...(board.recentCanceled ?? [])].find((r) => r.id === taskId) : undefined;
  const feature = featureOfTask(list, taskId, row?.featureId);
  if (!feature?.named) return null;
  return (
    <div className={styles.fact}>
      <dt>Part of</dt>
      <dd><a className={styles.link} href={routeHash({ view: 'overview', feature: feature.id, task: null, entry: null })}>{feature.name}</a></dd>
    </div>
  );
}

function Details({ data }: { data: TaskDetail }) {
  const t = data.task;
  const run = [...data.runs].reverse().find((r) => r.role !== 'review') ?? data.runs.at(-1);
  const reviews = data.runs.filter((r) => r.role === 'review' && r.verdict).map((r) => {
    try { return `${r.agent}: ${(JSON.parse(r.verdict!) as { verdict?: string }).verdict === 'approve' ? 'approved' : 'asked for changes'}`; } catch { return null; }
  }).filter(Boolean);
  const facts: [string, string][] = ([
    data.waiting ? ['Waiting on', data.waiting] : null,
    ['Agent', run ? [run.agent, run.model, run.effort ? run.effort + ' effort' : ''].filter(Boolean).join(' · ') : t.agent || 'Picked when it starts'],
    t.started_at ? ['Time', `Started ${clock(t.started_at)}` + (t.finished_at ? `, finished ${clock(t.finished_at)}` : '')] : null,
    ['Cost', (costOf(t.cost_usd, t.budget_usd) || '$0' + (t.budget_usd ? ' of $' + t.budget_usd : '')) + (run?.usage_provenance === 'unknown' ? ' (usage unknown)' : run?.cost_estimated ? ' (estimated)' : '')],
    ['Attempt', `${t.attempts} of ${t.max_attempts}`],
    reviews.length ? ['Reviews', reviews.join(' · ')] : null,
    t.scope.length ? ['Files', printable(t.scope.join(', ')) + (t.scope_inferred ? ' (guessed from the request)' : '')] : null,
    data.deps.length ? ['After', data.deps.map((x) => `${shortTitle(x.title, 60)} (${LABEL[x.status]})`).join(', ')] : null,
    t.policies?.length ? ['Rules', t.policies.join(', ')] : null,
    t.race_group ? ['Race', 'Several agents are trying this; the first verified result wins'] : null,
    run?.lessons?.length ? ['Briefed with', `${run.lessons.length} lesson(s) from earlier work`] : null,
    ['Task', t.id],
    t.branch ? ['Branch', t.branch] : null,
    t.head_sha ? ['Commit', t.head_sha] : null,
    t.base_sha ? ['Started from', t.base_sha] : null,
    t.worktree ? ['Working copy', t.worktree] : null,
  ] as ([string, string] | null)[]).filter((f): f is [string, string] => !!f);
  const prompt = t.prompt && t.prompt !== shortTitle(t.title) ? t.origin_machine ? printable(t.prompt) : t.prompt : null;
  return (
    <div className={styles.panel}>
      <dl className={styles.facts}><PartOf taskId={t.id} />{facts.map(([k, v]) => <div key={k} className={styles.fact}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      {prompt && <FullRequest key={t.id} prompt={prompt} />}
      {t.branch && t.base_sha
        ? <section className={styles.block} aria-labelledby="cmd-h"><h3 id="cmd-h" className={styles.blockTitle}>Read the exact change in your project</h3><CodeBlock code={`git diff ${t.base_sha.slice(0, 12)}...${t.branch}`} language="bash" /></section>
        : !t.branch ? <p className={styles.note}>No branch yet. It gets one when an agent starts.</p> : null}
      <DeviceEvidenceView items={data.devices} />
    </div>
  );
}
