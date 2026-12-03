import { CopyButton } from '@/components/arc/copy-button/copy-button';
import styles from './Gate.module.css';

/** Without a valid key the page shows nothing from the hub, only how to open it properly. */
export function Gate({ expired }: { expired: boolean }) {
  return (
    <main className={styles.gate}>
      <h1 className={styles.title}>Open this page from Yardmaster</h1>
      <p>{expired
        ? 'Access expired, or this key is not valid for the owner dashboard. Run this on your hub and open the new link it prints:'
        : 'This dashboard needs the access key for your hub. Run this in a terminal and open the link it prints:'}</p>
      <span className={styles.command}><code>ym dashboard</code><CopyButton value="ym dashboard" label="Copy command" iconOnly /></span>
      <p className={styles.note}>The key stays in this browser and is sent only to your own hub.</p>
    </main>
  );
}
