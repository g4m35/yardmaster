import { useState } from 'react';
import { Accordion } from '@/components/arc/accordion/accordion';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import { useAction } from './action';
import { useStore } from './hub';
import styles from './ChangeView.module.css';

interface PullRequest {
  number: number;
  url: string;
  draft: boolean;
  checks: { name: string; status: string }[];
  changesRequestedBy: string[];
  comments: { path: string; line: number; text: string; id: number }[];
  incomplete: boolean;
}

const checkLabels: Record<string, string> = {
  completed: 'Completed', success: 'Passed', failure: 'Failed', error: 'Failed',
  in_progress: 'Running', pending: 'Pending', action_required: 'Action required',
};

const checkLabel = (status: string) => Object.hasOwn(checkLabels, status) ? checkLabels[status] : status.replaceAll('_', ' ');

export function PullRequestReview({ id, commit }: { id: string; commit: string }) {
  const store = useStore();
  const [pr, setPr] = useState<PullRequest | null>();
  const [state, run] = useAction();
  const read = () => run(async () => {
    setPr(undefined);
    setPr(await store.rpc<PullRequest | null>('task.pullRequest', { id, commit }));
  });
  return <section className={styles.review} aria-label="Pull request">
    <div className={styles.reviewControls}>
      {pr && <a href={pr.url} target="_blank" rel="noreferrer">PR #{pr.number}{pr.draft ? ' (draft)' : ''}</a>}
      <Button size="sm" variant="secondary" loading={state.status === 'pending'} onClick={read}>
        {pr ? 'Refresh PR checks' : 'Check pull request'}
      </Button>
    </div>
    {state.status === 'error' && <Alert tone="warning" title="Could not read the pull request">Check GitHub access on the hub and retry.</Alert>}
    {state.status === 'done' && pr === null && <p className={styles.note}>No open GitHub PR matches this branch and commit.</p>}
    {pr && <>
      {pr.incomplete && <p className={styles.note}>Some results are missing. Open the PR for the complete view.</p>}
      {!!pr.changesRequestedBy.length && <p>Changes requested by {pr.changesRequestedBy.join(', ')}.</p>}
      {!!pr.checks.length && <ul className={styles.reviewList} aria-label="PR checks">
        {pr.checks.map((c, i) => <li key={c.name + i}><strong>{checkLabel(c.status)}</strong> {c.name}</li>)}
      </ul>}
      {!!pr.comments.length && <Accordion defaultOpen={-1} items={[{ title: 'Review comments', content:
        <ul className={styles.reviewList}>{pr.comments.map(c => <li key={c.id}>
          <a href={pr.url + '#discussion_r' + c.id} target="_blank" rel="noreferrer">{c.path}:{c.line}</a>
          <p>{c.text}</p>
        </li>)}</ul>,
      }]} />}
    </>}
  </section>;
}
