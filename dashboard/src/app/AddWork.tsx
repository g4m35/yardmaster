import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Accordion } from '@/components/arc/accordion/accordion';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import { Dialog, DialogClose, DialogContent } from '@/components/arc/dialog/dialog';
import { Input } from '@/components/arc/input/input';
import { RadioGroup } from '@/components/arc/radio-group/radio-group';
import { Select } from '@/components/arc/select/select';
import { Textarea } from '@/components/arc/textarea/textarea';
import { pauseView } from '@/lib/derive';
import { clearSent, takeDraft, useDraft, type Sent } from '@/lib/drafts';
import { featuresOf } from '@/lib/features';
import { shortTitle } from '@/lib/format';
import { go } from '@/lib/route';
import { linkOf } from '@/lib/store';
import { FEATURE_NAME_MAX, FEATURE_OUTCOME_MAX, featureNameKey } from '../../../src/features-types';
import { mainRegion, useReturnFocus } from './focus';
import { useFeatures, useHub, useStore } from './hub';
import styles from './AddWork.module.css';

const TIERS = [
  { value: 'auto', label: 'Let it decide', description: 'Picks speed and quality from the request' },
  { value: 'cheap', label: 'Cheapest', description: 'Small fixes, docs' },
  { value: 'standard', label: 'Balanced', description: 'Most features' },
  { value: 'strong', label: 'Best quality', description: 'Tricky or risky work' },
];
const AGENT_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  cursor: 'Cursor Agent',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  local: 'Local model',
};
const SOON = 'now';
const AUTO_AGENT = '__auto';
const ANY_COMPUTER = '__any';
const DRAFT = 'add:text';
const DRAFT_PROOF = 'add:proof';
const NO_FEATURE = '__none';
const NEW_FEATURE = '__new';

type Result = { kind: 'idle' } | { kind: 'pending' } | { kind: 'queued'; id: string; title: string; sent: Sent; sentProof: Sent }
  | { kind: 'duplicate'; id?: string; title: string } | { kind: 'error'; message: string };

const LAST_PROJECT = 'ym-last-task-project';
const lastProject = () => { try { return localStorage.getItem(LAST_PROJECT) ?? ''; } catch { return ''; } };
const rememberProject = (id: string) => { try { localStorage.setItem(LAST_PROJECT, id); } catch { /* Settings are a convenience; private windows may refuse them. */ } };
/** More than this many projects no longer fit as buttons. */
const PROJECT_BUTTONS = 8;

/** The project a request names, when it names exactly one. */
export function projectNamed<P extends { name: string }>(text: string, projects: readonly P[]): P | null {
  const words = (value: string) => ` ${value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  const said = words(text), named = projects.filter((p) => said.includes(words(p.name)));
  return named.length === 1 ? named[0]! : null;
}

/**
 * Two questions: what should be done, and how the owner will tell that it worked. Everything else has a good default
 * behind "More choices". The result shows in place; nothing relies on a toast.
 */
export function AddWork({ open, onOpenChange, projectId }: { open: boolean; onOpenChange: (open: boolean) => void; projectId?: string }) {
  const store = useStore();
  const board = useHub((s) => s.board);
  const offline = useHub((s) => linkOf(s) === 'offline');
  const [text, setText] = useDraft(DRAFT);
  const [proof, setProof] = useDraft(DRAFT_PROOF);
  const [files, setFiles] = useState('');
  const [tier, setTier] = useState('auto');
  const [agent, setAgent] = useState(AUTO_AGENT);
  const [on, setOn] = useState(ANY_COMPUTER);
  const [after, setAfter] = useState(SOON);
  const [dependencies, setDependencies] = useState<{ scope: string | null; items: { id: string; title: string }[] }>();
  const [dependencyError, setDependencyError] = useState(false);
  const [project, setProject] = useState('');
  const [featureChoice, setFeatureChoice] = useState(NO_FEATURE);
  const [featureName, setFeatureName] = useState('');
  const [outcome, setOutcome] = useState('');
  const [result, setResult] = useState<Result>({ kind: 'idle' });
  const [problem, setProblem] = useState<'request' | 'project' | 'feature' | null>(null);
  const requestField = useRef<HTMLTextAreaElement>(null);
  const projectField = useRef<HTMLButtonElement>(null);
  const featureField = useRef<HTMLInputElement>(null);
  const viewButton = useRef<HTMLButtonElement>(null);
  const projects = board?.projects ?? [];
  const fixed = projectId ?? store.actionProject;
  // Chosen by hand first, then the one the request names, then the one used last.
  const target = projects.find((p) => p.id === (fixed ?? project)) ?? projectNamed(text, projects) ?? projects.find((p) => p.id === lastProject());
  const paused = board && target ? !!pauseView(board, target.id) : false;
  const scope = store.scope;

  const onlineMachines = useMemo(() => (board?.machines ?? []).filter((m) => m.online), [board?.machines]);
  const availableAgents = useMemo(() => [...new Set(onlineMachines.flatMap((m) => m.agents))], [onlineMachines]);
  // Older hubs do not say what a computer may do, and take no choice.
  const computers = (board?.machines ?? []).filter((m) => m.id && m.may !== undefined && m.hasProject !== false && (m.may === null || m.may.includes('work')));
  const noRunners = Boolean(board && onlineMachines.length > 0 && availableAgents.length === 0);

  const loadDependencies = async (expanded: boolean) => {
    if (!expanded || !board?.queueAfter || dependencies?.scope === scope) return;
    setDependencyError(false);
    try {
      const items = await store.rpc<{ id: string; title: string }[]>('board.dependencies', { projectId: scope });
      if (store.scope === scope) setDependencies({ scope, items });
    } catch { if (store.scope === scope) setDependencyError(true); }
  };
  const availableDependencies = dependencies?.scope === scope ? dependencies.items : board?.active ?? [];
  const featureList = useFeatures((s) => s.list);
  const oldHub = useFeatures((s) => s.oldHub);
  // The project's features, once each by name, so new work can join one.
  const known = target && featureList ? [...new Map(featureList.features
    .filter((f) => f.named && f.projectId === target.id)
    .map((f) => [featureNameKey(f.name), f])).values()] : [];
  const existing = known.map((f) => f.name);
  const chosenFeature = featureChoice === NEW_FEATURE || featureChoice === NO_FEATURE || existing.includes(featureChoice) ? featureChoice : NO_FEATURE;
  const typesName = !existing.length || chosenFeature === NEW_FEATURE;
  const joinedOutcome = typesName || chosenFeature === NO_FEATURE ? null : known.find((f) => f.name === chosenFeature)?.outcome ?? null;
  useEffect(() => { if (open) featuresOf(store).ensureList(); }, [open, store]);
  useReturnFocus(open, mainRegion);
  useEffect(() => { if (open && result.kind === 'queued') viewButton.current?.focus(); }, [open, result.kind]);

  // Text typed while the work was being queued is the start of the next request, so only what was queued is cleared.
  const reset = () => {
    if (result.kind === 'queued') { clearSent(result.sent); clearSent(result.sentProof); }
    setProject('');
    setFiles('');
    setTier('auto');
    setAgent(AUTO_AGENT);
    setOn(ANY_COMPUTER);
    setAfter(SOON);
    setFeatureChoice(NO_FEATURE);
    setFeatureName('');
    setOutcome('');
    setResult({ kind: 'idle' });
    setProblem(null);
  };
  const change = (next: boolean) => { if (!next && result.kind === 'queued') reset(); onOpenChange(next); };
  const viewTask = (id: string) => {
    change(false);
    go({ view: 'work', task: id, entry: null });
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (offline || result.kind === 'pending') return;
    const sent = takeDraft(DRAFT), sentProof = takeDraft(DRAFT_PROOF);
    const request = sent.text.trim(), worked = sentProof.text.trim();
    if (request.length < 3) { setProblem('request'); requestField.current?.focus(); return; }
    if (!target) { setProblem('project'); projectField.current?.focus(); return; }
    const feature = oldHub ? '' : (typesName ? featureName : chosenFeature === NO_FEATURE ? '' : chosenFeature).replace(/\s+/g, ' ').trim();
    if (feature && feature.length < 3) { setProblem('feature'); featureField.current?.focus(); return; }
    setProblem(null);
    const task: Record<string, unknown> = { title: shortTitle(request.split('\n').find((line) => line.trim()) || request), prompt: worked ? `${request}\n\nIt is done when: ${worked}` : request };
    const paths = files.split(',').map((s) => s.trim()).filter(Boolean);
    if (paths.length) task.files = paths;
    if (tier !== 'auto') task.tier = tier;
    if (agent !== AUTO_AGENT) task.agent = agent;
    if (computers.some((m) => m.id === on)) task.on = on;
    if (after !== SOON) task.after = [after];
    if (feature) task.feature = feature;
    if (outcome.trim() && !oldHub && !joinedOutcome) task.outcome = outcome.replace(/\s+/g, ' ').trim();
    setResult({ kind: 'pending' });
    try {
      const r = await store.act<{ created: { id: string; title: string }[]; duplicates: { existing: string; existingTitle: string }[] }>('task.add', { projectId: target.id, tasks: [task], createdBy: 'dashboard' });
      const created = r.created[0];
      const existing = r.duplicates[0];
      rememberProject(target.id);
      if (created) setResult({ kind: 'queued', id: created.id, title: created.title, sent, sentProof });
      else setResult({ kind: 'duplicate', id: existing?.existing, title: existing?.existingTitle ?? request });
    } catch (e) {
      setResult({ kind: 'error', message: (e as Error).message });
    }
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent className={styles.dialog} title="Ask an agent"
        {...(result.kind === 'queued' ? { 'aria-describedby': undefined } : { description: 'A coding agent works on this in its own copy of your code. It comes back to you when it is ready.' })}>
        {result.kind === 'queued' ? (
          <div className={styles.done}>
            <Alert className={styles.notice} tone="success" title="Task added">
              {result.title}
              <span className={styles.receiptNote}>{paused ? 'It will wait until the project resumes.' : 'It starts as soon as an agent is free. You will see it on Home.'}</span>
            </Alert>
            <div className={styles.actions}>
              <Button variant="secondary" onClick={reset}>Add another task</Button>
              <Button ref={viewButton} onClick={() => viewTask(result.id)}>View task</Button>
            </div>
          </div>
        ) : (
          <form className={styles.form} onSubmit={submit} noValidate>
            {noRunners && (
              <Alert tone="warning" title="No coding agent found yet">
                Install Claude Code, Codex, Gemini CLI, or a local model so tasks can run.{' '}
                <button
                  type="button"
                  className={styles.setupLink}
                  onClick={() => {
                    change(false);
                    go({ view: 'connections', project: null, task: null, entry: null, feature: null });
                  }}
                >
                  Open agents and connections
                </button>
              </Alert>
            )}
            <Textarea ref={requestField} label="What should be done?" value={text} rows={4} required autoFocus
              error={problem === 'request' ? 'Describe the change in a few words.' : undefined}
              placeholder="Add a dark mode switch to Settings."
              onChange={(e) => { setText(e.target.value); if (problem === 'request') setProblem(null); }} />
            <Input label="How will you know it worked?" description="Optional. It helps the agent get it right the first time." value={proof} maxLength={400} autoComplete="off"
              placeholder="Dark mode stays on after I reload." onChange={(e) => setProof(e.target.value)} />
            {fixed && target && projects.length > 1 && <p className={styles.project}>Project <strong>{target.name}</strong></p>}
            {!fixed && projects.length > PROJECT_BUTTONS && (
              <Select ref={projectField} label="Project" placeholder="Choose a project" value={target?.id ?? ''}
                onValueChange={(id) => { setProject(id); if (problem === 'project') setProblem(null); }}
                options={projects.map((p) => ({ value: p.id, label: p.name }))} />
            )}
            {!fixed && projects.length > 1 && projects.length <= PROJECT_BUTTONS && (
              <fieldset className={styles.projects}>
                <legend>Project</legend>
                {projects.map((p, i) => (
                  <button key={p.id} ref={i ? undefined : projectField} type="button" className={styles.projectButton} aria-pressed={target?.id === p.id}
                    onClick={() => { setProject(p.id); if (problem === 'project') setProblem(null); }}>{p.name}</button>
                ))}
              </fieldset>
            )}
            {problem === 'project' && <p className={styles.problem} role="alert">Choose the project for this task.</p>}
            {/* Optional settings fold cleanly away so creating a task stays fast. */}
            <Accordion defaultOpen={-1} items={[{
              title: 'More choices',
              content: (
                <div className={styles.options}>
                  {availableAgents.length > 0 && (
                    <Select label="Coding agent" value={agent} onValueChange={setAgent}
                      options={[{ value: AUTO_AGENT, label: `Auto (${availableAgents.map((a) => AGENT_LABELS[a] ?? a).join(', ')})` },
                        ...availableAgents.map((a) => ({ value: a, label: AGENT_LABELS[a] ?? a }))]} />
                  )}
                  <Input label="Files it will change" description="Optional. Separate with commas, for example src/settings/**, README.md" value={files} autoComplete="off" spellCheck={false} onChange={(e) => setFiles(e.target.value)} />
                  <RadioGroup label="Speed and cost" name="tier" options={TIERS} value={tier} onValueChange={setTier} />
                  {computers.length > 1 && (
                    <Select label="Computer" value={computers.some((m) => m.id === on) ? on : ANY_COMPUTER} onValueChange={setOn}
                      description="A task for one computer waits while that computer is away."
                      options={[{ value: ANY_COMPUTER, label: 'Any computer' }, ...computers.map((m) => ({ value: m.id!, label: m.online ? m.name : `${m.name}, away now` }))]} />
                  )}
                  <Select label="Do this after" value={after} onValueChange={setAfter} onOpenChange={loadDependencies}
                    options={[{ value: SOON, label: 'Start as soon as possible' }, ...availableDependencies.map((t) => ({ value: t.id, label: shortTitle(t.title, 70) }))]}
                    description={dependencyError ? 'Could not load all tasks. Open the list again to retry.' : 'Waits until the chosen task is finished.'} />
                  {!oldHub && (
                    <div className={styles.featureFields}>
                      {existing.length > 0 && (
                        <Select label="Feature" value={chosenFeature} onValueChange={setFeatureChoice}
                          description="Optional. Group this work with the rest of what it is for."
                          options={[{ value: NO_FEATURE, label: 'None yet' }, ...existing.map((name) => ({ value: name, label: name })), { value: NEW_FEATURE, label: 'A new feature' }]} />
                      )}
                      {typesName && (
                        <Input ref={featureField} label={existing.length ? 'New feature name' : 'Feature'} value={featureName} maxLength={FEATURE_NAME_MAX} autoComplete="off"
                          description={existing.length ? undefined : 'Optional. A few words for what this work is for, for example Dark mode.'}
                          error={problem === 'feature' ? 'A feature name needs at least 3 characters.' : undefined}
                          onChange={(e) => { setFeatureName(e.target.value); if (problem === 'feature') setProblem(null); }} />
                      )}
                      {joinedOutcome ? (
                        <Input label="What you will be able to do" value={joinedOutcome} readOnly
                          description="Set on this feature. You can change it from the feature." />
                      ) : (
                        <Input label="What you will be able to do" value={outcome} maxLength={FEATURE_OUTCOME_MAX} autoComplete="off"
                          description="Optional. One sentence, for example: Switch the app to dark mode from Settings."
                          onChange={(e) => setOutcome(e.target.value)} />
                      )}
                    </div>
                  )}
                </div>
              ),
            }]} />
            {result.kind === 'duplicate' && <Alert className={styles.notice} tone="warning" title="Task already exists">
              {result.title}
              {result.id && <button type="button" className={styles.existingTask} onClick={() => viewTask(result.id!)}>View existing task</button>}
            </Alert>}
            {result.kind === 'error' && <Alert className={styles.notice} tone="danger" title="The task could not be added">{result.message}</Alert>}
            {offline ? <p className={styles.note}>Reconnect to the hub to add this task.</p>
              : paused && <p className={styles.note}>This project is paused. The task will wait until you resume it.</p>}
            <div className={styles.actions}>
              <DialogClose asChild><Button type="button" variant="secondary">Cancel</Button></DialogClose>
              <Button type="submit" loading={result.kind === 'pending'} disabled={offline || !projects.length}>Send</Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
