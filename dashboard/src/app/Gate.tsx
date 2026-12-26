import { useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Accordion } from '@/components/arc/accordion/accordion';
import { Button } from '@/components/arc/button/button';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { Input } from '@/components/arc/input/input';
import { remoteProblem } from '@/lib/connection';
import { pairLink, suggestedDeviceName } from '@/lib/pair-link';
import { HubError, type HubState } from '@/lib/store';
import { useAction } from './action';
import { useHub, useStore } from './hub';
import styles from './Gate.module.css';

export function Gate({ auth }: { auth: HubState['auth'] }) {
  const store = useStore();
  if (store.mode === 'device') return <PairingGate auth={auth} />;
  return (
    <main className={styles.gate}>
      <h1 className={styles.title}>Open this page from Yardmaster</h1>
      <p>{auth === 'expired'
        ? 'This link expired or is not valid. Run ym dashboard on your hub computer and open the new link it prints:'
        : 'This dashboard needs the access key for your hub. Run this in a terminal and open the link it prints:'}</p>
      <span className={styles.command}><code>ym dashboard</code><CopyButton value="ym dashboard" label="Copy command" iconOnly /></span>
      <p className={styles.note}>The key stays in this browser and is sent only to your own hub.</p>
    </main>
  );
}

/** The first screen on a phone or another computer. It names the hub computer, because the person is not at it. */
function PairingGate({ auth }: { auth: HubState['auth'] }) {
  return (
    <main className={styles.gate}>
      <h1 className={styles.title}>Open your dashboard</h1>
      {auth === 'checking' ? <p role="status">Checking this device…</p> : auth === 'unavailable' ? <Unavailable /> : <PairingForm ended={auth === 'expired'} />}
    </main>
  );
}

function Unavailable() {
  const store = useStore();
  const problem = useHub((s) => s.problem) ?? 'server';
  const [state, run] = useAction();
  const { title, text } = remoteProblem(problem, null);
  return (
    <>
      <p role="status"><strong className={styles.problem}>{title}.</strong> {text}</p>
      <Button loading={state.status === 'pending'} onClick={() => void run(() => store.restoreDeviceSession())}>Try again</Button>
    </>
  );
}

function PairingForm({ ended }: { ended: boolean }) {
  const store = useStore();
  const linked = useSyncExternalStore(pairLink.subscribe, pairLink.get);
  const codeInput = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState('');
  const [name, setName] = useState(suggestedDeviceName);
  const [state, run] = useAction();
  const pending = state.status === 'pending';
  const code = linked ?? typed;
  const edit = (value: string) => { if (linked) pairLink.forget(); setTyped(value); };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    let refused = false;
    void run(async () => {
      try {
        await store.pairDevice(code.trim(), name.trim());
        pairLink.forget();
      } catch (err) {
        refused = err instanceof HubError && err.status === 403;
        throw err;
      }
    }).then((paired) => {
      if (paired) return;
      codeInput.current?.focus();
      // The code stays: a new one is refused until the relay has heard of it, and one from a link is nowhere else on this
      // device. Selected, so another code typed over it replaces it.
      if (refused) codeInput.current?.select();
    });
  }

  return (
    <>
      {ended && <p role="status">You are signed out. Enter your access code or a new one-time code to open your dashboard again.</p>}
      <p>{linked ? 'Your code is filled in. Check the name, then open your dashboard.' : 'Enter the access code you chose or a one-time code from your hub computer.'}</p>
      <form className={styles.form} autoComplete="off" onSubmit={submit}>
        <Input ref={codeInput} label="Your code" placeholder="Access code or one-time code" description="A one-time code, or the access code you chose" type="password" autoComplete="off" autoCapitalize="none"
          spellCheck={false} maxLength={64} required value={code} onChange={(event) => edit(event.target.value)} />
        <Input label="Device name" description="How this device appears in your list" maxLength={80} placeholder="My phone" required
          value={name} onChange={(event) => setName(event.target.value)} />
        {state.status === 'error' && <p role="alert" className={styles.error}>{state.error}</p>}
        <Button type="submit" loading={pending}>Open dashboard</Button>
      </form>
      <div className={styles.help}>
        <Accordion defaultOpen={-1} items={[{ title: 'Where do I get a code?', content: <CodeHelp /> }]} />
      </div>
    </>
  );
}

function CodeHelp() {
  return (
    <div className={styles.commands}>
      <p>Run one of these on your hub computer, the one where Yardmaster runs.</p>
      <p><code>ym cloud invite</code> shows a QR code and a link that work once, for 10 minutes.</p>
      <p><code>ym cloud code "..."</code> sets an access code you can use again.</p>
    </div>
  );
}
