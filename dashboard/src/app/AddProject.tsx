import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import { CodeBlock } from '@/components/arc/code-block/code-block';
import { Dialog, DialogContent } from '@/components/arc/dialog/dialog';
import { Input } from '@/components/arc/input/input';
import { RadioGroup } from '@/components/arc/radio-group/radio-group';
import { Skeleton } from '@/components/arc/skeleton/skeleton';
import { portfolioOf, refusal, splitSetting } from '@/lib/portfolio';
import type { DiscoveredFolder, DiscoverResult, PortfolioProject } from '../../../src/portfolio-types';
import { Details } from './Details';
import { mainRegion, useReturnFocus } from './focus';
import { usePortfolio, useStore } from './hub';
import { OffReason, openProject } from './ProjectParts';
import styles from './AddProject.module.css';

type Way = 'folder' | 'repo';
/**
 * What a chosen suggestion puts in the folder field: the short "~/dev/site" form the hub reads as the home folder, so
 * the page never shows the absolute path. A folder outside the home folder has no short form and keeps its path.
 */
const folderValue = (f: DiscoveredFolder) => f.label?.startsWith('~/') ? f.label : f.path;
const WAYS: { value: Way; label: string; description: string }[] = [
  { value: 'folder', label: 'A folder on this computer', description: 'Reads its stack, and its GitHub repository when it has one' },
  { value: 'repo', label: 'A GitHub repository', description: 'Watches its build, issues and pull requests' },
];
type Result = { kind: 'idle' } | { kind: 'pending' } | { kind: 'added'; project: PortfolioProject } | { kind: 'refused'; text: string };
type Found = { state: 'loading' } | { state: 'ready'; result: DiscoverResult } | { state: 'error'; message: string };

/** Two ways in: a folder, or a repository. The hub's refusal is said in the dialog, beside the field. */
export function AddProject({ open, onOpenChange, offline }: { open: boolean; onOpenChange: (open: boolean) => void; offline: boolean }) {
  const store = useStore();
  const portfolio = portfolioOf(store);
  const overview = usePortfolio((s) => s.overview);
  const [way, setWay] = useState<Way>('folder');
  const [path, setPath] = useState('');
  const [repo, setRepo] = useState('');
  const [result, setResult] = useState<Result>({ kind: 'idle' });
  const [found, setFound] = useState<Found>({ state: 'loading' });
  const openButton = useRef<HTMLButtonElement>(null);
  useReturnFocus(open, mainRegion);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setFound({ state: 'loading' });
    portfolio.discover().then((r) => { if (live) setFound({ state: 'ready', result: r }); },
      (e: unknown) => { if (live) setFound({ state: 'error', message: (e as Error).message }); });
    return () => { live = false; };
  }, [open, portfolio]);
  useEffect(() => { if (open && result.kind === 'added') openButton.current?.focus(); }, [open, result.kind]);

  const listedPaths = new Set(overview?.rows.flatMap((r) => r.project.path ? [r.project.path] : []) ?? []);
  const listedRepos = new Set(overview?.rows.flatMap((r) => r.project.repo ? [r.project.repo.toLowerCase()] : []) ?? []);
  const reset = () => { setPath(''); setRepo(''); setResult({ kind: 'idle' }); };
  const change = (next: boolean) => { if (!next && result.kind === 'added') reset(); onOpenChange(next); };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (offline || result.kind === 'pending') return;
    const value = (way === 'folder' ? path : repo).trim();
    if (!value) { setResult({ kind: 'refused', text: way === 'folder' ? 'Choose a folder or type its path.' : 'Choose a repository or type it as owner/name.' }); return; }
    setResult({ kind: 'pending' });
    try {
      const project = await portfolio.addProject(way === 'folder' ? { path: value } : { repo: value });
      setResult({ kind: 'added', project });
    } catch (e) {
      setResult({ kind: 'refused', text: refusal((e as Error).message).text });
    }
  }

  const refusedFully = result.kind === 'refused' ? splitSetting(result.text) : null;
  const refused = refusedFully?.text;
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent className={styles.dialog} title="Add project"
        {...(result.kind === 'added' ? { 'aria-describedby': undefined } : { description: 'Yardmaster only reads it. Nothing changes on GitHub, Vercel or your computer.' })}>
        {result.kind === 'added' ? (
          <div className={styles.form}>
            <Alert tone="success" title={`${result.project.name} added`}>It is listed under Projects now.</Alert>
            <div className={styles.actions}>
              <Button variant="secondary" onClick={reset}>Add another project</Button>
              <Button ref={openButton} onClick={() => { const id = result.project.id; change(false); openProject(id); }}>Open project</Button>
            </div>
          </div>
        ) : (
          <form className={styles.form} onSubmit={submit} noValidate>
            <RadioGroup label="Add from" options={WAYS} value={way} onValueChange={(v) => { setWay(v === 'repo' ? 'repo' : 'folder'); setResult({ kind: 'idle' }); }} />
            {way === 'folder' ? (
              <>
                <Suggestions label="Folders that look like projects" found={found}
                  items={found.state === 'ready' ? found.result.folders.filter((f) => !listedPaths.has(f.path)).map((f) => ({ key: folderValue(f), name: f.name, detail: f.label ?? f.name })) : []}
                  empty="No new project folders were found in your usual places." chosen={path} onChoose={(v) => { setPath(v); setResult({ kind: 'idle' }); }} />
                {found.state === 'ready' && found.result.unreadableRoots?.length ? (
                  <p className={styles.note}>{`Yardmaster may not look in ${found.result.unreadableRoots.join(' or ')}. On a Mac, allow it in System Settings, Privacy and Security, Files and Folders.`}</p>
                ) : null}
                <Input label="Folder path" value={path} autoComplete="off" spellCheck={false} placeholder="~/dev/my-app"
                  description="Folders inside ~/dev, ~/Developer, ~/Desktop, ~/Documents or a folder you allowed."
                  error={refused} onChange={(e) => { setPath(e.target.value); setResult({ kind: 'idle' }); }} />
                {refusedFully?.setting && <Details><CodeBlock code={refusedFully.setting} filename="Setting" language="text" /></Details>}
              </>
            ) : (
              <>
                {found.state === 'ready' && found.result.repos.state !== 'ready'
                  ? found.result.repos.state === 'off' ? <OffReason text={found.result.repos.reason} />
                    : <p className={styles.note}>{`Your repositories could not be listed. ${found.result.repos.message}`}</p>
                  : <Suggestions label="Your recent repositories" found={found}
                    items={found.state === 'ready' && found.result.repos.state === 'ready'
                      ? found.result.repos.repos.filter((r) => !listedRepos.has(r.repo.toLowerCase())).map((r) => ({ key: r.repo, name: r.repo, detail: r.private ? 'Private' : 'Public' })) : []}
                    empty="Every recent repository is already listed." chosen={repo} onChoose={(v) => { setRepo(v); setResult({ kind: 'idle' }); }} />}
                <Input label="GitHub repository" value={repo} autoComplete="off" spellCheck={false} placeholder="owner/name"
                  description="As owner/name, or paste its github.com address."
                  error={refused} onChange={(e) => { setRepo(e.target.value); setResult({ kind: 'idle' }); }} />
              </>
            )}
            {refused && <p className="sr-only" role="alert">{`The project was not added. ${refused}`}</p>}
            {offline && <p className={styles.note}>Reconnect to the hub to add a project.</p>}
            <div className={styles.actions}>
              <Button type="submit" loading={result.kind === 'pending'} disabled={offline}>Add project</Button>
              <Button type="button" variant="secondary" onClick={() => change(false)}>Cancel</Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Suggestions({ label, found, items, empty, chosen, onChoose }: {
  label: string; found: Found; items: { key: string; name: string; detail: string }[]; empty: string; chosen: string; onChoose: (value: string) => void;
}) {
  return (
    <fieldset className={styles.suggestions}>
      <legend className={styles.legend}>{label}</legend>
      {found.state === 'loading' ? <Skeleton lines={2} label="Looking for projects" />
        : found.state === 'error' ? <p className={styles.note}>{`Suggestions could not be read. ${found.message} You can still type it below.`}</p>
          : !items.length ? <p className={styles.note}>{empty}</p> : (
            <ul className={styles.list}>
              {items.slice(0, 8).map((item) => (
                <li key={item.key}>
                  <button type="button" className={styles.choice} aria-pressed={chosen === item.key} onClick={() => onChoose(item.key)}>
                    <span className={styles.choiceName}>{item.name}</span>
                    <span className={styles.note}>{item.detail}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
    </fieldset>
  );
}
