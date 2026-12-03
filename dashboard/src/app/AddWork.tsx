import { useState, type FormEvent } from 'react';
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
import { shortTitle } from '@/lib/format';
import { linkOf } from '@/lib/store';
import { mainRegion, useReturnFocus } from './focus';
import { useHub, useStore } from './hub';
import styles from './AddWork.module.css';

const TIERS = [
  { value: 'auto', label: 'Let it decide', description: 'Picks a model size from the request' },
  { value: 'cheap', label: 'Cheapest', description: 'Small fixes, docs' },
  { value: 'standard', label: 'Balanced', description: 'Most features' },
  { value: 'strong', label: 'Best quality', description: 'Tricky or risky work' },
];
const SOON = 'now';
const DRAFT = 'add:text';

type Result = { kind: 'idle' } | { kind: 'pending' } | { kind: 'queued'; title: string; sent: Sent } | { kind: 'duplicate'; title: string } | { kind: 'error'; message: string };

/** A short form in a dialog. The result shows in place; nothing relies on a toast. */
export function AddWork({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const store = useStore();
  const board = useHub((s) => s.board);
  const offline = useHub((s) => linkOf(s) === 'offline');
  const [text, setText] = useDraft(DRAFT);
  const [files, setFiles] = useState('');
  const [tier, setTier] = useState('auto');
  const [after, setAfter] = useState(SOON);
  const [dependencies, setDependencies] = useState<{ scope: string | null; items: { id: string; title: string }[] }>();
  const [dependencyError, setDependencyError] = useState(false);
  const [project, setProject] = useState('');
  const [result, setResult] = useState<Result>({ kind: 'idle' });
  const [problem, setProblem] = useState<string | null>(null);
  const projects = board?.projects ?? [];
  const fixed = store.actionProject;
  const target = fixed ?? project;
  const paused = board ? !!pauseView(board, target || null) : false;
  const scope = store.scope;
  const loadDependencies = async (expanded: boolean) => {
    if (!expanded || !board?.queueAfter || dependencies?.scope === scope) return;
    setDependencyError(false);
    try {
      const items = await store.rpc<{ id: string; title: string }[]>('board.dependencies', { projectId: scope });
      if (store.scope === scope) setDependencies({ scope, items });
    } catch { if (store.scope === scope) setDependencyError(true); }
  };
  const availableDependencies = dependencies?.scope === scope ? dependencies.items : board?.active ?? [];
  useReturnFocus(open, mainRegion);

  // Text typed while the work was being queued is the start of the next request, so only what was queued is cleared.
  const reset = () => { if (result.kind === 'queued') clearSent(result.sent); setFiles(''); setTier('auto'); setAfter(SOON); setResult({ kind: 'idle' }); setProblem(null); };
  const change = (next: boolean) => { if (!next && result.kind === 'queued') reset(); onOpenChange(next); };

  async function submit(event: FormEvent) {
    event.preventDefault();
    const sent = takeDraft(DRAFT);
    const request = sent.text.trim();
    if (request.length < 3) { setProblem('Describe the change in a few words.'); return; }
    if (!target) { setProblem('Choose the project this work belongs to.'); return; }
    setProblem(null);
    const task: Record<string, unknown> = { title: shortTitle(request.split('\n').find((line) => line.trim()) || request), prompt: request };
    const paths = files.split(',').map((s) => s.trim()).filter(Boolean);
    if (paths.length) task.files = paths;
    if (tier !== 'auto') task.tier = tier;
    if (after !== SOON) task.after = [after];
    setResult({ kind: 'pending' });
    try {
      const r = await store.act<{ created: { title: string }[]; duplicates: { existingTitle: string }[] }>('task.add', { projectId: target, tasks: [task], createdBy: 'dashboard' });
      if (r.created.length) setResult({ kind: 'queued', title: r.created[0]!.title, sent });
      else setResult({ kind: 'duplicate', title: r.duplicates[0]?.existingTitle ?? request });
    } catch (e) {
      setResult({ kind: 'error', message: (e as Error).message });
    }
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent title="Add work" description="The first line is used for the task title.">
        {result.kind === 'queued' ? (
          <div className={styles.done}>
            <Alert tone="success" title={`Queued: ${shortTitle(result.title, 80)}`}>
              {paused ? 'The project is paused.' : undefined}
            </Alert>
            <div className={styles.actions}>
              <Button variant="secondary" onClick={reset}>Add another task</Button>
              <DialogClose asChild><Button>Done</Button></DialogClose>
            </div>
          </div>
        ) : (
          <form className={styles.form} onSubmit={submit} noValidate>
            <Textarea label="What should be done?" value={text} rows={4} required autoFocus error={problem && text.trim().length < 3 ? problem : undefined}
              placeholder="Add a dark mode toggle to the settings page and remember the choice"
              onChange={(e) => setText(e.target.value)} />
            {!fixed && projects.length > 1 && (
              <Select label="Project" placeholder="Choose a project" value={project || undefined} onValueChange={setProject} options={projects.map((p) => ({ value: p.id, label: p.name }))} />
            )}
            {/* The request is the form; the rest has sensible defaults and folds away. */}
            <Accordion defaultOpen={-1} items={[{
              title: 'Files, speed and order',
              content: (
                <div className={styles.options}>
                <Input label="Files it will change" description="Optional. Separate with commas, for example src/settings/**, README.md" value={files} autoComplete="off" spellCheck={false} onChange={(e) => setFiles(e.target.value)} />
                <RadioGroup label="Speed and cost" name="tier" options={TIERS} value={tier} onValueChange={setTier} />
                <Select label="Do this after" value={after} onValueChange={setAfter} onOpenChange={loadDependencies}
                  options={[{ value: SOON, label: 'Start as soon as possible' }, ...availableDependencies.map((t) => ({ value: t.id, label: shortTitle(t.title, 70) }))]}
                  description={dependencyError ? 'Could not load all tasks. Open the list again to retry.' : 'Waits until the chosen task is merged.'} />
                </div>
              ),
            }]} />
            {problem && !(text.trim().length < 3) && <p className={styles.problem} role="alert">{problem}</p>}
            {result.kind === 'duplicate' && <Alert tone="warning" title="Task already exists">“{shortTitle(result.title, 80)}”</Alert>}
            {result.kind === 'error' && <Alert tone="danger" title="The work was not queued">{result.message}</Alert>}
            <div className={styles.actions}>
              <DialogClose asChild><Button type="button" variant="secondary">Cancel</Button></DialogClose>
              <Button type="submit" loading={result.kind === 'pending'} disabled={offline}>Queue work</Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
