import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import { routeHash } from '@/lib/route';
import styles from './StateBand.module.css';

/** The plain Overview address: the view a reload should land on, since the address that crashed may crash again. */
export const SAFE_ADDRESS = routeHash({ view: 'overview', task: null, entry: null });

/** Reloads on Overview. Changing the address first means the reload never opens the view that just failed. */
export function reloadOnOverview() {
  location.hash = SAFE_ADDRESS;
  location.reload();
}

interface Props { children: ReactNode; className?: string; resetKey?: string; onReset?: () => void }

/**
 * A page that hits a rendering error says so calmly in place, under the top bar, instead of going blank. Work on the
 * hub is untouched by a page error, so reloading the page is always the way back. Another address (Back, a tab, a link)
 * changes `resetKey` and draws the page again; `onReset` closes anything that was open when the error happened.
 */
export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    // Kept in the browser console for a bug report; the page itself shows only plain words.
    console.error('The dashboard hit an error while drawing the page.', error, info.componentStack);
  }

  componentDidUpdate(previous: Readonly<Props>) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.props.onReset?.();
      this.setState({ failed: false });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className={this.props.className}>
        <Alert tone="danger" title="This page hit a problem">
          <span className={styles.text}>Your work on the hub is safe. Reload to open the Overview again.</span>
          <Button onClick={reloadOnOverview}>Reload</Button>
        </Alert>
      </div>
    );
  }
}
