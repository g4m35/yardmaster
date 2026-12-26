import { useRef, type FormEvent } from 'react';
import { Button } from '@/components/arc/button/button';
import { CopyButton } from '@/components/arc/copy-button/copy-button';
import { Input } from '@/components/arc/input/input';
import type { HubState } from '@/lib/store';
import { useAction } from './action';
import { useStore } from './hub';
import styles from './Gate.module.css';

export function Gate({ auth }: { auth: HubState['auth'] }) {
  const store = useStore();
  if (store.mode === 'device') return <PairingGate auth={auth} />;
  return (
    <main className={styles.gate}>
      <h1 className={styles.title}>Open this page from Yardmaster</h1>
      <p>{auth === 'expired'
        ? 'Access expired, or this key is not valid for the owner dashboard. Run this on your hub and open the new link it prints:'
        : 'This dashboard needs the access key for your hub. Run this in a terminal and open the link it prints:'}</p>
      <span className={styles.command}><code>ym dashboard</code><CopyButton value="ym dashboard" label="Copy command" iconOnly /></span>
      <p className={styles.note}>The key stays in this browser and is sent only to your own hub.</p>
    </main>
  );
}

function PairingGate({ auth }: { auth: HubState['auth'] }) {
  const store = useStore();
  const code = useRef<HTMLInputElement>(null);
  const label = useRef<HTMLInputElement>(null);
  const [state, run] = useAction();
  const pending = state.status === 'pending';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !code.current || !label.current) return;
    const value = code.current.value.trim();
    code.current.value = '';
    const name = label.current.value.trim();
    void run(() => store.pairDevice(value, name)).then(paired => { if (!paired) code.current?.focus(); });
  }

  return (
    <main className={styles.gate}>
      <h1 className={styles.title}>Pair this device</h1>
      {auth === 'checking' ? <p role="status">Checking device access…</p>
        : auth === 'unavailable' ? <>
          <p>The private dashboard is unreachable. Check your private network connection.</p>
          <Button onClick={() => void store.restoreDeviceSession()}>Try again</Button>
        </> : <>
          {auth === 'expired' && <p role="status">Your device access ended. Enter your access code or a new pairing code to reconnect.</p>}
          <p>Enter your hub’s personal access code (<code>ym cloud code "..."</code>) or a one-time pairing code (<code>ym cloud invite</code>).</p>
          <form className={styles.form} autoComplete="off" onSubmit={submit}>
            <Input ref={label} label="Device name" maxLength={80} placeholder="My phone or laptop" required />
            <Input ref={code} label="Pairing code" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={64} placeholder="Your access code or ymdi_... invite" required />
            {state.status === 'error' && <p role="alert" className={styles.error}>{state.error}</p>}
            <Button type="submit" loading={pending}>Pair device</Button>
          </form>
          <p className={styles.note}>New hub? On the hub computer, run <code>ym cloud setup --url https://YOUR-RELAY --code "your-code"</code> with the address of your relay.</p>
        </>}
    </main>
  );
}
