import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import styles from './StateBand.module.css';

/**
 * A page that hits a rendering error says so calmly in place, under the top bar, instead of going blank. Work on the
 * hub is untouched by a page error, so reloading the page is always the way back.
 */
export class ErrorBoundary extends Component<{ children: ReactNode; className?: string }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    // Kept in the browser console for a bug report; the page itself shows only plain words.
    console.error('The dashboard hit an error while drawing the page.', error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className={this.props.className}>
        <Alert tone="danger" title="This page hit a problem">
          <span className={styles.text}>Your work on the hub is safe. Reload the page to see it again.</span>
          <Button onClick={() => location.reload()}>Reload</Button>
        </Alert>
      </div>
    );
  }
}
